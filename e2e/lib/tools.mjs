// The binaries a run needs besides the app, fetched once into .e2e/cache and checked against their sha256:
// rtc-node (libp2p-rtc's nightly, as the app itself fetches it) and freenet (the version pinned in
// e2e/freenet-tools.json). SPORE_E2E_RTC_NODE / SPORE_E2E_FREENET use local binaries instead.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const CACHE = path.join(ROOT, ".e2e", "cache");
const RTC_NODE_RELEASE = "https://api.github.com/repos/free-network/libp2p-rtc/releases/tags/nightly";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function platformKey() {
  const arch = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  const os = { linux: "linux", darwin: "darwin" }[process.platform];
  if (!arch || !os) throw new Error(`no e2e tool builds for ${process.platform}/${process.arch}`);
  return `${arch}-${os}`;
}

async function download(url, headers = {}) {
  const res = await fetch(url, { headers: { "user-agent": "spore-e2e", ...headers }, redirect: "follow", signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// GITHUB_TOKEN (CI) avoids the anonymous API rate limit; sent to api.github.com only.
const githubHeaders = () => (process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {});

let rtcNode = null;
/** rtc-node: SPORE_E2E_RTC_NODE, else the nightly for this platform (cached by its digest). */
export function rtcNodeBinary(log = () => {}) {
  return (rtcNode ??= (async () => {
    if (process.env.SPORE_E2E_RTC_NODE) return path.resolve(process.env.SPORE_E2E_RTC_NODE);
    const name = { "x86_64-linux": "rtc-node-linux-x86_64", "aarch64-linux": "rtc-node-linux-aarch64" }[platformKey()];
    if (!name) throw new Error(`no rtc-node build for ${platformKey()}`);
    let asset;
    try {
      const release = await (await fetch(RTC_NODE_RELEASE, { headers: { "user-agent": "spore-e2e", ...githubHeaders() }, signal: AbortSignal.timeout(30_000) })).json();
      asset = release.assets?.find((a) => a.name === name);
    } catch (e) {
      log(`couldn't check the rtc-node nightly (${e.message})`);
    }
    const digest = asset?.digest?.replace(/^sha256:/, "");
    const dir = path.join(CACHE, "rtc-node");
    fs.mkdirSync(dir, { recursive: true });
    if (!digest) {
      // Offline, or rate limited: the newest one we have.
      const have = fs.readdirSync(dir).filter((f) => f.startsWith(name)).map((f) => path.join(dir, f));
      if (!have.length) throw new Error("no rtc-node: the nightly release couldn't be read and none is cached (set GITHUB_TOKEN or SPORE_E2E_RTC_NODE)");
      return have.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    }
    const bin = path.join(dir, `${name}-${digest.slice(0, 16)}`);
    if (!fs.existsSync(bin)) {
      log(`downloading rtc-node nightly (${digest.slice(0, 12)}…)`);
      const bytes = await download(asset.browser_download_url);
      if (sha256(bytes) !== digest) throw new Error(`the rtc-node download doesn't match the release's sha256 ${digest}`);
      fs.writeFileSync(bin + ".part", bytes, { mode: 0o755 });
      fs.renameSync(bin + ".part", bin);
    }
    return bin;
  })());
}

let freenet = null;
/** freenet: SPORE_E2E_FREENET, else the pinned release for this platform. */
export function freenetBinary(log = () => {}) {
  return (freenet ??= (async () => {
    if (process.env.SPORE_E2E_FREENET) return path.resolve(process.env.SPORE_E2E_FREENET);
    const pin = JSON.parse(fs.readFileSync(path.join(ROOT, "e2e", "freenet-tools.json"), "utf8"));
    const asset = pin.assets[platformKey()]?.freenet;
    if (!asset) throw new Error(`no pinned freenet for ${platformKey()}`);
    const dir = path.join(CACHE, `freenet-${pin.version}`);
    const bin = path.join(dir, "freenet");
    if (fs.existsSync(bin)) return bin;
    log(`downloading freenet ${pin.version}`);
    const bytes = await download(pin.base + asset.file);
    if (sha256(bytes) !== asset.sha256) throw new Error(`the freenet download doesn't match the pinned sha256 ${asset.sha256}`);
    fs.mkdirSync(dir, { recursive: true });
    const archive = path.join(dir, asset.file);
    fs.writeFileSync(archive, bytes);
    // tar: Node has no tar reader, and every Linux and macOS has one.
    const r = spawnSync("tar", ["-xzf", archive, "-C", dir], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`unpacking freenet failed: ${r.stderr}`);
    fs.rmSync(archive);
    const rel = fs.readdirSync(dir, { recursive: true }).find((f) => path.basename(String(f)) === "freenet" && fs.statSync(path.join(dir, String(f))).isFile());
    if (!rel) throw new Error("the freenet archive has no freenet binary");
    const found = path.join(dir, String(rel));
    if (found !== bin) fs.renameSync(found, bin);
    fs.chmodSync(bin, 0o755);
    return bin;
  })());
}
