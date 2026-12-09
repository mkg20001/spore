#!/usr/bin/env node
// Publishes spore's contract pointer: an author-signed Freenet record (freenet-core#5194) telling
// clients which build of the P2P contract is current, so changing the contract doesn't strand them.
// Wire format per freenet-migrate's contracts/pointer-contract (TEST-VECTORS.md); the app verifies
// records in src-tauri/src/contract_pointer.rs and resolves them in src/lib/contractPointer.ts.
//
//   node scripts/pointer.mjs keygen                       new signing key (keep it offline)
//   node scripts/pointer.mjs selftest                     check signing against the test vectors
//   node scripts/pointer.mjs sign --version N             print the record for src/wasm/p2p_contract.wasm
//   node scripts/pointer.mjs publish --version N [--ws ws://127.0.0.1:7509/v1/contract/command]
//
// Options: --key PATH (default ~/.config/spore/pointer-key), --wasm PATH, --app-id ID.
import { createPrivateKey, createPublicKey, randomBytes, sign as edSign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { blake3 } from "@noble/hashes/blake3.js";
import {
  ContractContainer,
  ContractKey,
  ContractType,
  DeltaUpdate,
  FreenetWsApi,
  GetRequest,
  PutRequest,
  UpdateData,
  UpdateDataType,
  UpdateRequest,
  WasmContractV1,
} from "@freenetorg/freenet-stdlib";
import { ContractCodeT } from "@freenetorg/freenet-stdlib/common";
import { RelatedContractsT } from "@freenetorg/freenet-stdlib/client-request";

const DOMAIN = Buffer.from("freenet-pointer/state-v1");
export const APP_ID = "spore.p2p-contract";
/** BLAKE3 of the frozen pointer-v1.wasm (base58 8wnAPaSRY1oYZCz723fdwK6BgzL6q8ozP3buVovXnt6v). */
const POINTER_CODE_HASH = Buffer.from("760a3ca41c6309112f1ddbff032fde9b6429c8fb0ad6f5a2bcb7184508ee300b", "hex");
/** pointer-v1.wasm at a pinned upstream commit; only needed for the first publish (PUT). */
const POINTER_WASM_URL =
  "https://raw.githubusercontent.com/freenet/freenet-migrate/ff0a300fdc1f23a770c00fcbcee4cdcbc8219cca/contracts/pointer-contract/pointer-v1.wasm";
const DEFAULT_KEY = join(homedir(), ".config", "spore", "pointer-key");
const DEFAULT_WASM = new URL("../src/wasm/p2p_contract.wasm", import.meta.url);
const DEFAULT_WS = "ws://127.0.0.1:7509/v1/contract/command";

// Ed25519 from a raw 32-byte seed: wrap it in the fixed PKCS#8 header node:crypto expects.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const privateKey = (seed) => createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
const verifyingKey = (seed) => createPublicKey(privateKey(seed)).export({ format: "der", type: "spki" }).subarray(-32);

export function pointerParams(authorKey, appId = APP_ID) {
  if (!/^[a-z0-9._-]{1,64}$/.test(appId)) throw new Error(`app_id ${appId} must be 1-64 of a-z 0-9 . - _`);
  return Buffer.concat([authorKey, Buffer.from(appId, "ascii")]);
}

/** The 100-byte record: version_be ‖ code_hash ‖ Ed25519(DOMAIN ‖ params ‖ version_be ‖ code_hash). */
export function signRecord(seed, params, version, codeHash) {
  if (!Number.isInteger(version) || version < 1 || version >= 0xffffffff) throw new Error("version must be 1..2^32-2");
  const versionBe = Buffer.alloc(4);
  versionBe.writeUInt32BE(version);
  const signature = edSign(null, Buffer.concat([DOMAIN, params, versionBe, codeHash]), privateKey(seed));
  return Buffer.concat([versionBe, codeHash, signature]);
}

const contractKeyOf = (codeHash, params) => new ContractKey(blake3(Buffer.concat([codeHash, params])), codeHash);

function args() {
  const [command, ...rest] = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) opts[rest[i].replace(/^--/, "")] = rest[i + 1];
  return { command, opts };
}

function loadSeed(path) {
  const seed = Buffer.from(readFileSync(path, "utf8").trim(), "hex");
  if (seed.length !== 32) throw new Error(`${path} should hold a 32-byte hex seed`);
  return seed;
}

function selftest() {
  // freenet-migrate contracts/pointer-contract/TEST-VECTORS.md
  const seed = Buffer.alloc(32, 1);
  const key = verifyingKey(seed);
  const expectKey = "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c";
  const record = signRecord(seed, pointerParams(key, "river.room-contract"), 7, Buffer.alloc(32, 0xaa));
  const expectRecord =
    "00000007" +
    "aa".repeat(32) +
    "ee3c33cf7bac4f2c2dc4d3a0eff2300a12174d44084f340d6d68c98d63a63953" +
    "5fece9eed85c2218af2ba566bda24f4c63ec2fca140f6a35bc6230811f27a10d";
  if (key.toString("hex") !== expectKey) throw new Error("verifying key differs from the test vector");
  if (record.toString("hex") !== expectRecord) throw new Error("record differs from the test vector");
  const pointerKey = contractKeyOf(POINTER_CODE_HASH, pointerParams(key, "river.room-contract"));
  if (pointerKey.encode() !== "Hjus5Fnb6NWxKGN64MQwmbgk1Vd6YojykLtxnXipR6Lx") {
    throw new Error(`pointer key ${pointerKey.encode()} differs from the test vector`);
  }
  console.log("selftest ok: key, record and pointer key match the published test vectors");
}

async function connect(url) {
  return new Promise((resolve, reject) => {
    const api = new FreenetWsApi(
      new URL(url),
      {
        onContractPut: () => {},
        onContractGet: () => {},
        onContractUpdate: () => {},
        onContractUpdateNotification: () => {},
        onContractNotFound: () => {},
        onDelegateResponse: () => {},
        onErr: (e) => reject(new Error(`Freenet error: ${JSON.stringify(e)}`)),
        onOpen: () => resolve(api),
        onClose: () => reject(new Error(`connection to ${url} closed`)),
      },
      ""
    );
  });
}

async function publish(seed, params, record, wsUrl) {
  const key = contractKeyOf(POINTER_CODE_HASH, params);
  const api = await connect(wsUrl);
  try {
    const existing = await api.get(new GetRequest(key, false, false, false)).catch(() => null);
    if (existing?.state?.length) {
      const update = new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(Array.from(record)));
      await api.update(new UpdateRequest(key, update));
      console.log(`updated pointer ${key.encode()}`);
      return;
    }
    const response = await fetch(POINTER_WASM_URL);
    if (!response.ok) throw new Error(`downloading pointer-v1.wasm: HTTP ${response.status}`);
    const wasm = new Uint8Array(await response.arrayBuffer());
    if (Buffer.compare(Buffer.from(blake3(wasm)), POINTER_CODE_HASH) !== 0) {
      throw new Error("downloaded pointer-v1.wasm doesn't match the frozen code hash; refusing to publish");
    }
    const contract = new WasmContractV1(new ContractCodeT(Array.from(wasm), Array.from(POINTER_CODE_HASH)), Array.from(params), key);
    const container = new ContractContainer(ContractType.WasmContractV1, contract);
    await api.put(new PutRequest(container, Array.from(record), new RelatedContractsT(), false));
    console.log(`published pointer ${key.encode()}`);
  } finally {
    api.ws?.close();
  }
}

async function main() {
  const { command, opts } = args();
  const keyPath = opts.key ?? DEFAULT_KEY;
  switch (command) {
    case "keygen": {
      if (existsSync(keyPath)) throw new Error(`${keyPath} exists; refusing to overwrite a signing key`);
      mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
      const seed = randomBytes(32);
      writeFileSync(keyPath, seed.toString("hex") + "\n", { mode: 0o600 });
      chmodSync(keyPath, 0o600);
      console.log(`wrote ${keyPath}; keep it offline`);
      console.log(`author verifying key: ${verifyingKey(seed).toString("hex")}`);
      return;
    }
    case "selftest":
      return selftest();
    case "sign":
    case "publish": {
      selftest();
      const seed = loadSeed(keyPath);
      const params = pointerParams(verifyingKey(seed), opts["app-id"] ?? APP_ID);
      const codeHash = Buffer.from(blake3(readFileSync(opts.wasm ?? DEFAULT_WASM)));
      const record = signRecord(seed, params, Number(opts.version), codeHash);
      console.log(`code hash: ${codeHash.toString("hex")}`);
      console.log(`pointer key: ${contractKeyOf(POINTER_CODE_HASH, params).encode()}`);
      console.log(`record: ${record.toString("hex")}`);
      if (command === "publish") await publish(seed, params, record, opts.ws ?? DEFAULT_WS);
      return;
    }
    default:
      console.error("usage: node scripts/pointer.mjs keygen|selftest|sign|publish [--version N] [--key PATH] [--wasm PATH] [--ws URL]");
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exitCode = 1;
});
