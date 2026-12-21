// A #lobby listing dated in the future must not sit in "Live radios" until then. A pushes two stations in one
// update, one dated now and one a year ahead (as a forged client could); B lists the first and never the second.
import { setup, tab } from "../lib/spore.mjs";

export default {
  description: "#lobby Live radios hides a station listed with a future timestamp",
  freenet: true,
  timeoutMs: 180_000,
  async run(run) {
    const { a, b } = run.instances;
    await setup(run, a, { backend: "auto" });
    await setup(run, b, { backend: "auto" });
    await tab(a, "Chat");
    await a.ui.waitText("Connected to Freenet", { timeoutMs: 60_000 });
    // push() is private in TypeScript only: it sends a raw delta, bypassing publishStation's ts.
    await a.page.evalAsync(`(() => {
      const st = (peer_id, station_name, ts) => ({ peer_id, station_name, dj_name: "E2E", genre: "test", link: "spore:radio:e2e", ts });
      const now = Date.now();
      return window.__sporeE2E.lobby.push({ messages: {}, stations: {
        "e2e-now": st("e2e-now", "E2E Now Station", now),
        "e2e-future": st("e2e-future", "E2E Future Station", now + 365 * 86_400_000),
      } }).then(() => true);
    })()`);
    await tab(b, "Chat");
    await b.ui.waitText("E2E Now Station", { timeoutMs: 90_000 });
    b.shot("live-radios");
    // Both came in the same update, so the future one would be listed by now.
    if (await b.page.eval(`document.body.textContent.includes("E2E Future Station")`))
      throw new Error("B lists the future-dated station");
  },
};
