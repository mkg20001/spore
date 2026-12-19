// A small client for WebKitGTK's remote inspector, so e2e scenarios can drive Spore's DOM. The webview is
// inspectable when the app is a debug build (wry turns WebKit's developer extras on with `debug_assertions`) and runs
// with `WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:<port>`: WebKit then serves an index page of targets and a WebSocket per
// target. Every page command goes wrapped in `Target.sendMessageToTarget`; answers and events come back in
// `Target.dispatchMessageFromTarget`. Spore's DOM is the page's main frame. Adapted from radica's harness
// (ui/scripts/inspector.mjs). No npm dependency: Node's global fetch and WebSocket (Node ≥ 22).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class InspectorError extends Error {}

/** The inspector index's targets: `[{ name, url, socket }]`. */
export function parseInspectorIndex(html) {
  const out = [];
  for (const row of String(html).split(/<tr[\s>]/i).slice(1)) {
    const sock = /\/socket\/(\d+)\/(\d+)\/([A-Za-z]+)/.exec(row);
    if (!sock) continue;
    const name = /<div class=["']targetname["']>([\s\S]*?)<\/div>/i.exec(row);
    const url = /<div class=["']targeturl["']>([\s\S]*?)<\/div>/i.exec(row);
    const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
    out.push({ name: name ? decode(name[1]) : "", url: url ? decode(url[1]) : "", socket: sock[0] });
  }
  return out;
}

const wrap = (targetId, id, method, params = {}) => ({ id, method: "Target.sendMessageToTarget", params: { targetId, message: JSON.stringify({ id, method, params }) } });
const unwrap = (msg) => {
  if (msg?.method !== "Target.dispatchMessageFromTarget" || typeof msg.params?.message !== "string") return null;
  try {
    return JSON.parse(msg.params.message);
  } catch {
    return null;
  }
};

/**
 * Connects to the inspector on 127.0.0.1:`port` (waiting up to `timeoutMs` for the webview to list a page).
 * `onConsole(entry)`: every console message and uncaught exception (`{ level, text, url, line }`).
 * Returns `{ eval, evalAsync, waitFor, click, fill, text, close, isClosed }`.
 */
export async function connectInspector(port, { timeoutMs = 30_000, onConsole = () => {} } = {}) {
  const until = Date.now() + timeoutMs;
  let target = null;
  let lastErr = null;
  while (Date.now() < until && !target) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
      target = parseInspectorIndex(await res.text())[0] ?? null;
    } catch (e) {
      lastErr = e;
    }
    if (!target) await sleep(300);
  }
  if (!target)
    throw new InspectorError(
      `no inspectable page on 127.0.0.1:${port} within ${timeoutMs} ms (${lastErr?.cause?.code ?? lastErr?.message ?? "the index lists none"}); ` +
        "is the app a debug build started with WEBKIT_INSPECTOR_HTTP_SERVER?"
    );

  const ws = new WebSocket(`ws://127.0.0.1:${port}${target.socket}`);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new InspectorError("the inspector WebSocket did not open within 10 s")), 10_000);
    ws.addEventListener("open", () => (clearTimeout(t), resolve()), { once: true });
    ws.addEventListener("error", () => (clearTimeout(t), reject(new InspectorError("the inspector WebSocket failed to open"))), { once: true });
  });

  let nextId = 1;
  let closed = false;
  let pageId = null; // changes when WebKit swaps processes (e.g. on reload)
  let onPage;
  let pageReady;
  const resetPageReady = () => (pageReady = new Promise((r) => (onPage = r)));
  resetPageReady();
  const pending = new Map();

  const failAll = (why) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new InspectorError(why));
      pending.delete(id);
    }
  };
  const settle = (msg) => {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new InspectorError(`${p.method}: ${msg.error.message ?? JSON.stringify(msg.error)}`));
    else p.resolve(msg.result ?? {});
  };
  const raw = (method, params = {}, ms = timeoutMs) => {
    if (closed) return Promise.reject(new InspectorError("inspector closed"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => (pending.delete(id), reject(new InspectorError(`${method} got no answer within ${ms} ms`))), ms);
      pending.set(id, { resolve, reject, timer, method });
      ws.send(JSON.stringify(method.startsWith("Target.") ? { id, method, params } : wrap(pageId, id, method, params)));
    });
  };
  const send = async (method, params = {}, ms = timeoutMs) => {
    if (!pageId) {
      let timer;
      const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new InspectorError(`no page within ${ms} ms`)), ms)));
      try {
        await Promise.race([pageReady, late]);
      } finally {
        clearTimeout(timer);
      }
    }
    return raw(method, params, ms);
  };
  const attachPage = async (id) => {
    pageId = id;
    onPage();
    await Promise.all([raw("Runtime.enable"), raw("Console.enable")]).catch(() => {});
  };

  ws.addEventListener("message", (ev) => {
    let msg;
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
    } catch {
      return;
    }
    const inner = unwrap(msg);
    if (inner) {
      if (msg.params.targetId && pageId && msg.params.targetId !== pageId) return;
      if (inner.id !== undefined) return settle(inner);
      if (inner.method === "Console.messageAdded") {
        const m = inner.params.message;
        onConsole({ level: m.level, text: m.text, url: m.url, line: m.line });
      }
      return;
    }
    if (msg.id !== undefined) {
      if (msg.error || pending.get(msg.id)?.method?.startsWith("Target.")) settle(msg);
      return;
    }
    const info = msg.params?.targetInfo;
    if (msg.method === "Target.targetCreated" && info?.type === "page" && !info.isProvisional && !pageId) {
      if (info.isPaused) void raw("Target.resume", { targetId: info.targetId }).catch(() => {});
      void attachPage(info.targetId);
    } else if (msg.method === "Target.didCommitProvisionalTarget" && (msg.params.oldTargetId === pageId || !pageId)) {
      failAll("the page target changed (process swap): retry");
      void attachPage(msg.params.newTargetId);
    } else if (msg.method === "Target.targetDestroyed" && msg.params.targetId === pageId) {
      pageId = null;
      resetPageReady();
    }
  });
  ws.addEventListener("close", () => {
    closed = true;
    failAll("the inspector connection closed (the app quit?)");
  });

  const unwrapResult = (r) => {
    if (r.wasThrown) throw new InspectorError(`page threw: ${r.result?.description ?? JSON.stringify(r.result)}`);
    return r.result?.type === "undefined" ? undefined : r.result?.value;
  };
  // A swapped or reloading page loses commands in flight: retry those (not the page's own exceptions).
  const retrying = async (fn, ms) => {
    const end = Date.now() + ms;
    for (;;) {
      try {
        return await fn();
      } catch (e) {
        if (String(e?.message).startsWith("page threw") || Date.now() > end || closed) throw e;
        await sleep(250);
      }
    }
  };

  /** Evaluates `expression` in the page; its value, JSON-serialised by WebKit. */
  const evaluate = (expression, { timeoutMs: ms = timeoutMs } = {}) =>
    retrying(async () => unwrapResult(await send("Runtime.evaluate", { expression, returnByValue: true, doNotPauseOnExceptionsAndMuteConsole: true }, ms)), ms);

  /** Evaluates `expression`, which yields a promise, and returns what it resolves to. */
  const evalAsync = (expression, { timeoutMs: ms = timeoutMs } = {}) =>
    retrying(async () => {
      const r = await send("Runtime.evaluate", { expression: `Promise.resolve(${expression})`, doNotPauseOnExceptionsAndMuteConsole: true }, ms);
      if (r.wasThrown) return unwrapResult(r);
      return unwrapResult(await send("Runtime.awaitPromise", { promiseObjectId: r.result.objectId, returnByValue: true }, ms));
    }, ms);

  /** Polls `expression` until it's truthy; returns that value. */
  const waitFor = async (expression, { timeoutMs: ms = timeoutMs, intervalMs = 250, what = expression } = {}) => {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try {
        const v = await evaluate(expression, { timeoutMs: Math.max(1000, Math.min(5000, end - Date.now())) });
        if (v) return v;
        last = null;
      } catch (e) {
        last = e;
      }
      await sleep(intervalMs);
    }
    throw new InspectorError(`timed out after ${ms} ms waiting for ${what}${last ? ` (last error: ${last.message})` : ""}`);
  };

  return {
    eval: evaluate,
    evalAsync,
    waitFor,
    close: () => {
      if (closed) return;
      closed = true;
      failAll("inspector closed");
      try {
        ws.close();
      } catch {}
    },
    isClosed: () => closed,
  };
}
