// A broadcasts its playlist over libp2p; B tunes in with the station's invite code and hears it: the tone of A's
// track on air, decoded from Opus, at the frequency it was written with. The broadcaster counts B as a listener.
import { joinByInvite, onAir, scanMusic, setup, startBroadcast, stationInvite, waitHears } from "../lib/spore.mjs";

export default {
  description: "radio over libp2p: B joins A's station by invite and hears A's track",
  relay: true,
  timeoutMs: 240_000,
  async run(run) {
    const { a, b } = run.instances;
    await setup(run, a);
    await setup(run, b);
    const tracks = await scanMusic(a);
    await startBroadcast(a);
    const invite = await stationInvite(a);
    run.log(`invite ${invite.slice(0, 40)}…`);
    await joinByInvite(b, invite);
    const playing = await onAir(a, tracks);
    const heard = await waitHears(b, playing.freq);
    run.log(`b hears ${heard.peakHz} Hz at rms ${heard.rms.toFixed(3)}`);
    await a.ui.waitText("👥 1", { timeoutMs: 30_000 });
    a.shot("on-air");
    b.shot("listening");
  },
};
