// Host helpers for server reviews: `deepenForReview` and `finderShare`.
//
// Ways they could fail, written before the code:
//  1. A depth-1 clone of a local remote does not report `shallow_history`
//     from `decideIncremental`, or `deepenForReview` fails to deepen it so
//     that `reviewChange` proves the merge base and finishes.
//  2. A depth-1 clone whose head commit sits on a non-default pull request
//     ref (`refs/pull/1/head`) is not deepened when `headRef` is passed, or
//     runs past the attempt needed to prove ancestry.
//  3. An already-complete clone attempts a fetch instead of returning
//     `{ ok: true, fetched: false, attempts: 0 }` with zero network access
//     (proved by removing the `origin` remote first).
//  4. A diverged merge base, a missing commit, or missing objects in the
//     commit chain triggers a fetch instead of returning `fetched: false`
//     with its typed `reasonKind`; or a configured git hook runs during a
//     deepen fetch.
//  5. `finderShare` allows finder calls at or above `share * cap`, blocks
//     finder calls below `share * cap`, blocks verifier or non-finder calls
//     once finders hit their share, drops `deadlineMs`, or accepts an
//     invalid `cap` or `share`.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { decideIncremental } from "../src/incremental.js";
import { deepenForReview, finderShare } from "../src/host-helpers.js";
import { reviewChange } from "../src/review-change.js";
import type { AuthorizeRequest, Budget, ModelReviewer, ReviewChangeOptions } from "../src/reviewer.js";
import type { ReviewerRole, UsageTotals } from "../src/usage.js";
import { stagedAnswer } from "./staged-fake.js";
import { changeRepo, git } from "./repos.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const EMPTY_USAGE: UsageTotals = {
  attempts: 0,
  invoked: 0,
  failed: 0,
  refused: 0,
  inputTokens: 0,
  outputTokens: 0,
  freshInputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  costUsd: 0,
};

function authorizeCall(reviewer: ReviewerRole, costUsd: number): AuthorizeRequest {
  return {
    callId: `call-${reviewer}`,
    attempt: 1,
    reviewer,
    purpose: reviewer.startsWith("finder:") ? "find" : reviewer.startsWith("verifier:") ? "verify" : "brief",
    model: "fixture-model",
    maxOutputTokens: 2048,
    requestChars: 1000,
    usageSoFar: { ...EMPTY_USAGE, costUsd },
  };
}

function stagedCleanModel(): ModelReviewer {
  return {
    kind: "model",
    model: "fixture-model",
    maxOutputTokens: 4096,
    async complete(request) {
      const brief = request.messages.find((m) => m.role === "user")?.text ?? "";
      const id = /`change_id`: `([0-9a-f]{6,})`/.exec(brief)?.[1] ?? /change_id\W+([0-9a-f]{6,})/.exec(brief)?.[1] ?? "";
      const candidates = [...brief.matchAll(/^### (c\d+) \(scanner\)\n([\s\S]*?)(?=^### |^## |$(?![\s\S]))/gm)].map((m) => {
        const loc = /^- Location: (.+):(\d+)/m.exec(m[2]!);
        return { candidate: m[1]!, reason: "Internal fixture function.", file_path: loc?.[1] ?? "", line_number: Number(loc?.[2] ?? 1) };
      });
      const answer = { version: 2, change_id: id, summary: "Reviewed the change.", findings: [], dropped: candidates };
      return {
        message: { text: stagedAnswer(brief, JSON.stringify(answer), () => ""), toolCalls: [] },
        usage: { model: "fixture-model", inputTokens: 100, outputTokens: 20, costUsd: 0.001 },
      };
    },
  };
}

function serverOptions(): ReviewChangeOptions {
  const workDir = tempDir("oq-hh-work-");
  return {
    profile: "server",
    workDir,
    installRoot: workDir,
    budget: { deadlineMs: 120_000, authorize: async () => true },
    tools: { web: false, shell: false },
    scanners: "preinstalled",
  };
}

describe("deepenForReview", () => {
  it("1. deepens a depth-1 clone after shallow_history so reviewChange proves the merge base", async () => {
    const repo = changeRepo();
    // Add one extra commit on feature so base is two commits behind head.
    writeFileSync(join(repo.dir, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a - b + 0;\n}\n");
    git(repo.dir, "add", "-A");
    git(repo.dir, "commit", "-qm", "Second change");
    const head = git(repo.dir, "rev-parse", "HEAD");
    git(repo.dir, "tag", "base-commit", repo.base);

    const parent = tempDir("oq-hh-shallow-");
    git(parent, "clone", "-q", "--depth", "1", "--branch", "feature", `file://${repo.dir}`, "c");
    const clone = join(parent, "c");
    git(clone, "fetch", "-q", "--depth", "1", "origin", "tag", "base-commit");

    const before = await decideIncremental({ clonePath: clone, mergeBaseSha: repo.base, headSha: head });
    expect(before.ok).toBe(false);
    if (!before.ok) expect(before.reasonKind).toBe("shallow_history");

    const blocked = await reviewChange({ clonePath: clone, mergeBaseSha: repo.base, headSha: head }, stagedCleanModel(), serverOptions());
    expect(blocked.status).toBe("incomplete");
    expect(blocked.reasonCode).toBe("merge_base_unproven");

    const deepened = await deepenForReview({ clonePath: clone, mergeBaseSha: repo.base, headSha: head });
    expect(deepened).toEqual({ ok: true, fetched: true, attempts: 1 });

    const after = await decideIncremental({ clonePath: clone, mergeBaseSha: repo.base, headSha: head });
    expect(after.ok).toBe(true);

    const reviewed = await reviewChange({ clonePath: clone, mergeBaseSha: repo.base, headSha: head }, stagedCleanModel(), serverOptions());
    expect(reviewed.status, reviewed.reason).toBe("complete");
  }, 60_000);

  it("1b. deepens a depth-1 branch clone when the merge base commit has not been fetched yet", async () => {
    const repo = changeRepo();
    writeFileSync(join(repo.dir, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a - b + 0;\n}\n");
    git(repo.dir, "add", "-A");
    git(repo.dir, "commit", "-qm", "Second change");
    const head = git(repo.dir, "rev-parse", "HEAD");

    const parent = tempDir("oq-hh-shallow-nobase-");
    git(parent, "clone", "-q", "--depth", "1", "--branch", "feature", `file://${repo.dir}`, "c");
    const clone = join(parent, "c");

    const before = await decideIncremental({ clonePath: clone, mergeBaseSha: repo.base, headSha: head });
    expect(before.ok).toBe(false);
    if (!before.ok) expect(before.reasonKind).toBe("missing_commit");

    const deepened = await deepenForReview({ clonePath: clone, mergeBaseSha: repo.base, headSha: head });
    expect(deepened).toEqual({ ok: true, fetched: true, attempts: 1 });

    const after = await decideIncremental({ clonePath: clone, mergeBaseSha: repo.base, headSha: head });
    expect(after.ok).toBe(true);
  });

  it("2. deepens a head on a pull request ref (refs/pull/1/head) not on the default branch", async () => {
    const remote = tempDir("oq-hh-fork-remote-");
    git(remote, "init", "-q", "-b", "main");
    writeFileSync(join(remote, "a.ts"), "export const a = 1;\n");
    git(remote, "add", "-A");
    git(remote, "commit", "-qm", "c1");
    const base = git(remote, "rev-parse", "HEAD");

    // Create a 3-commit PR branch, publish it only at refs/pull/1/head, and delete the branch.
    git(remote, "checkout", "-q", "-b", "pr-topic");
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(remote, "p.ts"), `export const p = ${i};\n`);
      git(remote, "add", "-A");
      git(remote, "commit", "-qm", `pr-${i}`);
    }
    const head = git(remote, "rev-parse", "HEAD");
    git(remote, "update-ref", "refs/pull/1/head", head);
    git(remote, "checkout", "-q", "main");
    git(remote, "branch", "-D", "pr-topic");
    // Advance main so the default branch is separate from the PR ref.
    writeFileSync(join(remote, "m.ts"), "export const m = 2;\n");
    git(remote, "add", "-A");
    git(remote, "commit", "-qm", "main-tip");
    git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");

    const parent = tempDir("oq-hh-fork-clone-");
    git(parent, "clone", "-q", "--depth", "1", `file://${remote}`, "c");
    const clone = join(parent, "c");
    git(clone, "fetch", "-q", "--depth", "1", "origin", "refs/pull/1/head");
    git(clone, "fetch", "-q", "--depth", "1", "origin", base);

    const before = await decideIncremental({ clonePath: clone, mergeBaseSha: base, headSha: head });
    expect(before.ok).toBe(false);
    if (!before.ok) expect(before.reasonKind).toBe("shallow_history");

    // Without headRef, deepening the default branch alone cannot reach the PR head's base.
    const withoutRef = await deepenForReview({ clonePath: clone, mergeBaseSha: base, headSha: head, step: 10, tries: 1 });
    expect(withoutRef.ok).toBe(false);
    expect(withoutRef.fetched).toBe(true);
    if (!withoutRef.ok) expect(withoutRef.reasonKind).toBe("shallow_history");

    // With headRef and step=2 across 3 commits, it needs 2 tries and stops before try 3.
    const withRef = await deepenForReview({
      clonePath: clone,
      mergeBaseSha: base,
      headSha: head,
      headRef: "refs/pull/1/head",
      step: 2,
      tries: 3,
    });
    expect(withRef).toEqual({ ok: true, fetched: true, attempts: 2 });
    const after = await decideIncremental({ clonePath: clone, mergeBaseSha: base, headSha: head });
    expect(after.ok).toBe(true);
  });

  it("3. makes zero fetch on an already-complete clone even with origin removed", async () => {
    const repo = changeRepo();
    const parent = tempDir("oq-hh-complete-");
    git(parent, "clone", "-q", "--branch", "feature", `file://${repo.dir}`, "c");
    const clone = join(parent, "c");
    git(clone, "remote", "remove", "origin");

    const result = await deepenForReview({ clonePath: clone, mergeBaseSha: repo.base, headSha: repo.head });
    expect(result).toEqual({ ok: true, fetched: false, attempts: 0 });
  });

  it("4. makes zero fetch on diverged, missing_commit, or missing_objects, and runs no git hooks", async () => {
    // Diverged: target tip is not an ancestor of feature head.
    const repo = changeRepo();
    git(repo.dir, "checkout", "-q", "main");
    writeFileSync(join(repo.dir, "later.txt"), "later\n");
    git(repo.dir, "add", "-A");
    git(repo.dir, "commit", "-qm", "Later");
    const tip = git(repo.dir, "rev-parse", "HEAD");
    git(repo.dir, "checkout", "-q", "feature");

    const diverged = await deepenForReview({ clonePath: repo.dir, mergeBaseSha: tip, headSha: repo.head });
    expect(diverged.ok).toBe(false);
    expect(diverged.fetched).toBe(false);
    expect(diverged.attempts).toBe(0);
    if (!diverged.ok) expect(diverged.reasonKind).toBe("diverged");

    // Missing commit: commit id not in clone.
    const absent = "0123456789abcdef0123456789abcdef01234567";
    const missingCommit = await deepenForReview({ clonePath: repo.dir, mergeBaseSha: absent, headSha: repo.head });
    expect(missingCommit.ok).toBe(false);
    expect(missingCommit.fetched).toBe(false);
    expect(missingCommit.attempts).toBe(0);
    if (!missingCommit.ok) expect(missingCommit.reasonKind).toBe("missing_commit");

    // Missing objects in the commit chain: remove the loose intermediate commit object.
    const broken = tempDir("oq-hh-missing-obj-");
    git(broken, "init", "-q", "-b", "main");
    writeFileSync(join(broken, "a.txt"), "1\n");
    git(broken, "add", "-A");
    git(broken, "commit", "-qm", "c1");
    const b1 = git(broken, "rev-parse", "HEAD");
    writeFileSync(join(broken, "a.txt"), "2\n");
    git(broken, "add", "-A");
    git(broken, "commit", "-qm", "c2");
    const mid = git(broken, "rev-parse", "HEAD");
    writeFileSync(join(broken, "a.txt"), "3\n");
    git(broken, "add", "-A");
    git(broken, "commit", "-qm", "c3");
    const b3 = git(broken, "rev-parse", "HEAD");
    rmSync(join(broken, ".git", "objects", mid.slice(0, 2), mid.slice(2)), { force: true });

    const missingObjects = await deepenForReview({ clonePath: broken, mergeBaseSha: b1, headSha: b3 });
    expect(missingObjects.ok).toBe(false);
    expect(missingObjects.fetched).toBe(false);
    expect(missingObjects.attempts).toBe(0);
    if (!missingObjects.ok) expect(missingObjects.reasonKind).toBe("missing_objects");

    // Hooks disabled during deepen fetch: configure a reference-transaction hook that touches a marker file.
    const hookRepo = changeRepo();
    git(hookRepo.dir, "tag", "base-commit", hookRepo.base);
    const hookParent = tempDir("oq-hh-hook-");
    git(hookParent, "clone", "-q", "--depth", "1", "--branch", "feature", `file://${hookRepo.dir}`, "c");
    const hookClone = join(hookParent, "c");
    git(hookClone, "fetch", "-q", "--depth", "1", "origin", "tag", "base-commit");
    const hooksDir = join(hookParent, "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const marker = join(hookParent, "hook-ran");
    writeFileSync(join(hooksDir, "reference-transaction"), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
    git(hookClone, "config", "core.hooksPath", hooksDir);

    const hooked = await deepenForReview({ clonePath: hookClone, mergeBaseSha: hookRepo.base, headSha: hookRepo.head });
    expect(hooked).toEqual({ ok: true, fetched: true, attempts: 1 });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("finderShare", () => {
  it("5. refuses finder roles at or above share * cap while passing verifiers and other roles to budget.authorize up to 100%", async () => {
    const seen: ReviewerRole[] = [];
    const cap = 1.0;
    const inner: Budget = {
      deadlineMs: 90_000,
      async authorize(call) {
        seen.push(call.reviewer);
        return (call.usageSoFar.costUsd ?? 0) < cap;
      },
    };
    const wrapped = finderShare(inner, {
      cap,
      spent: (call) => call.usageSoFar.costUsd ?? 0,
    });
    expect(wrapped.deadlineMs).toBe(90_000);

    // Below 85%: finder calls pass through to inner budget.
    expect(await wrapped.authorize(authorizeCall("finder:u1:local", 0.0))).toBe(true);
    expect(await wrapped.authorize(authorizeCall("finder:u1:contracts", 0.849))).toBe(true);

    // At and above 85%: finder calls are refused without calling inner budget.
    const beforeRefuse = seen.length;
    expect(await wrapped.authorize(authorizeCall("finder:u1:local", 0.85))).toBe(false);
    expect(await wrapped.authorize(authorizeCall("finder:u2:local:retry1", 0.9))).toBe(false);
    expect(seen.length).toBe(beforeRefuse);

    // Verifiers and non-finders still pass through up to 100% of cap.
    expect(await wrapped.authorize(authorizeCall("verifier:1", 0.85))).toBe(true);
    expect(await wrapped.authorize(authorizeCall("verifier:1:assembly1", 0.99))).toBe(true);
    expect(await wrapped.authorize(authorizeCall("primary", 0.95))).toBe(true);
    expect(await wrapped.authorize(authorizeCall("second", 0.95))).toBe(true);
    // At 100%, the inner budget itself refuses verifiers.
    expect(await wrapped.authorize(authorizeCall("verifier:2", 1.0))).toBe(false);

    // Custom share and inner refusal below finder share.
    const strictInner: Budget = { deadlineMs: 30_000, async authorize() { return false; } };
    const strictWrapped = finderShare(strictInner, { cap: 10, share: 0.5, spent: () => 1 });
    expect(await strictWrapped.authorize(authorizeCall("finder:u1:local", 1))).toBe(false);

    // Non-finite spent fails closed for finders.
    const nanWrapped = finderShare(inner, { cap: 10, spent: () => Number.NaN });
    expect(await nanWrapped.authorize(authorizeCall("finder:u1:local", 0))).toBe(false);

    // Validation of cap and share.
    expect(() => finderShare(inner, { cap: -1, spent: () => 0 })).toThrow(RangeError);
    expect(() => finderShare(inner, { cap: Number.NaN, spent: () => 0 })).toThrow(RangeError);
    expect(() => finderShare(inner, { cap: 1, share: 0, spent: () => 0 })).toThrow(RangeError);
    expect(() => finderShare(inner, { cap: 1, share: 1.01, spent: () => 0 })).toThrow(RangeError);
  });
});
