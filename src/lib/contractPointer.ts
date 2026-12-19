// Finds the current build of spore's P2P contract through its author-signed Freenet pointer
// (freenet-core#5194), so contract changes don't strand clients on an old, empty key.
//
// The pointer is a frozen contract at BLAKE3(pointer code hash ‖ author key ‖ app id) whose state is
// a 100-byte record (version, code hash, signature), published with scripts/pointer.mjs. Records
// are verified locally in Rust (src-tauri/src/contract_pointer.rs); the serving node is never
// trusted. An anti-rollback floor, seeded with the contract this build bundles, means a peer can't
// push us back to an older contract; when no pointer is published (or none verifies) we use the floor.
import { invoke } from "@tauri-apps/api/core";
import { ContractKey, FreenetWsApi, GetRequest } from "@freenetorg/freenet-stdlib";
import { blake3 } from "@noble/hashes/blake3.js";

/** Public half of the pointer signing key (scripts/pointer.mjs keygen); the private half is offline. */
const AUTHOR_KEY_HEX = "80d32708019c450971a4ee3c165a992cb6461df1fdf76a08b59adc91a72bae42";
const APP_ID = "spore.p2p-contract";
/** BLAKE3 of the frozen pointer-v1.wasm. */
const POINTER_CODE_HASH_HEX = "760a3ca41c6309112f1ddbff032fde9b6429c8fb0ad6f5a2bcb7184508ee300b";
/**
 * Pointer version of the contract bundled in src/wasm/p2p_contract.wasm. Bump it whenever that
 * contract changes, and publish the same version: `node scripts/pointer.mjs publish --version N`.
 */
export const BUNDLED_POINTER_VERSION = 1;
const FLOOR_KEY = "spore_p2p_contract_pointer_floor";
/** Re-resolve this often in long sessions, so an upgrade is picked up without a restart. */
const RESOLVE_EVERY_MS = 10 * 60_000;

const fromHex = (hex: string) => new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16)));
const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

interface Floor {
  version: number;
  codeHash: string; // hex
}

interface PointerRecord {
  version: number;
  codeHash: number[];
  withdrawn: boolean;
}

function pointerParams(): Uint8Array {
  const key = fromHex(AUTHOR_KEY_HEX);
  const appId = new TextEncoder().encode(APP_ID);
  const params = new Uint8Array(key.length + appId.length);
  params.set(key);
  params.set(appId, key.length);
  return params;
}

function pointerKey(params: Uint8Array): ContractKey {
  const codeHash = fromHex(POINTER_CODE_HASH_HEX);
  const combined = new Uint8Array(codeHash.length + params.length);
  combined.set(codeHash);
  combined.set(params, codeHash.length);
  return new ContractKey(blake3(combined), codeHash);
}

/** What we last trusted, never older than what this build ships with. */
function loadFloor(bundledHash: Uint8Array): Floor {
  const bundled = { version: BUNDLED_POINTER_VERSION, codeHash: toHex(bundledHash) };
  try {
    const stored = JSON.parse(localStorage.getItem(FLOOR_KEY) ?? "null") as Floor | null;
    if (stored && Number.isInteger(stored.version) && /^[0-9a-f]{64}$/.test(stored.codeHash) && stored.version > bundled.version) {
      return stored;
    }
  } catch {}
  return bundled;
}

/** Applies a verified record to the floor: only a strictly newer version moves it. */
export function advance(floor: Floor, record: PointerRecord): Floor {
  const codeHash = toHex(new Uint8Array(record.codeHash));
  if (record.version > floor.version) return { version: record.version, codeHash };
  if (record.version === floor.version && codeHash !== floor.codeHash) {
    console.warn(`[pointer] competing record at version ${record.version}; keeping the one we trust`);
  }
  return floor; // stale or same: a peer serving an old record can't roll us back
}

/** `ok: false` when the pointer couldn't be read or verified, so the next connection retries. */
/** How long a pointer read may take; a fresh node can leave a GET for an unknown contract unanswered. */
const POINTER_TIMEOUT_MS = 15_000;

async function resolve(api: FreenetWsApi, bundledHash: Uint8Array): Promise<{ codeHash: Uint8Array; ok: boolean }> {
  let floor = loadFloor(bundledHash);
  let ok = true;
  const params = pointerParams();
  try {
    // A node that has never seen the pointer may not answer at all: give up and use the floor.
    const res = await Promise.race([
      api.get(new GetRequest(pointerKey(params), false, false, false)),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("reading the contract pointer timed out")), POINTER_TIMEOUT_MS)),
    ]);
    const state = (res as { state?: Uint8Array | number[] })?.state;
    if (state && state.length > 0) {
      const record = await invoke<PointerRecord>("verify_contract_pointer", {
        params: Array.from(params),
        state: Array.from(state),
      });
      if (record.withdrawn && record.version >= floor.version) {
        throw new Error("spore's P2P contract was withdrawn by its author");
      }
      if (!record.withdrawn) floor = advance(floor, record);
      localStorage.setItem(FLOOR_KEY, JSON.stringify(floor));
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("withdrawn")) throw err;
    // Not published yet, unreachable, or a bad record: stay on what we already trust. Every new
    // connection retries, so only say so once per session.
    if (!warned) console.warn("[pointer] couldn't resolve the P2P contract pointer; using the last trusted contract:", err);
    warned = true;
    ok = false;
  }
  return { codeHash: fromHex(floor.codeHash), ok };
}

let current: { at: number; codeHash: Promise<Uint8Array> } | null = null;
let warned = false;

/** Starts (or refreshes) resolution over `api`; called when a Freenet connection opens. */
export function resolveP2pContract(api: FreenetWsApi, bundledHash: Uint8Array): void {
  if (current && Date.now() - current.at < RESOLVE_EVERY_MS) return;
  const entry: { at: number; codeHash: Promise<Uint8Array> } = { at: Date.now(), codeHash: Promise.resolve(bundledHash) };
  entry.codeHash = resolve(api, bundledHash).then(({ codeHash, ok }) => {
    if (!ok) entry.at = 0;
    return codeHash;
  });
  current = entry;
}

/** The current P2P contract code hash: the resolved one, or the bundled one before any resolution. */
export function currentP2pCodeHash(bundledHash: Uint8Array): Promise<Uint8Array> {
  return current?.codeHash ?? Promise.resolve(bundledHash);
}
