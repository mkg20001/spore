// The way most listeners tune in: A goes live listed in #lobby; B finds the station in the chat's "Live radios",
// listens through its spore:radio: link (Freenet lookup, then libp2p audio), sees the station and what's playing, and
// follows A to the next track: both the tone and the title change.
import { jumpTo, onAir, scanMusic, setup, startBroadcast, tab, waitHears } from "../lib/spore.mjs";

export default {
  description: "radio via the #lobby listing and spore:radio: link, with now-playing and a track change",
  freenet: true,
  relay: true,
  timeoutMs: 300_000,
  async run(run) {
    const { a, b } = run.instances;
    await setup(run, a);
    await setup(run, b);
    const tracks = await scanMusic(a);
    await tab(a, "Radio FM", "Broadcast");
    // Listed in #lobby before going live.
    if (!(await a.page.eval(`[...document.querySelectorAll('label')].find((l) => l.textContent.includes('List in #lobby'))?.querySelector('input')?.checked`)))
      await a.ui.click("List in #lobby");
    await startBroadcast(a);
    await a.ui.waitText("Live on Freenet P2P", { timeoutMs: 90_000 });

    await tab(b, "Chat");
    await b.ui.waitText("E2E Station A", { timeoutMs: 90_000 });
    b.shot("live-radios");
    await b.page.eval(`(() => { const card = [...document.querySelectorAll('li, div')].filter((e) => e.textContent.includes('E2E Station A') && e.querySelector('button')).at(-1); [...card.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Listen').click(); })()`);
    await tab(b, "Radio FM", "Listen");
    await b.page.waitFor(`document.querySelector('#listen-link')?.value.startsWith('spore:radio:')`, { what: "the link from the lobby" });
    await b.ui.realClick("exact:Listen");

    const first = await onAir(a, tracks);
    await waitHears(b, first.freq, { timeoutMs: 90_000 });
    await b.ui.waitText("E2E Station A", { timeoutMs: 30_000 });
    await b.ui.waitText(first.title, { timeoutMs: 30_000 });
    b.shot("listening");

    // A jumps to another track: B hears the new tone and sees the new title.
    const next = tracks.find((t) => t !== first);
    await jumpTo(a, next);
    await waitHears(b, next.freq, { timeoutMs: 60_000 });
    await b.ui.waitText(next.title, { timeoutMs: 30_000 });
    b.shot("next-track");
  },
};
