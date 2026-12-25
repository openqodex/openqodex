// The reviewer effort the runner pins for every laptop OpenQodex review of a
// run (run.mjs --reviewer-effort). No reviewer runs here.
// Failure list, written before the code:
// 1. The runner never passes --reviewer-effort, so an arm meant to run at high
//    effort runs the default medium; or it passes the flag when the run did
//    not ask for it, changing runs made before this option.
// 2. A run is resumed with another --reviewer-effort, and the samples mix.
// 3. Two runs made with different --reviewer-effort are compared silently.
// 4. An unknown effort value is accepted, or the flag is accepted for the
//    control, a model reviewer, or a scan run.
// 5. The loop starts a parent's next run without the parent's effort.
// 6. A comparison pin lets a run made at another effort be judged against it.
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../lib/cases.mjs";
import { validateRunManifest } from "../lib/comparison.mjs";
import { groupKeys, scoreHash } from "../lib/index.mjs";
import { laptopInvocation, laptopReviewArgs, resumeProblems } from "../lib/runner.mjs";
import { runDifferences } from "../lib/score.mjs";
import { loadSides, makeSide, pairProblems } from "../loop/compare.mjs";
import { runFlags } from "../loop.mjs";

const RUN = join(repoRoot, "benchmark/run.mjs");
const SCORE = join(repoRoot, "benchmark/score.mjs");
const base = { repo: "/r", reportDir: "/report", job: { reviewer: "claude", graph: true }, web: "off", timeout: 1800 };

describe("the run's laptop reviewer effort", () => {
  it("1. passes --reviewer-effort only when the run asks for it", () => {
    expect(laptopReviewArgs(base)).not.toContain("--reviewer-effort");
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(laptopReviewArgs({ ...base, effort }).slice(-2)).toEqual(["--reviewer-effort", effort]);
    }
    expect(laptopInvocation({ ...base, cli: "/cli.js", effort: "high" }).args.slice(-2)).toEqual(["--reviewer-effort", "high"]);
  });

  it("2. a resume with another effort is refused, and a run made without one resumes without one", () => {
    const manifest = (effort) => ({ review: { web: "off", timeoutSeconds: 1800, reportDir: true, intent: "off", ...(effort ? { effort } : {}) } });
    expect(resumeProblems(manifest("medium"), manifest("high"))).toContain('reviewer effort (--reviewer-effort): "medium" then, now "high"');
    expect(resumeProblems(manifest(null), manifest("high"))).toContain('reviewer effort (--reviewer-effort): null then, now "high"');
    expect(resumeProblems(manifest(null), manifest(null))).toEqual([]);
  });

  it("3. names the difference between two runs' reviewer efforts", () => {
    const run = (effort) => ({ reviewers: { claude: { name: "claude", version: "1", model: "m" } }, review: { web: "off", timeoutSeconds: 900, ...(effort ? { effort } : {}) }, cases: ["a"], configs: ["claude-graph-on"] });
    const lines = (a, b) => runDifferences(a, b).filter((d) => d.startsWith("reviewer effort"));
    expect(lines(run("medium"), run("high"))).toHaveLength(1);
    expect(lines(run("high"), run(null))).toHaveLength(1);
    expect(lines(run(null), run(null))).toEqual([]);
  });

  it("3. the reviewer loop pairs no two sides made with different efforts", () => {
    const side = (runId, effort) => makeSide({ runId, effort, config: "claude-graph-on", rules: { version: 5, hash: "r" }, jobs: [{ caseId: "a", repeat: 1 }] });
    expect(pairProblems(side("one", "medium"), side("two", "high"))).toEqual(["the reviewer efforts differ: medium then high"]);
    expect(pairProblems(side("one"), side("two", "high"))).toEqual(["the reviewer efforts differ: default then high"]);
    expect(pairProblems(side("one", "high"), side("two", "high"))).toEqual([]);
  });

  it("3. the reviewer loop reads a server run's effort from its reviewer's settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "openqodex-effort-"));
    try {
      const side = (runId, settings, review) => {
        const run = join(dir, runId);
        const caseId = "clean-ts-refactor";
        mkdirSync(join(run, "cases"), { recursive: true });
        mkdirSync(join(run, "samples", caseId, "m-graph-on", "1"), { recursive: true });
        cpSync(join(repoRoot, "benchmark/cases", caseId, "case.json"), join(run, "cases", `${caseId}.json`));
        const job = { caseId, case: caseId, config: "m-graph-on", repeat: 1, reviewer: "m" };
        writeFileSync(join(run, "samples", caseId, "m-graph-on", "1", "sample.json"), JSON.stringify(job));
        writeFileSync(join(run, "manifest.json"), JSON.stringify({ runId, mode: "review", reviewers: { m: { name: "m", model: "x", settings } }, review, cases: [caseId], configs: ["m-graph-on"], repeat: 1, jobs: [job] }));
        return loadSides({ run })[0];
      };
      const low = side("low", { effort: "low" }, {});
      expect(low.effort).toBe("low");
      expect(pairProblems(low, side("high", { effort: "high" }, {}))).toEqual(["the reviewer efforts differ: low then high"]);
      expect(side("laptop", undefined, { effort: "medium" }).effort).toBe("medium");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("4. refuses an unknown effort value, and the flag for the control, a model reviewer, or scan", () => {
    const refused = (args) => {
      const p = spawnSync(process.execPath, [RUN, ...args], { encoding: "utf8", timeout: 60_000 });
      expect(p.status).not.toBe(0);
      return p.stderr;
    };
    expect(refused(["--reviewer-effort", "turbo", "--max-usd", "1", "--max-minutes", "1", "--dry-run"])).toContain("--reviewer-effort takes");
    expect(refused(["--reviewer-effort", "minimal", "--reviewers", "claude", "--max-usd", "1", "--max-minutes", "1", "--dry-run"])).toContain("for claude, not minimal");
    expect(refused(["--reviewer-effort", "max", "--reviewers", "codex", "--max-usd", "1", "--max-minutes", "1", "--dry-run"])).toContain("for codex, not max");
    expect(refused(["--reviewer-effort", "max", "--reviewers", "claude,codex", "--max-usd", "1", "--max-minutes", "1", "--dry-run"])).toContain("for codex, not max");
    expect(refused(["--reviewer-effort", "high", "--reviewers", "control", "--graph", "off", "--max-usd", "1", "--max-minutes", "1", "--dry-run"])).toContain("--reviewer-effort is for OpenQodex reviews");
    expect(refused(["--reviewer-effort", "high", "--reviewers", "model:scripted", "--max-usd", "1", "--max-minutes", "1", "--review-max-usd", "1", "--dry-run"])).toContain("--reviewer-effort is for OpenQodex reviews");
    expect(refused(["--reviewer-effort", "high", "--mode", "scan", "--dry-run"])).toContain("--reviewer-effort");
  });

  it("5. the loop starts the parent's next run with the parent's effort, and none when it named none", () => {
    const parent = (effort) => ({ runId: "p", path: "laptop", suite: "planted", reviewers: ["claude"], configs: ["claude-graph-on"], manifest: { review: { web: "off", timeoutSeconds: 900, ...(effort ? { effort } : {}) }, cases: ["a"], concurrency: 1 } });
    expect(runFlags(parent("high"), {}, "/c").slice(-2)).toEqual(["--reviewer-effort", "high"]);
    expect(runFlags(parent(null), {}, "/c")).not.toContain("--reviewer-effort");
  });

  it("6. a comparison pin refuses a run made at another effort", () => {
    const build = { commit: "a".repeat(40), tree: "b".repeat(40), bundleHash: "c".repeat(64), version: "0.31.0" };
    const pin = (effort) => ({ path: "laptop", reviewer: "claude", model: "m", graph: "on", web: "off", effort, maxOutputTokens: null });
    const manifest = (effort) => ({ path: "laptop", web: "off", configs: ["claude-graph-on"], build, reviewers: { claude: { model: "m", ...(effort ? { settings: { effort } } : {}) } }, review: { web: "off", ...(effort ? { effort } : {}) } });
    const check = (effort, pinned) => () => validateRunManifest(manifest(effort), { reviewers: { laptop: pin(pinned) }, build });
    expect(check(null, null)).not.toThrow();
    expect(check("high", "high")).not.toThrow();
    expect(check("high", null)).toThrow(/effort/);
    expect(check(null, "high")).toThrow(/effort/);
    expect(check("medium", "high")).toThrow(/effort/);
  });

  it("7. index group keys and score hashes keep effort runs apart from default runs", () => {
    const entry = (effort) => ({
      runId: "2026-12-17-abc1234",
      suite: "martian",
      split: "test",
      splitHash: "a".repeat(64),
      mode: "review",
      path: "laptop",
      configs: ["claude-graph-on"],
      reviewers: { claude: { version: "2.1.351", model: "claude-opus-5-5" } },
      rulesVersion: 6,
      ...(effort ? { effort } : {}),
    });
    expect(groupKeys(entry("high"))[0].key).not.toBe(groupKeys(entry(null))[0].key);
    expect(groupKeys(entry("high"))[0].key).toMatch(/\|effort-high$/);
    expect(scoreHash(entry("high"))).not.toBe(scoreHash(entry(null)));
  });

  it("8. score.mjs --against refuses to compare runs with different reviewer efforts", () => {
    const dir = mkdtempSync(join(tmpdir(), "oq-effort-score-"));
    try {
      const makeRun = (name, effort) => {
        const d = join(dir, name);
        mkdirSync(join(d, "cases"), { recursive: true });
        mkdirSync(join(d, "samples"), { recursive: true });
        writeFileSync(
          join(d, "manifest.json"),
          JSON.stringify({
            version: 1,
            mode: "review",
            suite: "planted",
            split: "dev",
            path: "laptop",
            status: "finished",
            startedAt: "2026-12-17T00:00:00Z",
            finishedAt: "2026-12-17T00:01:00Z",
            build: { commit: "a".repeat(40), short: "aaaaaaa", cliVersion: "0.31.0" },
            cases: [],
            configs: ["claude-graph-on"],
            repeat: 1,
            reviewers: { claude: { name: "claude", version: "2.1.351", model: "claude-opus-5-5" } },
            review: { web: "off", timeoutSeconds: 900, ...(effort ? { effort } : {}) },
          }),
        );
        return d;
      };
      const runDefault = makeRun("run-default", null);
      const runHigh = makeRun("run-high", "high");
      const p = spawnSync(process.execPath, [SCORE, runHigh, "--against", runDefault], { encoding: "utf8", timeout: 60_000 });
      expect(p.status).toBe(2);
      expect(p.stderr).toContain("compare runs of one reviewer effort");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
