// A fair comparison of laptop reviewers (lib/fair.mjs, three-way.mjs and the
// run.mjs flags that feed them). No reviewer and no model runs here. The
// failure list is at the top of lib/fair.mjs; each test names the failures
// it guards. Also guarded here:
// 14. A pinned review answered by another model scores as a good review:
//     its sample, saved as one the run stopped while it ran, scores as failed.
// 15. The Antigravity reviewer is accepted for a build that has no driver,
//     and the run spends before anyone learns it: the probe says so in one line.
// 16. --three-way is mixed with flags that change what it compares, or
//     --model pins a reviewer the run does not use, or Codex is still refused
//     a pin.
// 17. The list price a wave's reviews cost is lost, or counted toward the cap.
// 18. Antigravity signed out, or pinned to a model agy does not list, is found
//     only when a review fails (lib/reviewers.mjs failure 7).
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { benchRoot, repoRoot } from "../lib/cases.mjs";
import { agyEffortOf, agyRawInput, agyRecount, buildReviewers, comparison, comparisonCsv, effortEnv, effortProblem, estimatePlans, listCapStop, listPriceUsd, parseModels, pinCheck, pinEnv, priceRatio, renderComparison, reviewCosts, THREE_WAY, tokensOf } from "../lib/fair.mjs";
import { laptopMetered, probeAntigravity } from "../lib/reviewers.mjs";
import { planJobs, runManifest, sampleRecord } from "../lib/runner.mjs";
import { aacrTruth, listCases, readCase, specCopy } from "../lib/suites.mjs";
import { newWave, reserve, settle, waveState } from "../lib/wave.mjs";
import { loadRun, scoreRun } from "../score.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const PRICES = JSON.parse(readFileSync(join(benchRoot, "outside/prices.json"), "utf8")).models;
// Round records as the drivers write them in usage.json (packages/review/src/agent-usage.ts).
const claudeRounds = { calls: [
  { callId: "claude-1", outcome: "ok", model: "claude-opus-5-5", inputTokens: 9321, outputTokens: 127, cacheReadTokens: 8379, cacheWriteTokens: 938, costUsd: 0.0117 },
  { callId: "claude-2", outcome: "ok", model: "claude-opus-5-5", inputTokens: 7689, outputTokens: 173, cacheReadTokens: 7621, cacheWriteTokens: 62, costUsd: 0.0183 },
] };
const codexRounds = { calls: [{ callId: "codex-1", outcome: "ok", model: null, inputTokens: 2000, outputTokens: 200, cacheReadTokens: 1200, thinkingTokens: 80, costUsd: null }] };
// agy's input_tokens leaves its cache reads out, and its output_tokens holds
// its thinking (docs/internal-reviewer-drivers.md); the driver adds the cache
// reads to the input and names the model agy's transcript named. These are
// the totals of the real staged review recorded there: agy reported 26230
// input and 12564 cache reads.
const agyRounds = { calls: [{ callId: "antigravity-1", outcome: "ok", model: "gemini-4-neon-high", inputTokens: 26230 + 12564, outputTokens: 17162, cacheReadTokens: 12564, thinkingTokens: 15035, costUsd: null }] };
// The two rounds of a real trial review (clean-python-feature, Antigravity,
// run 2026-11-21-a311e0d, report/usage.json), written before the driver added
// the cache reads: each round has more cache reads than input.
const agyRawRounds = { calls: [
  { callId: "finder:u1:local-1", outcome: "ok", model: "gemini-4-neon-high", inputTokens: 16474, outputTokens: 4222, costUsd: null, cacheReadTokens: 18521, thinkingTokens: 3608 },
  { callId: "finder:u1:contracts-1", outcome: "ok", model: "gemini-4-neon-high", inputTokens: 16926, outputTokens: 5124, costUsd: null, cacheReadTokens: 23834, thinkingTokens: 4360 },
] };

describe("one price for every reviewer (failures 1, 2, 3)", () => {
  it("2. splits Claude Code's input into fresh input, cache reads and cache writes, and reports no thinking it was not given", () => {
    expect(tokensOf(claudeRounds)).toEqual({ freshInput: 4 + 6, cacheRead: 8379 + 7621, cacheWrite: 938 + 62, output: 300, thinking: null });
  });

  it("2. keeps Codex's reasoning inside its output, and its cache writes unreported", () => {
    expect(tokensOf(codexRounds)).toEqual({ freshInput: 800, cacheRead: 1200, cacheWrite: null, output: 200, thinking: 80 });
  });

  it("2. takes Antigravity's cache reads out of its input, and keeps its thinking inside its output", () => {
    expect(tokensOf(agyRounds)).toEqual({ freshInput: 26230, cacheRead: 12564, cacheWrite: null, output: 17162, thinking: 15035 });
    // Gemini's output price includes thinking, so the 15035 thinking tokens are billed once, inside the 17162.
    const r = reviewCosts({ requested: "gemini-4-neon-high", usageRecord: agyRounds, prices: PRICES });
    expect(r.costs.priceModel).toBe("gemini-4-neon-high");
    expect(r.costs.listUsd).toBeCloseTo((26230 * 3 + 12564 * 0.15 + 17162 * 15) / 1e6, 12);
    expect(agyRawInput(agyRounds)).toBe(false);
  });

  it("2. finds an Antigravity record written with agy's own input, and counts it again with the cache reads in", () => {
    expect(agyRawInput(agyRawRounds)).toBe(true);
    // As recorded, the fresh input was 16474 + 16926 - 42355 below zero, so 0.
    expect(tokensOf(agyRawRounds).freshInput).toBe(0);
    const fixed = agyRecount(agyRawRounds);
    expect(fixed.calls.map((c) => c.inputTokens)).toEqual([16474 + 18521, 16926 + 23834]);
    expect(agyRawInput(fixed)).toBe(false);
    expect(tokensOf(fixed)).toEqual({ freshInput: 16474 + 16926, cacheRead: 18521 + 23834, cacheWrite: null, output: 4222 + 5124, thinking: 3608 + 4360 });
    const r = reviewCosts({ requested: "gemini-4-neon-high", usageRecord: fixed, prices: PRICES });
    expect(r.costs.listUsd).toBeCloseTo(((16474 + 16926) * 3 + (18521 + 23834) * 0.15 + (4222 + 5124) * 15) / 1e6, 12);
    expect(agyRecount(null)).toBeNull();
  });

  it("1, 2. prices each kind at its own rate and never bills thinking twice", () => {
    const rates = { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 };
    // 10 fresh at $4, 16000 cache reads at $0.20, 1000 cache writes at $5, 300 output at $20, per million.
    expect(listPriceUsd(tokensOf(claudeRounds), rates)).toBeCloseTo((10 * 4 + 16000 * 0.2 + 1000 * 5 + 300 * 20) / 1e6, 12);
    // No cache write rate: a cache write is billed as input. Thinking is part of the 200 output tokens.
    expect(listPriceUsd({ freshInput: 800, cacheRead: 1200, cacheWrite: 50, output: 200, thinking: 80 }, { input: 2, cachedInput: 0.1, output: 10 })).toBeCloseTo((800 * 2 + 1200 * 0.1 + 50 * 2 + 200 * 10) / 1e6, 12);
  });

  it("1h. prices a 1-hour cache write at the 1-hour rate, and a write with no split at the 1-hour rate too", () => {
    const rates = { input: 4, cachedInput: 0.2, cacheWrite: 5, cacheWrite1h: 8, output: 20 };
    const split = { calls: [{ outcome: "ok", model: "claude-opus-5-5", inputTokens: 4 + 8379 + 938, outputTokens: 127, cacheReadTokens: 8379, cacheWriteTokens: 938, cacheWrite5mTokens: 0, cacheWrite1hTokens: 938 }] };
    expect(tokensOf(split)).toMatchObject({ cacheWrite: 938, cacheWrite5m: 0, cacheWrite1h: 938 });
    expect(listPriceUsd(tokensOf(split), rates)).toBeCloseTo((4 * 4 + 8379 * 0.2 + 938 * 8 + 127 * 20) / 1e6, 12);
    // A mix: each part at its own rate.
    expect(listPriceUsd({ freshInput: 0, cacheRead: 0, cacheWrite: 300, cacheWrite5m: 100, cacheWrite1h: 200, output: 0 }, rates)).toBeCloseTo((100 * 5 + 200 * 8) / 1e6, 12);
    // Only a total: the higher 1-hour rate, never the 5-minute one.
    expect(listPriceUsd({ freshInput: 0, cacheRead: 0, cacheWrite: 938, output: 0 }, rates)).toBeCloseTo((938 * 8) / 1e6, 12);
  });

  it("3. leaves the price unknown when a model has no row, or a round did not report its input", () => {
    expect(reviewCosts({ requested: "no-such-model", usageRecord: claudeRounds, prices: PRICES }).costs.listUsd).toBeNull();
    const missing = { calls: [{ outcome: "ok", model: "gpt-6.1-sol", inputTokens: null, outputTokens: 5 }] };
    expect(tokensOf(missing).freshInput).toBeNull();
    expect(reviewCosts({ requested: "gpt-6.1-sol", usageRecord: missing, prices: PRICES }).costs.listUsd).toBeNull();
    expect(tokensOf(null)).toEqual({ freshInput: null, cacheRead: null, cacheWrite: null, output: null, thinking: null });
  });

  it("1. keeps the cost the reviewer reported apart from the list price", () => {
    const r = reviewCosts({ requested: "claude-opus-5-5", usageRecord: claudeRounds, reportedUsd: 0.03, prices: PRICES });
    expect(r.costs).toMatchObject({ reportedUsd: 0.03, priceModel: "claude-opus-5-5", priceFrom: "benchmark/outside/prices.json" });
    expect(r.costs.listUsd).toBeGreaterThan(0);
  });

  it("3. holds the three models' published list prices, each with its source and read date", () => {
    expect(PRICES["claude-opus-5-5"]).toMatchObject({ input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20, source: "https://platform.claude.com/docs/en/about-claude/pricing", readDate: "2026-11-21" });
    expect(PRICES["gemini-4-neon"]).toMatchObject({ input: 3, cachedInput: 0.15, output: 15, readDate: "2026-11-21" });
    expect(PRICES["gemini-4-neon"].source).toMatch(/^https:\/\//);
    // agy's id for the effort the comparison pins is priced at the model's own rates.
    for (const k of ["input", "cachedInput", "output"]) expect(PRICES["gemini-4-neon-high"][k]).toBe(PRICES["gemini-4-neon"][k]);
    expect(PRICES["gpt-6.1-sol"]).toMatchObject({ input: 2, cachedInput: 0.1, output: 10 });
    for (const m of Object.values(THREE_WAY.models)) expect(PRICES[m]).toBeDefined();
  });
});

describe("the model each reviewer is pinned to (failures 4, 5, 6)", () => {
  it("4. reads a bare --model as Claude Code's pin, and pairs as each reviewer's, in its own variable", () => {
    expect(parseModels("claude-opus-5-5")).toEqual({ claude: "claude-opus-5-5" });
    expect(parseModels("claude=claude-opus-5-5,codex=gpt-6.1-sol,antigravity=gemini-4-neon-medium")).toEqual(THREE_WAY.models);
    expect(pinEnv(THREE_WAY.models)).toEqual({ ANTHROPIC_MODEL: "claude-opus-5-5", OPENQODEX_CODEX_MODEL: "gpt-6.1-sol", OPENQODEX_ANTIGRAVITY_MODEL: "gemini-4-neon-medium" });
    expect(() => parseModels("cursor=x")).toThrow(/names one of claude, codex, antigravity/);
    expect(() => parseModels("codex=a,codex=b")).toThrow(/twice/);
  });

  it("5, 6. calls a review answered by its pin a match, by another a mismatch, and one that names no model not reported", () => {
    expect(pinCheck({ requested: "claude-opus-5-5", usageRecord: claudeRounds }).check).toBe("match");
    expect(pinCheck({ requested: "claude-opus-5", usageRecord: claudeRounds })).toEqual({ requested: "claude-opus-5", served: ["claude-opus-5-5"], check: "mismatch" });
    const mixed = { calls: [...claudeRounds.calls, { outcome: "ok", model: "claude-haiku-5-5", inputTokens: 1, outputTokens: 1 }] };
    expect(pinCheck({ requested: "claude-opus-5-5", usageRecord: mixed }).check).toBe("mismatch");
    expect(pinCheck({ requested: "gpt-6.1-sol", usageRecord: codexRounds }).check).toBe("not reported");
    expect(pinCheck({ requested: "gemini-4-neon-high", usageRecord: agyRounds }).check).toBe("match");
    expect(pinCheck({ requested: "gemini-4-neon-xhigh", usageRecord: agyRounds })).toEqual({ requested: "gemini-4-neon-xhigh", served: ["gemini-4-neon-high"], check: "mismatch" });
    // A session whose init event named no model: the driver names none, so the check says not reported.
    expect(pinCheck({ requested: "gemini-4-neon-high", usageRecord: { calls: [{ ...agyRounds.calls[0], model: null }] } }).check).toBe("not reported");
    expect(pinCheck({ usageRecord: claudeRounds }).check).toBe("not pinned");
  });

  it("14. scores a review answered by another model than its pin as failed", () => {
    const c = readCase(listCases({ suite: "aacr", subset: "dev-smoke" })[0]);
    const out = join(tempDir("oq-fair-run-"), "run");
    const { jobs } = planJobs({ cases: [c.name], caseIds: { [c.name]: c.id }, reviewers: ["claude"], graph: ["on"], repeat: 1 });
    const job = jobs[0];
    const dir = join(out, "samples", c.name, job.config, "1");
    mkdirSync(join(dir, "report"), { recursive: true });
    mkdirSync(join(out, "cases"));
    const comment = (n) => ({ path: "src/app.ts", from_line: 10 * n, to_line: 10 * n + 2, side: "right", note: `comment ${n}`, category: "Code Defect", context: "Diff Level", is_ai_comment: false, source_model: "" });
    writeFileSync(join(out, "cases", `${c.name}.json`), JSON.stringify(specCopy(c, aacrTruth({ comments: Array.from({ length: c.truthCount.accepted }, (_, i) => comment(i + 1)) }, null))));
    const settings = { runId: "fair", mode: "review", path: "laptop", suite: "aacr", split: "dev", splitHash: c.splitHash, cases: [c.name], caseIds: [c.id], caseHashes: { [c.name]: c.hash }, configs: [job.config], repeat: 1, concurrency: 1 };
    writeFileSync(join(out, "manifest.json"), JSON.stringify(runManifest({ startedAt: "t", settings, jobs })));
    const report = { version: 1, kind: "review", verdict: "passed", findings: [], outside_change: [], dropped: [], scanners: [], impact: { status: "ok" }, completion: { status: "complete", missing: [], reviewer: { duration_ms: 1000, rounds: 1, usage: { turns: 1, input_tokens: 10, output_tokens: 10, cost_usd: 0.25 } } } };
    // As run.mjs saves it: the run halts on the mismatch first, so the sample carries why.
    const fair = reviewCosts({ requested: "claude-opus-5", usageRecord: claudeRounds, prices: PRICES });
    const why = "pinned to claude-opus-5, and its usage record names claude-opus-5-5";
    const row = { ...sampleRecord({ usageRecord: claudeRounds, job, attempt: 1, result: { code: 0, wallMs: 1000 }, report, who: null, startedAt: "t", failure: null, stopped: why }), ...fair, status: "failed", failure: why };
    writeFileSync(join(dir, "sample.json"), JSON.stringify(row));
    writeFileSync(join(dir, "report", "report.json"), JSON.stringify(report));
    expect(scoreRun(loadRun(out)).score.byConfig[job.config].population).toMatchObject({ planned: 1, complete: 0, failed: 1 });
  });
});

describe("the run's caps and probes (failures 7, 15, 17)", () => {
  it("7. stops the next launch when the spend so far plus the median review would pass --max-list-usd", () => {
    expect(listCapStop({ cap: null, listUsd: [100] })).toBeNull();
    expect(listCapStop({ cap: 1, listUsd: [] })).toBeNull();
    expect(listCapStop({ cap: 1, listUsd: [0.3, 0.3] })).toBeNull();
    expect(listCapStop({ cap: 1, listUsd: [0.3, 0.3, 0.3] })).toMatch(/--max-list-usd \$1\.00: \$0\.90 spent at list price, and a review costs about \$0\.30/);
    // A review with no list price counts as nothing spent, never as a reason to stop.
    expect(listCapStop({ cap: 1, listUsd: [null, null] })).toBeNull();
  });

  it("15. refuses Antigravity in one line when the build under test has no driver for it", async () => {
    const dist = tempDir("oq-fair-dist-");
    writeFileSync(join(dist, "lib.js"), 'var REVIEWER_NAMES = ["claude", "codex", "cursor"];\n');
    expect(buildReviewers(join(dist, "bin.js"))).toEqual(["claude", "codex", "cursor"]);
    const p = await probeAntigravity({ cli: join(dist, "bin.js") });
    expect(p.ok).toBe(false);
    expect(p.text).toMatch(/^the build under test has no Antigravity reviewer driver \(it knows claude, codex, cursor\)/);
    expect(buildReviewers(join(tempDir("oq-fair-empty-"), "bin.js"))).toBeNull();
  });

  // A stand-in `agy` (the reviewer, never a model call): --version, and
  // `models` as agy 1.5.13 prints it signed in, or its sign-in error. It
  // refuses to list when a Gemini key reaches it, which the driver drops.
  // A --print call answers as agy 1.5.13 does with --output-format json and
  // writes the conversation's transcript under HOME, its model step naming
  // `served` (the --model asked for when unset, null for no model).
  function agyStandIn({ signedIn = true, served } = {}) {
    const dir = tempDir("oq-fair-agy-");
    const listing = "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n";
    writeFileSync(join(dir, "agy"), [
      `#!${process.execPath}`,
      'if (process.argv[2] === "--version") { console.log("1.5.13"); process.exit(0); }',
      'if (process.env.GEMINI_API_KEY) process.exit(9);',
      'if (process.argv[2] === "--print") {',
      '  const fs = require("node:fs");',
      '  const logs = require("node:path").join(process.env.HOME, ".gemini/antigravity-cli/brain/c-1/.system_generated/logs");',
      '  fs.mkdirSync(logs, { recursive: true });',
      `  const served = ${served === undefined ? 'process.argv[process.argv.indexOf("--model") + 1]' : JSON.stringify(served)};`,
      '  fs.writeFileSync(logs + "/transcript.jsonl", [{ step_index: 0, source: "USER_EXPLICIT" }, { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", ...(served ? { model: served } : {}) }].map((x) => JSON.stringify(x)).join("\\n") + "\\n");',
      '  console.log(JSON.stringify({ conversation_id: "c-1", status: "SUCCESS", response: "ok\\n", num_turns: 1 }));',
      '  process.exit(0);',
      '}',
      'if (process.argv[2] !== "models") process.exit(9);',
      'process.stderr.write("Fetching available models...\\n");',
      signedIn ? `process.stdout.write(${JSON.stringify(listing)});` : 'process.stderr.write("Error: Please sign in to view available models. Launch the CLI without arguments to sign in.\\n"); process.exit(1);',
      "",
    ].join("\n"));
    chmodSync(join(dir, "agy"), 0o755);
    const dist = tempDir("oq-fair-dist-");
    writeFileSync(join(dist, "lib.js"), 'var REVIEWER_NAMES = ["claude", "codex", "antigravity", "cursor"];\n');
    return { env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, GEMINI_API_KEY: "test-placeholder" }, cli: join(dist, "bin.js") };
  }

  it("18. checks Antigravity's sign-in with agy models, and that it lists the pin, in the reviewer's environment", async () => {
    const signedIn = agyStandIn();
    // The model is the one agy's transcript names for the probe call, not the one asked for.
    expect(await probeAntigravity({ ...signedIn, model: "gemini-4-neon-high" })).toEqual({ ok: true, blocked: false, version: "1.5.13", model: "gemini-4-neon-high", text: "ok" });
    expect(await probeAntigravity({ ...agyStandIn({ served: "gemini-3.8-flash-low" }), model: "gemini-4-neon-high" })).toMatchObject({ ok: true, model: "gemini-3.8-flash-low" });
    const unnamed = await probeAntigravity({ ...agyStandIn({ served: null }), model: "gemini-4-neon-high" });
    expect(unnamed).toMatchObject({ ok: false, model: null });
    expect(unnamed.text).toBe("agy answered the probe call (conversation c-1) but its transcript names no model, so the model that answered cannot be recorded");
    const unlisted = await probeAntigravity({ ...signedIn, model: "gemini-4-neon" });
    expect(unlisted.ok).toBe(false);
    expect(unlisted.text).toBe("agy models does not list the pinned model gemini-4-neon (it lists gemini-4-neon-high, gemini-4-neon-xhigh)");
    const out = await probeAntigravity({ ...agyStandIn({ signedIn: false }), model: "gemini-4-neon-high" });
    expect(out).toMatchObject({ ok: false, blocked: true, version: "1.5.13" });
    expect(out.text).toBe("agy models failed, so Antigravity is not signed in: Error: Please sign in to view available models. Launch the CLI without arguments to sign in.");
  });

  it("17. counts Antigravity on a Google login as not metered, and with a Gemini key as metered", () => {
    expect(laptopMetered("antigravity", { PATH: "/usr/bin" })).toBe(false);
    expect(laptopMetered("antigravity", { GEMINI_API_KEY: "test-placeholder" })).toBe(true);
  });

  it("17. keeps a run's list price on its settle line and in the status, and never in the cap", () => {
    const root = tempDir("oq-fair-wave-");
    const wave = newWave("wl", { root });
    reserve(wave, { id: "subscription-run", path: "run", forecastUsd: 0, metered: false });
    settle(wave, "subscription-run", 3, { listUsd: 7.5 });
    const last = readFileSync(wave.file, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
    expect(last).toMatchObject({ kind: "settle", actualUsd: 3, metered: false, listUsd: 7.5 });
    expect(waveState(wave)).toMatchObject({ settledUsd: 0, unmeteredUsd: 3, listUsd: 7.5, roomUsd: 10 });
  });
});

describe("run.mjs flags for the comparison (failure 16)", () => {
  const run = (args) => spawnSync(process.execPath, [join(benchRoot, "run.mjs"), ...args], { cwd: repoRoot, encoding: "utf8", timeout: 60_000 });

  it("refuses --three-way with flags that change what it compares, and lets --reviewers name some of its reviewers", () => {
    const p = run(["--three-way", "--model", "claude=claude-opus-5", "--max-usd", "1", "--max-minutes", "1"]);
    expect(p.status).toBe(2);
    expect(p.stderr).toContain("--model: --three-way names the models, the efforts and the graph setting itself (claude claude-opus-5-5 at medium effort, codex gpt-6.1-sol at medium effort, antigravity gemini-4-neon-medium at medium effort, graph on)");
    const other = run(["--three-way", "--reviewers", "claude,control", "--max-usd", "1", "--max-minutes", "1"]);
    expect(other.status).toBe(2);
    expect(other.stderr).toContain("--reviewers control: --three-way runs some of claude, codex, antigravity");
    // One reviewer of the preset is accepted: the next rule it meets is the wave's.
    const one = run(["--three-way", "--reviewers", "codex", "--max-usd", "1", "--max-minutes", "1"]);
    expect(one.status).toBe(2);
    expect(one.stderr).toMatch(/^--wave <id> is required/);
  });

  it("refuses a pin on a reviewer the run does not use, and no longer refuses a Codex pin", () => {
    const unused = run(["--reviewers", "claude", "--model", "antigravity=gemini-4-neon-high", "--max-usd", "1", "--max-minutes", "1"]);
    expect(unused.status).toBe(2);
    expect(unused.stderr).toContain("--model pins antigravity, which this run does not review with");
    // The next rule a run without --wave meets is the wave's, not a refusal of the pin.
    const codex = run(["--reviewers", "codex", "--model", "codex=gpt-6.1-sol", "--max-usd", "1", "--max-minutes", "1"]);
    expect(codex.status).toBe(2);
    expect(codex.stderr).not.toMatch(/--model cannot be used with Codex/);
    expect(codex.stderr).toMatch(/^--wave <id> is required/);
  });
});

describe("the effort each reviewer is pinned to (failure 8)", () => {
  it("8. pins every reviewer of the preset at medium, Claude Code and Codex through their own variables and Antigravity through its model id", () => {
    expect(THREE_WAY.efforts).toEqual({ claude: "medium", codex: "medium", antigravity: "medium" });
    expect(effortEnv(THREE_WAY.efforts)).toEqual({ OPENQODEX_CLAUDE_EFFORT: "medium", OPENQODEX_CODEX_EFFORT: "medium" });
    expect(agyEffortOf(THREE_WAY.models.antigravity)).toBe("medium");
    expect(effortProblem(THREE_WAY.efforts, THREE_WAY.models)).toBeNull();
  });

  it("8. refuses a Claude Code effort it would ignore, a Codex effort that is not a word, and an Antigravity effort its model id does not name", () => {
    expect(effortProblem({ claude: "bogus" }, {})).toBe("Claude Code takes the effort low, medium, high, xhigh, max, not bogus");
    expect(effortProblem({ codex: 'medium"' }, {})).toMatch(/^Codex's effort is a plain word/);
    expect(effortProblem({ antigravity: "medium" }, { antigravity: "gemini-4-neon-high" })).toBe("Antigravity's effort is part of its model id, and gemini-4-neon-high does not name medium");
  });
});

describe("the comparison's tables (failures 8 to 12)", () => {
  const rules = (version, hash = "h1") => ({ version, hash });
  const byConfig = (recallHit) => ({ population: { planned: 2, complete: 2, failed: 0, incomplete: 0, unstarted: 0, retries: 1 }, issueRecall: { all: { hit: recallHit, of: 4 } }, precision: { lower: { hit: 1, of: 3 }, upper: { hit: 2, of: 3 } }, controls: { hit: 1, of: 1 }, wallMs: { n: 2, mean: 60_000, median: 55_000 } });
  const row = (config, attempt, listUsd, tokens = {}, pin = { check: "match" }) => ({ config, attempt, costs: { listUsd, reportedUsd: null }, tokens: { freshInput: 10, cacheRead: null, cacheWrite: null, output: 5, thinking: null, ...tokens }, pin });
  const runOf = (name, suite, version, configs, rows, hash) => ({ name, manifest: { suite, pins: THREE_WAY.models }, score: { suite, split: "dev", rules: rules(version, hash), byConfig: Object.fromEntries(configs.map((c) => [c, byConfig(2)])) }, rows });

  it("8. refuses runs scored under different scoring rules", () => {
    const c = comparison([runOf("a", "planted", 13, ["claude-graph-on"], []), runOf("b", "aacr", 12, ["codex-graph-on"], [])]);
    expect(c.problems[0]).toMatch(/^the runs were scored under different scoring rules \(a: version 13, hash h1; b: version 12, hash h1\)/);
    expect(comparison([runOf("a", "planted", 13, ["claude-graph-on"], [], "h1"), runOf("b", "aacr", 13, ["codex-graph-on"], [], "h2")]).problems).toHaveLength(1);
  });

  it("9, 10. refuses a review answered by another model, and one suite and configuration in two runs", () => {
    const bad = runOf("a", "planted", 13, ["claude-graph-on"], [{ ...row("claude-graph-on", 1, 1), jobId: "planted/x@1/claude-graph-on/1", pin: { check: "mismatch", requested: "claude-opus-5-5", served: ["claude-opus-5"] } }]);
    expect(comparison([bad]).problems).toEqual(["a: planted/x@1/claude-graph-on/1 was answered by claude-opus-5, not its pin claude-opus-5-5"]);
    const twice = comparison([runOf("a", "planted", 13, ["codex-graph-on"], []), runOf("b", "planted", 13, ["codex-graph-on"], [])]);
    expect(twice.problems).toEqual(["planted/codex-graph-on is in both a and b; compare one run per suite and configuration"]);
  });

  it("11, 12. sums each token kind over the reviews that report it, prices per first attempt and totals every attempt", () => {
    const rows = [row("codex-graph-on", 1, 0.2, { cacheRead: 100, thinking: 4 }), row("codex-graph-on", 1, 0.4), row("codex-graph-on", 2, 0.1)];
    const c = comparison([runOf("a", "aacr", 13, ["codex-graph-on"], rows)]);
    expect(c.problems).toEqual([]);
    const r = c.suites.aacr[0];
    expect(r).toMatchObject({ reviewer: "codex", model: "gpt-6.1-sol", retries: 1, recall: { hit: 2, of: 4 }, cleanRate: { hit: 1, of: 1 }, wallMs: { mean: 60_000, median: 55_000 } });
    expect(r.tokens.cacheRead).toEqual({ total: 100, reviews: 1, mean: 100 });
    expect(r.tokens.cacheWrite).toEqual({ total: null, reviews: 0, mean: null });
    expect(r.listUsd.perReview).toBeCloseTo(0.3, 12);
    expect(r.listUsd.total).toBeCloseTo(0.7, 12);
    expect(r.listUsd).toMatchObject({ priced: 2, of: 2, attempts: 3 });
    const md = renderComparison(c);
    expect(md).toContain("## aacr");
    expect(md).toContain("| gpt-6.1-sol (codex) | 2 | 2/4 (50.0%) | 1/3 (33.3%) to 2/3 (66.7%) | 1/1 (100.0%) | 60 s | 55 s | 0 | 0 | 1 |");
    expect(md).toContain("not reported");
    const csv = comparisonCsv(c).trim().split("\n");
    expect(csv).toHaveLength(2);
    expect(csv[1].startsWith("aacr,a,codex-graph-on,codex,gpt-6.1-sol,dev,13,2,2,0,0,0,1,2,4,1,2,3,1,1,60000,55000,10,100,,5,4,0.3")).toBe(true);
  });
});

describe("runs of one reviewer each, joined (failure 13)", () => {
  const byConfig = { population: { planned: 1, complete: 1, failed: 0, incomplete: 0, unstarted: 0, retries: 0 }, issueRecall: { all: { hit: 1, of: 1 } }, precision: {}, wallMs: { n: 1, mean: 1000, median: 1000 } };
  const calls = (lat) => lat.map((latencyMs, i) => ({ latencyMs, ttftMs: i === 0 ? 400 : null, toolMsBefore: i === 0 ? null : 100 }));
  const sample = (config, lat, attempt = 1) => ({ config, attempt, costs: { listUsd: 0.1 }, tokens: {}, pin: { check: "match" }, calls: calls(lat), callStats: { count: lat.length, modelMs: lat.reduce((a, b) => a + b, 0), toolMs: 100 * (lat.length - 1) } });
  const runOf = (name, reviewer, rows) => ({ name, manifest: { suite: "planted", pins: { [reviewer]: THREE_WAY.models[reviewer] }, efforts: { [reviewer]: "medium" } }, score: { suite: "planted", rules: { version: 13, hash: "h" }, byConfig: { [`${reviewer}-graph-on`]: byConfig } }, rows });

  it("13. one table from a Claude Code run and a Codex run, with calls per review, per-call latency and the model's share of the time", () => {
    const c = comparison([runOf("opus", "claude", [sample("claude-graph-on", [1000, 3000])]), runOf("sol", "codex", [sample("codex-graph-on", [2000, 2000, 5000]), { ...sample("codex-graph-on", [9000]), attempt: 2 }]), runOf("old", "antigravity", [{ config: "antigravity-graph-on", attempt: 1, costs: {}, tokens: {}, pin: { check: "match" } }])]);
    expect(c.problems).toEqual([]);
    const [agy, claude, codex] = c.suites.planted;
    expect(claude.calls).toEqual({ reviews: 1, perReview: { mean: 2, median: 2 }, latencyMs: { mean: 2000, median: 2000, p90: 3000 }, ttftMsMedian: 400, modelShare: 4000 / 4100 });
    expect(codex.calls.perReview).toEqual({ mean: 3, median: 3 });
    expect(codex.calls.latencyMs.p90).toBe(5000);
    expect(agy.calls).toMatchObject({ reviews: 0, perReview: { mean: null } });
    const md = renderComparison(c);
    expect(md).toContain("| claude-opus-5-5 (claude, medium effort) | 2.0 | 2.0 | 2.0 s | 2.0 s | 3.0 s | 0.4 s | 98% | 1 of 1 |");
    expect(md).toContain("| gemini-4-neon-medium (antigravity, medium effort) | not measured |");
  });
});

describe("the estimate (failure 13)", () => {
  it("13. counts the comparison's reviews and scales the measured Claude Code review by each model's list price", () => {
    expect(priceRatio(PRICES["gpt-6.1-sol"], PRICES["claude-opus-5-5"])).toBeCloseTo(0.5, 12);
    expect(priceRatio(PRICES["gemini-4-neon"], PRICES["claude-opus-5-5"])).toBeCloseTo(0.75, 12);
    const plans = [{ name: "full", suites: [{ suite: "planted", cases: 21, repeat: 2 }, { suite: "aacr", cases: 28, repeat: 2 }] }, { name: "trial", suites: [{ suite: "planted", cases: 5, repeat: 1 }] }];
    const [full, trial] = estimatePlans({ plans, perReview: { planted: { usd: 0.4, seconds: 60 }, aacr: { usd: 1.5, seconds: 170 } }, prices: PRICES, seconds: { codex: { planted: 50 } } });
    expect(full.reviews).toBe(3 * (42 + 56));
    expect(full.rows.map((r) => [r.reviewer, r.reviews])).toEqual([["claude", 98], ["codex", 98], ["antigravity", 98]]);
    const opus = 42 * 0.4 + 56 * 1.5;
    expect(full.rows[0].usd).toBeCloseTo(opus, 9);
    expect(full.rows[1].usd).toBeCloseTo(opus * 0.5, 9);
    expect(full.rows[2].usd).toBeCloseTo(opus * 0.75, 9);
    expect(full.usd).toBeCloseTo(opus * 2.25, 9);
    expect(full.rows[1].minutes).toBeCloseTo((42 * 50 + 56 * 170) / 60, 9);
    expect(trial.rows.map((r) => r.reviews)).toEqual([5, 5, 5]);
    // With no measured cost for a suite there is no estimate, never a zero.
    expect(estimatePlans({ plans: [plans[1]], perReview: {}, prices: PRICES })[0].usd).toBeNull();
  });

  it("13. the estimate command prints the comparison and the trial and spends nothing", () => {
    const p = spawnSync(process.execPath, [join(benchRoot, "three-way.mjs"), "--estimate"], { cwd: repoRoot, encoding: "utf8", timeout: 60_000 });
    expect(p.status).toBe(0);
    expect(p.stdout).toMatch(/^Estimate only: nothing runs and nothing is spent\./);
    expect(p.stdout).toMatch(/The comparison: planted \(\d+ cases\) and AACR held-out test \(\d+ usable cases/);
    expect(p.stdout).toMatch(/A trial: 5 planted cases, once each: 15 reviews/);
  });
});
