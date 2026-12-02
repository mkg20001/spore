// Interop check: the Rust WebRTC backend (src-tauri/src/rtc.rs) against a real browser peer,
// once with Rust offering and once with the browser offering. Needs Chrome/Chromium.
// Run inside the dev shell: nix develop -c npm run test:rtc-interop
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const chromeBin = process.env.CHROME ?? 'google-chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFile(path, timeoutMs) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(100)) {
    if (existsSync(path)) {
      const s = readFileSync(path, 'utf8');
      if (s) return s;
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function openPage() {
  const port = 9300 + Math.floor(Math.random() * 500);
  const chrome = spawn(chromeBin, [
    '--headless=new', `--remote-debugging-port=${port}`, '--no-first-run',
    `--user-data-dir=${mkdtempSync(join(tmpdir(), 'spore-interop-chrome-'))}`, 'about:blank',
  ], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {}
  }
  if (!target) throw new Error(`could not start ${chromeBin}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, (m) => (m.result?.exceptionDetails ? reject(new Error(m.result.exceptionDetails.exception?.description)) : resolve(m.result?.result?.value)));
    ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  return { evaluate, close: () => { ws.close(); chrome.kill(); } };
}

// Browser side: receives 32 chunks of 32 KB (chunk i filled with byte i), then "done"; replies with what it saw.
const BROWSER_PEER = `
  window.receive = (dc) => new Promise((resolve) => {
    dc.binaryType = 'arraybuffer';
    let total = 0, next = 0, inOrder = true;
    dc.onmessage = (e) => {
      if (typeof e.data === 'string') {
        dc.send('ok:' + total + ':' + (inOrder ? 'in-order' : 'out-of-order'));
        resolve(total);
        return;
      }
      const bytes = new Uint8Array(e.data);
      if (bytes.length !== 32768 || bytes[0] !== next || bytes[bytes.length - 1] !== next) inOrder = false;
      next++;
      total += bytes.length;
    };
  });
  window.gathered = (pc) => new Promise((r) => {
    if (pc.iceGatheringState === 'complete') return r();
    pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && r());
  });
`;

async function run(role) {
  const dir = mkdtempSync(join(tmpdir(), 'spore-interop-'));
  const cargo = spawn('cargo', ['test', '--lib', 'browser_interop', '--', '--ignored', '--nocapture'], {
    cwd: 'src-tauri', env: { ...process.env, SPORE_INTEROP_DIR: dir, SPORE_INTEROP_ROLE: role }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let cargoOut = '';
  cargo.stdout.on('data', (d) => (cargoOut += d));
  cargo.stderr.on('data', (d) => (cargoOut += d));
  const cargoExit = new Promise((r) => cargo.on('exit', r));

  const page = await openPage();
  try {
    await page.evaluate(BROWSER_PEER);
    if (role === 'offer') {
      // Rust offers; the browser answers and receives on the channel Rust created.
      const offer = await waitFile(join(dir, 'offer.json'), 15 * 60_000); // first run compiles the test
      const answer = await page.evaluate(`(async () => {
        const pc = window.pc = new RTCPeerConnection();
        window.received = new Promise((r) => (pc.ondatachannel = (e) => r(window.receive(e.channel))));
        await pc.setRemoteDescription(${offer});
        await pc.setLocalDescription(await pc.createAnswer());
        await window.gathered(pc);
        return JSON.stringify(pc.localDescription);
      })()`);
      writeFileSync(join(dir, 'answer.json'), answer);
    } else {
      // Browser offers with its own channel; Rust answers.
      const offer = await page.evaluate(`(async () => {
        const pc = window.pc = new RTCPeerConnection();
        window.received = window.receive(pc.createDataChannel('spore-p2p', { ordered: true }));
        await pc.setLocalDescription(await pc.createOffer());
        await window.gathered(pc);
        return JSON.stringify(pc.localDescription);
      })()`);
      writeFileSync(join(dir, 'offer.json'), offer);
      const answer = await waitFile(join(dir, 'answer.json'), 15 * 60_000);
      await page.evaluate(`window.pc.setRemoteDescription(${answer})`);
    }
    const total = await Promise.race([page.evaluate('window.received'), sleep(60_000).then(() => 'timeout')]);
    const code = await Promise.race([cargoExit, sleep(30_000).then(() => 'timeout')]);
    if (code !== 0) throw new Error(`Rust side failed (${code}):\n${cargoOut.slice(-3000)}`);
    console.log(`${role === 'offer' ? 'Rust offers, browser answers' : 'browser offers, Rust answers'}: ok (${total} bytes in order)`);
  } finally {
    page.close();
    cargo.kill();
  }
}

await run('offer');
await run('answer');
