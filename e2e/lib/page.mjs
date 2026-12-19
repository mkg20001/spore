// Helpers that run inside Spore's page (installed on first use as `window.__e2e`), and the scenario-side wrappers
// that call them through the inspector. Text lookups match what a user sees: visible text, aria-label, title,
// placeholder.

const PAGE_HELPERS = String.raw`(() => {
  const visible = (e) => {
    if (!e || !e.isConnected) return false;
    const r = e.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    for (let n = e; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
    }
    return true;
  };
  const label = (e) => [e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('placeholder'), e.textContent].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const CLICKABLE = 'button, a, [role=tab], [role=button], label, summary, option, li';
  // The innermost visible element whose label contains text (case-insensitive), or matches selector "css:…".
  const find = (what, scope = CLICKABLE) => {
    if (what.startsWith('css:')) return [...document.querySelectorAll(what.slice(4))].find(visible) ?? null;
    // "exact:Listen": a button (not a tab) whose whole text is that.
    if (what.startsWith('exact:')) return [...document.querySelectorAll('button:not([role=tab]), [role=button]')].find((e) => visible(e) && e.textContent.trim() === what.slice(6)) ?? null;
    const want = what.toLowerCase();
    const hits = [...document.querySelectorAll(scope)].filter((e) => visible(e) && label(e).toLowerCase().includes(want));
    return hits.filter((e) => !hits.some((o) => o !== e && e.contains(o)))[0] ?? null;
  };
  const field = (what) => find(what, 'input, textarea, select');
  // React tracks input values itself: set through the native setter, then fire input/change.
  const fill = (what, value) => {
    const e = field(what);
    if (!e) throw new Error('no field ' + what);
    const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement : e instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(e, value);
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  };
  const click = (what) => {
    const e = find(what);
    if (!e) throw new Error('nothing to click: ' + what);
    e.scrollIntoView({ block: 'center' });
    e.click();
    return label(e).slice(0, 80);
  };
  const rect = (what) => {
    const e = find(what);
    if (!e) return null;
    e.scrollIntoView({ block: 'center' });
    const r = e.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    // Whether a click there lands on it (nothing over it, the layout settled).
    const at = document.elementFromPoint(cx, cy);
    const hit = !!at && (at === e || e.contains(at));
    return { x: cx * devicePixelRatio, y: cy * devicePixelRatio, label: label(e).slice(0, 80), hit, at: at ? label(at).slice(0, 40) : null };
  };
  const bodyText = () => document.body.innerText;
  // Level and dominant frequency of a MediaStream, measured in an AudioContext that already runs (WebKit only runs
  // contexts made in a user gesture): over ms milliseconds, every 50 ms.
  const probe = async (ctx, stream, ms = 1500) => {
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 8192;
    const source = ctx.createMediaStreamSource(stream);
    source.connect(analyser);
    const time = new Float32Array(analyser.fftSize);
    const freq = new Float32Array(analyser.frequencyBinCount);
    let rms = 0, samples = 0;
    const peaks = [];
    for (let t = 0; t < ms; t += 50) {
      await new Promise((r) => setTimeout(r, 50));
      analyser.getFloatTimeDomainData(time);
      let sum = 0;
      for (const v of time) sum += v * v;
      rms = Math.max(rms, Math.sqrt(sum / time.length));
      analyser.getFloatFrequencyData(freq);
      let best = 0;
      for (let i = 1; i < freq.length; i++) if (freq[i] > freq[best]) best = i;
      if (freq[best] > -70) peaks.push((best * ctx.sampleRate) / analyser.fftSize);
      samples++;
    }
    source.disconnect();
    peaks.sort((a, b) => a - b);
    return { rms, peakHz: peaks.length ? Math.round(peaks[Math.floor(peaks.length / 2)]) : null, state: ctx.state, samples };
  };
  return { visible, label, find, field, fill, click, rect, bodyText, probe };
})()`;

const call = (fn, ...args) => `(window.__e2e ??= ${PAGE_HELPERS}).${fn}(${args.map((a) => JSON.stringify(a)).join(", ")})`;

/** Scenario-side helpers for one instance's page. `realClick(x, y)`: an X click at window coordinates (trusted input). */
export function pageHelpers(page, realClick) {
  return {
    text: () => page.eval(call("bodyText")),
    has: async (text) => (await page.eval(call("bodyText"))).includes(text),
    waitText: (text, o = {}) => page.waitFor(`${call("bodyText")}.includes(${JSON.stringify(text)})`, { what: `text "${text}"`, ...o }),
    waitFind: (what, o = {}) => page.waitFor(`!!${call("find", what)}`, { what: `"${what}"`, ...o }),
    click: (what) => page.eval(call("click", what)),
    fill: (what, value) => page.eval(call("fill", what, value)),
    /** A real (trusted) click on the element: what WebKit needs to let audio start. */
    realClick: async (what) => {
      const r = await page.waitFor(`(() => { const r = ${call("rect", what)}; return r && r.hit ? r : null; })()`, { what: `"${what}" to be clickable (nothing over it)`, timeoutMs: 15_000 });
      await realClick(Math.round(r.x), Math.round(r.y));
      return r.label;
    },
    /** Level and dominant frequency of `streamExpr` (a MediaStream), in the running context `ctxExpr`. */
    probe: (ctxExpr, streamExpr, ms = 1500) => page.evalAsync(`(window.__e2e ??= ${PAGE_HELPERS}).probe(${ctxExpr}, ${streamExpr}, ${ms})`, { timeoutMs: ms + 10_000 }),
  };
}
