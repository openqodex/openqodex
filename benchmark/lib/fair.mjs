// What a fair comparison of laptop reviewers needs, kept apart from the
// script that runs reviews so each rule is tested without a model: the
// model each reviewer is pinned to and how the pin reaches it, the tokens
// of one review by kind, one list price for every reviewer, the check that
// the model that answered is the pinned one, and the three-way preset.
//
// Failure list, written before the code:
// 1. Two reviewers' costs are compared from different sources (Claude Code
//    reports dollars, Codex and Antigravity none): every review is priced
//    the same way, its tokens by kind at the list price per million in
//    benchmark/outside/prices.json; the reviewer's own dollar figure is
//    kept beside it, apart.
// 2. Token counts are compared across tools that count differently (Claude
//    Code's input holds its cache reads and writes, a raw count does not):
//    each review records fresh input, cache reads, cache writes, output and
//    thinking, each null when the tool does not report it, from the round
//    records the drivers write (usage.json); input there counts every input
//    token and output every output token, thinking included, so the price
//    is fresh input + cache reads + cache writes + output, and thinking is
//    never billed twice.
// 3. A price is guessed: a model with no row in prices.json has no list
//    price (null), never a borrowed one.
// 4. A pin reaches a reviewer in a way it ignores, or the pin of one
//    reviewer reaches another: each pin goes in its reviewer's own
//    variable (Claude Code reads ANTHROPIC_MODEL, the Codex driver
//    OPENQODEX_CODEX_MODEL, the Antigravity driver
//    OPENQODEX_ANTIGRAVITY_MODEL), and --model names its reviewer.
// 5. A review answered by another model than the pinned one is scored as
//    the pinned model's: the models a review's usage record names are
//    checked against the pin, and any other one is a mismatch.
// 6. A review whose tool names no model reads as a match: it is "not
//    reported", and only the probe before the run vouches for it.
// 7. A per-run cap on list-price spend lets one more review start when the
//    reviews so far say it would pass the cap: the forecast is what is
//    spent plus the median review so far.
// 8. Two tools compared at different reasoning efforts, or at an effort a
//    tool ignores: each effort pin goes in its reviewer's own variable
//    (OPENQODEX_CLAUDE_EFFORT, OPENQODEX_CODEX_EFFORT), Antigravity's is
//    part of its model id, a Claude Code effort off the list `claude
//    --effort` takes is refused (Claude Code would warn and run at its
//    default, and names the effort nowhere), and an Antigravity pin whose
//    model id names another effort is refused.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mean as meanOf, median as medianOf, percentile } from "./calls.mjs";

// The reviewers a laptop run may pin, and the variable each one's pin goes in.
export const PIN_ENV = { claude: "ANTHROPIC_MODEL", codex: "OPENQODEX_CODEX_MODEL", antigravity: "OPENQODEX_ANTIGRAVITY_MODEL" };

// The variable each reviewer's effort pin goes in; Antigravity has none, its
// model id names the effort.
export const EFFORT_ENV = { claude: "OPENQODEX_CLAUDE_EFFORT", codex: "OPENQODEX_CODEX_EFFORT" };
// The values `claude --effort` takes (Claude Code 2.1.330,
// packages/review/src/agents/claude.ts CLAUDE_EFFORTS).
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// The three-way comparison for the blog: one model per tool, every one at
// medium effort, the product's default graph setting, two repeats (the
// owner's decisions). Antigravity's pin is an id `agy models` lists:
// gemini-4-neon-medium is Gemini 4 Neon at medium effort, and agy has no
// bare gemini-4-neon.
export const THREE_WAY = Object.freeze({
  reviewers: ["claude", "codex", "antigravity"],
  graph: ["on"],
  repeat: 2,
  models: Object.freeze({ claude: "claude-opus-5-5", codex: "gpt-6.2-sol", antigravity: "gemini-4-neon-medium" }),
  efforts: Object.freeze({ claude: "medium", codex: "medium", antigravity: "medium" }),
});

/** The effort an Antigravity model id names (gemini-4-neon-medium: medium), or null. */
export function agyEffortOf(model) {
  return /-(low|medium|high|xhigh)$/.exec(String(model ?? ""))?.[1] ?? null;
}

/**
 * Why `efforts` cannot be pinned with `models`, or null: a Claude Code
 * effort off its list, a Codex effort that is not a plain word, an
 * Antigravity effort its model id does not name.
 */
export function effortProblem(efforts, models) {
  for (const [name, effort] of Object.entries(efforts)) {
    if (name === "claude" && !CLAUDE_EFFORTS.includes(effort)) return `Claude Code takes the effort ${CLAUDE_EFFORTS.join(", ")}, not ${effort}`;
    if (name === "codex" && !/^[a-z]+$/.test(effort)) return `Codex's effort is a plain word such as medium, not ${effort}`;
    if (name === "antigravity" && agyEffortOf(models.antigravity) !== effort) return `Antigravity's effort is part of its model id, and ${models.antigravity ?? "the default model"} does not name ${effort}`;
    if (!["claude", "codex", "antigravity"].includes(name)) return `no effort pin for ${name}`;
  }
  return null;
}

/** The variables that carry `efforts` to the reviewers (Antigravity's rides in its model pin). */
export function effortEnv(efforts) {
  return Object.fromEntries(Object.entries(efforts).filter(([name]) => EFFORT_ENV[name]).map(([name, e]) => [EFFORT_ENV[name], e]));
}

/**
 * --model's value as pins by reviewer: `<id>` pins Claude Code (as before),
 * `claude=<id>,codex=<id>,antigravity=<id>` names each one.
 */
export function parseModels(value) {
  if (typeof value !== "string" || value.trim() === "") throw new Error("--model takes a model id, or reviewer=model pairs such as claude=claude-opus-5-5,codex=gpt-6.1-sol");
  if (!value.includes("=")) return { claude: value.trim() };
  const out = {};
  for (const pair of value.split(",").filter(Boolean)) {
    const [name, id, ...rest] = pair.split("=");
    if (rest.length > 0 || !id?.trim()) throw new Error(`--model ${pair}: write reviewer=model`);
    if (!Object.hasOwn(PIN_ENV, name)) throw new Error(`--model ${pair}: a pin names one of ${Object.keys(PIN_ENV).join(", ")}`);
    if (out[name]) throw new Error(`--model pins ${name} twice`);
    out[name] = id.trim();
  }
  return out;
}

/** The variables that carry `pins` to the reviewers. */
export function pinEnv(pins) {
  return Object.fromEntries(Object.entries(pins).map(([name, id]) => [PIN_ENV[name], id]));
}

// The rounds that count, as lib/usage.ts usageTotals counts them: each that
// answered, and each failed one that still reported what it used.
const counted = (calls) => calls.filter((c) => c.outcome === "ok" || (c.outcome === "failed" && (c.inputTokens != null || c.outputTokens != null || c.costUsd != null)));
const isCount = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;

/**
 * One review's tokens by kind, from its usage.json (the round records the
 * driver wrote): { freshInput, cacheRead, cacheWrite, output, thinking }.
 * Input and output are null when a round that counts did not report them;
 * a part is null when no round named it. thinking is part of output.
 */
export function tokensOf(usageRecord) {
  const none = { freshInput: null, cacheRead: null, cacheWrite: null, output: null, thinking: null };
  const calls = Array.isArray(usageRecord?.calls) ? counted(usageRecord.calls) : [];
  if (calls.length === 0) return none;
  const total = (key) => (calls.every((c) => isCount(c[key])) ? calls.reduce((n, c) => n + c[key], 0) : null);
  const part = (key) => (calls.some((c) => isCount(c[key])) ? calls.reduce((n, c) => n + (isCount(c[key]) ? c[key] : 0), 0) : null);
  const input = total("inputTokens");
  const cacheRead = part("cacheReadTokens");
  const cacheWrite = part("cacheWriteTokens");
  return {
    freshInput: input === null ? null : Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0)),
    cacheRead,
    cacheWrite,
    // Parts of cacheWrite, named only by a driver that can tell the two caches apart.
    ...(part("cacheWrite5mTokens") === null ? {} : { cacheWrite5m: part("cacheWrite5mTokens") }),
    ...(part("cacheWrite1hTokens") === null ? {} : { cacheWrite1h: part("cacheWrite1hTokens") }),
    output: total("outputTokens"),
    thinking: part("thinkingTokens"),
  };
}

/**
 * Whether an Antigravity usage record was written before the driver counted
 * agy's cache reads as input: a round with more cache reads than input.
 * agy's own input_tokens leaves its cache reads out; the driver now adds
 * them, so no round it writes can show this.
 */
export function agyRawInput(usageRecord) {
  const calls = Array.isArray(usageRecord?.calls) ? usageRecord.calls : [];
  return calls.some((c) => isCount(c.inputTokens) && isCount(c.cacheReadTokens) && c.cacheReadTokens > c.inputTokens);
}

/**
 * An Antigravity usage record written with agy's own input_tokens, which
 * leaves out the cache reads, as the driver writes it now: each round's
 * cache reads added to its input.
 */
export function agyRecount(usageRecord) {
  if (!Array.isArray(usageRecord?.calls)) return usageRecord;
  return { ...usageRecord, calls: usageRecord.calls.map((c) => (isCount(c.inputTokens) && isCount(c.cacheReadTokens) ? { ...c, inputTokens: c.inputTokens + c.cacheReadTokens } : c)) };
}

/**
 * The list price of `tokens` at `rates` (a prices.json row), in dollars:
 * fresh input at the input rate, cache reads at the cached rate, cache
 * writes at the cache write rate (the input rate when the row has none:
 * the provider bills no write apart), output at the output rate. A row with
 * a cacheWrite1h rate prices the 5-minute and 1-hour parts each at its own
 * rate. When only the total is known, or part of it is in neither part, it
 * is priced at the 1-hour rate, the higher one, so a list price is never
 * understated. Null when
 * there are no rates, or input or output is unknown.
 */
export function listPriceUsd(tokens, rates) {
  if (!rates || typeof rates.input !== "number" || typeof rates.output !== "number") return null;
  if (tokens.freshInput === null || tokens.output === null) return null;
  const cached = typeof rates.cachedInput === "number" ? rates.cachedInput : rates.input;
  const write = typeof rates.cacheWrite === "number" ? rates.cacheWrite : rates.input;
  const write1h = typeof rates.cacheWrite1h === "number" ? rates.cacheWrite1h : write;
  const w5m = tokens.cacheWrite5m ?? 0;
  const w1h = tokens.cacheWrite1h ?? 0;
  const unsplit = Math.max(0, (tokens.cacheWrite ?? 0) - w5m - w1h);
  const writeUsd = w5m * write + (w1h + unsplit) * write1h;
  return (tokens.freshInput * rates.input + (tokens.cacheRead ?? 0) * cached + writeUsd + tokens.output * rates.output) / 1e6;
}

// The models a review's round records name, sorted.
function servedOf(usageRecord) {
  const calls = Array.isArray(usageRecord?.calls) ? usageRecord.calls : [];
  return [...new Set(calls.flatMap((c) => (typeof c.model === "string" ? c.model.split(",").map((m) => m.trim()).filter(Boolean) : [])))].sort();
}

/**
 * Whether the review was answered by its pin: "match", "mismatch", "not
 * reported" (its records name no model) or "not pinned".
 */
export function pinCheck({ requested = null, usageRecord = null }) {
  const served = servedOf(usageRecord);
  const check = requested === null ? "not pinned" : served.length === 0 ? "not reported" : served.every((m) => m === requested) ? "match" : "mismatch";
  return { requested, served, check };
}

/**
 * What a review's sample adds for the comparison: its tokens by kind, its
 * list price (priced as the pinned model, else the one model it names) and
 * the cost its reviewer reported, apart, and the pin check.
 */
export function reviewCosts({ requested = null, usageRecord = null, reportedUsd = null, prices }) {
  const pin = pinCheck({ requested, usageRecord });
  const tokens = tokensOf(usageRecord);
  const priceModel = requested ?? (pin.served.length === 1 ? pin.served[0] : null);
  const listUsd = priceModel === null ? null : listPriceUsd(tokens, prices?.[priceModel]);
  return { tokens, costs: { listUsd, priceModel, priceFrom: listUsd === null ? null : "benchmark/outside/prices.json", reportedUsd: typeof reportedUsd === "number" ? reportedUsd : null }, pin };
}

const median = (xs) => {
  const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (s.length === 0) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Why the next review may not start under --max-list-usd, or null: what
 * the run's reviews cost at list price so far, plus the median review so
 * far, would pass the cap. A forecast: reviews running may pass it.
 */
export function listCapStop({ cap, listUsd }) {
  if (typeof cap !== "number") return null;
  const spent = listUsd.filter((x) => typeof x === "number").reduce((a, b) => a + b, 0);
  const next = median(listUsd) ?? 0;
  if (spent + next <= cap) return null;
  return `forecast stop --max-list-usd $${cap.toFixed(2)}: $${spent.toFixed(2)} spent at list price, and a review costs about $${next.toFixed(2)}`;
}

/**
 * The reviewer names the build under test knows, read from its library
 * bundle beside the command (dist/lib.js), or null when it cannot be read.
 */
export function buildReviewers(cli) {
  const lib = join(dirname(cli), "lib.js");
  if (!existsSync(lib)) return null;
  const hit = /REVIEWER_NAMES\d* = \[([^\]]*)\]/.exec(readFileSync(lib, "utf8"));
  return hit ? [...hit[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : null;
}

// ---------- the comparison's tables (benchmark/three-way.mjs) ----------
//
// Failure list, written before the code:
// 8. Rows scored under different scoring rules sit in one table: every run
//    must carry one rules version and rules hash, and a comparison of runs
//    that differ is refused, naming each.
// 9. A review answered by another model than its pin is counted for the
//    pinned model: a run holding one is refused, naming the review.
// 10. Two runs give the same suite and configuration, and one quietly
//    wins: the comparison is refused.
// 11. A reviewer that reports no tokens of a kind reads as zero: each kind
//    is summed over the reviews that report it, and says how many did.
// 12. Retries are hidden: the table counts them, and the total list price
//    counts every attempt, while the per-review price is over first
//    attempts, the reviews the scores rest on.
// 13. A review whose calls were not recorded (a run from before the
//    streams were saved) reads as a review of no calls: the call columns
//    count only first attempts that recorded calls, and say how many.

const reviewerOfConfig = (config) => String(config).replace(/-graph-(on|off)$/, "");

// The model calls of `rows` (first attempts that recorded them): calls per
// review, per-call latency over every call, time to first token, and the
// model's share of model plus tool time.
function callsOf(rows) {
  const measured = rows.filter((x) => Array.isArray(x.calls) && typeof x.callStats?.count === "number");
  const counts = measured.map((x) => x.callStats.count);
  const all = measured.flatMap((x) => x.calls);
  const lat = all.map((c) => c.latencyMs);
  const model = sum(measured.map((x) => x.callStats.modelMs ?? 0));
  const tool = sum(measured.map((x) => x.callStats.toolMs ?? 0));
  return {
    reviews: measured.length,
    perReview: { mean: meanOf(counts), median: medianOf(counts) },
    latencyMs: { mean: meanOf(lat), median: medianOf(lat), p90: percentile(lat, 90) },
    ttftMsMedian: medianOf(all.map((c) => c.ttftMs)),
    modelShare: model + tool === 0 ? null : model / (model + tool),
  };
}
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

// A kind of token over `rows`: the total over the rows that report it, how
// many did, and the mean per reporting row.
function kind(rows, pick) {
  const got = rows.map(pick).filter(isCount);
  return { total: got.length === 0 ? null : sum(got), reviews: got.length, mean: got.length === 0 ? null : sum(got) / got.length };
}

/**
 * The comparison of scored runs, each { name, manifest, score, rows }
 * (rows: every saved sample.json): one block per suite with one row per
 * configuration, or { problems } naming why the runs cannot be compared.
 */
export function comparison(runs) {
  const problems = [];
  const rules = new Set(runs.map((r) => `${r.score?.rules?.version ?? "none"}@${r.score?.rules?.hash ?? "none"}`));
  if (rules.size > 1) problems.push(`the runs were scored under different scoring rules (${runs.map((r) => `${r.name}: version ${r.score?.rules?.version ?? "none"}, hash ${String(r.score?.rules?.hash ?? "none").slice(0, 12)}`).join("; ")}); rescore them with one benchmark/score.mjs`);
  const seen = new Map();
  const suites = {};
  for (const run of runs) {
    for (const row of run.rows.filter((x) => x.pin?.check === "mismatch")) problems.push(`${run.name}: ${row.jobId ?? `${row.case}/${row.config}/${row.repeat}`} was answered by ${row.pin.served.join(", ")}, not its pin ${row.pin.requested}`);
    const suite = run.score.suite ?? run.manifest.suite ?? "planted";
    for (const [config, s] of Object.entries(run.score.byConfig ?? {})) {
      const key = `${suite}/${config}`;
      if (seen.has(key)) problems.push(`${key} is in both ${seen.get(key)} and ${run.name}; compare one run per suite and configuration`);
      seen.set(key, run.name);
      const mine = run.rows.filter((x) => x.config === config);
      const first = mine.filter((x) => x.attempt === 1);
      const reviewer = reviewerOfConfig(config);
      const list = first.map((x) => x.costs?.listUsd).filter((x) => typeof x === "number");
      const listAll = mine.map((x) => x.costs?.listUsd).filter((x) => typeof x === "number");
      const reported = mine.map((x) => x.costs?.reportedUsd ?? x.usage?.cost_usd).filter((x) => typeof x === "number");
      (suites[suite] ??= []).push({
        suite,
        run: run.name,
        config,
        reviewer,
        model: run.manifest.pins?.[reviewer] ?? run.manifest.reviewers?.[reviewer]?.model ?? null,
        split: run.score.split ?? run.manifest.split ?? "dev",
        rulesVersion: run.score.rules?.version ?? null,
        planned: s.population?.planned ?? null,
        complete: s.population?.complete ?? null,
        failed: s.population?.failed ?? null,
        incomplete: s.population?.incomplete ?? null,
        unstarted: s.population?.unstarted ?? null,
        retries: s.population?.retries ?? null,
        recall: s.issueRecall?.all ?? null,
        precisionLower: s.precision?.lower ?? null,
        precisionUpper: s.precision?.upper ?? null,
        cleanRate: s.controls ?? null,
        wallMs: { n: s.wallMs?.n ?? 0, mean: s.wallMs?.mean ?? null, median: s.wallMs?.median ?? null },
        tokens: {
          freshInput: kind(first, (x) => x.tokens?.freshInput),
          cacheRead: kind(first, (x) => x.tokens?.cacheRead),
          cacheWrite: kind(first, (x) => x.tokens?.cacheWrite),
          output: kind(first, (x) => x.tokens?.output),
          thinking: kind(first, (x) => x.tokens?.thinking),
        },
        listUsd: { perReview: list.length === 0 ? null : sum(list) / list.length, priced: list.length, of: first.length, total: listAll.length === 0 ? null : sum(listAll), attempts: mine.length },
        effort: run.manifest.efforts?.[reviewer] ?? null,
        calls: callsOf(first),
        reportedUsdTotal: reported.length === 0 ? null : sum(reported),
      });
    }
  }
  if (problems.length > 0) return { problems };
  for (const rows of Object.values(suites)) rows.sort((a, b) => a.config.localeCompare(b.config));
  return { problems: [], rulesVersion: runs[0]?.score?.rules?.version ?? null, rulesHash: runs[0]?.score?.rules?.hash ?? null, suites };
}

const pct = (r) => (!r || r.of === 0 ? "not measured" : `${r.hit}/${r.of} (${((r.hit / r.of) * 100).toFixed(1)}%)`);
const secs = (ms) => (typeof ms === "number" ? `${(ms / 1000).toFixed(0)} s` : "not measured");
const usd = (n) => (typeof n === "number" ? `$${n.toFixed(n >= 1 ? 2 : 4)}` : "not measured");
const toks = (k) => (k.mean === null ? "not reported" : `${Math.round(k.mean).toLocaleString("en-US")} (${k.reviews} reviews)`);
const cell = (v) => String(v).replaceAll("|", "\\|");
const mdTable = (head, rows) => [head, head.map(() => "---"), ...rows].map((r) => `| ${r.map(cell).join(" | ")} |`).join("\n");
const who = (r) => `${r.model ?? "unknown"} (${r.reviewer}${r.effort ? `, ${r.effort} effort` : ""})`;
const ms = (n) => (typeof n === "number" ? `${(n / 1000).toFixed(1)} s` : "not measured");
const num1 = (n) => (typeof n === "number" ? n.toFixed(1) : "not measured");

/** The comparison as markdown: per suite, one table of scores and one of tokens and cost. */
export function renderComparison(c) {
  const out = [`Scoring rules version ${c.rulesVersion} (hash ${String(c.rulesHash).slice(0, 12)}) for every row. Tokens are means per first attempt, with the number of reviews that reported that kind; list prices are from benchmark/outside/prices.json; the dollar figure a tool reported is shown apart.`];
  for (const [suite, rows] of Object.entries(c.suites)) {
    out.push("", `## ${suite}`, "");
    out.push(mdTable(["Model", "Reviews", "Recall", "Precision (lower to upper)", "Clean rate", "Wall time mean", "Wall time median", "Failed", "Incomplete", "Retries"], rows.map((r) => [who(r), r.planned, pct(r.recall), `${pct(r.precisionLower)} to ${pct(r.precisionUpper)}`, pct(r.cleanRate), secs(r.wallMs.mean), secs(r.wallMs.median), r.failed, r.incomplete, r.retries])));
    out.push("");
    out.push(mdTable(["Model", "Fresh input", "Cache read", "Cache write", "Output", "Thinking (part of output)", "List price per review", "List price total", "Reported by the tool"], rows.map((r) => [who(r), toks(r.tokens.freshInput), toks(r.tokens.cacheRead), toks(r.tokens.cacheWrite), toks(r.tokens.output), toks(r.tokens.thinking), `${usd(r.listUsd.perReview)} (${r.listUsd.priced} of ${r.listUsd.of} priced)`, `${usd(r.listUsd.total)} over ${r.listUsd.attempts} attempts`, usd(r.reportedUsdTotal)])));
    out.push("");
    out.push(mdTable(["Model", "Model calls per review, mean", "Median", "Per-call latency, mean", "Median", "p90", "Time to first token, median", "Model share of model plus tool time", "Reviews with calls recorded"], rows.map((r) => [who(r), num1(r.calls.perReview.mean), num1(r.calls.perReview.median), ms(r.calls.latencyMs.mean), ms(r.calls.latencyMs.median), ms(r.calls.latencyMs.p90), ms(r.calls.ttftMsMedian), typeof r.calls.modelShare === "number" ? `${(r.calls.modelShare * 100).toFixed(0)}%` : "not measured", `${r.calls.reviews} of ${r.planned ?? "?"}`])));
  }
  return `${out.join("\n")}\n`;
}

const CSV_HEAD = ["suite", "run", "config", "reviewer", "model", "split", "rulesVersion", "planned", "complete", "failed", "incomplete", "unstarted", "retries", "recallHit", "recallOf", "precisionLowerHit", "precisionUpperHit", "precisionOf", "cleanHit", "cleanOf", "wallMsMean", "wallMsMedian", "freshInputMean", "cacheReadMean", "cacheWriteMean", "outputMean", "thinkingMean", "listUsdPerReview", "listUsdTotal", "reportedUsdTotal", "effort", "callsReviews", "callsPerReviewMean", "callsPerReviewMedian", "callLatencyMsMean", "callLatencyMsMedian", "callLatencyMsP90", "ttftMsMedian", "modelShare"];

/** The comparison's rows as CSV, one line per suite and configuration. */
export function comparisonCsv(c) {
  const q = (v) => (v === null || v === undefined ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v));
  const lines = [CSV_HEAD.join(",")];
  for (const rows of Object.values(c.suites)) {
    for (const r of rows) lines.push([r.suite, r.run, r.config, r.reviewer, r.model, r.split, r.rulesVersion, r.planned, r.complete, r.failed, r.incomplete, r.unstarted, r.retries, r.recall?.hit, r.recall?.of, r.precisionLower?.hit, r.precisionUpper?.hit, r.precisionLower?.of, r.cleanRate?.hit, r.cleanRate?.of, r.wallMs.mean, r.wallMs.median, r.tokens.freshInput.mean, r.tokens.cacheRead.mean, r.tokens.cacheWrite.mean, r.tokens.output.mean, r.tokens.thinking.mean, r.listUsd.perReview, r.listUsd.total, r.reportedUsdTotal, r.effort, r.calls.reviews, r.calls.perReview.mean, r.calls.perReview.median, r.calls.latencyMs.mean, r.calls.latencyMs.median, r.calls.latencyMs.p90, r.calls.ttftMsMedian, r.calls.modelShare].map(q).join(","));
  }
  return `${lines.join("\n")}\n`;
}

// ---------- the estimate (benchmark/three-way.mjs --estimate) ----------
//
// Failure list, written before the code:
// 13. A tool with no measured cost is estimated at nothing: each model is
//     estimated from the Claude Code review the index measured on the same
//     suite, scaled by the model's list price against Claude Opus 5.5's,
//     the largest ratio of input, cached input and output, so the estimate
//     is that tool using Claude Code's tokens. It says so: the tools' real
//     token use is what the trial measures.

/** The ratio of `rates` to `base`, the largest over input, cached input and output. */
export function priceRatio(rates, base) {
  const ratios = ["input", "cachedInput", "output"].filter((k) => typeof rates?.[k] === "number" && typeof base?.[k] === "number" && base[k] > 0).map((k) => rates[k] / base[k]);
  return ratios.length === 0 ? null : Math.max(...ratios);
}

/**
 * The plans' reviews and estimated list-price cost and time per model:
 * `plans` [{ name, suites: [{ suite, cases, repeat }] }], `perReview`
 * { <suite>: { usd, seconds } } measured for Claude Opus 5.5 through Claude
 * Code, `seconds` { <reviewer>: { <suite>: s } } where another reviewer's
 * time was measured, `prices` the price table.
 */
export function estimatePlans({ plans, perReview, prices, models = THREE_WAY.models, base = "claude-opus-5-5", seconds = {} }) {
  return plans.map((plan) => {
    const rows = Object.entries(models).map(([reviewer, model]) => {
      const ratio = model === base ? 1 : priceRatio(prices[model], prices[base]);
      let reviews = 0;
      let usdTotal = 0;
      let secondsTotal = 0;
      for (const s of plan.suites) {
        const n = s.cases * s.repeat;
        const m = perReview[s.suite];
        reviews += n;
        usdTotal += ratio === null || typeof m?.usd !== "number" ? Number.NaN : n * m.usd * ratio;
        secondsTotal += n * (seconds[reviewer]?.[s.suite] ?? m?.seconds ?? 0);
      }
      return { reviewer, model, reviews, ratio, usd: Number.isNaN(usdTotal) ? null : usdTotal, minutes: secondsTotal / 60 };
    });
    return { name: plan.name, suites: plan.suites, rows, reviews: sum(rows.map((r) => r.reviews)), usd: rows.every((r) => r.usd !== null) ? sum(rows.map((r) => r.usd)) : null, minutes: sum(rows.map((r) => r.minutes)) };
  });
}
