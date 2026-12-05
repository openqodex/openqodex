// The case's stated intent for the OpenQodex arm. No reviewer runs here.
// Failure list, written before the code:
// 1. The OpenQodex arm never gets the case's title and body, while the
//    plain-Claude control always does, so the two arms are not compared on
//    the same input.
// 2. Intent is passed by default, so a run made before the option existed
//    and one made after measure different things without a word.
// 3. A run with intent on is resumed with intent off, or the other way,
//    and the samples mix.
// 4. A value other than on or off is taken, or intent is asked for where
//    it means nothing (the control, which always gets the text; a model
//    reviewer, which no CLI flag reaches).
// 5. The text differs from what the control gets: other fields, another order.
// 6. Two runs made with different intent settings are compared without a
//    word; or the control, which always gets the text, is said to differ
//    from an OpenQodex run with intent on.
// 7. The loop starts a parent's next run without the parent's intent
//    setting, so the run is refused after it spent its reviews.
// 8. A comparison record takes a run made with another intent setting than
//    its reviewer pin names.
// 9. The loop passes --intent to a parent made before the option existed,
//    whose own run.mjs refuses a flag it does not know.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { repoRoot } from "../lib/cases.mjs";
import { controlInput } from "../lib/claude-control.mjs";
import { validateRunManifest } from "../lib/comparison.mjs";
import { attemptIntentFile, caseIntent, laptopInvocation, laptopReviewArgs, resumeProblems } from "../lib/runner.mjs";
import { runDifferences } from "../lib/score.mjs";
import { runFlags } from "../loop.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const RUN = join(repoRoot, "benchmark/run.mjs");
const base = { repo: "/r", reportDir: "/report", job: { reviewer: "claude", graph: true }, web: "off", timeout: 1800 };

describe("the case's stated intent", () => {
  it("1, 2. passes --intent-file only when the run asks for it", () => {
    expect(laptopReviewArgs(base)).not.toContain("--intent-file");
    expect(laptopReviewArgs({ ...base, intentFile: "/case/intent.md" }).slice(-2)).toEqual(["--intent-file", "/case/intent.md"]);
  });

  it("1, 2. an attempt with intent on hands the reviewer a file holding the case's text; with intent off, none", () => {
    const spec = { title: "Fix the count", body: "The loop stops one short." };
    const caseDir = tempDir("oq-intent-attempt-");
    const file = attemptIntentFile({ intent: "on", spec, caseDir });
    expect(readFileSync(file, "utf8")).toBe("Fix the count\n\nThe loop stops one short.\n");
    expect(laptopInvocation({ ...base, cli: "/cli.js", intentFile: file }).args.slice(-2)).toEqual(["--intent-file", file]);
    const off = tempDir("oq-intent-attempt-");
    expect(attemptIntentFile({ intent: "off", spec, caseDir: off })).toBeUndefined();
    expect(attemptIntentFile({ intent: "on", spec: {}, caseDir: off }), "a case with no text sent an empty file").toBeUndefined();
    expect(existsSync(join(off, "intent.md"))).toBe(false);
  });

  it("5. is the title and body the control gets, title first", () => {
    const spec = { title: "Fix the count", body: "First paragraph.\n\nSecond paragraph." };
    expect(caseIntent(spec)).toBe("Fix the count\n\nFirst paragraph.\n\nSecond paragraph.");
    const control = JSON.parse(controlInput({ ...spec, paths: [] }).split("\n").slice(1).join("\n"));
    expect(caseIntent(spec)).toBe(`${control.title}\n\n${control.body}`);
    expect(caseIntent({ title: "Only a title" })).toBe("Only a title");
    expect(caseIntent({})).toBe("");
  });

  it("3. a resume with the other setting is refused", () => {
    const manifest = (intent) => ({ review: { web: "off", timeoutSeconds: 1800, reportDir: true, ...(intent ? { intent } : {}) } });
    expect(resumeProblems(manifest("on"), manifest("off"))).toContain('stated intent: "on" then, now "off"');
    expect(resumeProblems(manifest(null), manifest("off"))).toEqual([]);
    expect(resumeProblems(manifest(null), manifest("on"))).toContain('stated intent: "off" then, now "on"');
  });

  it("4. refuses a value other than on or off, and intent for the control or a model reviewer", () => {
    const refused = (args) => {
      const p = spawnSync(process.execPath, [RUN, ...args], { encoding: "utf8", timeout: 60_000 });
      expect(p.status).not.toBe(0);
      return p.stderr;
    };
    expect(refused(["--intent", "maybe", "--max-usd", "1", "--max-minutes", "1", "--dry-run"])).toContain("--intent takes on or off");
    expect(refused(["--intent", "on", "--reviewers", "control", "--graph", "off", "--max-usd", "1", "--max-minutes", "1", "--dry-run"])).toContain("--intent on is for OpenQodex reviews");
    expect(refused(["--intent", "on", "--reviewers", "model:scripted", "--max-usd", "1", "--max-minutes", "1", "--review-max-usd", "1", "--dry-run"])).toContain("--intent on is for OpenQodex reviews");
    expect(refused(["--intent", "on", "--mode", "scan", "--dry-run"])).toContain("--intent");
  });
});

describe("runs with different intent settings", () => {
  const run = (reviewers, review) => ({ reviewers: Object.fromEntries(reviewers.map((n) => [n, { name: n, version: "1", model: "m" }])), review, cases: ["a"], configs: reviewers.map((n) => `${n}-graph-on`) });
  const intentLines = (a, b) => runDifferences(a, b).filter((d) => d.startsWith("stated intent"));

  it("6. names the difference, and reads a run made before --intent as off", () => {
    const on = run(["claude"], { web: "off", timeoutSeconds: 900, intent: "on" });
    const off = run(["claude"], { web: "off", timeoutSeconds: 900, intent: "off" });
    const before = run(["claude"], { web: "off", timeoutSeconds: 900 });
    expect(intentLines(on, off)).toHaveLength(1);
    expect(intentLines(on, before)).toHaveLength(1);
    expect(intentLines(off, before)).toEqual([]);
  });

  it("6. counts the control as given the text, so it matches intent on and differs from off", () => {
    const control = run(["control"], { web: "off", timeoutSeconds: 900, native: true });
    const on = run(["claude"], { web: "off", timeoutSeconds: 900, intent: "on" });
    const off = run(["claude"], { web: "off", timeoutSeconds: 900, intent: "off" });
    expect(intentLines(control, on)).toEqual([]);
    expect(intentLines(control, off)).toHaveLength(1);
  });

  it("7. the loop starts the parent's next run with the parent's intent setting", () => {
    const parent = (review) => ({ runId: "p", path: "laptop", suite: "planted", reviewers: ["claude"], configs: ["claude-graph-on"], manifest: { review, cases: ["a"], concurrency: 1 } });
    const flag = (flags) => flags[flags.indexOf("--intent") + 1];
    expect(flag(runFlags(parent({ web: "off", timeoutSeconds: 900, intent: "on" }), {}, "/c"))).toBe("on");
    expect(flag(runFlags(parent({ web: "off", timeoutSeconds: 900, intent: "off" }), {}, "/c"))).toBe("off");
    // 9. A parent with no intent setting was made by a run.mjs without --intent, which runs it again.
    expect(runFlags(parent({ web: "off", timeoutSeconds: 900 }), {}, "/c")).not.toContain("--intent");
  });

  it("8. a comparison pin refuses a run made with another intent setting", () => {
    const build = { commit: "a".repeat(40), tree: "b".repeat(40), bundleHash: "c".repeat(64), version: "0.14.0" };
    const pin = { path: "laptop", reviewer: "claude", model: "m", graph: "on", web: "off", effort: null, maxOutputTokens: null };
    const manifest = (intent) => ({ path: "laptop", web: "off", configs: ["claude-graph-on"], build, reviewers: { claude: { model: "m" } }, review: { web: "off", ...(intent ? { intent } : {}) } });
    // A pin without intent is the one every record had before it: off.
    expect(() => validateRunManifest(manifest("off"), { reviewers: { laptop: pin }, build })).not.toThrow();
    expect(() => validateRunManifest(manifest(null), { reviewers: { laptop: pin }, build })).not.toThrow();
    expect(() => validateRunManifest(manifest("on"), { reviewers: { laptop: pin }, build })).toThrow(/intent/);
    expect(() => validateRunManifest(manifest("on"), { reviewers: { laptop: { ...pin, intent: "on" } }, build })).not.toThrow();
    expect(() => validateRunManifest(manifest("off"), { reviewers: { laptop: { ...pin, intent: "on" } }, build })).toThrow(/intent/);
  });
});
