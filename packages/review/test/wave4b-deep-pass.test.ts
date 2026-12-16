import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, buildFindBrief, parseConfig } from "@openqodex/core";
import type { Config, FindAnswer, FindPass, FindPrior, ReviewUnit, VerifyAnswer, VerifyBatch } from "@openqodex/core";
import { TIMED_OUT } from "../src/agents/driver.js";
import { checkFindAnswer } from "../src/evidence-check.js";
import { modelSession } from "../src/model-loop.js";
import { modelRecord } from "../src/model-record.js";
import { incompleteDetail } from "../src/outcome.js";
import { reviewChange } from "../src/review-change.js";
import type { Budget, ModelRequest, ModelReviewer } from "../src/reviewer.js";
import {
  DEEP_PASS_MIN_REMAINING_MS,
  runStagedReview,
  shouldRunDeepPass,
} from "../src/stages.js";
import type { StagedArgs, StagedCheckpointData } from "../src/stages.js";
import { fixtureModel } from "./fixture-model.js";
import { git } from "./repos.js";
import { cleanupFixtures, candidate, fixture, reply, verdict } from "./staged-fixture.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(() => {
  cleanupFixtures();
  removeTempDirs();
});

type SetupOpts = {
  files?: string[];
  config?: Config;
  deep?: boolean;
  deadlineMs?: number;
  realFindBrief?: boolean;
  budget?: Budget;
  sessionConcurrency?: number;
  onFind?: (answer: FindAnswer, unit: ReviewUnit, pass: FindPass, request: ModelRequest, prior?: FindPrior) => unknown | Promise<unknown>;
  onVerify?: (answer: VerifyAnswer, batch: VerifyBatch, request: ModelRequest) => VerifyAnswer;
};

function setup(opts: SetupOpts = {}) {
  const f = fixture(opts.files ?? ["app.ts"]);
  const config: Config = opts.config ?? (opts.deep === false ? f.config : { ...f.config, deep: true });
  const requests: ModelRequest[] = [];
  const openedRoles: string[] = [];
  const seenFindBriefs: { unit: ReviewUnit; pass: FindPass; prior?: FindPrior; text: string }[] = [];
  const realBriefMap = new Map<string, { unit: ReviewUnit; pass: FindPass; prior?: FindPrior }>();
  const shared: import("../src/usage.js").CallRecord[] = [];
  const budgetState = { pending: Promise.resolve(), refused: false };
  const logs: string[] = [];
  let clock = Date.now();
  const deadlineMs = opts.deadlineMs ?? 600_000;
  const model: ModelReviewer = {
    kind: "model",
    model: "fixture",
    maxOutputTokens: 4096,
    async complete(request) {
      requests.push(structuredClone(request));
      const briefText = request.messages.find((m) => m.role === "user")!.text;
      if (briefText.startsWith("# OpenQodex post-verification reconciliation")) {
        return reply({ version: "reconcile-1", change_id: f.change.shortId, merges: [] });
      }
      const mapped = realBriefMap.get(briefText.split("\nPrevious answer:")[0]!);
      const parsed = mapped
        ? { unit: mapped.unit, pass: mapped.pass, prior: mapped.prior }
        : (JSON.parse(briefText.split("\nPrevious answer:")[0]!) as { unit?: ReviewUnit; batch?: VerifyBatch; pass?: FindPass; prior?: FindPrior });
      if (parsed.unit) {
        const pass = parsed.pass ?? "all";
        const base: FindAnswer = {
          version: "find-2",
          change_id: f.change.id,
          unit: parsed.unit.id,
          examined: pass === "deep" ? [] : parsed.unit.hunks.map((h) => h.id),
          analysis:
            pass === "deep"
              ? []
              : parsed.unit.hunks.length
                ? [
                    {
                      hunks: parsed.unit.hunks.map((h) => h.id),
                      changed: "The operation changed.",
                      could_break: "Inputs can be unsafe.",
                      outcome: "candidate",
                    },
                  ]
                : [],
          candidates: pass === "all" ? [candidate(parsed.unit.files[0]!)] : [],
        };
        const out = opts.onFind ? await opts.onFind(base, parsed.unit, pass, request, parsed.prior) : base;
        if (typeof out === "string") {
          return { message: { text: out, toolCalls: [] }, usage: { model: "fixture", inputTokens: 10, outputTokens: 5, costUsd: 0.01 } };
        }
        return reply(out);
      }
      const batch = parsed.batch!;
      const base: VerifyAnswer = {
        version: "verify-1",
        change_id: f.change.id,
        verdicts: batch.candidates.map((c) => verdict(c)),
      };
      return reply(opts.onVerify ? opts.onVerify(base, batch, request) : base);
    },
  };
  const args: StagedArgs = {
    snapshotDir: f.dir,
    change: f.change,
    scan: f.scan,
    config,
    manifest: f.manifest,
    secrets: [],
    deadline: clock + deadlineMs,
    now: () => clock,
    traced: true,
    model: true,
    ...(opts.sessionConcurrency !== undefined ? { sessionConcurrency: opts.sessionConcurrency } : {}),
    say: (line) => {
      logs.push(line);
    },
    findBrief: (unit, pass, prior) => {
      if (opts.realFindBrief) {
        const built = buildFindBrief({ change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [] }, unit, pass, prior);
        realBriefMap.set(built.text, { unit, pass, prior });
        seenFindBriefs.push({ unit, pass, prior, text: built.text });
        return built;
      }
      const text = JSON.stringify({ unit, pass, prior });
      seenFindBriefs.push({ unit, pass, prior, text });
      return { text, diffFiles: new Set(unit.files), carried: unit.hunks };
    },
    verifyBrief: (batch) => ({ text: JSON.stringify({ batch }) }),
    openSession: (role) => {
      openedRoles.push(role);
      const session = modelSession({
        reviewer: model,
        role,
        ...(opts.budget ? { budget: opts.budget } : {}),
        shared,
        budgetState,
        box: { snapshotDir: f.dir, change: f.change, secrets: [], graph: null, graphNote: null },
        now: () => clock,
      });
      return {
        send: (text) => session.send(text),
        attempts: session.attempts,
        get sentRounds() {
          return session.sentRounds;
        },
        kill: () => session.kill(),
        close: () => session.close(),
      };
    },
  };
  return { ...f, args, requests, openedRoles, seenFindBriefs, logs, shared, budgetState, advance: (ms: number) => { clock += ms; } };
}

describe("shouldRunDeepPass", () => {
  const unitOf = (files: string[], extra: Partial<ReviewUnit> = {}): ReviewUnit => ({
    id: "u1",
    files,
    hunks: [{ id: "h1", path: files[0] ?? "a.ts", start: 1, end: 2, deletion: false }],
    diffBytes: 100,
    ...extra,
  });

  it("skips docs, config, lock, style, markup, dotfiles, digests, and exempt-only units", () => {
    const skippedFiles = [
      "README.md",
      "docs/guide.markdown",
      "notes.txt",
      "guide.rst",
      "manual.adoc",
      "package.json",
      "config/settings.yaml",
      ".github/workflows/ci.yml",
      "pyproject.toml",
      "setup.ini",
      "setup.cfg",
      "uv.lock",
      "pnpm-lock.yaml",
      "Cargo.lock",
      "logo.svg",
      "styles/main.css",
      "styles/main.scss",
      "styles/main.less",
      "index.html",
      "pom.xml",
      "data.csv",
      ".env",
      ".env.example",
      ".gitignore",
      ".editorconfig",
      "LICENSE",
      "LICENSE.md",
    ];
    for (const file of skippedFiles) {
      expect(shouldRunDeepPass(unitOf([file])), file).toBe(false);
    }
    expect(shouldRunDeepPass(unitOf(["README.md", "package.json", "styles.css"]))).toBe(false);
    expect(
      shouldRunDeepPass(
        unitOf(["src/app.ts"], {
          digest: { id: "d1", kind: "json", text: "summary", processed: ["h1"], omitted: [] },
        }),
      ),
    ).toBe(false);
    expect(
      shouldRunDeepPass({
        id: "u1",
        files: ["src/app.ts"],
        hunks: [{ id: "h1", path: "src/app.ts", start: 1, end: 1, deletion: true, exempt: true }],
        diffBytes: 10,
      }),
    ).toBe(false);
  });

  it("runs on real code files, test files, extensionless scripts, and mixed units containing code", () => {
    const codeFiles = [
      "src/app.ts",
      "src/app.tsx",
      "src/app.test.ts",
      "lib/util.js",
      "lib/util.jsx",
      "lib/util.mjs",
      "lib/util.cjs",
      "app/main.py",
      "app/types.pyi",
      "cmd/server/main.go",
      "lib/task.rb",
      "tasks/build.rake",
      "src/Main.java",
      "src/Main.kt",
      "src/lib.rs",
      "src/core.c",
      "src/core.cc",
      "src/core.cpp",
      "src/core.h",
      "src/core.hpp",
      "src/Program.cs",
      "src/index.php",
      "Sources/App.swift",
      "src/App.scala",
      "migrations/001.sql",
      "scripts/ci.sh",
      "scripts/ci.bash",
      "infra/main.tf",
      "infra/vars.hcl",
      "src/App.vue",
      "src/App.svelte",
      "src/Page.astro",
      "lib/app.ex",
      "test/app.exs",
      "src/app.erl",
      "src/core.clj",
      "lib/main.dart",
      "scripts/run.lua",
      "analysis/model.r",
      "scripts/parse.pl",
      "lib/Parse.pm",
      "src/main.zig",
      "src/main.nim",
      "src/main.ml",
      "src/main.mli",
      "src/Main.hs",
      "scripts/deploy",
      "Dockerfile",
    ];
    for (const file of codeFiles) {
      expect(shouldRunDeepPass(unitOf([file])), file).toBe(true);
    }
    expect(shouldRunDeepPass(unitOf(["README.md", "src/app.ts"]))).toBe(true);
  });
});

describe("buildFindBrief and checkFindAnswer for deep pass", () => {
  it("renders prior candidates and ruled_out entries redacted and capped, plus all 4 blind spots and existence check", () => {
    const f = fixture(["app.ts"]);
    const secret = "sk-live-secret-token-abcdef123456";
    const unit: ReviewUnit = {
      id: "u1",
      files: ["app.ts"],
      hunks: [{ id: "h1", path: "app.ts", start: 1, end: 1, deletion: false }],
      diffBytes: 50,
    };
    const prior: FindPrior = {
      candidates: Array.from({ length: 35 }, (_, i) => ({
        file_path: "app.ts",
        line_number: i + 1,
        title: `Candidate ${i + 1}`,
        claim: i === 0 ? `Leaks ${secret} to logs.` : `Claim number ${i + 1}.`,
      })),
      ruledOut: Array.from({ length: 25 }, (_, i) => ({
        changed: i === 0 ? `Checks ${secret} header.` : `Change ${i + 1}.`,
        why: `Safe for reason ${i + 1}.`,
      })),
    };
    const { text } = buildFindBrief(
      { change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [secret] },
      unit,
      "deep",
      prior,
    );
    expect(text).toContain("Pass: deep");
    expect(text).toContain("## Already checked in Pass 1 (do not repeat)");
    expect(text).toContain("- app.ts:1 Candidate 1: Leaks [redacted] to logs.");
    expect(text).toContain("- and 5 more");
    expect(text).toContain("Ruled out in Pass 1:");
    expect(text).toContain("- Checks [redacted] header. -> Safe for reason 1.");
    expect(text).not.toContain(secret);
    expect(text).not.toContain("Candidate 31");
    expect(text).not.toContain("Change 21.");
    expect(text).toContain("Blind spot 1");
    expect(text).toContain("Blind spot 2");
    expect(text).toContain("Blind spot 3");
    expect(text).toContain("Blind spot 4");
    expect(text).toContain("`analysis: []`");
    expect(text).toContain("Before raising any candidate claiming an imported module, symbol or file does not exist");
  });

  it("allows empty examined and analysis in deep pass while still enforcing evidence and candidate checks", () => {
    const f = fixture(["app.ts"]);
    const unit: ReviewUnit = {
      id: "u1",
      files: ["app.ts"],
      hunks: [{ id: "h1", path: "app.ts", start: 1, end: 1, deletion: false }],
      diffBytes: 50,
    };
    const read = (path: string) => (path === "app.ts" ? "export const a = 1;\n" : null);
    const validDeep: FindAnswer = {
      version: "find-2",
      change_id: f.change.id,
      unit: "u1",
      examined: [],
      analysis: [],
      candidates: [
        {
          severity: "major",
          category: "bug",
          confidence: 0.85,
          file_path: "app.ts",
          line_number: 1,
          title: "Missed edge case",
          claim: "The constant is wrong.",
          evidence: [{ file_path: "app.ts", line_number: 1, quote: "export const a = 1;" }],
        },
      ],
    };
    const ok = checkFindAnswer(validDeep, unit, f.change, read, [], { pass: "deep" });
    expect(ok.parsed).toBe(true);
    expect(ok.errors).toEqual([]);
    expect(ok.rejected).toEqual([]);

    // Pass 1 without deep rejects empty examined.
    const pass1Fail = checkFindAnswer(validDeep, unit, f.change, read, [], { pass: "all" });
    expect(pass1Fail.errors.some((e) => e.includes("was not examined"))).toBe(true);

    // Deep pass STILL rejects fabricated evidence quotes!
    const badEvidence: FindAnswer = {
      ...validDeep,
      candidates: [
        {
          ...validDeep.candidates[0]!,
          evidence: [{ file_path: "app.ts", line_number: 1, quote: "nonexistent line" }],
        },
      ],
    };
    const bad = checkFindAnswer(badEvidence, unit, f.change, read, [], { pass: "deep" });
    expect(bad.rejected).toHaveLength(1);
    expect(bad.rejected[0]!.reasons).toContain("evidence not found");
  });
});

describe("Wave 4B selective deep pass in runStagedReview", () => {
  it("passes Pass 1 candidates and ruled_out items to Pass 2, merges new findings, and folds duplicates cleanly", async () => {
    const f = setup({
      files: ["app.ts"],
      realFindBrief: true,
      onFind: (answer, unit, pass) => {
        if (pass === "all") {
          return {
            ...answer,
            analysis: [
              {
                hunks: unit.hunks.map((h) => h.id),
                changed: "Added request parser.",
                could_break: "Bad input could crash.",
                outcome: "candidate",
              },
              {
                hunks: unit.hunks.map((h) => h.id),
                changed: "Renamed helper.",
                could_break: "Callers could miss rename.",
                outcome: "ruled_out",
                why: "All callers use the updated name.",
              },
            ],
            candidates: [candidate("app.ts", "Pass 1 bug")],
          };
        }
        // Pass 2 returns one duplicate of Pass 1 and one genuinely new defect!
        return {
          ...answer,
          examined: [],
          analysis: [],
          candidates: [
            candidate("app.ts", "Pass 1 bug"),
            {
              ...candidate("app.ts", "Missed boundary defect"),
              category: "security",
              claim: "Empty input bypasses the guard.",
            },
          ],
        };
      },
    });
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.causes).toEqual([]);
    expect(r.report.verdict).toBe("passed");
    expect(r.sessions.map((s) => s.role)).toEqual(["finder:u1:all", "finder:u1:deep", "verifier:u1:1"]);

    const deepBrief = f.seenFindBriefs.find((b) => b.pass === "deep");
    expect(deepBrief).toBeDefined();
    expect(deepBrief!.text).toContain("## Already checked in Pass 1 (do not repeat)");
    expect(deepBrief!.text).toContain("app.ts:1 Pass 1 bug");
    expect(deepBrief!.text).toContain("Renamed helper. -> All callers use the updated name.");

    // Exact duplicate folded into k1 (with both passes in raised_by); genuinely new bug is k2!
    const k1 = r.verdicts.find((v) => v.id === "k1");
    const k2 = r.verdicts.find((v) => v.id === "k2");
    expect(k1?.raised_by).toEqual(["finder:u1:all", "finder:u1:deep"]);
    expect(k2?.raised_by).toEqual(["finder:u1:deep"]);
    expect(k2?.title).toBe("Missed boundary defect");
    expect(r.report.findings).toHaveLength(2);
  });

  it("fails open cleanly when Pass 2 throws, times out, or returns invalid JSON", async () => {
    for (const mode of ["throw", "timeout", "invalid-json"] as const) {
      const f = setup({
        files: ["app.ts"],
        onFind: (answer, _unit, pass) => {
          if (pass !== "deep") return answer;
          if (mode === "throw") throw new Error("deep pass provider crashed");
          if (mode === "invalid-json") return "not valid json at all";
          return answer;
        },
      });
      if (mode === "timeout") {
        const origOpen = f.args.openSession;
        f.args.openSession = (role) => {
          if (role.endsWith(":deep")) {
            return {
              send: async () => ({
                finalText: "",
                calls: [],
                usage: { turns: 1, input_tokens: 10, output_tokens: 0, cost_usd: null },
                sessionId: null,
                failure: TIMED_OUT,
              }),
              close: () => {},
            };
          }
          return origOpen(role);
        };
      }
      const r = await runStagedReview(f.args);
      expect(r.missing, mode).toEqual([]);
      expect(r.causes, mode).toEqual([]);
      expect(r.report.verdict, mode).toBe("passed");
      expect(r.report.findings, mode).toHaveLength(1);
      expect(r.sessions.some((s) => s.role === "finder:u1:deep"), mode).toBe(true);
    }
  });

  it("skips Pass 2 when less than 45s remains before findDeadline", async () => {
    // deadlineMs = 80_000 -> findDeadline = startedAt + 40_000 (< 45_000).
    const f = setup({ files: ["app.ts"], deadlineMs: 2 * DEEP_PASS_MIN_REMAINING_MS - 10_000 });
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.sessions.map((s) => s.role)).toEqual(["finder:u1:all", "verifier:u1:1"]);
    expect(f.openedRoles).not.toContain("finder:u1:deep");
  });

  it("skips Pass 2 on non-code units even with ample deadline", async () => {
    const f = setup({ files: ["README.md"], deadlineMs: 600_000 });
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.sessions.map((s) => s.role)).toEqual(["finder:u1:all", "verifier:u1:1"]);
    expect(f.openedRoles).not.toContain("finder:u1:deep");
  });

  it("still halts the review as incomplete on a snapshot breach during Pass 2", async () => {
    const f = setup({ files: ["app.ts"] });
    const origOpen = f.args.openSession;
    f.args.openSession = (role) => {
      if (role === "finder:u1:deep") {
        return {
          send: async () => ({
            finalText: "",
            calls: [],
            usage: { turns: 1, input_tokens: 10, output_tokens: 0, cost_usd: null },
            sessionId: null,
            failure: "the reviewer read outside the snapshot",
            boundary: true,
          }),
          close: () => {},
        };
      }
      return origOpen(role);
    };
    const r = await runStagedReview(f.args);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.causes.some((c) => c.cause === "boundary_breach")).toBe(true);
    expect(r.missing.some((m) => m.includes("outside the snapshot"))).toBe(true);
  });

  it("checkpoints and resumes finder:u1:deep without reopening sessions", async () => {
    let saved: StagedCheckpointData | null = null;
    const f1 = setup({
      files: ["app.ts"],
      onFind: (answer, _unit, pass) => {
        if (pass === "deep") {
          return {
            ...answer,
            candidates: [
              {
                ...candidate("app.ts", "Deep checkpointed defect"),
                category: "security",
              },
            ],
          };
        }
        return answer;
      },
    });
    f1.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      save: (data) => {
        saved = structuredClone(data);
        return true;
      },
    };
    const r1 = await runStagedReview(f1.args);
    expect(r1.missing).toEqual([]);
    expect(r1.report.findings).toHaveLength(2);
    expect(saved).not.toBeNull();
    expect(saved!.finders.map((entry) => entry.passRole)).toEqual(["finder:u1:all", "finder:u1:deep"]);

    const f2 = setup({ files: ["app.ts"] });
    f2.args.snapshotDir = f1.dir;
    f2.args.change = f1.change;
    f2.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      initial: saved,
    };
    const r2 = await runStagedReview(f2.args);
    expect(r2.missing).toEqual([]);
    expect(r2.report.findings).toHaveLength(2);
    expect(f2.openedRoles).toEqual([]);
    expect(r2.sessions.map((s) => s.role)).toEqual(["finder:u1:all", "finder:u1:deep", "verifier:u1:1"]);
    // Touch disk check just to ensure snapshot dir stayed valid.
    writeFileSync(join(f1.dir, ".noop"), "");
  });

  it("does not let Pass 2 starve waiting Pass 1 units under sessionConcurrency: 1", async () => {
    const order: string[] = [];
    let advanceFn: ((ms: number) => void) | null = null;
    const f = setup({
      files: ["one.ts", "two.ts"],
      deadlineMs: 600_000, // findDeadline = startedAt + 300_000
      sessionConcurrency: 1,
      onFind: (answer, unit, pass) => {
        order.push(`${unit.id}:${pass}`);
        if (pass === "all") {
          advanceFn!(100_000);
        } else {
          advanceFn!(200_000);
        }
        return answer;
      },
    });
    advanceFn = f.advance;
    // Force two distinct units so u2 waits behind u1 in the single-worker pool.
    f.args.maxUnitBytes = 1;
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.causes).toEqual([]);
    expect(r.report.verdict).toBe("passed");
    // Both Pass 1 units run before any Pass 2 starts; u1:deep runs at t=200s (100s left),
    // and u2:deep is cleanly skipped at t=400s without starving u2's Pass 1 or verifiers.
    expect(order).toEqual(["u1:all", "u2:all", "u1:deep"]);
    expect(r.report.findings).toHaveLength(2);
  });

  it("does not fail the review or block later Pass 1 units when budget refuses Pass 2", async () => {
    const f = setup({
      files: ["one.ts", "two.ts"],
      deadlineMs: 600_000,
      sessionConcurrency: 1,
      budget: {
        authorize: ({ reviewer }) => !reviewer.endsWith(":deep"),
      },
    });
    f.args.maxUnitBytes = 1;
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.causes).toEqual([]);
    expect(r.report.verdict).toBe("passed");
    expect(r.report.findings).toHaveLength(2);
    expect(f.budgetState.refused).toBe(false);
    expect(f.budgetState.findRefused).toBeUndefined();
    expect(f.shared.some((c) => c.outcome === "refused" && c.reviewer.endsWith(":deep"))).toBe(true);

    // Downstream modelRecord + modelCompletionRecord also stay complete when only :deep was refused,
    // and incompleteDetail does not attach budget_refused from an optional pass refusal.
    const evidence = {
      changeId: f.change.id,
      reviewer: "primary" as const,
      model: "fixture",
      snapshot: { tree: null, before: "a".repeat(64), after: "a".repeat(64) },
      candidates: { total: 2, disposed: 2 },
      coverage: { hunks: 2, covered: 2, unread: [], files_read: ["one.ts", "two.ts"], files_not_read: [] },
      attempts: f.shared,
      toolLog: [],
      tools: [],
      submissionErrors: [],
      failure: null,
      sessions: r.sessions,
      missing: r.missing,
    };
    const completion = modelRecord(evidence);
    expect(completion.status).toBe("complete");
    expect(completion.missing).toEqual([]);
    const detail = incompleteDetail({ evidence: { ...evidence, failure: "some unrelated failure" }, calls: f.shared, staged: [] });
    expect(detail.causes).not.toContain("budget_refused");
  });

  it("does not reuse a saved Pass 2 checkpoint when Pass 1 ran fresh", async () => {
    let saved: StagedCheckpointData | null = null;
    const f1 = setup({
      files: ["app.ts"],
      onFind: (answer, _unit, pass) => {
        if (pass === "deep") {
          return {
            ...answer,
            candidates: [{ ...candidate("app.ts", "Stale deep bug"), category: "security" }],
          };
        }
        return answer;
      },
    });
    f1.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      save: (data) => {
        saved = structuredClone(data);
        return true;
      },
    };
    await runStagedReview(f1.args);
    expect(saved).not.toBeNull();
    // Remove Pass 1 from the checkpoint while leaving Pass 2 saved.
    const deepOnlyCheckpoint: StagedCheckpointData = {
      ...saved!,
      finders: saved!.finders.filter((entry) => entry.passRole === "finder:u1:deep"),
      verifiers: [],
    };
    const f2 = setup({
      files: ["app.ts"],
      onFind: (answer, _unit, pass) => {
        if (pass === "deep") {
          return {
            ...answer,
            candidates: [{ ...candidate("app.ts", "Fresh deep bug"), category: "security" }],
          };
        }
        return answer;
      },
    });
    f2.args.snapshotDir = f1.dir;
    f2.args.change = f1.change;
    f2.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      initial: deepOnlyCheckpoint,
    };
    const r2 = await runStagedReview(f2.args);
    expect(r2.missing).toEqual([]);
    expect(f2.openedRoles).toContain("finder:u1:all");
    expect(f2.openedRoles).toContain("finder:u1:deep");
    expect(r2.report.findings.map((finding) => finding.title)).toContain("Fresh deep bug");
    expect(r2.report.findings.map((finding) => finding.title)).not.toContain("Stale deep bug");
  });

  it("verifies eligible code units with zero :deep finder calls in standard mode (deep absent or false)", async () => {
    for (const [label, config] of [
      ["absent", DEFAULT_CONFIG],
      ["explicit-false", parseConfig("review:\n  deep: false\n").config],
    ] as const) {
      const f = setup({ files: ["app.ts"], config });
      const r = await runStagedReview(f.args);
      expect(r.missing, label).toEqual([]);
      expect(r.causes, label).toEqual([]);
      expect(r.report.verdict, label).toBe("passed");
      expect(r.report.findings, label).toHaveLength(1);
      expect(f.openedRoles, label).toEqual(["finder:u1:all", "verifier:u1:1"]);
      expect(r.sessions.map((s) => s.role), label).toEqual(["finder:u1:all", "verifier:u1:1"]);
      expect(f.openedRoles.some((role) => role.endsWith(":deep")), label).toBe(false);
    }
  });

  it("switches caller-keyed checkpoints cleanly between deep on and deep off", async () => {
    // 1. Deep on -> deep off when Pass 2 added a new candidate:
    //    Pass 1 resumes, saved :deep is never loaded or run, and verifier runs fresh on [Pass 1] only.
    let savedDeepWithFinding: StagedCheckpointData | null = null;
    const d1 = setup({
      files: ["app.ts"],
      deep: true,
      onFind: (answer, _unit, pass) => {
        if (pass === "deep") {
          return {
            ...answer,
            candidates: [{ ...candidate("app.ts", "Deep-only defect"), category: "security" }],
          };
        }
        return answer;
      },
    });
    d1.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      save: (data) => {
        savedDeepWithFinding = structuredClone(data);
        return true;
      },
    };
    const rDeep1 = await runStagedReview(d1.args);
    expect(rDeep1.report.findings).toHaveLength(2);
    expect(savedDeepWithFinding!.finders.map((entry) => entry.passRole)).toEqual(["finder:u1:all", "finder:u1:deep"]);

    const sFromDeep = setup({ files: ["app.ts"], deep: false });
    sFromDeep.args.snapshotDir = d1.dir;
    sFromDeep.args.change = d1.change;
    sFromDeep.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      initial: savedDeepWithFinding,
    };
    const rStdFromDeep = await runStagedReview(sFromDeep.args);
    expect(rStdFromDeep.missing).toEqual([]);
    expect(sFromDeep.openedRoles).toEqual(["verifier:u1:1"]);
    expect(rStdFromDeep.sessions.map((s) => s.role)).toEqual(["finder:u1:all", "verifier:u1:1"]);
    expect(rStdFromDeep.report.findings.map((finding) => finding.title)).toEqual(["Unsafe operation"]);

    // 2. Deep on -> deep off when Pass 2 added zero candidates:
    //    Pass 1 resumes, saved :deep is ignored, and verifier batch matches by candidate content hash and resumes.
    let savedDeepEmpty: StagedCheckpointData | null = null;
    const dEmpty = setup({ files: ["app.ts"], deep: true });
    dEmpty.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      save: (data) => {
        savedDeepEmpty = structuredClone(data);
        return true;
      },
    };
    await runStagedReview(dEmpty.args);
    expect(savedDeepEmpty!.finders.map((entry) => entry.passRole)).toEqual(["finder:u1:all", "finder:u1:deep"]);

    const sMatchHash = setup({ files: ["app.ts"], deep: false });
    sMatchHash.args.snapshotDir = dEmpty.dir;
    sMatchHash.args.change = dEmpty.change;
    sMatchHash.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      initial: savedDeepEmpty,
    };
    const rStdMatch = await runStagedReview(sMatchHash.args);
    expect(rStdMatch.missing).toEqual([]);
    expect(sMatchHash.openedRoles).toEqual([]);
    expect(rStdMatch.sessions.map((s) => s.role)).toEqual(["finder:u1:all", "verifier:u1:1"]);
    expect(rStdMatch.report.findings).toHaveLength(1);

    // 3. Deep off -> deep on:
    //    Pass 1 resumes, :deep runs fresh, verifier runs fresh when :deep adds a candidate (and resumes by hash when :deep adds none).
    let savedStd: StagedCheckpointData | null = null;
    const s1 = setup({ files: ["app.ts"], deep: false });
    s1.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      save: (data) => {
        savedStd = structuredClone(data);
        return true;
      },
    };
    await runStagedReview(s1.args);
    expect(savedStd!.finders.map((entry) => entry.passRole)).toEqual(["finder:u1:all"]);

    const dFromStdNew = setup({
      files: ["app.ts"],
      deep: true,
      onFind: (answer, _unit, pass) =>
        pass === "deep"
          ? { ...answer, candidates: [{ ...candidate("app.ts", "Fresh deep after standard"), category: "security" }] }
          : answer,
    });
    dFromStdNew.args.snapshotDir = s1.dir;
    dFromStdNew.args.change = s1.change;
    dFromStdNew.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      initial: savedStd,
    };
    const rDeepNew = await runStagedReview(dFromStdNew.args);
    expect(rDeepNew.missing).toEqual([]);
    expect(dFromStdNew.openedRoles).toEqual(["finder:u1:deep", "verifier:u1:1"]);
    expect(rDeepNew.report.findings.map((finding) => finding.title)).toContain("Fresh deep after standard");

    const dFromStdSame = setup({ files: ["app.ts"], deep: true });
    dFromStdSame.args.snapshotDir = s1.dir;
    dFromStdSame.args.change = s1.change;
    dFromStdSame.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      initial: savedStd,
    };
    const rDeepSame = await runStagedReview(dFromStdSame.args);
    expect(rDeepSame.missing).toEqual([]);
    expect(dFromStdSame.openedRoles).toEqual(["finder:u1:deep"]);
    expect(rDeepSame.report.findings).toHaveLength(1);
  });
});

describe("optional-pass budget refusals and second-reviewer gate in reviewChange", () => {
  function multiFindingRepo(): { dir: string; base: string; head: string; lines: string[] } {
    const dir = tempDir("oq-opt-refusal-repo-");
    const file = join(dir, "src/math.ts");
    mkdirSync(dirname(file), { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    const baseLines = Array.from({ length: 35 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
    writeFileSync(file, `${baseLines.join("\n")}\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Base");
    const base = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "-b", "feature");
    const headLines = Array.from({ length: 35 }, (_, i) => `export const v${i + 1} = ${i + 100};`);
    writeFileSync(file, `${headLines.join("\n")}\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Change");
    const head = git(dir, "rev-parse", "HEAD");
    return { dir, base, head, lines: headLines };
  }

  function stagedPrimaryModel(lines: string[], opts: { manyCandidates?: boolean } = {}): ModelReviewer {
    const candidateLines = opts.manyCandidates ? [1, 6, 11, 16, 21, 26, 31] : [1];
    return {
      kind: "model",
      model: "primary-model",
      maxOutputTokens: 4096,
      async complete(request) {
        const brief = request.messages.find((m) => m.role === "user")!.text;
        const changeId = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "";
        if (brief.startsWith("# OpenQodex post-verification reconciliation")) {
          return reply({ version: "reconcile-1", change_id: changeId, merges: [] });
        }
        if (brief.startsWith("# OpenQodex review brief: find pass")) {
          const unit = /^Unit: (u\d+)$/m.exec(brief)?.[1] ?? "u1";
          const isDeep = /^Pass: deep$/m.test(brief);
          const hunks = [...brief.matchAll(/^### (h\d+) /gm)].map((m) => m[1]!);
          return reply({
            version: "find-2",
            change_id: changeId,
            unit,
            examined: isDeep ? [] : hunks,
            analysis: isDeep
              ? []
              : [{ hunks, changed: "Updated constants.", could_break: "Constants hold wrong values.", outcome: "candidate" }],
            candidates: isDeep
              ? []
              : candidateLines.map((line) => ({
                  severity: "major",
                  category: "bug",
                  confidence: 0.9,
                  file_path: "src/math.ts",
                  line_number: line,
                  title: `Wrong value on line ${line}`,
                  claim: `Line ${line} returns the wrong value.`,
                  evidence: [{ file_path: "src/math.ts", line_number: line, quote: lines[line - 1]! }],
                })),
          });
        }
        // Verify pass
        const candidates = [...brief.matchAll(/^### ([ck]\d+) \((finder|scanner)\)\n([\s\S]*?)(?=^### |^## |$(?![\s\S]))/gm)].map((m) => ({
          id: m[1]!,
          file: /^- Location: (.+):(\d+)(?:-\d+)?$/m.exec(m[3]!)?.[1] ?? "src/math.ts",
          line: Number(/^- Location: (.+):(\d+)(?:-\d+)?$/m.exec(m[3]!)?.[2] ?? "1"),
          title: /^- Title: (.*)$/m.exec(m[3]!)?.[1] ?? "Bug",
        }));
        return reply({
          version: "verify-1",
          change_id: changeId,
          verdicts: candidates.map((c) => ({
            id: c.id,
            verdict: "confirmed",
            reason: "The line assigns an invalid constant.",
            duplicate_of: null,
            severity: "major",
            category: "bug",
            confidence: 0.9,
            file_path: c.file,
            line_number: c.line,
            title: c.title,
            problem: "The constant value is wrong.",
            consequence: "Callers receive invalid numbers.",
            fix: "Restore the expected constant.",
            suggested_change: null,
            tier: "finding",
          })),
        });
      },
    };
  }

  it("refused verifier:reconcile with deep off leaves review complete and still runs the second reviewer", async () => {
    const repo = multiFindingRepo();
    const primary = stagedPrimaryModel(repo.lines, { manyCandidates: true });
    const second = fixtureModel({ model: "second-model", findings: [] });
    const asked: string[] = [];
    const result = await reviewChange(
      { clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: { ...DEFAULT_CONFIG, stages: true } },
      primary,
      {
        profile: "server",
        workDir: tempDir("oq-reconcile-refuse-work-"),
        installRoot: tempDir("oq-reconcile-refuse-install-"),
        tools: { web: false, shell: false },
        scanners: "preinstalled",
        secondReviewer: second,
        budget: {
          deadlineMs: 120_000,
          authorize: ({ reviewer }) => {
            asked.push(reviewer);
            return reviewer !== "verifier:reconcile";
          },
        },
      },
    );
    expect(result.status).toBe("complete");
    expect(result.completion?.status).toBe("complete");
    expect(result.completion?.missing).toEqual([]);
    expect(asked).toContain("verifier:reconcile");
    expect(asked.some((r) => r.endsWith(":deep"))).toBe(false);
    expect(result.usage.calls.some((c) => c.reviewer === "verifier:reconcile" && c.outcome === "refused")).toBe(true);
    expect(second.requests.length).toBeGreaterThan(0);
    expect(result.completion?.second?.status).toBe("complete");
  });

  it("refused :deep with deep on leaves review complete and still runs the second reviewer", async () => {
    const repo = multiFindingRepo();
    const primary = stagedPrimaryModel(repo.lines, { manyCandidates: false });
    const second = fixtureModel({ model: "second-model", findings: [] });
    const asked: string[] = [];
    const result = await reviewChange(
      { clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: { ...DEFAULT_CONFIG, stages: true, deep: true } },
      primary,
      {
        profile: "server",
        workDir: tempDir("oq-deep-refuse-work-"),
        installRoot: tempDir("oq-deep-refuse-install-"),
        tools: { web: false, shell: false },
        scanners: "preinstalled",
        secondReviewer: second,
        budget: {
          deadlineMs: 120_000,
          authorize: ({ reviewer }) => {
            asked.push(reviewer);
            return !reviewer.endsWith(":deep");
          },
        },
      },
    );
    expect(result.status).toBe("complete");
    expect(result.completion?.status).toBe("complete");
    expect(result.completion?.missing).toEqual([]);
    expect(asked.some((r) => r.endsWith(":deep"))).toBe(true);
    expect(result.usage.calls.some((c) => c.reviewer.endsWith(":deep") && c.outcome === "refused")).toBe(true);
    expect(second.requests.length).toBeGreaterThan(0);
    expect(result.completion?.second?.status).toBe("complete");
  });

  it("refused required call makes review incomplete and skips the second reviewer", async () => {
    const repo = multiFindingRepo();
    const primary = stagedPrimaryModel(repo.lines, { manyCandidates: false });
    const second = fixtureModel({ model: "second-model", findings: [] });
    const result = await reviewChange(
      { clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: { ...DEFAULT_CONFIG, stages: true, deep: true } },
      primary,
      {
        profile: "server",
        workDir: tempDir("oq-req-refuse-work-"),
        installRoot: tempDir("oq-req-refuse-install-"),
        tools: { web: false, shell: false },
        scanners: "preinstalled",
        secondReviewer: second,
        budget: {
          deadlineMs: 120_000,
          authorize: ({ reviewer }) => reviewer !== "verifier:u1:1",
        },
      },
    );
    expect(result.status).toBe("incomplete");
    expect(result.incomplete?.causes).toContain("budget_refused");
    expect(second.requests).toEqual([]);
    expect(result.completion?.second).toBeUndefined();
  });
});
