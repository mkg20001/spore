// A publishes its catalog on the Freenet testnet; B syncs, finds A's track by title and downloads it from A over
// libp2p. The file B saves is byte for byte A's, and A sends no faster than B writes.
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
    // B's disk is slow from here on: each chunk takes 40 ms longer to write. A must wait for B (rtc-node's receive
    // credit), so only a window of chunks (16) is ever in B's page at once. Without it the whole file arrives as
    // fast as the network has it and waits in memory, which took a 3 GB machine down on a 300 MB download.
    await b.page.eval(`(() => {
      // Tauri's invoke is a fetch to ipc://localhost/<command>.
      const fetch = window.fetch.bind(window);
      const writes = (window.__e2eWrites = { open: 0, most: 0, total: 0 });
      window.fetch = async (url, ...rest) => {
        if (!String(url).endsWith("/write_file_chunk")) return fetch(url, ...rest);
        writes.most = Math.max(writes.most, ++writes.open);
        writes.total++;
        try {
          await new Promise((r) => setTimeout(r, 40));
          return await fetch(url, ...rest);
        } finally {
          writes.open--;
        }
      };
    })()`);
    await b.page.eval(`${found}.querySelector("button[title='Download track']").click()`);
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

    const saved = fs.readdirSync(b.downloads, { recursive: true }).map(String).find((f) => path.basename(f) === path.basename(wanted.path));
    assert.ok(saved, `B saved ${path.basename(wanted.path)} under ${b.downloads}`);
    const bytes = fs.readFileSync(path.join(b.downloads, saved));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), wanted.sha256, "B's copy is A's file");
    const writes = await b.page.eval("window.__e2eWrites");
    assert.ok(writes.total > 100, `the download came in chunks B wrote slowly (${writes.total})`);
    assert.ok(writes.most <= 16, `A waited for B: at most a window of chunks was in B's page at once (${writes.most} of ${writes.total})`);
    assert.ok(!b.consoleHas(/libp2p connection to .* failed; trying WebRTC/), "the download went over libp2p, not the WebRTC fallback");
  },
};
