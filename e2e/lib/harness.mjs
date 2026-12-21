// The e2e harness: Spore instances on virtual X displays of their own (Xvfb, never yours), each with its own home,
// data dirs and rtc-node; optionally a local Freenet testnet (`freenet local`) and a local rtc-node relay, so nothing
// needs the public networks. Pages are driven through WebKit's inspector, clicks that must count as user gestures
// through xdotool. Media: a private PulseAudio per instance with null sinks only (playback runs in real time, no
// sound card is ever opened; ALSA's null device behind it), WebKit's mock microphone (SPORE_E2E=1). Linux only. Everything a run makes stays in .e2e/runs/<run>/ (logs, console, screenshots).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { connectInspector } from "./inspector.mjs";
import { pageHelpers } from "./page.mjs";
import { freenetBinary, rtcNodeBinary } from "./tools.mjs";

export const ROOT = path.resolve(import.meta.dirname, "..", "..");
export const E2E_DIR = path.join(ROOT, ".e2e");
const APP_ID = "dev.scobru.spore";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HarnessError extends Error {}

/** The app binary: SPORE_E2E_APP, else the debug build with the frontend embedded (`npm run e2e:build`). */
export function appBinary() {
  const bin = process.env.SPORE_E2E_APP || path.join(ROOT, "src-tauri", "target", "debug", process.platform === "win32" ? "spore.exe" : "spore");
  if (!fs.existsSync(bin)) throw new HarnessError(`no app at ${bin}: build it with \`npm run e2e:build\` (a debug build, so WebKit's inspector is on)`);
  return bin;
}

export function onPath(name) {
  return (process.env.PATH ?? "").split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, name)));
}

/** A free TCP port on loopback. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Resolves once something accepts TCP connections on 127.0.0.1:`port`. */
export async function waitPort(port, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise((r) => {
      const s = net.connect(port, "127.0.0.1");
      s.once("connect", () => (s.destroy(), r(true)));
      s.once("error", () => r(false));
    });
    if (ok) return;
    await sleep(200);
  }
  throw new HarnessError(`${what} didn't listen on 127.0.0.1:${port} within ${ms} ms`);
}

// What the instances must not inherit: the caller's display, audio servers, session bus, XDG dirs and Spore settings.
const ENV_DROP = /^(DISPLAY|WAYLAND_DISPLAY|WAYLAND_SOCKET|DBUS_.*|PULSE_.*|PIPEWIRE_.*|JACK_.*|ALSA_.*|XDG_.*|SPORE_.*|WEBKIT_INSPECTOR.*|GIO_LAUNCHED_DESKTOP_FILE.*|DESKTOP_STARTUP_ID|XAUTHORITY|SESSION_MANAGER)$/;

/** Child environment: `base` without what `ENV_DROP` names, plus `add` (undefined values unset). */
export function childEnv(base, add) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!ENV_DROP.test(k)) env[k] = v;
  for (const [k, v] of Object.entries(add)) if (v === undefined) delete env[k];
  else env[k] = String(v);
  return env;
}

/** ALSA's whole config for a run: the null device only, so no card or audio server is ever opened. */
export const ALSA_NULL = `# Spore e2e: no sound card, no audio server.
pcm.!default { type null }
pcm.null { type null }
ctl.!default { type hw card 0 }
`;

/** A run id: UTC time, sortable. */
export const runId = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");

function startXvfb(logFile, screen) {
  return new Promise((resolve, reject) => {
    const log = fs.openSync(logFile, "a");
    const child = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", `${screen}x24`, "-nolisten", "tcp", "-noreset"], { stdio: ["ignore", log, log, "pipe"] });
    let out = "";
    const t = setTimeout(() => reject(new HarnessError(`Xvfb reported no display within 10 s (${logFile})`)), 10_000);
    child.stdio[3].on("data", (d) => {
      out += d;
      const m = /(\d+)\n/.exec(out);
      if (m) {
        clearTimeout(t);
        resolve({ child, display: Number(m[1]) });
      }
    });
    child.on("error", (e) => (clearTimeout(t), reject(new HarnessError(`Xvfb didn't start: ${e.message}`))));
    child.on("exit", (c, s) => (clearTimeout(t), reject(new HarnessError(`Xvfb exited (${s ?? c}) before reporting a display`))));
  });
}

function stopChild(child, ms = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      resolve();
    }, ms);
    child.once("exit", () => (clearTimeout(t), resolve()));
    try {
      process.kill(-child.pid, "SIGTERM"); // its process group: the app's rtc-node and WebKit processes too
    } catch {
      child.kill("SIGTERM");
    }
  });
}

/**
 * A private PulseAudio for one instance, with only null sinks: "E2E-Speakers" (the default output; null sinks run in
 * real time, unlike ALSA's null device, which would play a minute of music in a second) and "E2E-Microphone" (the
 * default input, fed from the sink e2e_mic_feed). Resolves to `{ child, server }` once it answers.
 */
async function startPulse(base, runtime) {
  const socket = path.join(runtime, "pulse", "native");
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  const env = childEnv(process.env, { HOME: path.join(base, "home"), XDG_RUNTIME_DIR: runtime, PULSE_STATE_PATH: path.join(base, "pulse-state"), DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(runtime, "no-bus")}` });
  const child = spawn(
    "pulseaudio",
    [
      "-n", "--daemonize=no", "--exit-idle-time=-1", "--use-pid-file=no", "--disallow-module-loading=no", `--log-target=file:${path.join(base, "pulse.log")}`,
      "-L", `module-native-protocol-unix auth-anonymous=1 socket=${socket}`,
      "-L", "module-null-sink sink_name=e2e_speakers sink_properties=device.description=E2E-Speakers",
      "-L", "module-null-sink sink_name=e2e_mic_feed sink_properties=device.description=E2E-Mic-Feed",
      "-L", "module-remap-source master=e2e_mic_feed.monitor source_name=e2e_mic source_properties=device.description=E2E-Microphone",
    ],
    { env, stdio: "ignore", detached: true }
  );
  const server = `unix:${socket}`;
  const pactl = (...a) => spawnSync("pactl", a, { env: { ...env, PULSE_SERVER: server }, encoding: "utf8" });
  for (let i = 0; i < 50; i++) {
    if (pactl("info").status === 0) {
      pactl("set-default-sink", "e2e_speakers");
      pactl("set-default-source", "e2e_mic");
      return { child, server };
    }
    await sleep(200);
  }
  await stopChild(child);
  throw new HarnessError(`PulseAudio didn't start (${path.join(base, "pulse.log")})`);
}

/**
 * Starts `freenet local` with all its state in `dir`; resolves once its API listens to `{ child, port, wsUrl, stop,
 * start }` (`stop` and `start` take the node down and bring it back on the same port).
 */
async function startFreenet(dir, log) {
  const bin = await freenetBinary(log);
  const port = await freePort();
  const node = { child: null, port, wsUrl: `ws://127.0.0.1:${port}/v1/contract/command` };
  node.stop = () => stopChild(node.child);
  node.start = async () => {
    node.child = await spawnFreenet(bin, dir, port, log);
  };
  await node.start();
  return node;
}

async function spawnFreenet(bin, dir, port, log) {
  for (const d of ["data", "config", "logs"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const out = fs.openSync(path.join(dir, "freenet.log"), "a");
  const child = spawn(
    bin,
    ["local", "--ws-api-address", "127.0.0.1", "--ws-api-port", String(port), "--data-dir", path.join(dir, "data"), "--config-dir", path.join(dir, "config"), "--log-dir", path.join(dir, "logs"), "--disable-auto-update"],
    { stdio: ["ignore", out, out], detached: true, env: childEnv(process.env, { HOME: dir }) }
  );
  await waitPort(port, 60_000, "the Freenet testnet node");
  log(`freenet testnet on 127.0.0.1:${port} (pid ${child.pid})`);
  return child;
}

/** A bootstrap address nothing answers (port 1 on loopback), with a well-formed PeerId. */
export const NOWHERE = "/ip4/127.0.0.1/udp/1/quic-v1/p2p/12D3KooWSmjaPQihdewZJfqxdDP2GMBmgSZrWw3SVwX2yKdy7USt";

/** Starts a local rtc-node relay (it relays and replicates for anyone); resolves to `{ child, addr, wsPort }`. */
async function startRelay(dir, log) {
  const bin = await rtcNodeBinary(log);
  const [port, wsPort] = [await freePort(), await freePort()];
  fs.mkdirSync(dir, { recursive: true });
  const out = fs.openSync(path.join(dir, "relay.log"), "a");
  const child = spawn(
    bin,
    [
      "--state-dir", dir, "--ws-listen", `127.0.0.1:${wsPort}`, "--is-relay", "true", "--port", String(port),
      "--listen", `/ip4/127.0.0.1/udp/${port}/quic-v1`, "--listen", `/ip4/127.0.0.1/tcp/${port}`, "--external-addr", `/ip4/127.0.0.1/udp/${port}/quic-v1`,
      // Without --bootstrap rtc-node starts from the public relays: one that can't be reached keeps the run's network
      // to itself.
      "--bootstrap", NOWHERE,
      "--mdns", "false", "--upnp", "false", "--auto-update", "false", "--auto-relay", "false", "--probe", "false", "--report", "false",
      "--crash-reports", "false", "--nodetrust", "false", "--mesh-peers", "0",
    ],
    { stdio: ["ignore", out, out], detached: true, env: childEnv(process.env, { HOME: dir }) }
  );
  await waitPort(wsPort, 60_000, "the local rtc-node relay");
  let peerId = null;
  for (let i = 0; i < 100 && !peerId; i++) {
    try {
      const admin = await (await fetch(`http://127.0.0.1:${wsPort}/admin`)).json();
      peerId = admin.status?.peer_id ?? null;
    } catch {}
    if (!peerId) await sleep(200);
  }
  if (!peerId) throw new HarnessError("the local relay didn't say its PeerId");
  const addr = `/ip4/127.0.0.1/udp/${port}/quic-v1/p2p/${peerId}`;
  log(`local rtc-node relay ${addr} (pid ${child.pid})`);
  return { child, addr, wsPort, peerId };
}

/**
 * Starts a run: instances `names` (default a and b), each on its own display, plus `freenet` (a testnet node both
 * use) and `relay` (a local rtc-node relay, the instances' only bootstrap). Returns the run: `{ dir, instances,
 * freenet, relay, log, stop }`; each instance: `{ name, page, ui, console, consoleHas, waitConsole, shot,
 * configure, reload, restart, dataDir, downloads, music }`.
 */
export async function startRun({ names = ["a", "b"], freenet = false, relay = false, screen = "1400x900", id = runId(), say = console.log } = {}) {
  if (process.platform !== "linux") throw new HarnessError("the e2e harness runs on Linux only (Xvfb, WebKitGTK)");
  for (const tool of ["Xvfb", "xdotool", "pulseaudio"]) if (!onPath(tool)) throw new HarnessError(`${tool} isn't on PATH: run inside \`nix develop .#e2e\``);
  const app = appBinary();
  const dir = path.join(E2E_DIR, "runs", id);
  fs.mkdirSync(path.join(dir, "shots"), { recursive: true });
  const harnessLog = fs.createWriteStream(path.join(dir, "harness.log"), { flags: "a" });
  const log = (m) => {
    const line = `[${new Date().toISOString().slice(11, 23)}] ${m}`;
    harnessLog.write(line + "\n");
    say(`  ${m}`);
  };
  const alsaConf = path.join(dir, "alsa.conf");
  fs.writeFileSync(alsaConf, ALSA_NULL);
  const shimDir = path.join(dir, "bin");
  fs.mkdirSync(shimDir, { recursive: true });
  // Links the app opens are logged, never handed to the caller's browser.
  fs.writeFileSync(path.join(shimDir, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${path.join(dir, "opened-urls.log")}'\nexit 0\n`, { mode: 0o755 });

  const run = { id, dir, instances: {}, freenet: null, relay: null, log, children: [] };
  const stoppers = [];
  run.stop = async () => {
    for (const s of stoppers.reverse()) await s().catch(() => {});
    harnessLog.end();
  };
  try {
    const rtcNode = await rtcNodeBinary(log);
    if (freenet) {
      run.freenet = await startFreenet(path.join(dir, "freenet"), log);
      stoppers.push(() => run.freenet.stop());
    }
    if (relay) {
      run.relay = await startRelay(path.join(dir, "relay"), log);
      stoppers.push(() => stopChild(run.relay.child));
    }
    for (const name of names) {
      const inst = await startInstance({ name, run, app, rtcNode, alsaConf, shimDir, screen, log });
      run.instances[name] = inst;
      stoppers.push(() => inst.stop());
    }
    return run;
  } catch (e) {
    await run.stop();
    throw e;
  }
}

async function startInstance({ name, run, app, rtcNode, alsaConf, shimDir, screen, log }) {
  const base = path.join(run.dir, name);
  const d = (...p) => path.join(base, ...p);
  for (const sub of ["home", "data", "config", "cache", "runtime", "downloads", "music"]) fs.mkdirSync(d(sub), { recursive: true, mode: 0o700 });
  // rtc-node reads <state-dir>/config.json: nothing that phones home, maps router ports or finds the LAN's real
  // nodes (mDNS) in a test.
  const nodeState = d("data", APP_ID, "libp2p");
  fs.mkdirSync(nodeState, { recursive: true });
  fs.writeFileSync(path.join(nodeState, "config.json"), JSON.stringify({ probe: false, report: false, "crash-reports": false, nodetrust: false, upnp: false, mdns: false }, null, 2));

  const xvfb = await startXvfb(d("xvfb.log"), screen);
  const pulse = await startPulse(base, d("runtime"));
  const inspectorPort = await freePort();
  const consoleLines = [];
  const consoleLog = fs.createWriteStream(d("console.log"), { flags: "a" });
  const env = childEnv(process.env, {
    DISPLAY: `:${xvfb.display}`,
    GDK_BACKEND: "x11",
    NO_AT_BRIDGE: "1",
    HOME: d("home"),
    XDG_DATA_HOME: d("data"),
    XDG_CONFIG_HOME: d("config"),
    XDG_CACHE_HOME: d("cache"),
    XDG_RUNTIME_DIR: d("runtime"),
    // No session bus: GTK can't hand a second instance to the first, and no portal or notification daemon answers.
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${d("runtime", "no-bus")}`,
    ALSA_CONFIG_PATH: alsaConf,
    PULSE_SERVER: pulse.server,
    PATH: `${shimDir}${path.delimiter}${process.env.PATH}`,
    BROWSER: path.join(shimDir, "xdg-open"),
    WEBKIT_INSPECTOR_HTTP_SERVER: `127.0.0.1:${inspectorPort}`,
    WEBKIT_DISABLE_DMABUF_RENDERER: "1",
    WEBKIT_DISABLE_COMPOSITING_MODE: "1",
    SPORE_E2E: "1",
    SPORE_RTC_NODE: rtcNode,
  });

  let child = null;
  let page = null;
  const launch = async () => {
    const out = fs.openSync(d("app.log"), "a");
    child = spawn(app, [], { cwd: d("home"), env, stdio: ["ignore", out, out], detached: true });
    log(`${name}: app pid ${child.pid} on display :${xvfb.display}, inspector 127.0.0.1:${inspectorPort}`);
    page = await connectInspector(inspectorPort, {
      timeoutMs: 60_000,
      onConsole: (m) => {
        const line = `[${new Date().toISOString().slice(11, 23)}] ${m.level}: ${m.text}`;
        consoleLines.push(line);
        consoleLog.write(line + "\n");
      },
    });
    inst.page = page;
    inst.ui = pageHelpers(page, realClick);
    await page.waitFor(`document.readyState === 'complete' && !!document.querySelector('#root')?.children.length`, { timeoutMs: 60_000, what: `${name}'s app to render` });
  };
  // The main window, by its title: the pid also owns tooltip and popup windows, which come and go (a click
  // relative to a tooltip lands somewhere else entirely).
  const x11 = { ...process.env, DISPLAY: `:${xvfb.display}` };
  const mainWindow = () => {
    const r = spawnSync("xdotool", ["search", "--pid", String(child.pid), "--name", "Sovereign P2P"], { env: x11, encoding: "utf8" });
    const id = r.stdout.trim().split(/\s+/).filter(Boolean)[0];
    if (!id) throw new HarnessError(`${name}: no Spore main window on :${xvfb.display}`);
    const geo = spawnSync("xdotool", ["getwindowgeometry", "--shell", id], { env: x11, encoding: "utf8" }).stdout;
    const num = (k) => Number(new RegExp(`^${k}=(-?\\d+)`, "m").exec(geo)?.[1] ?? 0);
    return { id, x: num("X"), y: num("Y") };
  };
  const realClick = async (x, y) => {
    const w = mainWindow();
    const r = spawnSync("xdotool", ["mousemove", String(w.x + x), String(w.y + y), "click", "1"], { env: x11, encoding: "utf8" });
    if (r.status !== 0) throw new HarnessError(`${name}: xdotool click failed: ${r.stderr}`);
    await sleep(150);
  };

  const inst = {
    name,
    display: xvfb.display,
    pulse: pulse.server,
    /** Plays a WAV file into the instance's mock microphone (PulseAudio source "E2E-Microphone"). */
    playIntoMic: (file) => spawn("paplay", ["--device", "e2e_mic_feed", file], { env: { ...process.env, PULSE_SERVER: pulse.server }, stdio: "ignore" }),
    dataDir: d("data", APP_ID),
    downloads: d("downloads"),
    music: d("music"),
    console: consoleLines,
    page: null,
    ui: null,
    consoleHas: (re) => consoleLines.some((l) => re.test(l)),
    waitConsole: async (re, ms = 30_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const hit = consoleLines.find((l) => re.test(l));
        if (hit) return hit;
        await sleep(200);
      }
      throw new HarnessError(`${name}: no console line matching ${re} within ${ms} ms`);
    },
    /** A screenshot of this instance's display, into the run's shots/. */
    shot: (label) => {
      const file = path.join(run.dir, "shots", `${name}-${String(label).replace(/[^\w.-]+/g, "_")}.png`);
      const r = spawnSync("import", ["-display", `:${xvfb.display}`, "-window", "root", file], { encoding: "utf8" });
      return r.status === 0 ? file : null;
    },
    /** Sets localStorage entries (strings, or values to JSON-encode) and reloads, so the app starts with them. */
    configure: async (entries) => {
      const want = Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
      const sets = Object.entries(want).map(([k, v]) => `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("");
      // The page before the reload can still write its own values (e.g. the default download folder it asked Rust
      // for): check after the reload, and set again until they hold.
      for (let attempt = 1; ; attempt++) {
        await page.eval(sets);
        await inst.reload();
        const have = await page.eval(`(${JSON.stringify(Object.keys(want))}).map((k) => localStorage.getItem(k))`);
        const lost = Object.keys(want).filter((k, i) => have[i] !== want[k]);
        if (!lost.length) return;
        if (attempt >= 3) throw new HarnessError(`${name}: settings didn't hold after ${attempt} reloads: ${lost.join(", ")}`);
        log(`${name}: ${lost.join(", ")} overwritten while reloading; setting again`);
      }
    },
    reload: async () => {
      await page.eval("location.reload()").catch(() => {});
      await sleep(500);
      await page.waitFor(`document.readyState === 'complete' && !!document.querySelector('#root')?.children.length`, { timeoutMs: 60_000, what: `${name}'s app to render again` });
    },
    /** Quits and starts the app again (same data). */
    restart: async () => {
      page?.close();
      await stopChild(child);
      await launch();
    },
    stop: async () => {
      page?.close();
      await stopChild(child);
      await stopChild(xvfb.child);
      await stopChild(pulse.child);
      consoleLog.end();
    },
  };
  await launch();
  return inst;
}
