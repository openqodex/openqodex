// The one-step brief with the observation tier, and the diff fit that
// `--stages auto` reads from the built brief.
//
// Ways it could fail, written before the code:
//  1. The tiered brief never tells the reviewer it may tier an item, so
//     style items still come back as findings that count.
//  2. Its tier words differ from the staged verifier's, so the two modes
//     tier the same item differently.
//  3. A doc the code contradicts is tiered an observation, or a history
//     item a finding.
//  4. A whole-repository brief takes the tier.
//  5. The fit says a diff fits when the brief left a file out for its
//     200 KB budget, or says it does not when every file is in.
import { describe, expect, it } from "vitest";
import { MAX_DIFF_BYTES, buildReviewerBrief } from "../src/brief.js";
import { makeChange, makeConfig, makeScan } from "../src/test-fixtures.js";

const base = () => ({ change: makeChange(), scan: makeScan(), lenses: [], config: makeConfig(), secrets: [] });
const STAGED_TIER = "- `tier`: `finding` for defects, `observation` for style, naming, wording, clarity, conventions and test coverage. A doc the code contradicts is a defect.";

describe("the tiered one-step brief", () => {
  it("1, 2. names the tier field in the staged verifier's words, its floor and the item it is for", () => {
    const text = buildReviewerBrief({ ...base(), tier: true }).text;
    expect(text).toContain(STAGED_TIER);
    expect(text).toContain('"tier": "finding"');
    expect(text).toContain("An observation needs the same confidence. It is shown apart and never counted.");
    expect(text).toContain("Raise a style, naming, wording, clarity, convention or test coverage item with `tier` `observation`.");
  });

  it("2. with instruction files, uses the verifier's words for broken written rules", () => {
    const text = buildReviewerBrief({ ...base(), tier: true, instructionFiles: [{ path: "CONTRIBUTING.md", text: "Bind every query.", source: "work tree" }] }).text;
    expect(text).toContain("- `tier`: `finding` for defects and broken written rules, `observation` for style, naming, wording, clarity, test coverage and conventions of taste.");
  });

  it("3. keeps a contradicted doc a finding and makes a history item an observation", () => {
    const text = buildReviewerBrief({ ...base(), tier: true }).text;
    expect(text).toContain("  Its tier is `finding`. Its severity is `minor` or higher, by the scale above.");
    expect(text).toContain("an item on one is an observation.");
    expect(text).not.toContain("an item on one is not a defect.");
  });

  it("4. leaves a whole-repository brief untiered", () => {
    const whole = { hot: [], graphNote: null, inventory: [] };
    expect(buildReviewerBrief({ ...base(), whole, tier: true }).text).toBe(buildReviewerBrief({ ...base(), whole }).text);
  });
});

describe("the diff fit", () => {
  it("5. fits when every file's diff is in the brief", () => {
    const brief = buildReviewerBrief(base());
    expect(brief.diffFits).toBe(true);
    expect(brief.diffBytes).toBeGreaterThan(0);
    expect(brief.diffBytes).toBeLessThanOrEqual(MAX_DIFF_BYTES);
  });

  it("5. does not fit when the brief leaves a file out for its 200 KB budget, even on few lines", () => {
    const long = `+x = "${"a".repeat(MAX_DIFF_BYTES)}"`;
    const diff = ["diff --git a/app/search.py b/app/search.py", "--- a/app/search.py", "+++ b/app/search.py", "@@ -14,0 +14,1 @@", long, ""].join("\n");
    const brief = buildReviewerBrief({ ...base(), change: makeChange({ diff, stats: { files: 1, additions: 1, deletions: 0 } }) });
    expect(brief.diffFits).toBe(false);
    expect(brief.text).toContain("These files changed but their diff is not in this brief.");
  });
});
