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
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../lib/cases.mjs";
import { controlInput } from "../lib/claude-control.mjs";
import { caseIntent, laptopReviewArgs, resumeProblems } from "../lib/runner.mjs";

const RUN = join(repoRoot, "benchmark/run.mjs");
const base = { repo: "/r", reportDir: "/report", job: { reviewer: "claude", graph: true }, web: "off", timeout: 1800 };

describe("the case's stated intent", () => {
  it("1, 2. passes --intent-file only when the run asks for it", () => {
    expect(laptopReviewArgs(base)).not.toContain("--intent-file");
    expect(laptopReviewArgs({ ...base, intentFile: "/case/intent.md" }).slice(-2)).toEqual(["--intent-file", "/case/intent.md"]);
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
