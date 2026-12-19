// DJ talkover with the mock microphone: A arms it and goes on mic; B (tuned in by the station's link) sees "DJ ON MIC", and A's music is ducked
// away (Music Bed at 0%) until A goes off mic, when B hears the music again.
import assert from "node:assert/strict";
import { hears, listenByLink, onAir, scanMusic, setup, startBroadcast, waitHears } from "../lib/spore.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (hz, want) => hz && Math.abs(hz - want) / want < 0.04;

export default {
  description: "DJ talkover: B sees DJ ON MIC and the music ducks while A talks",
  freenet: true,
  relay: true,
  timeoutMs: 240_000,
  async run(run) {
    const { a, b } = run.instances;
    await setup(run, a);
    await setup(run, b);
    // Music Bed at 0%: while A talks, none of the music goes out.
    await a.configure({ spore_talkover_duck: "0" });
    const tracks = await scanMusic(a);
    await startBroadcast(a);
    await listenByLink(b, a);
    const playing = await onAir(a, tracks);
    await waitHears(b, playing.freq);

    await a.ui.realClick("Arm Mic");
    await a.ui.waitText("ARMED", { timeoutMs: 20_000 });
    await a.ui.realClick("Mic On Air");
    await a.ui.waitText("ON MIC", { timeoutMs: 10_000 });
    await b.ui.waitText("DJ ON MIC", { timeoutMs: 30_000 });
    // B's jitter buffer and the relay hold up to a second or two of the music from before: poll in short windows.
    let talking;
    for (let end = Date.now() + 10_000; Date.now() < end; await sleep(500)) {
      talking = await hears(b, 500);
      if (!near(talking.peakHz, playing.freq) || talking.rms < 0.02) break;
    }
    run.log(`b while A talks: ${JSON.stringify(talking)}`);
    assert.ok(!near(talking.peakHz, playing.freq) || talking.rms < 0.02, `the music is ducked while A talks (${JSON.stringify(talking)})`);
    b.shot("dj-on-mic");

    await a.ui.realClick("Mic On Air");
    await b.page.waitFor("!document.body.innerText.includes('DJ ON MIC')", { timeoutMs: 30_000, what: "DJ ON MIC to go" });
    const after = await onAir(a, tracks);
    await waitHears(b, after.freq, { timeoutMs: 30_000 });
  },
};
