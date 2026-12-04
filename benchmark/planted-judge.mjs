#!/usr/bin/env node
// The planted text judge: does this review name this planted bug? Each bug
// of each reviewed planted case is sent, with the review's text, to the
// Greptile board's judge (the same function, prompt and model), one call per
// bug. Both arms read the same way: the plain Claude control's free-text
// answer whole, and OpenQodex's findings as the Greptile board formats them.
// score.mjs matches OpenQodex findings to bugs by line and cannot read the
// control's text; this judge scores both arms by one rule.
//
//   node benchmark/planted-judge.mjs <run> --out <folder outside the run> [--dry-run] [--max-usd <n> --wave <id>]
//
// Writes <out>/diagnostic.json (labelled a diagnostic, never published) and
// <out>/<tool>/verdicts.json, one row per bug with the judge's reason.
// Planted truth is in the repository and is not held out; a run of any
// other suite is refused. Failure cases are listed in
// test/planted-judge.test.mjs (P1 to P8) before this code.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { boardComments, boardReview, heldFindings, readAttempts } from "./lib/board-reviews.mjs";
import { benchRoot } from "./lib/cases.mjs";
import { boardFingerprint } from "./lib/comparison.mjs";
import { calibrationUnit, diagnosticLabel, diagnosticOut, spendOnJudge } from "./lib/diagnostic-judge.mjs";
import { boardConfigOf, boardToolName } from "./lib/martian-board.mjs";
import { reviewPopulation } from "./lib/score.mjs";
import { GREPTILE_PROMPT, GREPTILE_PROMPT_HASH, judgeGreptile } from "./outside/boards/greptile-judge.mjs";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, data) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`); };
const USAGE = "usage: planted-judge.mjs <run> --out <folder outside the run> [--dry-run] [--max-usd <n> --wave <id>]";

function options(argv) {
  const [folder, ...args] = argv;
  if (!folder || folder.startsWith("--")) throw new Error(USAGE);
  const opts = { folder, out: null, dryRun: false, maxUsd: null, wave: null };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--dry-run") opts.dryRun = true;
    else if (flag === "--out" && args[i + 1]) opts.out = args[++i];
    else if (flag === "--wave" && args[i + 1]) opts.wave = args[++i];
    else if (flag === "--max-usd" && args[i + 1]) {
      opts.maxUsd = Number(args[++i]);
      if (!Number.isFinite(opts.maxUsd) || opts.maxUsd < 0) throw new Error("--max-usd must be a nonnegative dollar amount");
    } else throw new Error(`unknown or incomplete option ${flag}\n${USAGE}`);
  }
  return opts;
}

/**
 * Every planned review of a planted run with its comments and its bugs, by
 * board tool name, in case order. No model is called here.
 */
export function plantedReviews(folder) {
  const manifest = read(join(folder, "manifest.json"));
  if ((manifest.suite ?? "planted") !== "planted") throw new Error(`the text judge reads planted runs only, and the run is of suite ${manifest.suite}: held-out cases are judged only on a release run with a signed comparison record`);
  if (manifest.mode === "scan") throw new Error("a scanner-only run shows no review to judge");
  const pop = reviewPopulation(manifest, readAttempts(folder));
  if (pop.problems.length > 0) throw new Error(`${folder} cannot be read:\n${pop.problems.join("\n")}`);
  const specs = new Map();
  const tools = new Map();
  for (const job of [...pop.jobs].sort((a, b) => (a.case < b.case ? -1 : a.case > b.case ? 1 : 0))) {
    if (!specs.has(job.case)) {
      const file = join(folder, "cases", `${job.case}.json`);
      if (!existsSync(file)) throw new Error(`${file} is missing: the run saved no truth for ${job.case}`);
      const spec = read(file);
      if (spec.id !== job.case || !Array.isArray(spec.bugs) || spec.bugs.some((b) => typeof b.id !== "string" || typeof b.truth !== "string" || b.truth.trim() === "")) throw new Error(`${file} is not the planted spec of ${job.case}`);
      specs.set(job.case, spec);
    }
    const tool = boardToolName(job.config, job.repeat);
    if (!tools.has(tool)) tools.set(tool, { tool, config: job.config, boardConfig: boardConfigOf(job.config), repeat: job.repeat, reviews: [] });
    const review = boardReview({ ...job, tool });
    tools.get(tool).reviews.push({ ...review, spec: specs.get(job.case), text: boardComments(review) });
  }
  for (const t of tools.values()) t.held = t.reviews.flatMap(heldFindings).map(({ case: name, index, lacking }) => ({ case: name, index, lacking }));
  return { manifest, tools: [...tools.values()].sort((a, b) => (a.tool < b.tool ? -1 : 1)) };
}

/** Judge each bug of each review with the board's judge; a review with no comment misses by script. */
async function judgeTool(t, relay) {
  const verdicts = [];
  for (const r of t.reviews) {
    for (const bug of r.spec.bugs) {
      const row = { caseId: r.caseId, case: r.case, bug: bug.id, severity: bug.severity ?? null };
      if (r.text.length === 0) { verdicts.push({ ...row, label: "missed", reason: ["failed", "unstarted"].includes(r.status) ? r.status : "empty" }); continue; }
      let reason = "judge";
      const [v] = await judgeGreptile([{ id: `${r.caseId}#${bug.id}`, truthSets: { greptile: { items: [{ text: bug.truth }] } }, comments: r.text }], { truthSet: "greptile", complete: async (request) => {
        const answer = await relay.complete(GREPTILE_PROMPT, request);
        if (typeof answer.reasoning === "string") reason = answer.reasoning;
        return answer;
      } });
      verdicts.push({ ...row, label: v.label === "caught" ? "found" : "missed", reason });
    }
  }
  return verdicts;
}

export async function main(argv = process.argv.slice(2), { root = benchRoot } = {}) {
  const opts = options(argv);
  const folder = resolve(opts.folder);
  const out = diagnosticOut(opts.out, folder);
  const pin = boardFingerprint("greptile", { root });
  if (GREPTILE_PROMPT_HASH !== pin.promptHash) throw new Error("Greptile prompts differ from the board pin");
  const run = plantedReviews(folder);
  for (const t of run.tools) if (t.held.length > 0) console.log(`Held, not sent: ${t.tool}: ${t.held.map((h) => `${h.case} index ${h.index}: lacks ${h.lacking.join(", ")}`).join("; ")}`);
  const calls = run.tools.filter((t) => t.held.length === 0).reduce((n, t) => n + t.reviews.filter((r) => r.text.length > 0).reduce((m, r) => m + r.spec.bugs.length, 0), 0);
  const forecast = calls * calibrationUnit(pin, { root });
  console.log(`A planted text diagnostic, never published: ${calls} judge calls. Forecast: USD ${forecast.toFixed(6)}.`);
  if (opts.dryRun) return 0;
  const pending = `${out}.pending`;
  if (existsSync(pending)) throw new Error(`${pending} exists already; move it aside first`);
  await spendOnJudge({ wave: opts.wave, maxUsd: opts.maxUsd, forecast, id: `${run.manifest.runId ?? folder}:judge-planted`, path: "judge-planted", calls, root }, async (relay) => {
    const perTool = {};
    for (const t of run.tools) {
      const bugs = t.reviews.reduce((n, r) => n + r.spec.bugs.length, 0);
      const counts = { config: t.config, boardConfig: t.boardConfig, cases: t.reviews.length, clean: t.reviews.filter((r) => r.spec.bugs.length === 0).length, of: bugs };
      if (t.held.length > 0) { perTool[t.tool] = { ...counts, held: t.held, found: null }; continue; }
      const verdicts = await judgeTool(t, relay);
      perTool[t.tool] = { ...counts, found: verdicts.filter((v) => v.label === "found").length };
      write(join(pending, t.tool, "verdicts.json"), verdicts);
    }
    write(join(pending, "diagnostic.json"), {
      version: 1, diagnostic: diagnosticLabel("planted text diagnostic", { suite: "planted", build: run.manifest.build ?? null }),
      board: { name: pin.name, judgeModel: pin.judgeModel }, judgeModel: relay?.model ?? null, promptHash: GREPTILE_PROMPT_HASH,
      runId: run.manifest.runId ?? null, relay: relay ? await relay.counts() : null, perTool,
    });
  });
  renameSync(pending, out);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().then((code) => { process.exitCode = code; }, (error) => { console.error(error.message.replaceAll("\n", " ")); process.exitCode = 2; });
