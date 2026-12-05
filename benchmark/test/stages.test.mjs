// The review mode the runner pins for every OpenQodex review of a run
// (run.mjs --stages). No reviewer runs here.
// Failure list, written before the code:
// 1. The runner never passes --stages, so an arm meant to run one-step runs
//    whatever the case's review.stages says; or it passes the flag to a run
//    that did not ask for it, so a run made before the option and one made
//    after measure different things.
// 2. A run is resumed with another --stages, and the samples mix.
// 3. Two runs made with different --stages are compared without a word.
// 4. A value other than one-step, staged or auto is taken, or the flag is
//    asked for where it means nothing (the control, a model reviewer).
// 5. The loop starts a parent's next run in another mode than the parent's.
// 6. A comparison pin lets a run made in another mode be judged against it.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../lib/cases.mjs";
import { validateRunManifest } from "../lib/comparison.mjs";
import { laptopInvocation, laptopReviewArgs, resumeProblems } from "../lib/runner.mjs";
import { runDifferences } from "../lib/score.mjs";
import { runFlags } from "../loop.mjs";

const RUN = join(repoRoot, "benchmark/run.mjs");
const base = { repo: "/r", reportDir: "/report", job: { reviewer: "claude", graph: true }, web: "off", timeout: 1800 };

describe("the run's review mode", () => {
  it("1. passes --stages only when the run asks for it", () => {
    expect(laptopReviewArgs(base)).not.toContain("--stages");
    for (const stages of ["one-step", "staged", "auto"]) expect(laptopReviewArgs({ ...base, stages }).slice(-2)).toEqual(["--stages", stages]);
    expect(laptopInvocation({ ...base, cli: "/cli.js", stages: "one-step" }).args.slice(-2)).toEqual(["--stages", "one-step"]);
  });

  it("2. a resume with another mode is refused, and a run made without one resumes without one", () => {
    const manifest = (stages) => ({ review: { web: "off", timeoutSeconds: 1800, reportDir: true, intent: "off", ...(stages ? { stages } : {}) } });
    expect(resumeProblems(manifest("one-step"), manifest("staged"))).toContain('review mode (--stages): "one-step" then, now "staged"');
    expect(resumeProblems(manifest(null), manifest("one-step"))).toContain('review mode (--stages): null then, now "one-step"');
    expect(resumeProblems(manifest(null), manifest(null))).toEqual([]);
  });

  it("3. names the difference between two runs' modes", () => {
    const run = (stages) => ({ reviewers: { claude: { name: "claude", version: "1", model: "m" } }, review: { web: "off", timeoutSeconds: 900, ...(stages ? { stages } : {}) }, cases: ["a"], configs: ["claude-graph-on"] });
    const lines = (a, b) => runDifferences(a, b).filter((d) => d.startsWith("review mode"));
    expect(lines(run("one-step"), run("staged"))).toHaveLength(1);
    expect(lines(run("one-step"), run(null))).toHaveLength(1);
    expect(lines(run(null), run(null))).toEqual([]);
  });

  it("4. refuses another value, and the flag for the control or a model reviewer", () => {
    const refused = (args) => {
      const p = spawnSync(process.execPath, [RUN, ...args], { encoding: "utf8", timeout: 60_000 });
      expect(p.status).not.toBe(0);
      return p.stderr;
    };
    expect(refused(["--stages", "two-step", "--max-usd", "1", "--max-minutes", "1", "--dry-run"])).toContain("--stages takes one-step, staged or auto");
    expect(refused(["--stages", "one-step", "--reviewers", "control", "--graph", "off", "--max-usd", "1", "--max-minutes", "1", "--dry-run"])).toContain("--stages is for OpenQodex reviews");
    expect(refused(["--stages", "one-step", "--reviewers", "model:scripted", "--max-usd", "1", "--max-minutes", "1", "--review-max-usd", "1", "--dry-run"])).toContain("--stages is for OpenQodex reviews");
    expect(refused(["--stages", "one-step", "--mode", "scan", "--dry-run"])).toContain("--stages");
  });

  it("5. the loop starts the parent's next run with the parent's mode, and none when it named none", () => {
    const parent = (stages) => ({ runId: "p", path: "laptop", suite: "planted", reviewers: ["claude"], configs: ["claude-graph-on"], manifest: { review: { web: "off", timeoutSeconds: 900, ...(stages ? { stages } : {}) }, cases: ["a"], concurrency: 1 } });
    expect(runFlags(parent("one-step"), {}, "/c").slice(-2)).toEqual(["--stages", "one-step"]);
    expect(runFlags(parent(null), {}, "/c")).not.toContain("--stages");
  });

  it("6. a comparison pin refuses a run made in another mode, and a pin without one takes only a run without one", () => {
    const build = { commit: "a".repeat(40), tree: "b".repeat(40), bundleHash: "c".repeat(64), version: "0.14.0" };
    const pin = { path: "laptop", reviewer: "claude", model: "m", graph: "on", web: "off", effort: null, maxOutputTokens: null };
    const manifest = (stages) => ({ path: "laptop", web: "off", configs: ["claude-graph-on"], build, reviewers: { claude: { model: "m" } }, review: { web: "off", ...(stages ? { stages } : {}) } });
    const check = (stages, pinned) => () => validateRunManifest(manifest(stages), { reviewers: { laptop: { ...pin, ...(pinned ? { stages: pinned } : {}) } }, build });
    expect(check(null, null)).not.toThrow();
    expect(check("one-step", null)).toThrow(/stages/);
    expect(check("one-step", "one-step")).not.toThrow();
    expect(check("staged", "one-step")).toThrow(/stages/);
    expect(check(null, "one-step")).toThrow(/stages/);
  });
});
