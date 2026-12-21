// Entries dated in the future: the contracts can't read a clock (Freenet deprecates it), so a peer could date a
// #lobby message or a "Live radios" listing years ahead and have it outrank every honest one. Readers drop entries
// past their own clock plus a few minutes of skew. A pushes a present and a future-dated message and station
// straight to the lobby contract; B shows the present ones and neither future one.
import assert from "node:assert/strict";
import { setup, tab } from "../lib/spore.mjs";

const YEAR = 365 * 24 * 3600_000;

function delta(now) {
  const msg = (id, text, ts) => ({ id, peer_id: "e2e-forger", nick: "forger", text, ts });
  const station = (peer_id, station_name, ts) => ({ peer_id, station_name, dj_name: "forger", genre: "", link: `spore:radio:${peer_id}`, ts });
  return {
    messages: {
      "e2e-now": msg("e2e-now", "message from now", now),
      "e2e-future": msg("e2e-future", "message from the future", now + YEAR),
    },
    stations: {
      "e2e-present": station("e2e-present", "E2E Present Station", now),
      "e2e-future": station("e2e-future", "E2E Future Station", now + YEAR),
    },
  };
}

export default {
  description: "#lobby drops messages and station listings dated past the reader's clock",
  freenet: true,
  timeoutMs: 180_000,
  async run(run) {
    const { a, b } = run.instances;
    await setup(run, a, { backend: "auto" });
    await setup(run, b, { backend: "auto" });
    for (const inst of [a, b]) {
      await tab(inst, "Chat");
      await inst.ui.waitText("Connected to Freenet", { timeoutMs: 60_000 });
    }
    await a.page.evalAsync(`window.__sporeE2E.lobby.push(${JSON.stringify(delta(Date.now()))})`, { timeoutMs: 60_000 });

    // The present entries arrive, so the future ones had their chance too.
    await b.ui.waitText("message from now", { timeoutMs: 60_000 });
    await b.ui.waitText("E2E Present Station", { timeoutMs: 60_000 });
    b.shot("lobby");
    const shows = (text) => b.page.eval(`document.body.textContent.includes(${JSON.stringify(text)})`);
    assert.equal(await shows("message from the future"), false, "B hides the future-dated message");
    assert.equal(await shows("E2E Future Station"), false, "B hides the future-dated station");
  },
};
