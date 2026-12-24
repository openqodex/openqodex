// The one-step reviewer brief's work steps and the code graph.
//
// Ways it could fail, written before the code:
//  1. The work steps never name the graph block, so the reviewer skips the
//     callers it lists, or never learns the answer files hold what the
//     block cut.
//  2. The steps name the graph when it did not run: the block is rendered
//     even then, only to say the graph is off, so its presence proves nothing.
//  3. The steps tell the reviewer to open every caller, so a function with
//     twenty callers costs twenty reads.
import { describe, expect, it } from "vitest";
import { buildReviewerBrief } from "../src/brief.js";
import { makeChange, makeConfig, makeScan } from "../src/test-fixtures.js";

const GRAPH_BLOCK = "## What this change reaches\n\nBuilt on this machine from 4 files of 4 eligible files in 0.1 s.";
const brief = (hasGraph?: boolean) => buildReviewerBrief({ change: makeChange(), scan: makeScan(), lenses: [], config: makeConfig(), secrets: [], impactBlock: GRAPH_BLOCK, ...(hasGraph === undefined ? {} : { hasGraph }) }).text;

// The "How to review" steps.
function steps(text: string): string {
  const lines = text.split("\n");
  const at = lines.indexOf("## How to review");
  return lines.slice(at, lines.findIndex((l, i) => i > at && l.startsWith("## "))).join("\n");
}

describe("the one-step brief's work steps", () => {
  it("1, 3. name the graph block, the callers that matter and the answer files when the graph answered", () => {
    const s = steps(brief(true));
    expect(s).toContain('Start with "What this change reaches". It lists who calls, implements or overrides the code you changed.');
    expect(s).toContain("Open the callers that matter for the behaviour you changed before you call it safe.");
    expect(s).toContain('When a list there is cut short, read the answer files it names, starting with their `index.md`. Then use "Code around the change", then your tools.');
    expect(s).not.toMatch(/open (each|every) caller/i);
  });

  it("2. say nothing of the graph when it did not answer, though its block is there", () => {
    for (const s of [steps(brief(false)), steps(brief())]) {
      expect(s).not.toContain("What this change reaches");
      expect(s).not.toContain("index.md");
      expect(s).toContain('Use "Code around the change" first, then your tools. Name the question you are answering before each read.');
    }
  });
});
