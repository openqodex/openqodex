#!/usr/bin/env node
// The three-way comparison for the blog: Claude Opus 5.5 through Claude
// Code, gpt-6.1-sol through Codex and Gemini 4 Neon through Antigravity,
// each pinned (run.mjs --three-way, lib/fair.mjs THREE_WAY).
//
//   node benchmark/three-way.mjs --estimate [--trial-cases 5]
//   node benchmark/three-way.mjs report <scored run folder>... [--out <folder>] [--agy-raw-input]
//
// --estimate runs nothing and spends nothing. It prints the planned reviews
// and their estimated list-price cost and time for the comparison (the
// planted suite and the AACR held-out test split, two repeats, three
// models) and for a trial of a few planted cases per model. The cost per
// review is the newest Claude Code review of Claude Opus 5.5 the index
// measured on the suite, scaled for each other model by its list price
// (lib/fair.mjs estimatePlans): an estimate of that tool using Claude
// Code's tokens, until the trial measures its own.
//
// report reads scored run folders (benchmark/score.mjs first) and prints,
// per suite, one row per model: recall, precision as bounds, clean rate,
// wall time mean and median, tokens by kind, list price per review and in
// total, the cost the tool reported, failures and retries. It refuses runs
// scored under different rules and a review answered by another model than
// its pin (lib/fair.mjs comparison). --out writes three-way.md, the data as
// three-way.json and three-way.csv.
//
// agy's own input_tokens leaves out its cache reads. A run whose
// Antigravity driver took that number as all of its input (a round with
// more cache reads than input shows it) is refused, unless
// --agy-raw-input is given: then each Antigravity review's tokens and list
// price are counted again from its saved usage record (report/usage.json),
// its cache reads added to its input, at today's prices.json. Pass it only
// when every run given was recorded that way.
//
// Exit codes: 0 printed, 1 the runs cannot be compared, 2 refused (flags, a
// folder that is not a scored run).
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readIndexEntries, loadPrices } from "./lib/budget.mjs";
import { listCases, readSuite } from "./lib/suites.mjs";
import { THREE_WAY, agyRawInput, agyRecount, comparison, comparisonCsv, estimatePlans, renderComparison, reviewCosts } from "./lib/fair.mjs";

const USAGE = "usage: node benchmark/three-way.mjs --estimate [--trial-cases 5]\n       node benchmark/three-way.mjs report <scored run folder>... [--out <folder>] [--agy-raw-input]";

// Every saved sample.json of a run, with the usage record saved beside it
// (report/usage.json), or null when the review wrote none.
function samplesOf(folder) {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.name === "sample.json") {
        const usage = join(dirname(path), "report", "usage.json");
        out.push({ path, row: JSON.parse(readFileSync(path, "utf8")), usageRecord: existsSync(usage) ? JSON.parse(readFileSync(usage, "utf8")) : null });
      }
    }
  };
  walk(join(folder, "samples"));
  return out;
}

// An Antigravity review counted again with its cache reads in its input.
function recounted({ row, usageRecord }, prices) {
  if (usageRecord === null) return row;
  const fair = reviewCosts({ requested: row.pin?.requested ?? null, usageRecord: agyRecount(usageRecord), reportedUsd: row.costs?.reportedUsd ?? null, prices });
  return { ...row, ...fair };
}

// The newest measured review of `config` on `suite` whose reviewer ran `model`:
// the highest rules version, then the newest date.
export function measured(index, { suite, config, reviewer, model, field }) {
  const e = index
    .filter((x) => (x.suite ?? "planted") === suite && (x.mode ?? "review") === "review" && (x.path ?? "laptop") === "laptop" && x.reviewers?.[reviewer]?.model === model && typeof x.scores?.[config]?.[field] === "number")
    .sort((a, b) => (a.rulesVersion ?? 0) - (b.rulesVersion ?? 0) || `${a.date}\0${a.runId}`.localeCompare(`${b.date}\0${b.runId}`))
    .at(-1);
  return e ? { value: e.scores[config][field], runId: e.runId } : null;
}

function estimate(trialCases) {
  const index = readIndexEntries();
  const prices = loadPrices();
  const planted = listCases({ suite: "planted" }).length;
  // The run reviews the usable cases only (lib/suites.mjs selectCases); the split file lists the excluded ones too.
  const aacrTest = listCases({ suite: "aacr", split: "test" }).length;
  const aacrTestListed = readSuite("aacr").split?.cases?.test?.length ?? aacrTest;
  const perReview = {};
  const sources = [];
  for (const suite of ["planted", "aacr"]) {
    const usd = measured(index, { suite, config: "claude-graph-on", reviewer: "claude", model: "claude-opus-5-5", field: "costUsdMean" });
    const wall = measured(index, { suite, config: "claude-graph-on", reviewer: "claude", model: "claude-opus-5-5", field: "wallMsMean" });
    perReview[suite] = { usd: usd?.value ?? null, seconds: wall ? wall.value / 1000 : null };
    sources.push(`${suite}: $${usd?.value?.toFixed(4) ?? "none"} and ${wall ? Math.round(wall.value / 1000) : "no"} s per Claude Code review of claude-opus-5-5, from ${usd?.runId ?? "no index entry"}`);
  }
  const seconds = { codex: {} };
  for (const suite of ["planted", "aacr"]) {
    const wall = measured(index, { suite, config: "codex-graph-on", reviewer: "codex", model: "gpt-6.1-sol", field: "wallMsMean" });
    if (wall) {
      seconds.codex[suite] = wall.value / 1000;
      sources.push(`${suite}: ${Math.round(wall.value / 1000)} s per Codex review of gpt-6.1-sol, from ${wall.runId}`);
    }
  }
  const plans = [
    { name: `The comparison: planted (${planted} cases) and AACR held-out test (${aacrTest} usable cases${aacrTestListed !== aacrTest ? ` of the ${aacrTestListed} the split holds; ${aacrTestListed - aacrTest} are excluded` : ""}), ${THREE_WAY.repeat} repeats`, suites: [{ suite: "planted", cases: planted, repeat: THREE_WAY.repeat }, { suite: "aacr", cases: aacrTest, repeat: THREE_WAY.repeat }] },
    { name: `A trial: ${trialCases} planted cases, once each`, suites: [{ suite: "planted", cases: trialCases, repeat: 1 }] },
  ];
  const money = (n) => (typeof n === "number" ? `$${n.toFixed(2)}` : "no estimate");
  console.log("Estimate only: nothing runs and nothing is spent.");
  for (const p of estimatePlans({ plans, perReview, prices, seconds })) {
    console.log(`\n${p.name}: ${p.reviews} reviews, about ${money(p.usd)} at list price, about ${Math.ceil(p.minutes)} minutes one at a time.`);
    for (const r of p.rows) console.log(`  ${r.model} (${r.reviewer}): ${r.reviews} reviews, about ${money(r.usd)}${r.ratio !== null && r.ratio !== 1 ? ` (${r.ratio.toFixed(2)} times Claude Opus 5.5's list price)` : ""}, about ${Math.ceil(r.minutes)} minutes`);
  }
  console.log(`\nFrom: ${sources.join("; ")}.`);
  console.log("Another tool's cost is Claude Code's tokens at that model's list price, and its time Claude Code's where the index has none: the trial measures both. The AACR test split is estimated from the development cases' cost. Subscription logins bill nothing per call, so these dollars are list price, not a bill; the wave cap (lib/wave.mjs) counts only metered spend, and --max-list-usd caps a run on list price.");
}

function report(folders, out, agyRaw = false) {
  const runs = [];
  const prices = agyRaw ? loadPrices() : null;
  for (const folder of folders) {
    const manifest = join(folder, "manifest.json");
    const score = join(folder, "score.json");
    if (!existsSync(manifest) || !existsSync(score)) {
      console.error(`${folder} is not a scored run (it needs manifest.json and score.json; run node benchmark/score.mjs ${folder})`);
      return 2;
    }
    const samples = samplesOf(folder);
    const raw = samples.filter((x) => x.row.reviewer === "antigravity" && agyRawInput(x.usageRecord));
    if (raw.length > 0 && !agyRaw) {
      console.error(`${folder}: ${raw.length} Antigravity reviews were recorded with agy's own input_tokens, which leaves out the cache reads (${raw[0].path}); pass --agy-raw-input to count them again`);
      return 2;
    }
    const rows = samples.map((x) => (agyRaw && x.row.reviewer === "antigravity" ? recounted(x, prices) : x.row));
    runs.push({ name: basename(folder), manifest: JSON.parse(readFileSync(manifest, "utf8")), score: JSON.parse(readFileSync(score, "utf8")), rows });
  }
  const c = comparison(runs);
  if (c.problems.length > 0) {
    console.error("The runs cannot be compared:");
    for (const p of c.problems) console.error(`- ${p}`);
    return 1;
  }
  const md = renderComparison(c);
  process.stdout.write(md);
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "three-way.md"), md);
    writeFileSync(join(out, "three-way.json"), `${JSON.stringify({ version: 1, runs: runs.map((r) => r.name), ...c }, null, 2)}\n`);
    writeFileSync(join(out, "three-way.csv"), comparisonCsv(c));
    console.log(`\nWritten: ${join(out, "three-way.md")}, three-way.json and three-way.csv`);
  }
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  if (argv[0] === "--estimate") {
    let trial = 5;
    if (argv.length === 3 && argv[1] === "--trial-cases" && Number.isInteger(Number(argv[2])) && Number(argv[2]) > 0) trial = Number(argv[2]);
    else if (argv.length !== 1) {
      console.error(USAGE);
      return 2;
    }
    estimate(trial);
    return 0;
  }
  if (argv[0] === "report") {
    const agyRaw = argv.includes("--agy-raw-input");
    const rest = argv.slice(1).filter((a) => a !== "--agy-raw-input");
    const at = rest.indexOf("--out");
    const out = at === -1 ? null : rest[at + 1];
    const folders = at === -1 ? rest : rest.filter((_, i) => i !== at && i !== at + 1);
    if (folders.length === 0 || (at !== -1 && !out)) {
      console.error(USAGE);
      return 2;
    }
    return report(folders.map((f) => resolve(f)), out ? resolve(out) : null, agyRaw);
  }
  console.error(USAGE);
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) process.exitCode = main();
