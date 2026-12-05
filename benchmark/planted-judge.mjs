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
// <out>/<tool>/verdicts.json, one row per bug with the judge's reason and
// its gate verdicts: the same judge over only the counted items, at minor
// and at major (lib/gate-recall.mjs), with no call where the list is the
// shown one or repeats.
// Planted truth is in the repository and is not held out; a run of any
// other suite is refused, and each saved case file must be the case.json
// that cases.lock.json froze. Failure cases are listed in
// test/planted-judge.test.mjs (P1 to P10) before this code.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { boardComments, boardReview, heldFindings, readAttempts } from "./lib/board-reviews.mjs";
import { benchRoot, caseHash, caseIdFromHash, readLock } from "./lib/cases.mjs";
import { boardFingerprint } from "./lib/comparison.mjs";
import { calibrationUnit, claimPending, diagnosticLabel, diagnosticOut, releasePending, spendOnJudge, waveRunId } from "./lib/diagnostic-judge.mjs";
import { boardConfigOf, boardToolName } from "./lib/martian-board.mjs";
import { countedByLevel, gateCalls, gateVerdicts } from "./lib/gate-recall.mjs";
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
 * The name a configuration and repeat go by here: the board's name, and for
 * a graph-off review, which the board does not score, one of its own.
 */
function plantedToolName(config, repeat) {
  const off = /^(.+)-graph-off$/.exec(config);
  return off && off[1] !== "control" ? { tool: `openqodex-${off[1]}-graph-off-r${repeat}`, boardConfig: null } : { tool: boardToolName(config, repeat), boardConfig: boardConfigOf(config) };
}

// A tool name is a folder under --out: one safe folder name, never a path.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The lock entry of a job's case, refused unless the job's case id and the
 * run's case hash are the ones the case lock froze. Checked for every job,
 * since two jobs of one case can carry different case ids.
 */
function lockedEntry(job, manifest, lock) {
  const entry = lock.cases[job.case];
  if (!entry) throw new Error(`${job.case}: the case lock holds no such case, so its truth is not the repository's`);
  if (job.caseId !== caseIdFromHash(job.case, entry.hash) || manifest.caseHashes?.[job.case] !== entry.hash) throw new Error(`${job.case}: the run's case id or hash differs from the case lock; a spec edit after a run is a new case`);
  return entry;
}

/**
 * The saved case file of a planted case, refused unless it is the case.json
 * that the case lock froze, under the run's case id and hash.
 */
function lockedSpec(folder, job, manifest, lock, root) {
  const entry = lockedEntry(job, manifest, lock);
  const cases = join(root, "cases");
  if (caseHash(job.case, cases) !== entry.hash) throw new Error(`${job.case}: the repository's case folder differs from its lock entry`);
  const file = join(folder, "cases", `${job.case}.json`);
  if (!existsSync(file)) throw new Error(`${file} is missing: the run saved no truth for ${job.case}`);
  if (!readFileSync(file).equals(readFileSync(join(cases, job.case, "case.json")))) throw new Error(`${file} differs from the case.json the case lock froze for ${job.case}`);
  return read(file);
}

/**
 * Every planned review of a planted run with its comments and its bugs, by
 * tool name, in case order. No model is called here.
 */
export function plantedReviews(folder, { root = benchRoot } = {}) {
  const manifest = read(join(folder, "manifest.json"));
  if ((manifest.suite ?? "planted") !== "planted") throw new Error(`the text judge reads planted runs only, and the run is of suite ${manifest.suite}: held-out cases are judged only on a release run with a signed comparison record`);
  if (manifest.mode === "scan") throw new Error("a scanner-only run shows no review to judge");
  const pop = reviewPopulation(manifest, readAttempts(folder));
  if (pop.problems.length > 0) throw new Error(`${folder} cannot be read:\n${pop.problems.join("\n")}`);
  const lock = readLock(join(root, "cases.lock.json"));
  const specs = new Map();
  const tools = new Map();
  for (const job of [...pop.jobs].sort((a, b) => (a.case < b.case ? -1 : a.case > b.case ? 1 : 0))) {
    lockedEntry(job, manifest, lock);
    if (!specs.has(job.case)) {
      const file = join(folder, "cases", `${job.case}.json`);
      const spec = lockedSpec(folder, job, manifest, lock, root);
      if (spec.id !== job.case || !Array.isArray(spec.bugs) || spec.bugs.some((b) => typeof b.id !== "string" || typeof b.truth !== "string" || b.truth.trim() === "")) throw new Error(`${file} is not the planted spec of ${job.case}`);
      specs.set(job.case, spec);
    }
    const { tool, boardConfig } = plantedToolName(job.config, job.repeat);
    if (!SAFE_NAME.test(tool)) throw new Error(`${job.config}: its tool name ${tool} is not one safe folder name, and verdicts are written under it`);
    const was = tools.get(tool);
    if (was && was.config !== job.config) throw new Error(`${was.config} and ${job.config} would both go by the tool name ${tool}; judge them in separate runs`);
    if (!was) tools.set(tool, { tool, config: job.config, boardConfig, repeat: job.repeat, reviews: [] });
    const review = boardReview({ ...job, tool });
    tools.get(tool).reviews.push({ ...review, spec: specs.get(job.case), text: boardComments(review), counted: countedByLevel(review) });
  }
  for (const t of tools.values()) t.held = t.reviews.flatMap(heldFindings).map(({ case: name, index, lacking }) => ({ case: name, index, lacking }));
  return { manifest, tools: [...tools.values()].sort((a, b) => (a.tool < b.tool ? -1 : 1)) };
}

/** The judge calls one review makes: one per bug for its shown text, and its gate calls. */
const reviewCalls = (r) => (r.text.length > 0 ? r.spec.bugs.length : 0) + r.spec.bugs.length * gateCalls(r.text, r.counted);

/** Judge each bug of each review with the board's judge; a review with no comment misses by script. Then its gate verdicts. */
async function judgeTool(t, relay) {
  const verdicts = [];
  for (const r of t.reviews) {
    for (const bug of r.spec.bugs) {
      const row = { caseId: r.caseId, case: r.case, bug: bug.id, severity: bug.severity ?? null };
      const judge = async (comments) => {
        let reason = "judge";
        const [v] = await judgeGreptile([{ id: `${r.caseId}#${bug.id}`, truthSets: { greptile: { items: [{ text: bug.truth }] } }, comments }], { truthSet: "greptile", complete: async (request) => {
          const answer = await relay.complete(GREPTILE_PROMPT, request);
          if (typeof answer.reasoning === "string") reason = answer.reasoning;
          return answer;
        } });
        return { label: v.label === "caught" ? "found" : "missed", reason };
      };
      const shown = r.text.length === 0 ? { label: "missed", reason: ["failed", "unstarted"].includes(r.status) ? r.status : "empty" } : await judge(r.text);
      const gate = await gateVerdicts({ shown: r.text, shownLabel: shown.label, counted: r.counted, judge: async (comments) => (await judge(comments)).label });
      verdicts.push({ ...row, ...shown, gate });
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
  const run = plantedReviews(folder, { root });
  for (const t of run.tools) if (t.held.length > 0) console.log(`Held, not sent: ${t.tool}: ${t.held.map((h) => `${h.case} index ${h.index}: lacks ${h.lacking.join(", ")}`).join("; ")}`);
  const calls = run.tools.filter((t) => t.held.length === 0).reduce((n, t) => n + t.reviews.reduce((m, r) => m + reviewCalls(r), 0), 0);
  // No call needs no calibration.
  const forecast = calls === 0 ? 0 : calls * calibrationUnit(pin, { root });
  console.log(`A planted text diagnostic, never published: ${calls} judge calls. Forecast: USD ${forecast.toFixed(6)}.`);
  if (opts.dryRun) return 0;
  const pending = claimPending(out);
  await spendOnJudge({ wave: opts.wave, maxUsd: opts.maxUsd, forecast, id: `${waveRunId(run.manifest)}:judge-planted`, path: "judge-planted", calls, root, model: pin.judgeModel }, async (relay) => {
    const perTool = {};
    for (const t of run.tools) {
      const bugs = t.reviews.reduce((n, r) => n + r.spec.bugs.length, 0);
      const counts = { config: t.config, boardConfig: t.boardConfig, cases: t.reviews.length, clean: t.reviews.filter((r) => r.spec.bugs.length === 0).length, of: bugs };
      if (t.held.length > 0) { perTool[t.tool] = { ...counts, held: t.held, found: null }; continue; }
      const verdicts = await judgeTool(t, relay);
      perTool[t.tool] = { ...counts, found: verdicts.filter((v) => v.label === "found").length, gateFound: Object.fromEntries(["minor", "major"].map((level) => [level, verdicts.filter((v) => v.gate[level] === "found").length])) };
      write(join(pending, t.tool, "verdicts.json"), verdicts);
    }
    write(join(pending, "diagnostic.json"), {
      version: 1, diagnostic: diagnosticLabel("planted text diagnostic", { suite: "planted", build: run.manifest.build ?? null }),
      board: { name: pin.name, judgeModel: pin.judgeModel }, judgeModel: relay?.model ?? null, promptHash: GREPTILE_PROMPT_HASH,
      runId: run.manifest.runId ?? null, relay: relay ? await relay.counts() : null, perTool,
    });
  }).catch((error) => { releasePending(pending); throw error; });
  renameSync(pending, out);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().then((code) => { process.exitCode = code; }, (error) => { console.error(error.message.replaceAll("\n", " ")); process.exitCode = 2; });
