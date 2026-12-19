// Both instances start on their own displays, render, and bring up their own libp2p node (rtc-node).
import assert from "node:assert/strict";
import { setup, tab } from "../lib/spore.mjs";

export default {
  description: "two instances start, render and bring up distinct libp2p nodes",
  relay: true,
  timeoutMs: 120_000,
  async run(run) {
    const { a, b } = run.instances;
    for (const inst of [a, b]) await setup(run, inst);
    const ids = [];
    for (const inst of [a, b]) {
      const info = await inst.page.evalAsync("window.__sporeE2E.libp2p.start()", { timeoutMs: 90_000 });
      assert.match(info.peerId, /^12D3Koo/, `${inst.name} has a PeerId`);
      ids.push(info.peerId);
      await tab(inst, "Settings");
      await inst.ui.waitText(info.peerId.slice(0, 12), { timeoutMs: 20_000 });
      inst.shot("settings");
    }
    assert.notEqual(ids[0], ids[1], "each instance has its own identity");
  },
};
