// The one-step brief the library sends, kept byte for byte.
//
// The command-line tool's one-step review may tier observations, which adds
// lines to its brief. The library's single pass, its second reviewer (which
// gets the same brief text) and a whole-repository review never ask for the
// tier. Ways it could fail, written before the code:
//  1. The tier option leaks into a brief built without it: a byte of the
//     library's one-step brief changes, with or without instruction files,
//     at the global floor or at a host's lower floor.
//  2. A whole-repository brief changes.
// The golden files were written from the code before the tier existed
// (commit b81583c7). Set OPENQODEX_RECORD_BRIEF_GOLDEN=1 to write them again;
// only do that from a checkout of that code.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildReviewerBrief } from "../src/brief.js";
import { SECRET, makeChange, makeConfig, makeScan } from "../src/test-fixtures.js";

const DIR = new URL("./fixtures/brief-golden/", import.meta.url);
// The goldens hold <FIXTURE_SECRET> where a brief quotes the fixture's
// key-shaped secret (test-fixtures.ts SECRET), so no commit carries a
// string shaped like a live key; it is put back before every comparison.
const golden = (file: URL) => readFileSync(file, "utf8").split("<FIXTURE_SECRET>").join(SECRET);
const RULES = [
  { path: "CONTRIBUTING.md", text: "# Rule\n\nEvery query takes bound parameters.", source: "work tree" as const },
];

const base = () => ({ change: makeChange(), scan: makeScan(), lenses: [], config: makeConfig(), secrets: [] });
const BRIEFS: Record<string, () => string> = {
  "one-step.md": () => buildReviewerBrief(base()).text,
  "one-step-rules.md": () => buildReviewerBrief({ ...base(), instructions: "Owners first.", instructionFiles: RULES }).text,
  "one-step-host-floor.md": () => buildReviewerBrief({ ...base(), confidenceFloor: 0.5 }).text,
  "whole.md": () => buildReviewerBrief({ ...base(), whole: { hot: [], graphNote: null, inventory: [] } }).text,
};

describe("the library's one-step brief", () => {
  for (const [name, build] of Object.entries(BRIEFS)) {
    it(`1, 2. ${name} is byte-identical to the brief before the tier existed`, () => {
      const file = new URL(name, DIR);
      if (process.env.OPENQODEX_RECORD_BRIEF_GOLDEN === "1") {
        mkdirSync(DIR, { recursive: true });
        writeFileSync(file, build());
      }
      expect(existsSync(file)).toBe(true);
      expect(build()).toBe(golden(file));
    });
  }

  it("1. a brief built with the tier off is the brief built without the option", () => {
    expect(buildReviewerBrief({ ...base(), tier: false }).text).toBe(golden(new URL("one-step.md", DIR)));
  });
});
