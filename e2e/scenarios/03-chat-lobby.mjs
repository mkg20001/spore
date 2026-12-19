// #lobby chat on the Freenet testnet: what A says, B reads under A's name, and the other way round.
import { setup, tab } from "../lib/spore.mjs";

async function say(inst, text) {
  await tab(inst, "Chat");
  await inst.ui.waitText("Connected to Freenet", { timeoutMs: 60_000 });
  await inst.ui.fill("css:input[aria-label=Message]", text);
  await inst.ui.click("css:form button[type=submit]");
}

const logHas = (nick, text) =>
  `[...document.querySelectorAll('[role=log] > div')].some((m) => m.textContent.includes(${JSON.stringify(nick)}) && m.textContent.includes(${JSON.stringify(text)}))`;

export default {
  description: "#lobby chat over the Freenet testnet, both ways",
  freenet: true,
  timeoutMs: 180_000,
  async run(run) {
    const { a, b } = run.instances;
    await setup(run, a, { backend: "auto" });
    await setup(run, b, { backend: "auto" });
    await say(a, "hello from a");
    await tab(b, "Chat");
    await b.page.waitFor(logHas(a.username, "hello from a"), { timeoutMs: 60_000, what: "B to read A's message" });
    await say(b, "hi a, b here");
    await a.page.waitFor(logHas(b.username, "hi a, b here"), { timeoutMs: 60_000, what: "A to read B's message" });
    a.shot("lobby");
  },
};
