#!/usr/bin/env node
// Judge a saved run, with the frozen suite as its denominator. Empty
// reviews miss by script. Only a scripted model provider stands in for the
// judge in test/greptile-run.test.mjs, whose failure list precedes this code.
// A priced run names its wave (--wave): --max-usd is reserved in the wave
// journal (lib/wave.mjs) after the forecast passes it, each judge call is
// refused when what it could cost passes what is left, and the run is
// settled with the relay's reported usage at the pinned prices.
// --tune-diagnostic judges a saved tune run of any build with the same judge,
// prompt and scoring, and no comparison record: a tune-side diagnostic,
// written only to --out, never published (failures T1 to T5 in the test).
// It also gives each case its gate verdicts: the same judge over only the
// counted items, at minor and at major (lib/gate-recall.mjs).
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { boardFolder } from "../../lib/board-files.mjs";
import { greptileInput, readBoardReviews } from "../../lib/board-reviews.mjs";
import { benchRoot } from "../../lib/cases.mjs";
import { countedByLevel, gateCalls, gateVerdicts } from "../../lib/gate-recall.mjs";
import { boardFingerprint, validateComparison, validateRunManifest } from "../../lib/comparison.mjs";
import { calibrationUnit, claimPending, diagnosticLabel, diagnosticOut, releasePending, spendOnJudge, waveRunId } from "../../lib/diagnostic-judge.mjs";
import { repeatRange } from "../../lib/noise.mjs";
import { value } from "../../lib/score.mjs";
import { PURPOSES, SUITES, exposureSplitProblems, needsPurpose, readSuite } from "../../lib/suites.mjs";
import { checkRoom, committedAtHead, openWave } from "../../lib/wave.mjs";
import { GREPTILE_PROMPT, GREPTILE_PROMPT_HASH, judgeGreptile } from "./greptile-judge.mjs";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, data) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`); };

function options(argv) {
  const [folder, ...args] = argv;
  const opts = { folder, release: null, dryRun: false, force: false, maxUsd: null, wave: null, tune: false, out: null };
  if (!folder || folder.startsWith("--")) throw new Error("usage: greptile-run.mjs <run> --release <name> [--dry-run (refuses a folder holding eval.json)] [--max-usd <n> --wave <id>] [--force (priced runs only; after judging succeeds, moves old outside/greptile/ to outside/greptile.superseded-<UTC timestamp>/; nothing is deleted)]\n       greptile-run.mjs <tune run> --tune-diagnostic --out <folder outside the run> [--dry-run] [--max-usd <n> --wave <id>]");
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--dry-run") opts.dryRun = true;
    else if (flag === "--force") opts.force = true;
    else if (flag === "--tune-diagnostic") opts.tune = true;
    else if (flag === "--out" && args[i + 1]) opts.out = args[++i];
    else if (flag === "--release" && args[i + 1]) {
      opts.release = args[++i];
      if (!/^[a-z0-9][a-z0-9.-]*$/.test(opts.release)) throw new Error("--release must name a comparison record");
    } else if (flag === "--wave" && args[i + 1]) opts.wave = args[++i];
    else if (flag === "--max-usd" && args[i + 1]) {
      opts.maxUsd = Number(args[++i]);
      if (!Number.isFinite(opts.maxUsd) || opts.maxUsd < 0) throw new Error("--max-usd must be a nonnegative dollar amount");
    } else throw new Error(`unknown or incomplete option ${flag}`);
  }
  if (opts.tune) {
    if (opts.release !== null) throw new Error("a tune diagnostic names no comparison record: drop --release, or drop --tune-diagnostic for a board run");
    if (opts.force) throw new Error("a tune diagnostic never writes over one: drop --force");
    if (opts.out === null) throw new Error("--out <folder> is required: a tune diagnostic is written only outside the run");
    return opts;
  }
  if (opts.out !== null) throw new Error("--out is for --tune-diagnostic only; a board run writes outside/greptile in the run");
  if (opts.release === null) throw new Error("--release <name> is required");
  if (opts.force && opts.dryRun) throw new Error("--force is accepted only on a priced run");
  if (!opts.dryRun && opts.wave === null) throw new Error("--wave <id> is required for a priced run: its forecast is reserved in the wave's journal before any judge call (node benchmark/lib/wave.mjs --wave-new <id> starts one)");
  return opts;
}

/** Convert and, unless dry, judge a run through the uncached relay. */
export async function main(argv = process.argv.slice(2), { root = benchRoot } = {}) {
  const opts = options(argv);
  if (opts.tune) return tuneDiagnostic(opts, { root });
  const record = read(join(root, "index/comparisons", `${opts.release}.json`));
  if (record.release !== opts.release) throw new Error("comparison record names another release");
  // Record validation covers the calibration bytes.
  if (!validateComparison(record, { root, build: record.build }).accepted) throw new Error("the comparison record is not accepted");
  return judgeRun(opts, record, { root });
}

/** The gate's counted comments of each case of each tool, by "<tool> <case id>". */
const countedOf = (run) => new Map(run.reviews.map((r) => [`${r.tool} ${r.caseId}`, countedByLevel(r)]));

/** The gate calls a tune diagnostic makes beyond the board's own: none for a held tool. */
const gateCallCount = (run, input, held) => {
  const counted = countedOf(run);
  return input.cases.filter((c) => !held.has(c.tool)).reduce((n, c) => n + gateCalls(c.comments, counted.get(`${c.tool} ${c.id}`)), 0);
};

/**
 * The board's scoring of every tool of a converted run: each case with a
 * comment goes to the board's judge, a case with none is missed by script,
 * and a held tool is not sent. Writes <into>/<tool>/verdicts.json. With
 * `gate` (the tune diagnostic only), each verdict also carries its gate
 * verdicts, and `gate` gets each tool's gate catches by level, apart from
 * the board's summary.
 */
async function judgeTools(run, input, { truthSet, relay, into, gate = null }) {
  const counted = gate ? countedOf(run) : null;
  const perTool = {};
  for (const t of run.tools) {
    // Keep suite order in the file, including misses which use no model.
    const mine = input.cases.filter((c) => c.tool === t.tool);
    const of = run.suite.cases.length;
    const notRun = mine.filter((c) => c.status === "not-run").length;
    if (t.held) {
      perTool[t.tool] = { config: t.config, boardConfig: t.boardConfig, held: input.tools.find((row) => row.tool === t.tool).held, caught: null, missed: null, of, planned: of - notRun, notRun, rate: null };
      continue;
    }
    const reasons = [];
    const judged = await judgeGreptile(mine.filter((c) => c.comments.length > 0), { truthSet, complete: async (request) => {
      const answer = await relay.complete(GREPTILE_PROMPT, request);
      reasons.push(typeof answer.reasoning === "string" ? answer.reasoning : "judge");
      return answer;
    } });
    const labels = new Map(judged.map((v, i) => [v.id, { ...v, reason: reasons[i] }]));
    const verdicts = mine.map((c) => labels.get(c.id) ?? { id: c.id, label: "missed", reason: ["not-run", "failed", "unstarted"].includes(c.status) ? c.status : "empty" });
    if (counted) for (const [i, c] of mine.entries()) {
      verdicts[i].gate = await gateVerdicts({ shown: c.comments, shownLabel: verdicts[i].label, counted: counted.get(`${t.tool} ${c.id}`), judge: async (comments) => (await judgeGreptile([{ ...c, comments }], { truthSet, complete: (request) => relay.complete(GREPTILE_PROMPT, request) }))[0].label });
    }
    const caught = verdicts.filter((v) => v.label === "caught").length;
    if (gate) gate[t.tool] = { of, ...Object.fromEntries(["minor", "major"].map((level) => [level, verdicts.filter((v) => v.gate[level] === "caught").length])) };
    perTool[t.tool] = { config: t.config, boardConfig: t.boardConfig, caught, missed: of - caught, of, planned: of - notRun, notRun, rate: value({ hit: caught, of }) };
    write(join(into, t.tool, "verdicts.json"), verdicts);
  }
  return perTool;
}

/**
 * A tune-side diagnostic: a saved tune run of any build, judged on the tune
 * cases with the board's judge, prompt, truth profile and scoring, and no
 * comparison record. Every other run is refused before any truth is read:
 * score and test cases are judged only on a release run with a signed
 * record. The result goes to --out, outside the run, labelled never
 * publishable, so the board and the comparison never read it.
 */
export async function tuneDiagnostic(opts, { root = benchRoot } = {}) {
  const pin = boardFingerprint("greptile", { root });
  const truthSet = pin.profile;
  if (GREPTILE_PROMPT_HASH !== pin.promptHash) throw new Error("Greptile prompts differ from the board pin");
  const folder = resolve(opts.folder);
  const out = diagnosticOut(opts.out, folder);
  const manifest = read(join(folder, "manifest.json"));
  if (manifest.suite !== "greptile") throw new Error(`a tune diagnostic judges Greptile tune cases only, and the run is of suite ${manifest.suite}: held-out cases are judged only on a release run with a signed comparison record`);
  if (manifest.mode === "scan") throw new Error("a scanner-only run shows no review for the board to judge");
  if (manifest.purpose !== "tune") throw new Error(`a tune diagnostic judges a tune run only, and this run's purpose is ${manifest.purpose ?? "none"}: score and test cases are judged only on a release run with a signed comparison record (--release)`);
  // No signed record pins the split here, so the split's sides are trusted
  // only as committed at HEAD and only when they pass the exposure check.
  if (!committedAtHead(root, join(root, SUITES.greptile.split))) throw new Error(`${SUITES.greptile.split} differs from the one committed at HEAD: a tune diagnostic reads only the committed split, so no score case moves to the tune side`);
  const suite = readSuite("greptile", { root });
  const exposure = exposureSplitProblems(suite.split, suite.file.cases);
  if (exposure.length > 0) throw new Error(`${SUITES.greptile.split} fails the exposure split check, so its tune cases cannot be told from its score cases: ${exposure.join("; ")}`);
  if (manifest.splitHash !== suite.splitHash) throw new Error(`the run's split hash ${manifest.splitHash} differs from the split the suite reads now (${suite.splitHash}), so its tune cases cannot be told from its score cases`);
  // A wave with too little room refuses the run before any truth is read; reserve checks again and holds the room.
  if (!opts.dryRun && opts.wave && opts.maxUsd !== null) checkRoom(openWave(opts.wave, { root }), { id: `${waveRunId(manifest)}:judge-greptile-tune`, forecastUsd: opts.maxUsd });
  const run = readBoardReviews(folder, { root, heading: `${folder} is not a tune run the diagnostic can judge:` });
  const outsideTune = run.cases.filter((c) => c.split !== "dev").map((c) => c.id);
  if (run.suite.subset !== "tune" || outsideTune.length > 0) throw new Error(`a tune diagnostic reads tune cases only; it would read ${outsideTune.join(", ") || run.suite.subset}`);
  const input = greptileInput(folder, truthSet, { root });
  const held = new Set(run.tools.filter((t) => t.held).map((t) => t.tool));
  for (const t of run.tools) if (t.held) console.log(`Held, not sent: ${t.tool}: ${run.held.filter((h) => h.tool === t.tool).map((h) => `${h.case} index ${h.index}: lacks ${h.lacking.join(", ")}`).join("; ")}`);
  const judgedCases = input.cases.filter((c) => !held.has(c.tool) && c.comments.length > 0).length;
  const gateJudged = gateCallCount(run, input, held);
  const calls = judgedCases + gateJudged;
  // No call needs no calibration.
  const forecast = calls === 0 ? 0 : calls * calibrationUnit(pin, { root });
  console.log(`A tune-side diagnostic, never published: ${run.suite.size} tune cases of the suite's ${suite.file.cases.length}. Forecast: USD ${forecast.toFixed(6)} for ${judgedCases} judged cases and ${gateJudged} gate calls.`);
  if (opts.dryRun) { write(join(out, "input.json"), input); return 0; }
  const label = diagnosticLabel("tune-side diagnostic", { purpose: "tune", subset: run.suite.subset, cases: run.suite.size, build: manifest.build ?? null });
  const pending = claimPending(out);
  await spendOnJudge({ wave: opts.wave, maxUsd: opts.maxUsd, forecast, id: `${waveRunId(run.manifest)}:judge-greptile-tune`, path: "judge-greptile", calls, root, model: pin.judgeModel }, async (relay) => {
    write(join(pending, "input.json"), input);
    const gate = {};
    const perTool = await judgeTools(run, input, { truthSet, relay, into: pending, gate });
    // diagnostic.json, never eval.json: the board reader reads only eval.json.
    write(join(pending, "diagnostic.json"), {
      version: 1, diagnostic: label, board: { name: pin.name, repository: pin.repository, commit: pin.commit, judgeModel: pin.judgeModel, promptHash: pin.promptHash },
      truthSet, judgeModel: relay?.model ?? null, promptHash: GREPTILE_PROMPT_HASH,
      manifestSha256: run.manifestSha256, splitHash: run.manifest.splitHash, half: { purpose: "tune", subset: run.suite.subset, cases: run.suite.size },
      relay: relay ? await relay.counts() : null, perTool, range: repeatRange("greptile", perTool),
      // Caught by the counted items alone, at minor and at major and above.
      gate,
    });
  }).catch((error) => { releasePending(pending); throw error; });
  renameSync(pending, out);
  return 0;
}

/** Judge with the accepted record supplied by main, or a fixture record. */
export async function judgeRun(opts, record, { root = benchRoot } = {}) {
  const pin = record.boards.greptile;
  const truthSet = pin.profile;
  if (!["greptile", "augment"].includes(truthSet)) throw new Error(`record profile ${truthSet}: choose greptile or augment`);
  if (GREPTILE_PROMPT_HASH !== pin.promptHash) throw new Error("Greptile prompts differ from the board pin");
  let calibration;
  for (const ref of record.calibrations) {
    const candidate = read(join(root, ref.file));
    if (candidate.board.name === "greptile") calibration = candidate;
  }
  if (!calibration) throw new Error("the comparison record has no Greptile calibration");
  const folder = resolve(opts.folder);
  const out = boardFolder(folder, "greptile");
  if (existsSync(join(out, "eval.json"))) {
    if (opts.dryRun) throw new Error(`${join(out, "eval.json")} exists already; a dry run would leave input.json disagreeing with the saved verdicts`);
    if (!opts.force) throw new Error(`${join(out, "eval.json")} exists already; use --force on a priced run to move the old evaluation aside`);
  }
  const manifest = read(join(folder, "manifest.json"));
  if (manifest.suite !== "greptile") throw new Error(`the run is of suite ${manifest.suite}, not greptile`);
  if (manifest.mode === "scan") throw new Error("a scanner-only run shows no review for the board to judge");
  // A run on a split with exposure on record names its purpose; the judge
  // then reads and scores only the half that purpose reads
  // (lib/board-reviews.mjs readBoardReviews), so a tune run never reads a
  // score case's truth.
  const suite = readSuite("greptile", { root });
  if (needsPurpose(suite.split) && manifest.splitHash === suite.splitHash && !PURPOSES.includes(manifest.purpose)) throw new Error(`the run names no purpose, and ${suite.split.name} has exposure on record: judge a tune, score or diagnostic run`);
  const run = readBoardReviews(folder, { root, heading: `${folder} is not converted for Greptile's board:` });
  if (run.manifest.splitHash !== record.suites.greptile.splitHash) throw new Error("the run's split hash differs from the accepted Greptile suite");
  validateRunManifest(manifest, record);
  if (opts.maxUsd !== null && opts.maxUsd > record.capUsd) throw new Error(`--max-usd ${opts.maxUsd} exceeds the record cap ${record.capUsd}`);
  const input = greptileInput(folder, truthSet, { root });
  if (run.suite.subset) console.log(`A ${run.suite.purpose} run: the numbers are over the ${run.suite.subset} cases, ${run.suite.size} of the suite's ${suite.file.cases.length}.`);
  const held = new Set(run.tools.filter((t) => t.held).map((t) => t.tool));
  for (const t of run.tools) {
    const mine = input.cases.filter((c) => c.tool === t.tool);
    const withComments = mine.filter((c) => c.comments.length > 0).length;
    const notRun = mine.filter((c) => c.status === "not-run").length;
    console.log(`${t.tool}: ${mine.length} cases, ${mine.length - notRun} planned, ${notRun} not-run; ${withComments} with comments, ${mine.length - withComments} without, ${t.held ? mine.length : 0} held.`);
    if (t.held) console.log(`Held, not sent: ${t.tool}: ${run.held.filter((h) => h.tool === t.tool).map((h) => `${h.case} index ${h.index}: lacks ${h.lacking.join(", ")}`).join("; ")}`);
  }
  const unitUsd = calibration.costUsd / calibration.counts.total;
  const judgedCases = input.cases.filter((c) => !held.has(c.tool) && c.comments.length > 0).length;
  const forecast = judgedCases * unitUsd;
  console.log(`Forecast: USD ${forecast.toFixed(6)} for ${judgedCases} judged cases at USD ${unitUsd.toFixed(8)} per case from calibration.`);
  if (opts.dryRun) { write(join(out, "input.json"), input); return 0; }
  if (opts.maxUsd === null) throw new Error("--max-usd is required for a priced run");
  if (forecast > opts.maxUsd) throw new Error(`forecast USD ${forecast.toFixed(6)} exceeds --max-usd ${opts.maxUsd}`);
  if (!opts.wave) throw new Error("--wave <id> is required for a priced run");
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const pending = boardFolder(folder, `greptile.pending-${stamp}`);
  const superseded = boardFolder(folder, `greptile.superseded-${stamp}`);
  if (existsSync(pending) || existsSync(superseded)) throw new Error("the pending or superseded folder exists already; the old evaluation stays in place");
  write(join(pending, "input.json"), input);

  // Reserved, bounded per call and settled as the diagnostics are (lib/diagnostic-judge.mjs spendOnJudge).
  await spendOnJudge({ wave: opts.wave, maxUsd: opts.maxUsd, forecast, id: `${run.manifest.runId ?? folder}:judge-greptile`, path: "judge-greptile", calls: judgedCases, root, model: pin.judgeModel }, async (relay) => {
    const perTool = await judgeTools(run, input, { truthSet, relay, into: pending });
    const counts = relay ? await relay.counts() : null;
    write(join(pending, "eval.json"), {
      version: 1, board: { name: pin.name, repository: pin.repository, commit: pin.commit, judgeModel: pin.judgeModel, promptHash: pin.promptHash },
      truthSet, judgeModel: relay?.model ?? null, promptHash: GREPTILE_PROMPT_HASH,
      manifestSha256: run.manifestSha256, splitHash: run.manifest.splitHash, ...(run.suite.subset ? { half: { purpose: run.suite.purpose, subset: run.suite.subset, cases: run.suite.size } } : {}), relay: counts, perTool,
      // Caught across the repeats, per configuration: descriptive, not the cluster interval.
      range: repeatRange("greptile", perTool),
    });
  });
  if (existsSync(out)) renameSync(out, superseded);
  renameSync(pending, out);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().then((code) => { process.exitCode = code; }, (error) => { console.error(error.message.replaceAll("\n", " ")); process.exitCode = 2; });
