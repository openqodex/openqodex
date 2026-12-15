// Failure cases guarded for read-only benchmark/diagnostics.mjs ($0 model spend):
// 1. Per-stage attrition funnel miscounts planned, healthy, scanner/finder
//    candidates, pre-verify folded items, verifier outcomes, or shown tiers.
// 2. Role-level cost and timing breakdown conflates cumulative model work with
//    wall time, or misclassifies assembly/finder/verifier roles.
// 3. Martian claim-splitting and FP breakdown drops multi-candidate splits or
//    fails to join official FPs back to finding tier/origin/severity.
// 4. Paired per-PR diff pairs reviews with mismatched case hashes or models,
//    or loses gained/lost golden IDs, FP delta, or missing pairs.
// 5. Running diagnostics.mjs mutates any file in the run or baseline folders.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  computeFunnel,
  computeMartianBreakdown,
  computePairedDiff,
  computeRoleCosts,
  loadMartianEval,
  loadRunDiagnostics,
  renderDiagnostics,
  roleBucket,
} from "../diagnostics.mjs";
import { benchRoot } from "../lib/cases.mjs";
import { findingId } from "../lib/score.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const writeJson = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`); };
const listFiles = (dir) => readdirSync(dir, { recursive: true }).map((p) => String(p)).filter((p) => statSync(join(dir, p)).isFile()).sort();

function buildSyntheticRun({
  runId,
  model = "claude-opus-5-5",
  cases,
  evalDir = null,
}) {
  const dir = tempDir(`oq-diag-${runId}-`);
  const config = "claude-graph-on";
  const jobs = cases.map((c) => ({
    jobId: `${c.caseId}/${config}/${c.repeat ?? 1}`,
    caseId: c.caseId,
    config,
    repeat: c.repeat ?? 1,
  }));
  writeJson(join(dir, "manifest.json"), {
    version: 3,
    runId,
    suite: "martian",
    split: "test",
    configs: [config],
    repeat: 1,
    cases: cases.map((c) => c.name),
    caseIds: cases.map((c) => c.caseId),
    caseHashes: Object.fromEntries(cases.map((c) => [c.name, c.hash])),
    reviewers: { claude: { version: "2.1.0", model } },
    jobs,
  });

  const benchmarkData = {};
  const candidatesJson = {};
  const evalCandidates = [];
  const evalMatches = [];

  for (const c of cases) {
    const attemptDir = join(dir, "samples", c.name, config, String(c.repeat ?? 1));
    const reportDir = join(attemptDir, "report");
    writeJson(join(attemptDir, "sample.json"), {
      jobId: `${c.caseId}/${config}/${c.repeat ?? 1}`,
      caseId: c.caseId,
      case: c.name,
      config,
      reviewer: "claude",
      repeat: c.repeat ?? 1,
      attempt: 1,
      status: c.status ?? "complete",
      model,
      modelStatus: "known",
      wallMs: c.wallMs ?? 20_000,
      reviewerMs: c.reviewerMs ?? 15_000,
      timings: c.timings ?? { change_ms: 500, scan_ms: 2000, graph_ms: 1500, brief_ms: 800, reviewer_ms: 15_000, finalize_ms: 200, total_ms: 20_000 },
    });
    const report = {
      version: 1,
      kind: "review",
      findings: c.findings ?? [],
      observations: c.observations ?? [],
      possible: c.possible ?? [],
      outside_change: [],
      low_confidence: c.lowConfidence ?? [],
      completion: { status: c.status ?? "complete", reviewer: { duration_ms: c.reviewerMs ?? 15_000 } },
      timings: c.timings ?? { change_ms: 500, scan_ms: 2000, graph_ms: 1500, brief_ms: 800, reviewer_ms: 15_000, finalize_ms: 200, total_ms: 20_000 },
    };
    writeJson(join(reportDir, "report.json"), report);
    if (c.verdicts) writeJson(join(reportDir, "verdicts.json"), c.verdicts);
    if (c.sessions) writeJson(join(reportDir, "reviewer.json"), { driver: "claude", sessions: c.sessions });
    if (c.calls) writeJson(join(reportDir, "usage.json"), { calls: c.calls });

    if (c.martian) {
      const tool = `openqodex-cli-claude-r${c.repeat ?? 1}`;
      const shown = [
        ...(c.findings ?? []).map((f) => ({ ...f, tier: "finding" })),
        ...(c.observations ?? []).map((f) => ({ ...f, tier: "observation" })),
        ...(c.possible ?? []).map((f) => ({ ...f, tier: "possible" })),
      ];
      const fids = shown.map((f) => findingId(c.caseId, f));
      benchmarkData[c.martian.prUrl] = {
        golden_comments: c.martian.golden ?? [],
        openqodex: { caseId: c.caseId, case: c.name },
        reviews: [{
          tool,
          pr_url: c.martian.prUrl,
          review_comments: shown.map((f) => ({ path: f.file_path, line: f.line_number, body: f.title })),
          openqodex: { caseId: c.caseId, case: c.name, config, repeat: c.repeat ?? 1, findingIds: fids },
        }],
      };
      const resolvedCands = c.martian.candidates.map((mc, idx) => ({
        candidateId: `${c.martian.prUrl}#${idx}`,
        prUrl: c.martian.prUrl,
        sourceFindingIds: mc.findingIndices.map((fi) => fids[fi]),
        extractedText: mc.text,
        officialFp: mc.officialFp,
        dedupGroup: mc.dedupGroup,
      }));
      candidatesJson[c.martian.prUrl] = { [tool]: resolvedCands.map((rc) => ({ text: rc.extractedText })) };
      evalCandidates.push(...resolvedCands);
      for (const m of c.martian.matches ?? []) {
        evalMatches.push({ candidateId: `${c.martian.prUrl}#${m.candIndex}`, goldenId: `${c.caseId}#${m.golden}`, verdict: "match", confidence: 0.9 });
      }
    }
  }

  const targetEvalDir = evalDir ?? join(dir, "outside", "martian");
  if (Object.keys(benchmarkData).length > 0) {
    writeJson(join(targetEvalDir, "benchmark_data.json"), benchmarkData);
    writeJson(join(targetEvalDir, "work", "results", "gpt-5.2", "candidates.json"), candidatesJson);
    const tp = new Set(evalMatches.map((m) => m.goldenId)).size;
    const fp = new Set(evalCandidates.filter((c) => c.officialFp).map((c) => JSON.stringify([c.prUrl, c.extractedText]))).size;
    const totalGold = Object.values(benchmarkData).reduce((n, e) => n + e.golden_comments.length, 0);
    const fn = Math.max(0, totalGold - tp);
    const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
    const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    const core = { precision, recall, f1, fbeta: f1, tp, fp, fn, prs: Object.keys(benchmarkData).length };
    writeJson(join(targetEvalDir, "openqodex-cli-claude-r1", "evaluation.json"), {
      version: 1,
      toolName: "openqodex-cli-claude-r1",
      config,
      repeat: 1,
      candidates: evalCandidates,
      matches: evalMatches,
      totals: { beta: 1, strict: core, core, all: core },
    });
  }
  return { dir, evalDir: targetEvalDir };
}

const makeFinding = (title, extra = {}) => ({
  origin: "agent",
  severity: "major",
  category: "bug",
  file_path: "src/a.ts",
  line_number: 10,
  line_end: 10,
  title,
  problem: `${title} problem.`,
  consequence: `${title} consequence.`,
  fix: `${title} fix.`,
  ...extra,
});

describe("benchmark/diagnostics.mjs", () => {
  it("classifies role prefixes cleanly with assembly (including retries) before verifier", () => {
    expect(roleBucket("finder:u1:local")).toBe("finder");
    expect(roleBucket("verifier:1")).toBe("verifier");
    expect(roleBucket("verifier:1:assembly1")).toBe("assembly");
    expect(roleBucket("verifier:1:assembly1:retry1")).toBe("assembly");
    expect(roleBucket("primary")).toBe("other");
  });

  it("reconciles attrition funnel, role costs vs wall time, Martian claim-splitting/FP breakdown, and paired per-PR diff without writing files", () => {
    const fSplit = makeFinding("Double bug in parser", { origin: "agent", severity: "critical" });
    const fObs = makeFinding("Rename helper variable", { origin: "agent", severity: "minor", line_number: 20, line_end: 20 });
    const fPoss = makeFinding("Possible stale cache", { origin: "scanner", severity: "major", line_number: 30, line_end: 30, consequence: "", fix: "", notes: ["verifier could not disprove or confirm"] });

    const externalEvalDir = tempDir("oq-diag-martian-eval-");
    const candidate = buildSyntheticRun({
      runId: "2026-12-15-cand",
      evalDir: externalEvalDir,
      cases: [
        {
          name: "pr-one",
          caseId: "martian/pr-one@aaaaaaaa",
          hash: "a".repeat(64),
          wallMs: 25_000,
          reviewerMs: 20_000,
          timings: { change_ms: 400, scan_ms: 2100, graph_ms: 1500, brief_ms: 800, reviewer_ms: 20_000, finalize_ms: 200, total_ms: 25_000 },
          findings: [fSplit],
          observations: [fObs],
          possible: [fPoss],
          lowConfidence: [{ title: "Weak hunch", file_path: "src/a.ts", confidence: 0.4, floor: 0.7 }],
          verdicts: [
            { id: "s1", kind: "scanner", by: "verifier:1", verdict: "confirmed", folded_into: null, outcome: "possible" },
            { id: "f1", kind: "finder", by: "verifier:1", verdict: "confirmed", folded_into: null, outcome: "finding" },
            { id: "f1:folded1", kind: "finder", by: null, verdict: null, folded_into: "f1", outcome: "duplicate" },
            { id: "f2", kind: "finder", by: "verifier:1", verdict: "refuted", folded_into: null, outcome: "refuted" },
            { id: "f3", kind: "finder", by: "verifier:1", verdict: "duplicate", folded_into: null, outcome: "duplicate" },
            { id: "f4", kind: "finder", by: "verifier:1", verdict: "unresolved", folded_into: null, outcome: "low_confidence" },
          ],
          sessions: [
            { role: "finder:u1:local", rounds: 1, usage: { turns: 3, input_tokens: 1000, output_tokens: 200, cost_usd: 0.05 }, failure: null },
            { role: "finder:u2:local", rounds: 1, usage: { turns: 2, input_tokens: 800, output_tokens: 150, cost_usd: 0.04 }, failure: null },
            { role: "verifier:1", rounds: 1, usage: { turns: 4, input_tokens: 2000, output_tokens: 300, cost_usd: 0.08 }, failure: null },
            { role: "verifier:1:assembly1", rounds: 1, usage: { turns: 1, input_tokens: 400, output_tokens: 100, cost_usd: 0.02 }, failure: null },
          ],
          calls: [
            { callId: "c1", reviewer: "finder:u1:local", purpose: "find", inputTokens: 1000, outputTokens: 200, costUsd: 0.05, outcome: "ok", durationMs: 12_000 },
            { callId: "c2", reviewer: "finder:u2:local", purpose: "find", inputTokens: 800, outputTokens: 150, costUsd: 0.04, outcome: "ok", durationMs: 11_000 },
            { callId: "c3", reviewer: "verifier:1", purpose: "verify", inputTokens: 2000, outputTokens: 300, costUsd: 0.08, outcome: "ok", durationMs: 14_000 },
            { callId: "c4", reviewer: "verifier:1:assembly1", purpose: "correction", inputTokens: 400, outputTokens: 100, costUsd: 0.02, outcome: "ok", durationMs: 3_000 },
          ],
          martian: {
            prUrl: "https://github.com/example/repo/pull/1",
            golden: [{ comment: "g1" }, { comment: "g2" }],
            // fSplit (index 0) splits into 3 extracted candidates (2 share dedupGroup 0, 1 is an FP); fObs (index 1) is an FP; fPoss (index 2) is an FP.
            candidates: [
              { findingIndices: [0], text: "Parser crash part A", officialFp: false, dedupGroup: 0 },
              { findingIndices: [0], text: "Parser crash part B", officialFp: false, dedupGroup: 0 },
              { findingIndices: [0], text: "Unrelated parser note", officialFp: true, dedupGroup: 1 },
              { findingIndices: [1], text: "Rename helper variable", officialFp: true, dedupGroup: 2 },
              { findingIndices: [2], text: "Possible stale cache", officialFp: true, dedupGroup: 3 },
            ],
            matches: [
              { candIndex: 0, golden: "g1" },
              { candIndex: 1, golden: "g2" },
            ],
          },
        },
        {
          name: "pr-hash-changed",
          caseId: "martian/pr-hash-changed@bbbbbbbb",
          hash: "b".repeat(64),
          findings: [],
          verdicts: [],
          sessions: [],
          calls: [],
        },
        {
          name: "pr-cand-only",
          caseId: "martian/pr-cand-only@cccccccc",
          hash: "c".repeat(64),
          findings: [],
          verdicts: [],
          sessions: [],
          calls: [],
        },
      ],
    });

    const baseline = buildSyntheticRun({
      runId: "2026-12-14-base",
      cases: [
        {
          name: "pr-one",
          caseId: "martian/pr-one@aaaaaaaa",
          hash: "a".repeat(64),
          findings: [fSplit],
          martian: {
            prUrl: "https://github.com/example/repo/pull/1",
            golden: [{ comment: "g1" }, { comment: "g2" }],
            candidates: [
              { findingIndices: [0], text: "Parser crash part A", officialFp: false, dedupGroup: 0 },
              { findingIndices: [0], text: "Baseline extra FP", officialFp: true, dedupGroup: 1 },
            ],
            matches: [{ candIndex: 0, golden: "g1" }],
          },
        },
        {
          name: "pr-hash-changed",
          caseId: "martian/pr-hash-changed@dddddddd",
          hash: "d".repeat(64),
          findings: [],
        },
        {
          name: "pr-base-only",
          caseId: "martian/pr-base-only@eeeeeeee",
          hash: "e".repeat(64),
          findings: [],
        },
      ],
    });

    const filesBeforeCand = listFiles(candidate.dir);
    const filesBeforeBase = listFiles(baseline.dir);

    // Direct API reconciliation checks
    const candRun = loadRunDiagnostics(candidate.dir);
    const baseRun = loadRunDiagnostics(baseline.dir);
    const funnel = computeFunnel(candRun);
    expect(funnel.total).toMatchObject({
      planned: 3,
      healthy: 3,
      complete: 3,
      scannerCandidates: 1,
      finderCandidates: 5,
      preVerifyFolded: 1,
      sentToVerifier: 5,
      verifierConfirmed: 2,
      verifierRefuted: 1,
      verifierDuplicate: 1,
      verifierUnresolved: 1,
      shownFindings: 1,
      shownObservations: 1,
      shownPossible: 1,
      lowConfidence: 1,
      shownTotal: 3,
    });

    const roleCosts = computeRoleCosts(candRun);
    const byRole = Object.fromEntries(roleCosts.roles.map((r) => [r.role, r]));
    expect(byRole.finder).toMatchObject({ sessions: 2, calls: 2, inputTokens: 1800, outputTokens: 350, modelWorkMs: 23_000 });
    expect(byRole.finder.costUsd).toBeCloseTo(0.09, 6);
    expect(byRole.verifier).toMatchObject({ sessions: 1, calls: 1, inputTokens: 2000, outputTokens: 300, modelWorkMs: 14_000 });
    expect(byRole.assembly).toMatchObject({ sessions: 1, calls: 1, inputTokens: 400, outputTokens: 100, modelWorkMs: 3_000 });
    // Cumulative model work (40s) is separated from reviewer wall time (50s across 3 PRs, or 20s on pr-one).
    expect(roleCosts.timings.totalModelWorkMs).toBe(40_000);
    expect(roleCosts.timings.scanMs).toBe(2100 + 2000 + 2000);
    expect(roleCosts.timings.graphMs).toBe(1500 + 1500 + 1500);
    expect(roleCosts.timings.briefMs).toBe(800 + 800 + 800);

    const candMartian = loadMartianEval(externalEvalDir);
    const baseMartian = loadMartianEval(baseline.evalDir);
    const martian = computeMartianBreakdown(candRun, candMartian);
    expect(martian.tools).toHaveLength(1);
    expect(martian.tools[0]).toMatchObject({
      tool: "openqodex-cli-claude-r1",
      findingsSent: 3,
      extractedCandidates: 5,
      rawCandidatesJson: 5,
      deduped: 4,
      matchedGolden: 2,
      officialFp: 3,
    });
    expect(martian.tools[0].splitRatio).toBeCloseTo(5 / 3, 6);
    expect(martian.topSplitting).toHaveLength(1);
    expect(martian.topSplitting[0]).toMatchObject({
      caseId: "martian/pr-one@aaaaaaaa",
      tier: "finding",
      origin: "agent",
      severity: "critical",
      candidates: 3,
      officialFp: 1,
    });
    expect(martian.fpBreakdown.byTier).toEqual({ finding: 1, observation: 1, possible: 1 });
    expect(martian.fpBreakdown.byOrigin).toEqual({ agent: 2, scanner: 1 });
    expect(martian.fpBreakdown.bySeverity).toEqual({ critical: 1, major: 1, minor: 1 });

    const paired = computePairedDiff(candRun, baseRun, { candidateMartian: candMartian, baselineMartian: baseMartian });
    expect(paired.pairs).toHaveLength(1);
    expect(paired.pairs[0]).toMatchObject({
      caseId: "martian/pr-one@aaaaaaaa",
      findingsDelta: 2,
      gainedGolden: ["martian/pr-one@aaaaaaaa#g2"],
      lostGolden: [],
      fpDelta: 2,
    });
    expect(paired.missing.map((m) => [m.case, m.reason.split(" ")[0]])).toEqual([
      ["pr-base-only", "only-in-baseline"],
      ["pr-cand-only", "only-in-candidate"],
      ["pr-hash-changed", "case-hash-mismatch"],
    ]);

    const rendered = renderDiagnostics({ run: candRun, funnel, roleCosts, martian, paired });
    expect(rendered).toContain("1. Per-stage attrition funnel");
    expect(rendered).toContain("2. Role-level cost and timing breakdown");
    expect(rendered).toContain("3. Martian claim-splitting and FP breakdown");
    expect(rendered).toContain("4. Paired per-PR diff");
    expect(rendered).toContain("martian/pr-one@aaaaaaaa#g2");

    // CLI invocation exits 0, prints all 4 tables, and writes zero files to either run folder.
    const cli = spawnSync(
      process.execPath,
      [join(benchRoot, "diagnostics.mjs"), candidate.dir, "--martian-eval", externalEvalDir, "--against", baseline.dir],
      { encoding: "utf8" },
    );
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toContain("1. Per-stage attrition funnel");
    expect(cli.stdout).toContain("4. Paired per-PR diff");
    expect(listFiles(candidate.dir)).toEqual(filesBeforeCand);
    expect(listFiles(baseline.dir)).toEqual(filesBeforeBase);
  });

  it("records model-mismatch in missing pairs when candidate and baseline used different models", () => {
    const c = buildSyntheticRun({
      runId: "2026-12-15-m1",
      model: "claude-opus-5-5",
      cases: [{ name: "pr-one", caseId: "martian/pr-one@aaaaaaaa", hash: "a".repeat(64) }],
    });
    const b = buildSyntheticRun({
      runId: "2026-12-14-m2",
      model: "claude-sonnet-5",
      cases: [{ name: "pr-one", caseId: "martian/pr-one@aaaaaaaa", hash: "a".repeat(64) }],
    });
    const paired = computePairedDiff(loadRunDiagnostics(c.dir), loadRunDiagnostics(b.dir));
    expect(paired.pairs).toHaveLength(0);
    expect(paired.missing).toHaveLength(1);
    expect(paired.missing[0].reason).toMatch(/model-mismatch/);
  });

  it("marks partial role cost with unknown calls and tolerates truncated JSON files without crashing", () => {
    const partial = buildSyntheticRun({
      runId: "2026-12-15-partial",
      cases: [
        {
          name: "pr-partial",
          caseId: "martian/pr-partial@cccccccc",
          hash: "c".repeat(64),
          findings: [],
          verdicts: [],
          sessions: [{ role: "finder:u1:all", rounds: 1, usage: { turns: 2, input_tokens: 100, output_tokens: 50, cost_usd: 0.05 }, failure: null }],
          calls: [
            { callId: "c1", reviewer: "finder:u1:all", purpose: "find", inputTokens: 100, outputTokens: 50, costUsd: 0.05, outcome: "ok", durationMs: 1000 },
            { callId: "c2", reviewer: "finder:u1:all", purpose: "find", inputTokens: 200, outputTokens: 60, costUsd: null, outcome: "ok", durationMs: 1200 },
          ],
        },
        {
          name: "pr-truncated",
          caseId: "martian/pr-truncated@dddddddd",
          hash: "d".repeat(64),
          findings: [],
          verdicts: [],
          sessions: [],
          calls: [],
        },
      ],
    });
    // Truncate report.json on pr-truncated as a killed run can leave behind.
    writeFileSync(join(partial.dir, "samples", "pr-truncated", "claude-graph-on", "1", "report", "report.json"), "{\"findings\":[");
    const loaded = loadRunDiagnostics(partial.dir);
    expect(loaded.unreadable.length).toBe(1);
    const roleCosts = computeRoleCosts(loaded);
    const finder = roleCosts.roles.find((r) => r.role === "finder");
    expect(finder.costUsd).toBeNull();
    expect(finder.costPartialUsd).toBeCloseTo(0.05, 6);
    expect(finder.costUnknown).toBe(1);
    const rendered = renderDiagnostics({ run: loaded, funnel: computeFunnel(loaded), roleCosts, martian: null, paired: null });
    expect(rendered).toContain(">= $0.0500 (1 unknown)");
  });
});
