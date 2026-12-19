// B listens through the relay that carries A's broadcast; the relay dies; B keeps hearing A, now straight from A
// (the listener's tuner falls back to the broadcaster when the relayed stream ends).
import assert from "node:assert/strict";
import { joinByInvite, onAir, scanMusic, setup, startBroadcast, stationInvite, waitHears } from "../lib/spore.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const decode = (invite) => JSON.parse(Buffer.from(invite.replace(/^lp2p:/, ""), "base64").toString("utf8"));

export default {
  description: "radio through the relay, then the relay dies: the listener goes direct",
  relay: true,
  timeoutMs: 300_000,
  async run(run) {
    const { a, b } = run.instances;
    await setup(run, a);
    await setup(run, b);
    const tracks = await scanMusic(a);
    await startBroadcast(a);
    // The invite names the relayed stream once the relay took it.
    let invite;
    for (let i = 0; i < 30 && !decode((invite = await stationInvite(a))).stream2; i++) await sleep(2000);
    assert.ok(decode(invite).stream2, "the local relay carries the broadcast");
    await joinByInvite(b, invite);
    const playing = await onAir(a, tracks);
    await waitHears(b, playing.freq);
    assert.ok(await b.page.eval("!!window.__sporeE2E.libp2p.player?.sub"), "B listens through the relay");
    await b.waitConsole(/radio: connecting → relayed/);

    run.log("killing the relay");
    process.kill(-run.relay.child.pid, "SIGKILL");
    await b.waitConsole(/radio: relayed → connecting/, 120_000);
    await b.waitConsole(/radio: connecting → direct/, 60_000);
    const now = await onAir(a, tracks);
    await waitHears(b, now.freq, { timeoutMs: 60_000 });
    b.shot("direct-after-relay");
  },
};
