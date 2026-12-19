// The e2e suite: every scenario in e2e/scenarios/ on a fresh run of its own (instances, testnet, relay as it asks).
//   node e2e/run.mjs [--only a,b] [--skip a,b] [--list] [--keep]       (npm run e2e, nix run .#e2e -- …)
// --keep leaves a failed scenario's run up for a look (Ctrl-C ends it). Output: .e2e/runs/<suite>/ (summary.md,
// summary.json, a folder per scenario with logs, console and screenshots); on CI the summary also goes to the job's
// summary. Exit code: 0 all passed, 1 a scenario failed, 2 bad arguments or the harness couldn't run.
import fs from "node:fs";
import path from "node:path";
import { E2E_DIR, HarnessError, runId, startRun } from "./lib/harness.mjs";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? "").split(",").filter(Boolean) : null;
};
const only = opt("--only");
const skip = opt("--skip") ?? [];
const keep = args.includes("--keep");

const dir = path.join(import.meta.dirname, "scenarios");
const scenarios = [];
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort()) {
  const mod = await import(path.join(dir, file));
  scenarios.push({ id: file.replace(/^\d+-/, "").replace(/\.mjs$/, ""), ...mod.default });
}
if (args.includes("--list")) {
  for (const s of scenarios) console.log(`${s.id.padEnd(28)} ${s.description}`);
  process.exit(0);
}
for (const name of [...(only ?? []), ...skip]) {
  if (!scenarios.some((s) => s.id === name)) {
    console.error(`no scenario ${name} (--list shows them)`);
    process.exit(2);
  }
}
const chosen = scenarios.filter((s) => (!only || only.includes(s.id)) && !skip.includes(s.id));

const suite = runId();
const results = [];
let interrupted = false;
let current = null;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    console.log(`\n${sig}: stopping…`);
    await current?.stop().catch(() => {});
    process.exit(130);
  });
}

console.log(`e2e suite ${suite}: ${chosen.map((s) => s.id).join(", ")}`);
for (const s of chosen) {
  const started = Date.now();
  console.log(`\n▶ ${s.id}: ${s.description}`);
  let run = null;
  let error = null;
  try {
    run = current = await startRun({ id: path.join(suite, s.id), freenet: !!s.freenet, relay: !!s.relay, names: s.instances ?? ["a", "b"] });
    await withTimeout(s.run(run), s.timeoutMs ?? 180_000, s.id);
  } catch (e) {
    error = e;
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (error) {
    console.log(`✗ ${s.id} (${seconds} s): ${error.message}`);
    for (const inst of Object.values(run?.instances ?? {})) {
      inst.shot("failure");
      console.log(`  ${inst.name} console, last lines:\n${inst.console.slice(-12).map((l) => `    ${l}`).join("\n")}`);
    }
    if (keep && run) {
      console.log(`  --keep: the run stays up (displays ${Object.values(run.instances).map((i) => `:${i.display}`).join(", ")}); Ctrl-C ends it`);
      await new Promise(() => {});
    }
  } else console.log(`✓ ${s.id} (${seconds} s)`);
  await run?.stop().catch(() => {});
  current = null;
  results.push({ id: s.id, description: s.description, ok: !error, seconds: Number(seconds), error: error ? String(error.stack ?? error) : null, dir: run?.dir ?? null });
  if (error instanceof HarnessError && /isn't on PATH|Linux only|no app at/.test(error.message)) break; // nothing else can run either
}

const passed = results.filter((r) => r.ok).length;
const out = path.join(E2E_DIR, "runs", suite);
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify(results, null, 2));
const md = [
  `## Spore e2e: ${passed}/${results.length} passed`,
  "",
  "| | scenario | time |",
  "|---|---|---|",
  ...results.map((r) => `| ${r.ok ? "✅" : "❌"} | **${r.id}**: ${r.description} | ${r.seconds} s |`),
  "",
  ...results.filter((r) => !r.ok).map((r) => `<details><summary>${r.id}</summary>\n\n\`\`\`\n${r.error}\n\`\`\`\n</details>\n`),
].join("\n");
fs.writeFileSync(path.join(out, "summary.md"), md);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
console.log(`\n${passed}/${results.length} passed; output in ${path.relative(process.cwd(), out)}`);
process.exit(passed === results.length && results.length === chosen.length ? 0 : results.some((r) => r.error?.includes("HarnessError")) && passed === 0 ? 2 : 1);

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms)))]).finally(() => clearTimeout(timer));
}
