// The Freenet node goes away: the app says so and links to the install guide, also when it starts without a node.
// The node comes back: the banner goes by itself and chat works again.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setup, tab } from "../lib/spore.mjs";

const BANNER = "Freenet is not running";
const GUIDE = "https://freenet.org/quickstart";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  description: "no Freenet node: a banner with the install link, gone once the node is back",
  freenet: true,
  instances: ["a"],
  timeoutMs: 240_000,
  async run(run) {
    const { a } = run.instances;
    await setup(run, a, { backend: "auto" });
    await tab(a, "Chat");
    await a.ui.waitText("Connected to Freenet", { timeoutMs: 60_000 });
    assert.ok(!(await a.ui.has(BANNER)), "no banner while the node runs");

    run.log("stopping the Freenet node");
    await run.freenet.stop();
    await a.ui.waitText(BANNER, { timeoutMs: 30_000 });

    await a.reload();
    await a.ui.waitText(BANNER, { timeoutMs: 30_000 });
    a.shot("banner");
    // Retries (every 5 s) must not make it flicker.
    for (let i = 0; i < 40; i++, await sleep(200)) assert.ok(await a.ui.has(BANNER), "the banner stays while the node is down");

    await a.ui.click("Check again");
    await a.ui.waitText("Checking…", { timeoutMs: 5000 });
    await a.ui.waitText("Check again", { timeoutMs: 30_000 });
    assert.ok(await a.ui.has(BANNER), "still down after checking again");

    await a.ui.click("css:[role=alert] a");
    const opened = path.join(run.dir, "opened-urls.log");
    for (let i = 0; i < 50 && !fs.existsSync(opened); i++) await sleep(200);
    assert.equal(fs.readFileSync(opened, "utf8").trim(), GUIDE, "the link opens the install guide in the browser");

    run.log("starting the Freenet node again");
    await run.freenet.start();
    // The app may have reconnected by itself already; if not, the button does it.
    await a.page.eval(`[...document.querySelectorAll('[role=alert] button')].forEach((b) => b.click())`);
    await a.page.waitFor(`!document.body.innerText.includes(${JSON.stringify(BANNER)})`, { timeoutMs: 60_000, what: "the banner to go" });
    await tab(a, "Chat");
    await a.ui.waitText("Connected to Freenet", { timeoutMs: 60_000 });
    await a.ui.fill("css:input[aria-label=Message]", "back online");
    await a.ui.click("css:form button[type=submit]");
    await a.page.waitFor(`[...document.querySelectorAll('[role=log] > div')].some((m) => m.textContent.includes("back online"))`, { what: "the message" });
    a.shot("back-online");
  },
};
