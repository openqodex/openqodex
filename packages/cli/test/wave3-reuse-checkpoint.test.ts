import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPush, cleanupDiffs, getChange, loadConfig, resolveInstructionFiles, reviewPolicyHash } from "@openqodex/core";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { stagedFake } from "../../review/test/staged-fake.js";
import { run as runReviewCommand } from "../src/commands/review.js";
import { parseFlags } from "../src/flags.js";
import { readInstructions } from "../src/instructions.js";
import {
  deleteHomeCheckpoint,
  homeCheckpointPath,
  pruneHomeReceipts,
  readHomeCheckpoint,
  readHomeLastReview,
  readHomeReceipt,
  readVerifiedLastReport,
  writeHomeCheckpoint,
} from "../src/receipts.js";
import { runReview } from "../src/review-run.js";
import { cli, git, sandbox, type Sandbox } from "./init-helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.30.1-test";

let s: Sandbox;
let stdoutText = "";
let stderrText = "";

beforeEach(() => {
  s = sandbox({
    "a.ts": "export const a = 1;\n",
    "b.ts": "export const b = 2;\n",
    ".openqodex/config.yaml": "version: 1\nreview:\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: medium\n",
  });
  vi.stubEnv("OPENQODEX_HOME", s.oqHome);
  vi.stubEnv(DEPTH_ENV, "");
  stdoutText = "";
  stderrText = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdoutText += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderrText += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function makeCountingDriver(opts: {
  name?: string;
  failUnitMatch?: RegExp;
  raiseFinding?: boolean;
  onStart?: (count: number) => void;
} = {}) {
  let starts = 0;
  let findCalls = 0;
  const seenFindBriefs: string[] = [];
  const driver: ReviewerDriver = {
    name: opts.name ?? "claude",
    traced: true,
    detect: async () => ({ ok: true, version: "9.9.9", bin: "/fake/claude" }),
    start({ snapshotDir }): ReviewerSession {
      starts += 1;
      opts.onStart?.(starts);
      const base = stagedFake(
        {
          pid: 100 + starts,
          async send(text: string): Promise<Turn> {
            const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
            const finalText = JSON.stringify({
              version: 2,
              change_id: id,
              summary: "Updated files.",
              findings: opts.raiseFinding
                ? [
                    {
                      severity: "major",
                      category: "bug",
                      confidence: 0.9,
                      file_path: "a.ts",
                      line_number: 1,
                      title: "Broken constant",
                      problem: "a is wrong.",
                      consequence: "Callers get wrong value.",
                      fix: "Fix a.",
                      suggested_change: null,
                      source: null,
                      candidate: null,
                    },
                  ]
                : [],
              dropped: [],
            });
            return {
              finalText,
              calls: [
                { tool: "Read", input: { file_path: "a.ts" }, ok: true, read: { path: "a.ts", start: 1, lines: 2 } },
                { tool: "Read", input: { file_path: "b.ts" }, ok: true, read: { path: "b.ts", start: 1, lines: 2 } },
              ],
              usage: { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null },
              sessionId: `s-${starts}`,
              failure: null,
            };
          },
          async close() {},
        },
        snapshotDir,
      );
      return {
        pid: base.pid,
        async send(text: string): Promise<Turn> {
          if (text.includes("# OpenQodex review brief: find pass")) {
            findCalls += 1;
            seenFindBriefs.push(text);
            if (opts.failUnitMatch && opts.failUnitMatch.test(text)) {
              return {
                finalText: "",
                calls: [],
                usage: { turns: 1, input_tokens: 5, output_tokens: 0, cost_usd: null },
                sessionId: `fail-${starts}`,
                failure: "simulated timeout on unit",
              };
            }
          }
          return base.send(text);
        },
        close: () => base.close(),
      };
    },
  };
  return {
    driver,
    get starts() {
      return starts;
    },
    get findCalls() {
      return findCalls;
    },
    seenFindBriefs,
  };
}

describe("Wave 3.2: home checkpoint storage", () => {
  it("reads, writes, deletes, refuses invalid/symlink/oversized checkpoints, and prunes stale checkpoints", () => {
    const key = "a".repeat(64);
    const data = {
      version: 2 as const,
      changeId: "e".repeat(64),
      reviewer: { driver: "claude", model: "opus", effort: "medium" },
      finders: [],
      verifiers: [],
    };
    expect(writeHomeCheckpoint(s.oqHome, s.repo, key, data)).toBe(true);
    expect(readHomeCheckpoint(s.oqHome, s.repo, key)).toEqual(data);

    // Progress from before the verifiers named an effect is refused.
    const beforeKey = "f".repeat(64);
    expect(writeHomeCheckpoint(s.oqHome, s.repo, beforeKey, { ...data, version: 1 as never })).toBe(true);
    expect(readHomeCheckpoint(s.oqHome, s.repo, beforeKey)).toBeNull();

    // Invalid keys refused.
    expect(readHomeCheckpoint(s.oqHome, s.repo, "not-hex")).toBeNull();
    expect(() => writeHomeCheckpoint(s.oqHome, s.repo, "../escape", data)).toThrow();

    // Oversized checkpoint (> 2 MB) returns false and is not written.
    const bigData = {
      version: 2 as const,
      finders: [
        {
          unitId: "u1",
          passRole: "finder:u1:all",
          hunkIds: ["h1"],
          answer: { version: "find-3" as const, change_id: "x", unit: "u1", examined: ["h1"], candidates: [] },
          briefCarried: [],
          digestCarried: [],
          delivered: [],
          dropped: [{ title: "x".repeat(2_200_000), file_path: "a.ts", confidence: 0.5, reason: "big" }],
        },
      ],
      verifiers: [],
    };
    const keyBig = "b".repeat(64);
    expect(writeHomeCheckpoint(s.oqHome, s.repo, keyBig, bigData)).toBe(false);
    expect(readHomeCheckpoint(s.oqHome, s.repo, keyBig)).toBeNull();

    // Delete removes checkpoint.
    deleteHomeCheckpoint(s.oqHome, s.repo, key);
    expect(readHomeCheckpoint(s.oqHome, s.repo, key)).toBeNull();

    // Symlink at checkpoint file is refused.
    const symKey = "c".repeat(64);
    const symPath = homeCheckpointPath(s.oqHome, s.repo, symKey);
    const target = join(s.root, "outside.json");
    writeFileSync(target, JSON.stringify(data));
    mkdirSync(join(symPath, ".."), { recursive: true });
    symlinkSync(target, symPath);
    expect(readHomeCheckpoint(s.oqHome, s.repo, symKey)).toBeNull();

    // Pruning removes checkpoints older than 30 days.
    const oldKey = "d".repeat(64);
    expect(writeHomeCheckpoint(s.oqHome, s.repo, oldKey, data)).toBe(true);
    const oldPath = homeCheckpointPath(s.oqHome, s.repo, oldKey);
    const past = new Date(Date.now() - 35 * 24 * 3600_000);
    utimesSync(oldPath, past, past);
    pruneHomeReceipts(s.oqHome);
    expect(existsSync(oldPath)).toBe(false);
  });
});

describe("Wave 3.2b: --reuse, --fresh, and cross-run finding diffs", () => {
  it("lists --reuse and --fresh in openqodex review --help", () => {
    const r = cli(s, ["review", "--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("--reuse");
    expect(r.stdout).toContain("--fresh");
  });

  it("refuses invalid --reuse and --fresh flag combinations", async () => {
    await expect(runReviewCommand(["--cwd", s.repo, "--reuse", "--fresh"])).rejects.toThrow(/--reuse and --fresh/);
    await expect(runReviewCommand(["--cwd", s.repo, "--reuse", "--all"])).rejects.toThrow(/--reuse cannot be used with --all/);
    await expect(runReviewCommand(["--cwd", s.repo, "--reuse", "--agent"])).rejects.toThrow(/--reuse is for the review/);
    await expect(runReviewCommand(["--cwd", s.repo, "--reuse", "--finalize"])).rejects.toThrow(/--reuse is for the review/);
    await expect(runReviewCommand(["--cwd", s.repo, "--reuse", "--report-dir", join(s.root, "out")])).rejects.toThrow(/--reuse cannot be used with --report-dir/);
    await expect(runReviewCommand(["--cwd", s.repo, "--reuse", "main"])).rejects.toThrow(/--reuse cannot be used with a branch/);
    await expect(runReviewCommand(["--cwd", s.repo, "--fresh", "--agent"])).rejects.toThrow(/--fresh is for the review/);
    await expect(runReviewCommand(["--cwd", s.repo, "--fresh", "--finalize"])).rejects.toThrow(/--fresh is for the review/);
  });

  it("reopens verified identical report with 0 sessions under --reuse, and falls back when changed or tampered", async () => {
    writeFileSync(join(s.repo, "a.ts"), "export const a = 2;\n");

    // First review runs live (one-step for speed and determinism).
    const first = makeCountingDriver();
    const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--no-install"], {});
    const code1 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      drivers: [first.driver],
    });
    expect(code1).toBe(0);
    expect(first.starts).toBe(1);
    const last = readHomeLastReview(s.oqHome, s.repo);
    expect(last).not.toBeNull();
    expect(last).not.toBe("unverified");
    if (last && last !== "unverified") {
      expect(last.policy_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(last.tool_version).toBe("0.30.1-test");
      expect(last.verdict).toBe("passed");
    }

    // Second review with --reuse starts 0 sessions and reopens the verified report.
    stdoutText = "";
    stderrText = "";
    const second = makeCountingDriver();
    const code2 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      reuse: true,
      drivers: [second.driver],
    });
    expect(code2).toBe(0);
    expect(second.starts).toBe(0);
    expect(stderrText).toContain("Reopened verified report from");
    expect(stderrText).toContain("(0 tokens used).");
    expect(stdoutText).toContain("Report:");
    expect(stdoutText).toMatch(/Passed|No findings/);

    // Re-running without --reuse or --fresh prints the pre-scan note.
    stdoutText = "";
    stderrText = "";
    const third = makeCountingDriver();
    const code3 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      drivers: [third.driver],
    });
    expect(code3).toBe(0);
    expect(third.starts).toBe(1);
    expect(stderrText).toContain("Note: an identical verified review already exists for this change; pass --reuse to reopen it with 0 tokens.");

    // Tampering report.json invalidates --reuse and forces a fresh review.
    const verified = readVerifiedLastReport(s.oqHome, s.repo);
    expect(verified).not.toBeNull();
    writeFileSync(join(verified!.last.dir, "report.json"), `${readFileSync(join(verified!.last.dir, "report.json"), "utf8")} `);
    expect(readVerifiedLastReport(s.oqHome, s.repo)).toBeNull();

    stderrText = "";
    const fourth = makeCountingDriver();
    const code4 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      reuse: true,
      drivers: [fourth.driver],
    });
    expect(code4).toBe(0);
    expect(fourth.starts).toBe(1);
    expect(stderrText).toContain("No verified report matches this change and policy; running a fresh review.");

    // Changing a file invalidates --reuse and runs fresh.
    writeFileSync(join(s.repo, "a.ts"), "export const a = 3;\n");
    stderrText = "";
    const fifth = makeCountingDriver({ raiseFinding: true });
    const code5 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      reuse: true,
      drivers: [fifth.driver],
    });
    expect(code5).toBe(0);
    expect(fifth.starts).toBe(1);
    expect(stderrText).toContain("No verified report matches this change and policy; running a fresh review.");
    // Cross-run finding diff printed because previous had 0 findings and new review has 1.
    expect(stdoutText).toContain("Compared to previous review: 1 new, 0 recurring, 0 not seen again.");
    expect(stdoutText).not.toContain("resolved.");
  }, 60_000);

  it("saves mid-review checkpoint on incomplete staged run, resumes on re-run, deletes on complete, and resets+re-saves with --fresh", async () => {
    // Two files of ~12 KB, too much for one unit: a.ts is u1 and b.ts is u2.
    writeFileSync(join(s.repo, "a.ts"), `${Array.from({ length: 150 }, (_, i) => `export const a_${i} = "${"x".repeat(55)}";`).join("\n")}\n`);
    writeFileSync(join(s.repo, "b.ts"), `${Array.from({ length: 150 }, (_, i) => `export const b_${i} = "${"y".repeat(55)}";`).join("\n")}\n`);

    const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--no-install"], {});

    // Run 1: unit containing b.ts fails, unit containing a.ts succeeds and checkpoints.
    const run1 = makeCountingDriver({ failUnitMatch: /### h\d+ b\.ts/ });
    const code1 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "staged",
      drivers: [run1.driver],
    });
    expect(code1).toBe(2);
    expect(stderrText).toContain("Saved progress (1 finder pass); re-run the same command to resume, or pass --fresh to start over.");

    // Verify a checkpoint file exists under <home>/checkpoints/.
    const cpRoot = join(s.oqHome, "checkpoints");
    const repoFolders = readdirSync(cpRoot);
    expect(repoFolders).toHaveLength(1);
    const cpRepoDir = join(cpRoot, repoFolders[0]!);
    const cpFiles = readdirSync(cpRepoDir);
    expect(cpFiles).toHaveLength(1);

    // Run with --fresh when ALL units fail: deletes existing checkpoint and does NOT print "Saved progress".
    stderrText = "";
    const freshFailAll = makeCountingDriver({ failUnitMatch: /### h\d+ [ab]\.ts/ });
    const codeFreshFailAll = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "staged",
      fresh: true,
      drivers: [freshFailAll.driver],
    });
    expect(codeFreshFailAll).toBe(2);
    expect(stderrText).not.toContain("Resumed");
    expect(stderrText).not.toContain("Saved progress");
    expect(existsSync(cpRepoDir) ? readdirSync(cpRepoDir) : []).toEqual([]);

    // Run with --fresh when a.ts succeeds and b.ts fails: starts fresh AND saves the fresh run's progress.
    stderrText = "";
    const freshRun = makeCountingDriver({ failUnitMatch: /### h\d+ b\.ts/ });
    const codeFresh = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "staged",
      fresh: true,
      drivers: [freshRun.driver],
    });
    expect(codeFresh).toBe(2);
    expect(freshRun.seenFindBriefs.some((t) => /### h\d+ a\.ts/.test(t))).toBe(true);
    expect(stderrText).not.toContain("Resumed");
    expect(stderrText).toContain("Saved progress (1 finder pass); re-run the same command to resume, or pass --fresh to start over.");
    expect(readdirSync(cpRepoDir)).toHaveLength(1);

    // Mixed-model refusal: running with codex must NOT resume claude's checkpoint.
    stderrText = "";
    const codexRun = makeCountingDriver({ name: "codex", failUnitMatch: /### h\d+ b\.ts/ });
    const codeCodex = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "staged",
      reviewer: "codex",
      drivers: [codexRun.driver],
    });
    expect(codeCodex).toBe(2);
    expect(codexRun.seenFindBriefs.some((t) => /### h\d+ a\.ts/.test(t))).toBe(true);
    expect(stderrText).not.toContain("Resumed");

    // Run 2 without --fresh on claude resumes u1 (a.ts) without spawning a finder for a.ts, finishes b.ts, and deletes the checkpoint.
    stderrText = "";
    const run2 = makeCountingDriver();
    const code2 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "staged",
      drivers: [run2.driver],
    });
    expect(code2).toBe(0);
    expect(run2.seenFindBriefs.some((t) => /### h\d+ a\.ts/.test(t))).toBe(false);
    expect(run2.seenFindBriefs.some((t) => /### h\d+ b\.ts/.test(t))).toBe(true);
    expect(stderrText).toContain("Resumed 1 completed finder pass from checkpoint");
    // Checkpoint for claude deleted on completion.
    const remainingFiles = existsSync(cpRepoDir) ? readdirSync(cpRepoDir) : [];
    expect(remainingFiles).not.toContain(cpFiles[0]);
  }, 60_000);

  it("skips cross-run finding diff when base branch differs", async () => {
    writeFileSync(join(s.repo, "a.ts"), "export const a = 10;\n");
    const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--no-install"], {});

    // Run 1 against initial commit (base SHA A) with a finding.
    const first = makeCountingDriver({ raiseFinding: true });
    const code1 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      drivers: [first.driver],
    });
    expect(code1).toBe(0);

    // Advance main with a new commit so base SHA changes to B, then edit a.ts on top of B.
    git(s.repo, "add", "a.ts");
    git(s.repo, "commit", "-q", "-m", "advance base");
    writeFileSync(join(s.repo, "a.ts"), "export const a = 20;\n");

    stdoutText = "";
    stderrText = "";
    const second = makeCountingDriver({ raiseFinding: false });
    const code2 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      drivers: [second.driver],
    });
    expect(code2).toBe(0);
    expect(stdoutText).not.toContain("Compared to previous review:");
  }, 60_000);

  it("does not reopen a verified report under --reuse when --intent-file content differs", async () => {
    writeFileSync(join(s.repo, "a.ts"), "export const a = 42;\n");
    const intentA = join(s.root, "intent-a.md");
    const intentB = join(s.root, "intent-b.md");
    writeFileSync(intentA, "Refactor constant a for latency.\n");
    writeFileSync(intentB, "Change constant a for billing.\n");

    const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--no-install"], {});

    // Run 1 with intentA.
    const first = makeCountingDriver();
    const code1 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      intentFile: intentA,
      drivers: [first.driver],
    });
    expect(code1).toBe(0);
    expect(first.starts).toBe(1);

    // Run 2 with --reuse and same intentA reopens with 0 sessions.
    stderrText = "";
    const second = makeCountingDriver();
    const code2 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      intentFile: intentA,
      reuse: true,
      drivers: [second.driver],
    });
    expect(code2).toBe(0);
    expect(second.starts).toBe(0);
    expect(stderrText).toContain("Reopened verified report from");

    // Run 3 with --reuse and different intentB must NOT reopen; runs fresh.
    stderrText = "";
    const third = makeCountingDriver();
    const code3 = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      timeoutMs: 60_000,
      stages: "one-step",
      intentFile: intentB,
      reuse: true,
      drivers: [third.driver],
    });
    expect(code3).toBe(0);
    expect(third.starts).toBe(1);
    expect(stderrText).toContain("No verified report matches this change and policy; running a fresh review.");
  }, 60_000);

  it("toggling review.deep off->on and on->off invalidates --reuse and push receipts", async () => {
    const configPath = join(s.repo, ".openqodex/config.yaml");
    const writeDeep = (deep: boolean | null) => {
      const deepLine = deep === null ? "" : `  deep: ${deep}\n`;
      writeFileSync(
        configPath,
        `version: 1\nreview:\n  block_on_severity: major\n${deepLine}  reviewers:\n    - tool: claude\n      model: opus\n      effort: medium\n`,
      );
    };
    writeDeep(null);
    writeFileSync(join(s.repo, "a.ts"), "export const a = 99;\n");

    const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--no-install"], {});
    const stdChange = await getChange({ repoRoot: s.repo, scope: {}, exclude: [], defaultBase: null });
    const changeId = stdChange.id;
    cleanupDiffs(stdChange);
    const policyHashFor = async (cfg: ReturnType<typeof loadConfig>["config"]) => {
      const set = await resolveInstructionFiles({ repoRoot: s.repo, paths: cfg.instructionsFiles ?? [], owners: readInstructions(s.repo), source: "work tree" });
      return reviewPolicyHash(cfg, { instructionsHash: set.hash });
    };

    // 1. Standard mode complete run (0 deep passes).
    const r1 = makeCountingDriver();
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", drivers: [r1.driver] }),
    ).toBe(0);
    expect(r1.seenFindBriefs.some((t) => /^Pass: deep$/m.test(t))).toBe(false);

    // --reuse succeeds in standard mode with 0 sessions.
    stderrText = "";
    const r1Reuse = makeCountingDriver();
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", reuse: true, drivers: [r1Reuse.driver] }),
    ).toBe(0);
    expect(r1Reuse.starts).toBe(0);
    expect(stderrText).toContain("Reopened verified report from");

    // Push receipt satisfies standard config.
    const stdConfig = loadConfig(s.repo).config;
    const stdReceipt = readHomeReceipt(s.oqHome, s.repo, changeId);
    expect(stdReceipt).not.toBeNull();
    expect(
      checkPush({ currentChangeId: changeId, receipt: stdReceipt, config: stdConfig, policyHash: await policyHashFor(stdConfig) }),
    ).toMatchObject({ decision: "abstain", reason: "reviewed" });

    // 2. Switch review.deep off -> on: invalidates push receipt AND invalidates --reuse.
    writeDeep(true);
    const deepConfig = loadConfig(s.repo).config;
    expect(deepConfig.deep).toBe(true);
    expect(
      checkPush({ currentChangeId: changeId, receipt: stdReceipt, config: deepConfig, policyHash: await policyHashFor(deepConfig) }),
    ).toMatchObject({ decision: "deny", reason: "other_settings" });

    stderrText = "";
    const r2 = makeCountingDriver();
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", reuse: true, drivers: [r2.driver] }),
    ).toBe(0);
    expect(stderrText).toContain("No verified report matches this change and policy; running a fresh review.");
    expect(r2.seenFindBriefs.some((t) => /^Pass: deep$/m.test(t))).toBe(true);

    // --reuse succeeds in deep mode with 0 sessions; push receipt satisfies deep config.
    stderrText = "";
    const r2Reuse = makeCountingDriver();
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", reuse: true, drivers: [r2Reuse.driver] }),
    ).toBe(0);
    expect(r2Reuse.starts).toBe(0);
    expect(stderrText).toContain("Reopened verified report from");

    const deepReceipt = readHomeReceipt(s.oqHome, s.repo, changeId);
    expect(deepReceipt).not.toBeNull();
    expect(
      checkPush({ currentChangeId: changeId, receipt: deepReceipt, config: deepConfig, policyHash: await policyHashFor(deepConfig) }),
    ).toMatchObject({ decision: "abstain", reason: "reviewed" });

    // 3. Switch review.deep on -> off: invalidates deep push receipt AND invalidates --reuse.
    writeDeep(false);
    const stdOffConfig = loadConfig(s.repo).config;
    expect(stdOffConfig.deep).toBeUndefined();
    expect(
      checkPush({ currentChangeId: changeId, receipt: deepReceipt, config: stdOffConfig, policyHash: await policyHashFor(stdOffConfig) }),
    ).toMatchObject({ decision: "deny", reason: "other_settings" });

    stderrText = "";
    const r3 = makeCountingDriver();
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", reuse: true, drivers: [r3.driver] }),
    ).toBe(0);
    expect(stderrText).toContain("No verified report matches this change and policy; running a fresh review.");
    expect(r3.seenFindBriefs.some((t) => /^Pass: deep$/m.test(t))).toBe(false);
  }, 60_000);

  it("toggling review.deep starts a fresh CLI checkpoint, resumes incomplete mode checkpoints on switch-back, and does not resume after completion", async () => {
    const configPath = join(s.repo, ".openqodex/config.yaml");
    const writeDeep = (deep: boolean) => {
      writeFileSync(
        configPath,
        `version: 1\nreview:\n  deep: ${deep}\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: medium\n`,
      );
    };
    writeFileSync(join(s.repo, "a.ts"), `${Array.from({ length: 150 }, (_, i) => `export const a_${i} = "${"x".repeat(55)}";`).join("\n")}\n`);
    writeFileSync(join(s.repo, "b.ts"), `${Array.from({ length: 150 }, (_, i) => `export const b_${i} = "${"y".repeat(55)}";`).join("\n")}\n`);

    const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--no-install"], {});

    // 1. Standard mode (deep: false) incomplete: a.ts succeeds and checkpoints, b.ts fails.
    writeDeep(false);
    stderrText = "";
    const stdPartial = makeCountingDriver({ failUnitMatch: /### h\d+ b\.ts/ });
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", drivers: [stdPartial.driver] }),
    ).toBe(2);
    expect(stderrText).toContain("Saved progress (1 finder pass)");
    expect(stdPartial.seenFindBriefs.some((t) => /^Pass: deep$/m.test(t))).toBe(false);

    // 2. Switch off -> on (deep: true): starts fresh (resumes 0 steps), runs a.ts Pass 1 + Pass 2, fails b.ts, saves deep checkpoint.
    writeDeep(true);
    stderrText = "";
    const deepPartial = makeCountingDriver({ failUnitMatch: /### h\d+ b\.ts/ });
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", drivers: [deepPartial.driver] }),
    ).toBe(2);
    expect(stderrText).not.toContain("Resumed");
    expect(deepPartial.seenFindBriefs.some((t) => /### h\d+ a\.ts/.test(t) && /^Pass: all$/m.test(t))).toBe(true);
    expect(deepPartial.seenFindBriefs.some((t) => /### h\d+ a\.ts/.test(t) && /^Pass: deep$/m.test(t))).toBe(true);
    expect(stderrText).toContain("Saved progress (2 finder passes)");

    // 3. Switch back on -> off (deep: false): resumes earlier incomplete standard checkpoint for a.ts, finishes b.ts, and deletes standard checkpoint.
    writeDeep(false);
    stderrText = "";
    const stdComplete = makeCountingDriver();
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", drivers: [stdComplete.driver] }),
    ).toBe(0);
    expect(stderrText).toContain("Resumed 1 completed finder pass from checkpoint");
    expect(stdComplete.seenFindBriefs.some((t) => /### h\d+ a\.ts/.test(t))).toBe(false);
    expect(stdComplete.seenFindBriefs.some((t) => /### h\d+ b\.ts/.test(t))).toBe(true);
    expect(stdComplete.seenFindBriefs.some((t) => /^Pass: deep$/m.test(t))).toBe(false);

    // 4. Switch back off -> on (deep: true): resumes earlier incomplete deep checkpoint (a.ts all + deep), finishes b.ts, and deletes deep checkpoint.
    writeDeep(true);
    stderrText = "";
    const deepComplete = makeCountingDriver();
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", drivers: [deepComplete.driver] }),
    ).toBe(0);
    expect(stderrText).toContain("Resumed 2 completed finder passes from checkpoint");
    expect(deepComplete.seenFindBriefs.some((t) => /### h\d+ a\.ts/.test(t))).toBe(false);
    expect(deepComplete.seenFindBriefs.some((t) => /### h\d+ b\.ts/.test(t) && /^Pass: all$/m.test(t))).toBe(true);
    expect(deepComplete.seenFindBriefs.some((t) => /### h\d+ b\.ts/.test(t) && /^Pass: deep$/m.test(t))).toBe(true);

    // 5. Switch back to standard (deep: false) after step 3's complete run: resumes 0 steps because complete run deleted its checkpoint.
    writeDeep(false);
    stderrText = "";
    const stdAfterComplete = makeCountingDriver();
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 240_000, stages: "staged", drivers: [stdAfterComplete.driver] }),
    ).toBe(0);
    expect(stderrText).not.toContain("Resumed");
    expect(stdAfterComplete.seenFindBriefs.some((t) => /### h\d+ a\.ts/.test(t))).toBe(true);
    expect(stdAfterComplete.seenFindBriefs.some((t) => /### h\d+ b\.ts/.test(t))).toBe(true);
  }, 60_000);
});
