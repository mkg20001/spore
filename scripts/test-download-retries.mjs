// Exercises FreenetP2pNode download retries with a stubbed peer channel and Tauri backend.
// Run: npm run test:retries
import assert from 'node:assert/strict';
import { createServer } from 'vite';

// Backoff delays → 0 so the test runs instantly.
const realSetTimeout = globalThis.setTimeout;

const invokes = [];
let invokeImpl = async () => undefined;
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.window = { __TAURI_INTERNALS__: { invoke: (cmd, args, opts) => { invokes.push(cmd); return invokeImpl(cmd, args, opts); } } };

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { FreenetP2pNode, MAX_DOWNLOAD_RETRIES } = await vite.ssrLoadModule('/src/lib/freenetP2p.ts');
// Only now (Vite itself relies on real timers while loading modules).
globalThis.setTimeout = (fn, _ms, ...a) => realSetTimeout(fn, 0, ...a);
const tick = () => new Promise((r) => realSetTimeout(r, 20));
// Wait for async retries to settle instead of guessing a fixed delay.
const until = async (cond) => {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => realSetTimeout(r, 10));
};
const track = { filename: 'a.flac', blake3_hash: 'abc', size_bytes: 1000 };

function setup({ connectFailures = 0 } = {}) {
  const node = new FreenetP2pNode();
  const sent = [];
  let connects = 0;
  node.getOrConnectChannel = async () => {
    if (connects++ < connectFailures) throw new Error('handshake timeout');
    return { send: (s) => sent.push(JSON.parse(s)) };
  };
  const events = { retries: [], errors: [], completed: [] };
  const callbacks = {
    onProgress: () => {},
    onComplete: (p) => events.completed.push(p),
    onRetry: (attempt, max, delay, err) => events.retries.push({ attempt, max, err }),
    onError: (e) => events.errors.push(e),
  };
  return { node, sent, events, callbacks };
}

// 1. Transient connect failures are retried, then the request goes out.
{
  const { node, sent, events, callbacks } = setup({ connectFailures: 2 });
  await node.startDownload('t1', 'peer', track, '/dl', callbacks);
  await until(() => sent.length === 1);
  assert.deepEqual(events.retries.map((r) => r.attempt), [1, 2]);
  assert.equal(events.errors.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].offset, 0);
}

// 2. Persistent failure: MAX retries, then one final error.
{
  const { node, events, callbacks } = setup({ connectFailures: 99 });
  await node.startDownload('t2', 'peer', track, '/dl', callbacks);
  await until(() => events.errors.length === 1);
  assert.equal(events.retries.length, MAX_DOWNLOAD_RETRIES);
  assert.equal(events.errors.length, 1);
  assert.match(events.errors[0], /after 3 retries/);
}

// 3. Peer drops mid-transfer: retry resumes from the received byte count.
{
  const { node, sent, events, callbacks } = setup();
  await node.startDownload('t3', 'peer', track, '/dl', callbacks);
  node.activeDownloads.get('t3').receivedBytes = 400;
  node.failDownload('t3', 'Peer connection closed');
  node.failDownload('t3', 'duplicate failure'); // e.g. chunk error + close: must not double-retry
  await until(() => sent.length === 2);
  await tick(); // give a (wrong) second retry the chance to show up
  assert.equal(events.retries.length, 1);
  assert.deepEqual(sent.map((m) => m.offset), [0, 400]);
}

// 4. Track gone from peer: no retry.
{
  const { node, events, callbacks } = setup();
  await node.startDownload('t4', 'peer', track, '/dl', callbacks);
  await node.handleControlMessage('peer', null, { type: 'file_error', transferId: 't4', error: 'Track not found on peer' });
  assert.equal(events.retries.length, 0);
  assert.deepEqual(events.errors, ['Track not found on peer']);
}

// 5. Hash mismatch on finalize: .part is removed and the retry starts from 0.
{
  const { node, sent, events, callbacks } = setup();
  await node.startDownload('t5', 'peer', track, '/dl', callbacks);
  node.activeDownloads.get('t5').receivedBytes = 1000;
  invokes.length = 0;
  invokeImpl = async (cmd) => { if (cmd === 'finalize_download') throw 'BLAKE3 mismatch'; };
  await node.handleControlMessage('peer', null, { type: 'file_done', transferId: 't5' });
  await until(() => sent.length === 2);
  invokeImpl = async () => undefined;
  assert.equal(events.retries.length, 1);
  assert.ok(invokes.includes('cancel_download_part'));
  assert.deepEqual(sent.map((m) => m.offset), [0, 0]);
}

// 6. Cancel while a retry is pending: nothing more is requested.
{
  const { node, sent, events, callbacks } = setup();
  await node.startDownload('t6', 'peer', track, '/dl', callbacks);
  globalThis.setTimeout = (fn, _ms, ...a) => realSetTimeout(fn, 50, ...a); // keep the retry pending
  node.failDownload('t6', 'Peer connection closed');
  node.cancelDownload('t6');
  await new Promise((r) => realSetTimeout(r, 100));
  globalThis.setTimeout = (fn, _ms, ...a) => realSetTimeout(fn, 0, ...a);
  assert.equal(sent.length, 1);
  assert.equal(events.errors.length, 0);
}

// 7. Manual retry after failure resumes from the given offset.
{
  const { node, sent, callbacks } = setup();
  await node.startDownload('t7', 'peer', track, '/dl', callbacks, 650);
  assert.equal(sent[0].offset, 650);
}

// 8. file_done arrives while chunk writes are still in flight: writes land in order, finalize only after the last.
{
  const { node, events, callbacks } = setup();
  await node.startDownload('t8', 'peer', track, '/dl', callbacks);
  const log = [];
  invokeImpl = async (cmd, args, opts) => {
    if (cmd === 'write_file_chunk') {
      const { offset } = JSON.parse(decodeURIComponent(opts.headers['Spore-Chunk']));
      assert.ok(args instanceof Uint8Array, 'chunk goes over IPC as raw bytes');
      await new Promise((r) => realSetTimeout(r, offset === 0 ? 30 : 5)); // first write is the slowest
      log.push(`write ${offset}:${args.byteLength}`);
    } else if (cmd === 'finalize_download') {
      log.push('finalize');
      return '/dl/a.flac';
    }
  };
  const frame = (offset, len) => {
    const buf = new ArrayBuffer(72 + len);
    new Uint8Array(buf).set(new TextEncoder().encode('t8'));
    new DataView(buf).setFloat64(64, offset, true);
    return buf;
  };
  node.handleBinaryChunk(frame(0, 600));
  node.handleBinaryChunk(frame(600, 400));
  await node.handleControlMessage('peer', null, { type: 'file_done', transferId: 't8' });
  invokeImpl = async () => undefined;
  assert.deepEqual(log, ['write 0:600', 'write 600:400', 'finalize']);
  assert.deepEqual(events.completed, ['/dl/a.flac']);
  assert.equal(events.retries.length, 0);
}

console.log('all retry checks passed');
await vite.close();
