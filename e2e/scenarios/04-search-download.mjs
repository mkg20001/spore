// A publishes its catalog on the Freenet testnet; B syncs, finds A's track by title and downloads it from A over
// libp2p. The file B saves is byte for byte A's.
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
    await b.page.eval(`${found}.querySelector("button[title='Download track']").click()`);
    await tab(b, "Transfers");
    // The transfer's own row says completed (other parts of the view use the word too).
    const row = `[...document.querySelectorAll('tr')].find((r) => r.textContent.includes(${JSON.stringify(wanted.title)}))`;
    await b.page.waitFor(`(() => { const r = ${row}; return !!r && [...r.querySelectorAll('span')].some((s) => s.textContent.trim() === 'completed'); })()`, {
      timeoutMs: 120_000,
      what: "the download to complete",
    }).catch(async (e) => {
      throw new Error(`${e.message}; the transfer row says: ${await b.page.eval(`${row}?.innerText ?? 'no row'`)}`);
    });
    b.shot("transfers");

    const saved = fs.readdirSync(b.downloads, { recursive: true }).map(String).find((f) => path.basename(f) === path.basename(wanted.path));
    assert.ok(saved, `B saved ${path.basename(wanted.path)} under ${b.downloads}`);
    const bytes = fs.readFileSync(path.join(b.downloads, saved));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), wanted.sha256, "B's copy is A's file");
    assert.ok(!b.consoleHas(/libp2p connection to .* failed; trying WebRTC/), "the download went over libp2p, not the WebRTC fallback");
  },
};
