// The review mode: decided once per run (resolveMode), before the staged
// inventory is built, and only by the command-line tool's input.
//
// Ways it could fail, written before the code:
//  1. With no mode input (the library, and the tool before --stages), the
//     run is not staged exactly when review.stages says.
//  2. `auto` picks one-step past 30 changed lines, when the diff text does
//     not fit the one-step brief, or past 15 required scanner candidates;
//     or picks staged within all three.
//  3. A whole-repository review records a mode, tiers its answer, or is
//     staged.
//  4. A model reviewer (the library's, whose second reviewer shares the
//     brief) gets the tier.
//  5. The library's single pass and its second reviewer get a brief that
//     differs from each other or carries the tier.
import { DEFAULT_CONFIG } from "@openqodex/core";
import { afterAll, describe, expect, it } from "vitest";
import { resolveMode, reviewChange } from "../src/review-change.js";
import type { ReviewChangeOptions } from "../src/reviewer.js";
import { fixtureModel } from "./fixture-model.js";
import { changeRepo } from "./repos.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const LIMITS = { lines: 30, diffBytes: 200 * 1024, candidates: 15 };
const AUTO = { pick: "auto" as const, limits: LIMITS };
const small = { stages: true, whole: false, model: false, lines: 30, diffBytes: 1000, diffFits: true, candidates: 15 };

describe("resolveMode", () => {
  it("1. with no input follows review.stages, records nothing and never tiers", () => {
    expect(resolveMode(undefined, small)).toEqual({ staged: true, record: null, tier: false });
    expect(resolveMode(undefined, { ...small, stages: false })).toEqual({ staged: false, record: null, tier: false });
  });

  it("1. a config or flag input runs that mode and records where it came from", () => {
    expect(resolveMode({ pick: "staged", source: "config" }, { ...small, stages: false })).toEqual({ staged: true, record: { mode: "staged", source: "config", reason: null }, tier: false });
    expect(resolveMode({ pick: "one-step", source: "flag" }, small)).toEqual({ staged: false, record: { mode: "one-step", source: "flag", reason: null }, tier: true });
  });

  it("2. auto picks one-step at 30 changed lines and staged at 31", () => {
    const at = resolveMode(AUTO, small);
    expect(at.staged).toBe(false);
    expect(at.tier).toBe(true);
    expect(at.record).toEqual({ mode: "one-step", source: "auto", reason: { lines: 30, lines_limit: 30, diff_fits: true, diff_bytes_limit: LIMITS.diffBytes, candidates: 15, candidates_limit: 15 } });
    const over = resolveMode(AUTO, { ...small, lines: 31 });
    expect(over.staged).toBe(true);
    expect(over.tier).toBe(false);
    expect(over.record?.mode).toBe("staged");
  });

  it("2. auto picks staged when the diff text overflows the brief or passes the limit", () => {
    expect(resolveMode(AUTO, { ...small, lines: 3, diffFits: false }).record).toMatchObject({ mode: "staged", reason: { diff_fits: false } });
    expect(resolveMode(AUTO, { ...small, lines: 3, diffBytes: LIMITS.diffBytes + 1 }).record).toMatchObject({ mode: "staged", reason: { diff_fits: false } });
  });

  it("2. auto picks staged at 16 required candidates", () => {
    expect(resolveMode(AUTO, { ...small, candidates: 16 }).record).toMatchObject({ mode: "staged", reason: { candidates: 16 } });
  });

  it("3. a whole-repository review is one pass with no record and no tier, whatever the input", () => {
    for (const input of [undefined, AUTO, { pick: "one-step" as const, source: "flag" as const }, { pick: "staged" as const, source: "config" as const }]) {
      expect(resolveMode(input, { ...small, whole: true })).toEqual({ staged: false, record: null, tier: false });
    }
  });

  it("4. a model reviewer never gets the tier", () => {
    expect(resolveMode({ pick: "one-step", source: "flag" }, { ...small, model: true }).tier).toBe(false);
    expect(resolveMode(AUTO, { ...small, model: true }).tier).toBe(false);
  });
});

describe("the library's one-step brief", () => {
  it("5. the single pass and its second reviewer get the same brief, without the tier", async () => {
    const repo = changeRepo();
    const primary = fixtureModel();
    const second = fixtureModel({ model: "second-model" });
    const options: ReviewChangeOptions = { profile: "server", workDir: tempDir("oq-mode-work-"), installRoot: tempDir("oq-mode-install-"), tools: { web: false, shell: false }, scanners: "preinstalled", secondReviewer: second, budget: { deadlineMs: 120_000, authorize: async () => true } };
    const result = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: { ...DEFAULT_CONFIG, stages: false } }, primary, options);
    expect(result.status).not.toBe("incomplete");
    const briefOf = (requests: typeof primary.requests) => requests[0]?.messages.find((m) => m.role === "user")?.text ?? "";
    const first = briefOf(primary.requests);
    expect(first).toContain("## Answer");
    expect(briefOf(second.requests)).toBe(first);
    expect(first).not.toContain("`tier`");
    expect(first).toContain("an item on one is not a defect.");
  });
});
