// A changed doc line the code contradicts, in the one-step reviewer brief.
//
// Ways it could fail, written before the code:
//  1. The one-step reviewer weighs such a doc line as style or wording, as
//     the staged verifier no longer does, so a wrong command, default or
//     path in the docs never counts toward the verdict.
//  2. The rule is worded differently from the staged verifier's, so the two
//     paths judge the same doc line differently.
//  3. A whole-repository review, which has no changed line to cite, is told
//     to cite one.
import { describe, expect, it } from "vitest";
import { buildReviewerBrief } from "../src/brief.js";
import { makeChange, makeConfig, makeScan } from "../src/test-fixtures.js";

const RULE = [
  "A doc that states something the code in this snapshot contradicts is a defect.",
  "It can be a wrong command, flag, default or path, a behaviour the code lacks, or an example that cannot work.",
  "Its severity is `minor` or higher, by the scale above.",
  "Cite the changed doc line. When only the code changed, cite the changed code line. Name the doc or comment it makes false.",
];

const args = () => ({ change: makeChange(), scan: makeScan(), lenses: [], config: makeConfig(), secrets: [] });

describe("the one-step brief and a doc the code contradicts", () => {
  it("1, 2. calls it a defect of minor severity or more, in the staged verifier's words, under the severity scale", () => {
    const text = buildReviewerBrief(args()).text;
    const scale = text.indexOf("  - `info`: no action required.");
    for (const line of RULE) {
      expect(text).toContain(line);
      expect(text.indexOf(line)).toBeGreaterThan(scale);
    }
    expect(text).toContain("A changelog, release note, plan or work log records history: an item on one is not a defect.");
  });

  it("3. leaves the rule out of a whole-repository review", () => {
    const text = buildReviewerBrief({ ...args(), whole: { hot: [], graphNote: null, inventory: [] } }).text;
    for (const line of RULE) expect(text).not.toContain(line);
  });
});
