// A publishes its catalog on the Freenet testnet; B syncs, finds A's tracks by title and downloads all of them at
// once from A over libp2p. Every file B saves is byte for byte A's, on the first attempt (no hash-mismatch retry:
// chunk writes must land before the download is finalized).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scanMusic, setup, tab } from "../lib/spore.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  description: "search on the Freenet directory and download from a peer over libp2p",
  freenet: true,
  relay: true,
  timeoutMs: 300_000,
  async run(run) {
    const { a, b } = run.instances;
    await setup(run, a);
    await setup(run, b);
    const tracks = await scanMusic(a);
    const wanted = tracks[1];
    await a.ui.click("Publish Catalog on Freenet");
    await a.ui.waitText("Catalog published on Freenet", { timeoutMs: 90_000 });

    await tab(b, "Search");
    // The directory and catalog reach B's view once it syncs; a just-published catalog may need another sync.
    const found = `[...document.querySelectorAll('tbody tr')].find((r) => r.textContent.includes(${JSON.stringify(wanted.title)}) && r.textContent.includes('@${a.username}'))`;
    const end = Date.now() + 90_000;
    for (;;) {
      await b.ui.click("css:button[title='Fetch peer catalogs from Freenet']");
      await b.page.waitFor("!document.querySelector(\"button[title='Fetch peer catalogs from Freenet']\")?.textContent.includes('Syncing')", { timeoutMs: 60_000, what: "the sync to finish" });
      await b.ui.fill("Search artist, track", wanted.title);
      if (await b.page.eval(`!!${found}`)) break;
      if (Date.now() > end) throw new Error(`B never found "${wanted.title}" from @${a.username}`);
      await sleep(3000);
    }
    b.shot("search");
    const started = Date.now();
    for (const t of tracks) {
      await b.ui.fill("Search artist, track", t.title);
      const r = `[...document.querySelectorAll('tbody tr')].find((r) => r.textContent.includes(${JSON.stringify(t.title)}) && r.textContent.includes('@${a.username}'))`;
      await b.page.waitFor(`!!${r}`, { timeoutMs: 10_000, what: `the search row for "${t.title}"` });
      await b.page.eval(`${r}.querySelector("button[title='Download track']").click()`);
    }
    await tab(b, "Transfers");
    for (const t of tracks) {
      // The transfer's own row says completed (other parts of the view use the word too).
      const row = `[...document.querySelectorAll('tr')].find((r) => r.textContent.includes(${JSON.stringify(t.title)}))`;
      await b.page.waitFor(`(() => { const r = ${row}; return !!r && [...r.querySelectorAll('span')].some((s) => s.textContent.trim() === 'completed'); })()`, {
        timeoutMs: 120_000,
        what: `the download of "${t.title}" to complete`,
      }).catch(async (e) => {
        throw new Error(`${e.message}; the transfer row says: ${await b.page.eval(`${row}?.innerText ?? 'no row'`)}`);
      });
    }
    const secs = (Date.now() - started) / 1000;
    const total = tracks.reduce((n, t) => n + t.size, 0);
    console.log(`  downloaded ${tracks.length} tracks, ${(total / 1e6).toFixed(1)} MB in ${secs.toFixed(1)}s (${(total / 1e6 / secs).toFixed(2)} MB/s)`);
    b.shot("transfers");

    const saved = fs.readdirSync(b.downloads, { recursive: true }).map(String);
    for (const t of tracks) {
      const f = saved.find((f) => path.basename(f) === path.basename(t.path));
      assert.ok(f, `B saved ${path.basename(t.path)} under ${b.downloads}`);
      const bytes = fs.readFileSync(path.join(b.downloads, f));
      assert.equal(createHash("sha256").update(bytes).digest("hex"), t.sha256, `B's copy of ${t.title} is A's file`);
    }
    assert.ok(!saved.some((f) => f.endsWith(".part")), "no .part file left behind");
    assert.ok(!b.consoleHas(/Download .* attempt failed/), "every download succeeded on its first attempt");
    assert.ok(!b.consoleHas(/libp2p connection to .* failed; trying WebRTC/), "the download went over libp2p, not the WebRTC fallback");
  },
};
