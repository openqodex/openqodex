// Who reviews side by side, as the command decides it: the project's
// review.side_by_side, or --reviewer a,b for one run; and what doctor, init
// and the run's notes say of a project that sets it.
//
// Ways it could fail, written before the code:
//  1. --reviewer claude,codex is refused, or runs one reviewer.
//  2. --reviewer-effort with a comma list is taken, though one effort
//     cannot belong to two reviewers.
//  3. A single --reviewer name leaves the project's set on, so a developer
//     cannot fall back to one reviewer for a run.
//  4. A comma list of one, four, an equal pair, or auto, is taken.
//  5. Without a flag the project's set is not used, or its review.reviewers
//     stops being the stand-ins.
//  6. A project that sets only review.side_by_side reads as one that named
//     no reviewers: init offers to write a list, and the run adds the
//     "Reviewer list: none set" note.
//  7. doctor does not show the set, its stand-ins, or that two seats share
//     one login.
//  8. The Action script forces --reviewer claude on a project that sets only
//     review.side_by_side.
// 10. doctor shows a stand-in that is one of the seats as ready to take
//     over, though the review never takes it.
// 11. A set written through a YAML alias, or a review block that is an
//     alias, reads as no set: init writes review.reviewers, and stand-ins
//     the team never chose may take a seat.
//  9. A known provider this machine has not set up, in a comma list, stops
//     the whole run, so a ready reviewer beside it never reviews.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { insertReviewerList, projectNamesReviewers, sideBySideChoice } from "../src/reviewers/list.js";
import { reviewerLines, reviewerRows } from "../src/commands/doctor.js";
import type { ReviewerDriver } from "@openqodex/review";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

const refused = (f: () => unknown): string => {
  try {
    f();
  } catch (error) {
    return (error as Error).message;
  }
  return "not refused";
};

const SET = [{ tool: "claude", model: "opus" }, { tool: "codex" }];
const LIST = [{ provider: "deepseek", model: "deepseek-chat" }] as const;

describe("who reviews side by side", () => {
  it("1. --reviewer claude,codex names the seats for one run, with no stand-ins", () => {
    expect(sideBySideChoice("claude,codex", undefined, undefined, [...LIST])).toEqual({ seats: [{ tool: "claude" }, { tool: "codex" }], choice: "auto" });
    expect(sideBySideChoice("claude:opus,codex", undefined, SET, [...LIST]).seats).toEqual([{ tool: "claude", model: "opus" }, { tool: "codex" }]);
  });

  it("2. --reviewer-effort with a comma list is refused", () => {
    expect(refused(() => sideBySideChoice("claude,codex", "high", undefined, undefined))).toBe("--reviewer-effort goes with one reviewer. Write the effort in the config for a set.");
  });

  it("3. one --reviewer name turns side by side off for the run", () => {
    expect(sideBySideChoice("codex", undefined, SET, [...LIST])).toEqual({ seats: null, choice: "codex" });
  });

  it("4. a comma list of four, an equal pair, or auto is refused", () => {
    expect(refused(() => sideBySideChoice("claude,codex,cursor,claude:opus", undefined, undefined, undefined))).toBe("--reviewer takes at most 3 reviewers side by side.");
    expect(refused(() => sideBySideChoice("claude,claude", undefined, undefined, undefined))).toBe("--reviewer lists claude twice.");
    expect(refused(() => sideBySideChoice("auto,codex", undefined, undefined, undefined))).toMatch(/^--reviewer must be/);
  });

  it("9. a known provider not set up here takes its seat, and the seat says why when the review starts", () => {
    const here = ["work-llm"];
    expect(sideBySideChoice("claude,deepseek:deepseek-chat", undefined, undefined, undefined, undefined, here).seats).toEqual([{ tool: "claude" }, { provider: "deepseek", model: "deepseek-chat" }]);
    // A bad model, and a name that is neither a reviewer nor a provider here, still stop the run.
    expect(refused(() => sideBySideChoice("claude,deepseek:bad model", undefined, undefined, undefined, undefined, here))).toMatch(/the model must be a model name/);
    expect(refused(() => sideBySideChoice("claude,nobody:m", undefined, undefined, undefined, undefined, here))).toMatch(/No provider of that name is set up on this machine\.$/);
    // One --reviewer alone still names what is missing at once.
    expect(refused(() => sideBySideChoice("deepseek:deepseek-chat", undefined, undefined, undefined, undefined, here))).toMatch(/deepseek is not set up on this machine/);
  });

  it("5. with no flag, the project's set reviews and its list stands in", () => {
    expect(sideBySideChoice(undefined, undefined, SET, [...LIST])).toEqual({ seats: SET, choice: [...LIST] });
    expect(sideBySideChoice(undefined, undefined, undefined, [...LIST])).toEqual({ seats: null, choice: [...LIST] });
  });
});

describe("a project that sets only review.side_by_side", () => {
  it("6. names its reviewers, so init leaves it and no note says none were set", () => {
    const repo = tempDir("oq-sbs-names-");
    mkdirSync(join(repo, ".openqodex"));
    writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  side_by_side:\n    - tool: claude\n    - tool: codex\n");
    expect(projectNamesReviewers(repo)).toBe(true);
    expect(insertReviewerList("version: 1\nreview:\n  side_by_side:\n    - tool: claude\n    - tool: codex\n", [{ tool: "claude" }])).toBeNull();
    // The old name of the block, pr_review, is read as review.
    writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\npr_review:\n  side_by_side:\n    - tool: claude\n    - tool: codex\n");
    expect(projectNamesReviewers(repo)).toBe(true);
    expect(insertReviewerList("version: 1\npr_review:\n  side_by_side:\n    - tool: claude\n    - tool: codex\n", [{ tool: "claude" }])).toBeNull();
    // An empty set means one reviewer: it names none.
    writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  side_by_side: []\n");
    expect(projectNamesReviewers(repo)).toBe(false);
  });

  it("11. a set or a review block written through an alias still names the reviewers", () => {
    const viaSet = "version: 1\nshared: &pair\n  - tool: claude\n  - tool: codex\nreview:\n  side_by_side: *pair\n";
    const viaBlock = "version: 1\nbase: &block\n  side_by_side:\n    - tool: claude\n    - tool: codex\nreview: *block\n";
    const empty = "version: 1\nnone: &none []\nreview:\n  side_by_side: *none\n";
    // A list in a review block written through an alias is a list too.
    const listed = "version: 1\nbase: &block\n  reviewers:\n    - tool: codex\nreview: *block\n";
    for (const text of [viaSet, viaBlock, listed]) expect(insertReviewerList(text, [{ tool: "claude" }]), text).toBeNull();
    const repo = tempDir("oq-sbs-alias-");
    mkdirSync(join(repo, ".openqodex"));
    for (const [text, names] of [[viaSet, true], [viaBlock, true], [listed, true], [empty, false]] as const) {
      writeFileSync(join(repo, ".openqodex", "config.yaml"), text);
      expect(projectNamesReviewers(repo), text).toBe(names);
    }
  });

  it("7. doctor shows each seat, who takes over, and a shared login", () => {
    const lines = reviewerLines({
      web: "on",
      entries: [{ provider: "deepseek", model: "deepseek-chat", ready: false, line: "cannot start here: deepseek is not set up on this machine" }],
      side_by_side: [{ tool: "claude", model: "opus", ready: true, line: "can start here (claude 2.1.331)" }, { tool: "claude", model: "sonnet", ready: true, line: "can start here (claude 2.1.331)" }],
    });
    expect(lines).toEqual([
      "",
      "Reviewers  side by side",
      "  Seat 1. claude, model opus: can start here (claude 2.1.331)",
      "  Seat 2. claude, model sonnet: can start here (claude 2.1.331)",
      "  Seats 1 and 2 use one Claude Code login. They share its limits.",
      "  Takes over when a seat cannot review, tried in order:",
      "    1. deepseek, model deepseek-chat: cannot start here: deepseek is not set up on this machine",
      "  reviewer_web: on",
    ]);
  });

  it("10. doctor never offers a seat's own entry as a stand-in", async () => {
    const ready = (name: string): ReviewerDriver => ({ name, traced: false, detect: async () => ({ ok: true as const, version: "1.0.0", bin: `/fake/${name}` }), start: () => { throw new Error("not started"); } });
    const rows = await reviewerRows({ sideBySide: [{ tool: "claude" }, { tool: "codex" }], reviewers: [{ tool: "codex" }, { tool: "claude", model: "sonnet" }] }, [ready("claude"), ready("codex")], tempDir("oq-sbs-doctor-"));
    expect(rows.entries?.map((e) => [e.ready, e.line])).toEqual([
      [false, "never takes over: a seat already reviews with it"],
      [true, "can start here (claude 1.0.0); whether model sonnet serves this login shows only when a review starts"],
    ]);
  });

  it("7. doctor without a set prints the list as before", () => {
    expect(reviewerLines({ web: "off", entries: [{ tool: "codex", ready: true, line: "can start here (codex 1)" }], side_by_side: null })).toEqual(["", "Reviewers  the project's list, tried top to bottom", "  1. codex: can start here (codex 1)", "  reviewer_web: off"]);
  });

  it("8. the Action reads the set before it falls back to Claude Code", () => {
    const script = readFileSync(join(__dirname, "../../../scripts/action-scan.sh"), "utf8");
    expect(script).toMatch(/side_by_side/);
  });
});
