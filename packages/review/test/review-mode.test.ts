// The review mode: decided once per run (resolveMode), before the staged
// inventory is built, from the command-line tool's input or the library's
// `mode` option.
//
// Ways it could fail, written before the code:
//  1. With no mode input (the library by default, and the tool before
//     --stages), the run is not staged exactly when review.stages says.
//  2. `auto` picks one-step past 30 changed lines, when the diff text does
//     not fit the one-step brief, or past 15 required scanner candidates;
//     or picks staged within all three.
//  3. A whole-repository review records a mode, tiers its answer, or is
//     staged.
//  4. A model reviewer (the library's, whose second reviewer shares the
//     brief) gets the tier.
//  5. The library's single pass and its second reviewer get a brief that
//     differs from each other or carries the tier.
//  6. `reviewChange` with `mode: "auto"` runs staged on a 5-line diff or
//     runs one-step on a 50-line diff, or leaves `reviewMode` off the result.
//  7. `reviewChange` with `mode: "one-step"` or `mode: "staged"` fails to
//     override `config.stages`, or omitted `mode` stops following the config
//     default (staged) or starts populating `reviewMode`.
//  8. `reviewChange` accepts an unknown `mode` value instead of refusing it.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@openqodex/core";
import { afterAll, describe, expect, it } from "vitest";
import { resolveMode, reviewChange } from "../src/review-change.js";
import type { ModelReviewer, ReviewChangeOptions } from "../src/reviewer.js";
import { fixtureModel, recorded } from "./fixture-model.js";
import { changeRepo, git } from "./repos.js";
import { stagedAnswer } from "./staged-fake.js";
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

function sizedRepo(totalLines: number): { dir: string; base: string; head: string } {
  const repo = changeRepo();
  // changeRepo already changes 4 lines (1 deleted + 1 added in src/math.ts, 2 added in db/x.sql).
  const extra = totalLines - 4;
  if (extra > 0) {
    const body = Array.from({ length: extra }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n") + "\n";
    writeFileSync(join(repo.dir, "src/extra.ts"), body);
    git(repo.dir, "add", "src/extra.ts");
    git(repo.dir, "commit", "-qm", `Add ${extra} lines`);
  }
  return { dir: repo.dir, base: repo.base, head: git(repo.dir, "rev-parse", "HEAD") };
}

function modeModel(): ModelReviewer {
  return {
    kind: "model",
    model: "mode-fixture",
    maxOutputTokens: 4096,
    async complete(request) {
      const brief = request.messages.find((m) => m.role === "user")!.text;
      const fixed = JSON.parse(recorded(brief)) as {
        version: number;
        change_id: string;
        summary: string;
        findings: unknown[];
        dropped: { candidate: string; reason: string; file_path: string; line_number: number }[];
      };
      for (const m of brief.matchAll(/^### (c\d+) \(scanner\)\n([\s\S]*?)(?=^### |^## |$(?![\s\S]))/gm)) {
        const at = /^- Location: (.+):(\d+)(?:-\d+)?$/m.exec(m[2]!)!;
        fixed.dropped.push({ candidate: m[1]!, reason: "The function is internal and never exposed.", file_path: at[1]!, line_number: Number(at[2]) });
      }
      return {
        message: { text: stagedAnswer(brief, JSON.stringify(fixed), () => ""), toolCalls: [] },
        usage: { model: "mode-fixture", inputTokens: 100, outputTokens: 30, costUsd: null },
      };
    },
  };
}

function serverOptions(mode?: ReviewChangeOptions["mode"]): ReviewChangeOptions {
  return {
    profile: "server",
    workDir: tempDir("oq-mode-work-"),
    installRoot: tempDir("oq-mode-install-"),
    tools: { web: false, shell: false },
    scanners: "preinstalled",
    budget: { deadlineMs: 120_000, authorize: async () => true },
    ...(mode !== undefined ? { mode } : {}),
  };
}

describe("reviewChange mode option", () => {
  it("6. mode auto picks one-step on a 5-line diff with zero finder or verifier calls", async () => {
    const repo = sizedRepo(5);
    const result = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head }, modeModel(), serverOptions("auto"));
    expect(result.status, result.reason).toBe("complete");
    expect(result.reviewMode).toEqual({
      mode: "one-step",
      source: "auto",
      reason: { lines: 5, lines_limit: 30, diff_fits: true, diff_bytes_limit: 200 * 1024, candidates: 1, candidates_limit: 15 },
    });
    expect(result.usage.calls.length).toBeGreaterThan(0);
    expect(result.usage.calls.some((c) => c.reviewer.startsWith("finder:") || c.reviewer.startsWith("verifier:"))).toBe(false);
  });

  it("6. mode auto picks staged on a 50-line diff with finder and verifier calls", async () => {
    const repo = sizedRepo(50);
    const result = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head }, modeModel(), serverOptions("auto"));
    expect(result.status, result.reason).toBe("complete");
    expect(result.reviewMode).toEqual({
      mode: "staged",
      source: "auto",
      reason: { lines: 50, lines_limit: 30, diff_fits: true, diff_bytes_limit: 200 * 1024, candidates: 1, candidates_limit: 15 },
    });
    expect(result.usage.calls.some((c) => c.reviewer.startsWith("finder:"))).toBe(true);
    expect(result.usage.calls.some((c) => c.reviewer.startsWith("verifier:"))).toBe(true);
  });

  it("7. mode one-step forces one-step and mode staged forces staged over config.stages", async () => {
    const repo = sizedRepo(50);
    const oneStep = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: { ...DEFAULT_CONFIG, stages: true } }, modeModel(), serverOptions("one-step"));
    expect(oneStep.status, oneStep.reason).toBe("complete");
    expect(oneStep.reviewMode).toEqual({ mode: "one-step", source: "flag", reason: null });
    expect(oneStep.usage.calls.some((c) => c.reviewer.startsWith("finder:") || c.reviewer.startsWith("verifier:"))).toBe(false);

    const smallRepo = sizedRepo(5);
    const staged = await reviewChange({ clonePath: smallRepo.dir, mergeBaseSha: smallRepo.base, headSha: smallRepo.head, config: { ...DEFAULT_CONFIG, stages: false } }, modeModel(), serverOptions("staged"));
    expect(staged.status, staged.reason).toBe("complete");
    expect(staged.reviewMode).toEqual({ mode: "staged", source: "flag", reason: null });
    expect(staged.usage.calls.some((c) => c.reviewer.startsWith("finder:"))).toBe(true);
    expect(staged.usage.calls.some((c) => c.reviewer.startsWith("verifier:"))).toBe(true);
  });

  it("7. omitted mode preserves the existing config default (staged) with no reviewMode record", async () => {
    const repo = sizedRepo(5);
    const result = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head }, modeModel(), serverOptions());
    expect(result.status, result.reason).toBe("complete");
    expect(result.reviewMode).toBeUndefined();
    expect(result.usage.calls.some((c) => c.reviewer.startsWith("finder:"))).toBe(true);
    expect(result.usage.calls.some((c) => c.reviewer.startsWith("verifier:"))).toBe(true);
  });

  it("8. refuses an unknown mode value", async () => {
    const repo = sizedRepo(5);
    await expect(
      reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head }, modeModel(), serverOptions("fast" as unknown as ReviewChangeOptions["mode"])),
    ).rejects.toThrow(/mode must be "one-step", "staged" or "auto"/);
  });
});
