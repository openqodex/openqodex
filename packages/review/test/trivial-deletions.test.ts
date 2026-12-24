// Issue #572: Layer 1 root-cause repros and Layer 2 trivial-deletion exemption guards.
// Failure cases guarded:
// 1. A 2-line deletion carried in a finder brief loses brief credit in solo or
//    shared units, for source files or lockfiles.
// 2. A 2-line deletion with no diff rows in the change is silently marked
//    complete instead of remaining unread and incomplete.
// 3. A blank-only 2-line deletion left out of `examined` beside a real finding
//    fails completion instead of completing with the finding and exempt note.
// 4. A diligent finder that lists an exempt deletion in `examined` and
//    `analysis[].hunks` is rejected by unit-membership validation.
// 5. Removing an auth guard (`if (!user) return 401`) or a single comment line
//    (`// ...` or `# ...`) or a deletion with missing diff rows is mistakenly
//    exempted when omitted from `examined`.
// 6. Generated lockfile deletion-only hunks (including large JSON lockfiles
//    over DELIVER_LINES) fail completion, or lockfile additions/edits and
//    manifest deletions (`pom.xml`, `go.mod`) are mistakenly exempted.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  buildFindBrief,
  buildVerifyBrief,
  completionRecord,
  configHash,
  getChange,
  isGeneratedLockfilePath,
  modelCompletionRecord,
  modelCoverage,
  readCoverage,
} from "@openqodex/core";
import type { Change, FindAnswer, ReviewUnit, RunManifest, ScanResult, VerifyAnswer, VerifyBatch } from "@openqodex/core";
import { checkFindAnswer } from "../src/evidence-check.js";
import { fragmentSnapshotText } from "../src/line-fragments.js";
import { runStagedReview } from "../src/stages.js";
import type { StagedArgs } from "../src/stages.js";
import { modelSession } from "../src/model-loop.js";
import type { ModelSession } from "../src/model-loop.js";
import type { ModelRequest, ModelReviewer } from "../src/reviewer.js";
import { obligations, unitsOf } from "../src/units.js";
import { git } from "./repos.js";
import { candidate, reply, verdict } from "./staged-fixture.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

async function makeGitChange(
  baseFiles: Record<string, string>,
  headFiles: Record<string, string | null>,
): Promise<{ dir: string; change: Change }> {
  const dir = tempDir("oq-572-repo-");
  git(dir, "init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(baseFiles)) write(dir, path, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  const base = git(dir, "rev-parse", "HEAD");
  for (const [path, text] of Object.entries(headFiles)) {
    if (text === null) git(dir, "rm", "-q", path);
    else write(dir, path, text);
  }
  const change = await getChange({ repoRoot: dir, scope: { base }, exclude: [], tempRoot: tempDir("oq-572-diffs-") });
  return { dir, change };
}

type RunHarnessOpts = {
  dir: string;
  change: Change;
  bugFile: string;
  bugLine?: number;
  bugQuote?: string;
  customizeFind?: (answer: FindAnswer, unit: ReviewUnit, pass: string) => FindAnswer;
};

async function runWithFakeModel(opts: RunHarnessOpts) {
  const { dir, change, bugFile } = opts;
  const bugLine = opts.bugLine ?? 1;
  const bugQuote = opts.bugQuote ?? "unsafe operation";
  const scan: ScanResult = { candidates: [], scanners: [], secretFingerprints: [] };
  const config = { ...structuredClone(DEFAULT_CONFIG), stages: true };
  const manifest: RunManifest = {
    version: 3,
    change_id: change.id,
    config_hash: configHash(config),
    created_at: new Date().toISOString(),
    lenses: [],
    instructions_hash: null,
    runtime_version: "test",
  };
  const briefMap = new Map<string, { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string }>();
  const shared: import("../src/usage.js").CallRecord[] = [];
  const budgetState = { pending: Promise.resolve(), refused: false };
  const modelSessions: ModelSession[] = [];
  const clock = Date.now();

  const model: ModelReviewer = {
    kind: "model",
    model: "fixture",
    maxOutputTokens: 4096,
    async complete(request: ModelRequest) {
      const briefText = request.messages.find((m) => m.role === "user")!.text;
      const meta = briefMap.get(briefText)!;
      if (meta.unit) {
        const unit = meta.unit;
        const ids = unit.digest ? [unit.digest.id] : unit.hunks.map((h) => h.id);
        const hasBug = unit.files.includes(bugFile);
        const c = candidate(bugFile, "Unsafe operation");
        c.line_number = bugLine;
        c.evidence = [{ file_path: bugFile, line_number: bugLine, quote: bugQuote }];
        let answer: FindAnswer = {
          version: "find-2",
          change_id: change.shortId,
          unit: unit.id,
          examined: ids,
          analysis: ids.length
            ? [
                {
                  hunks: ids,
                  changed: "The operation changed.",
                  could_break: "Inputs can be unsafe.",
                  outcome: (meta.pass === "all" || meta.pass === "local") && hasBug ? "candidate" : "ruled_out",
                  ...((meta.pass === "all" || meta.pass === "local") && hasBug ? {} : { why: "No defect here." }),
                },
              ]
            : [],
          candidates: (meta.pass === "all" || meta.pass === "local") && hasBug ? [c] : [],
        };
        if (opts.customizeFind) answer = opts.customizeFind(answer, unit, meta.pass!);
        return reply(answer);
      }
      const batch = meta.batch!;
      const answer: VerifyAnswer = {
        version: "verify-1",
        change_id: change.shortId,
        verdicts: batch.candidates.map((c) => {
          const v = verdict(c);
          v.line_number = bugLine;
          return v;
        }),
      };
      return reply(answer);
    },
  };

  let plannedUnits: ReviewUnit[] = [];
  const args: StagedArgs = {
    snapshotDir: dir,
    change,
    scan,
    config,
    manifest,
    secrets: [],
    deadline: clock + 60_000,
    now: () => clock,
    traced: true,
    model: true,
    say: () => {},
    onUnits: (u) => {
      plannedUnits = u;
    },
    findBrief: (unit, pass) => {
      const brief = buildFindBrief({ change, scan, config, lenses: [], secrets: [] }, unit, pass);
      briefMap.set(brief.text, { unit, pass });
      return brief;
    },
    verifyBrief: (batch) => {
      const brief = buildVerifyBrief({ change, scan, config, lenses: [], secrets: [] }, batch);
      briefMap.set(brief.text, { batch });
      return brief;
    },
    openSession: (role) => {
      const session = modelSession({
        reviewer: model,
        role,
        shared,
        budgetState,
        box: { snapshotDir: dir, change, secrets: [], graph: null, graphNote: null },
        now: () => clock,
        budget: { deadlineMs: 60_000, authorize: async () => true },
      });
      modelSessions.push(session);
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

  const result = await runStagedReview(args);
  const coverage = readCoverage({
    change,
    obligations: result.obligations,
    briefCarried: result.briefCarried,
    digestCarried: result.digestCarried,
    delivered: result.delivered,
    trace: [],
  });
  const mCoverage = modelCoverage({
    change,
    obligations: result.obligations,
    briefSent: true,
    briefCarried: result.briefCarried,
    digestCarried: result.digestCarried,
    delivered: result.delivered,
    toolLog: [],
  });
  const completion = completionRecord({
    change,
    reviewer: {
      driver: "model",
      version: "fixture",
      pid: null,
      started_at: "now",
      ended_at: "now",
      duration_ms: 0,
      rounds: result.sessions.reduce((n, s) => n + s.rounds, 0),
      usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null },
      sessions: result.sessions,
    },
    snapshot: { tree: null, before: "same", after: "same" },
    candidates: { total: result.required, disposed: result.disposed },
    coverage,
    trace: [],
    submissionErrors: [],
    wholeRepo: false,
    missing: result.missing,
  });
  const mCompletion = modelCompletionRecord({
    changeId: change.id,
    model: "fixture",
    snapshot: { tree: null, before: "same", after: "same" },
    candidates: { total: result.required, disposed: result.disposed },
    coverage: mCoverage,
    toolLog: [],
    attempts: result.usage.calls,
    tools: [],
    submissionErrors: [],
    missing: result.missing,
    deletionPoints: change.deletionPoints,
  });
  return { result, plannedUnits, coverage, mCoverage, completion, mCompletion };
}

function makeLargePackageLock(indices: number[]): string {
  const packages: Record<string, { version: string; integrity: string }> = {};
  for (const i of indices) {
    packages[`node_modules/pkg-${String(i).padStart(4, "0")}`] = {
      version: "1.0.0",
      integrity: `sha512-${"a".repeat(24)}${i}`,
    };
  }
  return JSON.stringify({ name: "demo", lockfileVersion: 3, packages }, null, 2) + "\n";
}

describe("Issue #572 Layer 1: root-cause repros for 2-line deletions", () => {
  it("(a) credits a 2-line deletion when finder lists every hunk: source and lockfile, solo and shared units", async () => {
    const largeFiller =
      Array.from({ length: 400 }, (_, i) => `export const pad_${i} = "${"x".repeat(80)}";`).join("\n") + "\n";

    const cases: { name: string; delPath: string; solo: boolean }[] = [
      { name: "source file in shared unit", delPath: "src/del.ts", solo: false },
      { name: "source file in solo unit", delPath: "src/del.ts", solo: true },
      { name: "lockfile in shared unit", delPath: "pnpm-lock.yaml", solo: false },
      { name: "lockfile in solo unit", delPath: "pnpm-lock.yaml", solo: true },
    ];

    for (const c of cases) {
      const { dir, change } = await makeGitChange(
        {
          [c.delPath]: "line1\nremoved1\nremoved2\nline4\n",
          "src/bug.ts": "safe operation\n",
        },
        {
          [c.delPath]: "line1\nline4\n",
          "src/bug.ts": c.solo ? `unsafe operation\n${largeFiller}` : "unsafe operation\n",
        },
      );
      const run = await runWithFakeModel({ dir, change, bugFile: "src/bug.ts" });
      if (c.solo) {
        expect(run.plannedUnits.length, c.name).toBeGreaterThanOrEqual(2);
        const delUnit = run.plannedUnits.find((u) => u.files.includes(c.delPath))!;
        expect(delUnit.files, c.name).toEqual([c.delPath]);
      } else {
        expect(run.plannedUnits, c.name).toHaveLength(1);
      }
      expect(run.result.missing, c.name).toEqual([]);
      expect(run.completion.status, c.name).toBe("complete");
      expect(run.mCompletion.status, c.name).toBe("complete");
      expect(run.result.report.findings, c.name).toHaveLength(1);
      expect(run.result.report.findings[0]!.file_path, c.name).toBe("src/bug.ts");
    }
  });

  it("(b) records a non-exempt brief-carried 2-line deletion in completion inventory and given", async () => {
    const { dir, change } = await makeGitChange(
      {
        "src/del.ts": "alpha\nconst a = 1;\nconst b = 2;\nbeta\n",
        "src/bug.ts": "safe operation\n",
      },
      {
        "src/del.ts": "alpha\nbeta\n",
        "src/bug.ts": "unsafe operation\n",
      },
    );
    const run = await runWithFakeModel({ dir, change, bugFile: "src/bug.ts" });
    expect(run.completion.status).toBe("complete");
    expect(run.completion.coverage.unread).toEqual([]);
    expect(run.completion.coverage.inventory).toContainEqual(
      expect.objectContaining({ path: "src/del.ts", start: 1, end: 2, deletion: "src/del.ts#0", by: "brief" }),
    );
    expect(run.completion.coverage.given).toContainEqual(
      expect.objectContaining({ path: "src/del.ts", start: 1, end: 2, deletion: "src/del.ts#0", old: [2, 3], by: "brief" }),
    );
    expect(run.result.report.findings).toHaveLength(1);
  });

  it("(c) leaves a 2-line deletion with no diff rows in the change unread and incomplete", async () => {
    const { dir, change } = await makeGitChange(
      {
        "src/del.ts": "alpha\nremoved1\nremoved2\nbeta\n",
        "src/bug.ts": "safe operation\n",
      },
      {
        "src/del.ts": "alpha\nbeta\n",
        "src/bug.ts": "unsafe operation\n",
      },
    );
    change.diffs = (change.diffs ?? []).filter((d) => d.path !== "src/del.ts");
    const run = await runWithFakeModel({ dir, change, bugFile: "src/bug.ts" });
    expect(run.completion.status).toBe("incomplete");
    expect(run.completion.coverage.unread).toHaveLength(1);
    expect(run.completion.coverage.unread[0]!.path).toBe("src/del.ts");
    expect(run.completion.missing.join("\n")).toContain("1 changed range was not examined");
    expect(run.result.report.findings).toHaveLength(1);
  });
});

describe("Issue #572 Layer 2: trivial deletion exemptions and guards", () => {
  it("completes with finding and exempt note when a blank-only 2-line deletion is omitted from examined", async () => {
    const { dir, change } = await makeGitChange(
      {
        "src/blank.ts": "alpha\n\n   \t\nbeta\n",
        "src/bug.ts": "safe operation\n",
      },
      {
        "src/blank.ts": "alpha\nbeta\n",
        "src/bug.ts": "unsafe operation\n",
      },
    );
    const run = await runWithFakeModel({
      dir,
      change,
      bugFile: "src/bug.ts",
      customizeFind: (answer, unit) => {
        const requiredIds = unit.hunks.filter((h) => h.path !== "src/blank.ts").map((h) => h.id);
        return {
          ...answer,
          examined: requiredIds,
          analysis: answer.analysis.map((a) => ({ ...a, hunks: requiredIds })),
        };
      },
    });
    expect(run.result.obligations.find((h) => h.path === "src/blank.ts")?.exempt).toBe(true);
    expect(run.result.missing).toEqual([]);
    expect(run.completion.status).toBe("complete");
    expect(run.mCompletion.status).toBe("complete");
    expect(run.result.report.findings).toHaveLength(1);
    expect(run.result.report.findings[0]!.file_path).toBe("src/bug.ts");
    expect(run.result.report.notes?.some((n) => /Skipped 1 trivial deletion range/.test(n))).toBe(true);
  });

  it("accepts a diligent finder that lists the exempt blank deletion in examined and analysis[].hunks with zero errors", async () => {
    const { dir, change } = await makeGitChange(
      {
        "src/blank.ts": "alpha\n\n\nbeta\n",
        "src/bug.ts": "safe operation\n",
      },
      {
        "src/blank.ts": "alpha\nbeta\n",
        "src/bug.ts": "unsafe operation\n",
      },
    );
    const refs = obligations(change, fragmentSnapshotText(dir));
    const units = unitsOf(change, refs);
    expect(units).toHaveLength(1);
    const unit = units[0]!;
    expect(unit.hunks.some((h) => h.path === "src/blank.ts" && h.exempt)).toBe(true);

    const check = checkFindAnswer(
      {
        version: "find-2",
        change_id: change.shortId,
        unit: unit.id,
        examined: unit.hunks.map((h) => h.id),
        analysis: [
          {
            hunks: unit.hunks.map((h) => h.id),
            changed: "Blank lines were removed and operation changed.",
            could_break: "Unsafe operation can fail.",
            outcome: "ruled_out",
            why: "Checked both ranges.",
          },
        ],
        candidates: [],
      },
      unit,
      change,
      fragmentSnapshotText(dir),
    );
    expect(check.errors).toEqual([]);
    expect(check.answerErrors).toEqual([]);

    const run = await runWithFakeModel({ dir, change, bugFile: "src/bug.ts" });
    expect(run.result.rounds).toEqual([]);
    expect(run.result.missing).toEqual([]);
    expect(run.completion.status).toBe("complete");
    expect(run.mCompletion.status).toBe("complete");
  });

  it("auth guard: leaving out a deletion that removes `if (!user) return 401` fails incomplete", async () => {
    const { dir, change } = await makeGitChange(
      {
        "src/auth.ts": "export function handle(user: unknown) {\n  if (!user) return 401;\n  return 200;\n}\n",
        "src/bug.ts": "safe operation\n",
      },
      {
        "src/auth.ts": "export function handle(user: unknown) {\n  return 200;\n}\n",
        "src/bug.ts": "unsafe operation\n",
      },
    );
    const run = await runWithFakeModel({
      dir,
      change,
      bugFile: "src/bug.ts",
      customizeFind: (answer, unit) => {
        const withoutAuth = unit.hunks.filter((h) => h.path !== "src/auth.ts").map((h) => h.id);
        return {
          ...answer,
          examined: withoutAuth,
          analysis: answer.analysis.map((a) => ({ ...a, hunks: withoutAuth })),
        };
      },
    });
    expect(run.result.obligations.find((h) => h.path === "src/auth.ts")?.exempt).toBeUndefined();
    expect(run.completion.status).toBe("incomplete");
    expect(run.mCompletion.status).toBe("incomplete");
    expect(run.result.causes.some((c) => c.cause === "answer_rejected" || c.cause === "range_not_examined")).toBe(true);
  });

  it("comment guard: deleting a single comment line (`// ...` or `# ...`) stays required", async () => {
    const { dir, change } = await makeGitChange(
      {
        "src/slash.ts": "const a = 1;\n// keep auth check intact\nconst b = 2;\n",
        "src/hash.py": "a = 1\n# keep auth check intact\nb = 2\n",
        "src/bug.ts": "safe operation\n",
      },
      {
        "src/slash.ts": "const a = 1;\nconst b = 2;\n",
        "src/hash.py": "a = 1\nb = 2\n",
        "src/bug.ts": "unsafe operation\n",
      },
    );
    const refs = obligations(change, fragmentSnapshotText(dir));
    expect(refs.find((h) => h.path === "src/slash.ts")?.exempt).toBeUndefined();
    expect(refs.find((h) => h.path === "src/hash.py")?.exempt).toBeUndefined();

    const run = await runWithFakeModel({
      dir,
      change,
      bugFile: "src/bug.ts",
      customizeFind: (answer, unit) => {
        const onlyBug = unit.hunks.filter((h) => h.path === "src/bug.ts").map((h) => h.id);
        return {
          ...answer,
          examined: onlyBug,
          analysis: answer.analysis.map((a) => ({ ...a, hunks: onlyBug })),
        };
      },
    });
    expect(run.completion.status).toBe("incomplete");
    expect(run.result.causes.some((c) => c.cause === "answer_rejected")).toBe(true);
  });

  it("unknown-rows guard: a blank deletion whose removed lines are missing from change.diffs stays required", async () => {
    const { dir, change } = await makeGitChange(
      {
        "src/blank.ts": "alpha\n\n\nbeta\n",
        "src/bug.ts": "safe operation\n",
      },
      {
        "src/blank.ts": "alpha\nbeta\n",
        "src/bug.ts": "unsafe operation\n",
      },
    );
    change.diffs = (change.diffs ?? []).filter((d) => d.path !== "src/blank.ts");
    const refs = obligations(change, fragmentSnapshotText(dir));
    expect(refs.find((h) => h.path === "src/blank.ts")?.exempt).toBeUndefined();

    const run = await runWithFakeModel({
      dir,
      change,
      bugFile: "src/bug.ts",
      customizeFind: (answer, unit) => {
        const onlyBug = unit.hunks.filter((h) => h.path === "src/bug.ts").map((h) => h.id);
        return {
          ...answer,
          examined: onlyBug,
          analysis: answer.analysis.map((a) => ({ ...a, hunks: onlyBug })),
        };
      },
    });
    expect(run.completion.status).toBe("incomplete");
    expect(run.completion.coverage.unread.some((h) => h.path === "src/blank.ts")).toBe(true);
  });

  it("lockfile guards: deletion-only pnpm-lock.yaml exempt; added pnpm-lock.yaml, pom.xml and go.mod deletions required", async () => {
    expect(isGeneratedLockfilePath("pnpm-lock.yaml")).toBe(true);
    expect(isGeneratedLockfilePath("sub/package-lock.json")).toBe(true);
    expect(isGeneratedLockfilePath("pom.xml")).toBe(false);
    expect(isGeneratedLockfilePath("go.mod")).toBe(false);
    expect(isGeneratedLockfilePath("requirements.txt")).toBe(false);
    expect(isGeneratedLockfilePath("requirements-dev.txt")).toBe(false);

    const largeFiller =
      Array.from({ length: 400 }, (_, i) => `export const pad_${i} = "${"x".repeat(80)}";`).join("\n") + "\n";

    // Deletion-only pnpm-lock.yaml in a solo unit is exempt and skipped without starting a finder.
    {
      const { dir, change } = await makeGitChange(
        {
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\nold-pkg: 1.0.0\nold-pkg-2: 2.0.0\n",
          "src/bug.ts": "safe operation\n",
        },
        {
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
          "src/bug.ts": `unsafe operation\n${largeFiller}`,
        },
      );
      const run = await runWithFakeModel({ dir, change, bugFile: "src/bug.ts" });
      const lockUnit = run.plannedUnits.find((u) => u.files.includes("pnpm-lock.yaml"))!;
      expect(lockUnit.hunks.every((h) => h.exempt)).toBe(true);
      expect(run.result.sessions.some((s) => s.unit === lockUnit.id)).toBe(false);
      expect(run.completion.status).toBe("complete");
      expect(run.result.report.notes?.some((n) => /Skipped 1 trivial deletion range/.test(n))).toBe(true);
    }

    // Added pnpm-lock.yaml line is required.
    {
      const { dir, change } = await makeGitChange(
        { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "src/bug.ts": "safe operation\n" },
        { "pnpm-lock.yaml": "lockfileVersion: '9.0'\nnew-pkg: 1.0.0\n", "src/bug.ts": "unsafe operation\n" },
      );
      const refs = obligations(change, fragmentSnapshotText(dir));
      expect(refs.find((h) => h.path === "pnpm-lock.yaml")?.exempt).toBeUndefined();
    }

    // Deletions in pom.xml and go.mod are required.
    {
      const { dir, change } = await makeGitChange(
        {
          "pom.xml": "<project>\n  <dependency>a</dependency>\n</project>\n",
          "go.mod": "module example.com/m\n\nrequire example.com/a v1.0.0\n",
          "src/bug.ts": "safe operation\n",
        },
        {
          "pom.xml": "<project>\n</project>\n",
          "go.mod": "module example.com/m\n\n",
          "src/bug.ts": "unsafe operation\n",
        },
      );
      const refs = obligations(change, fragmentSnapshotText(dir));
      expect(refs.find((h) => h.path === "pom.xml")?.exempt).toBeUndefined();
      expect(refs.find((h) => h.path === "go.mod")?.exempt).toBeUndefined();
    }
  });

  it("lockfile digest guard: large deletion-only package-lock.json (> DELIVER_LINES) is exempt while large edited package-lock.json stays required", async () => {
    // 1200 packages * 4 lines each = ~4800 lines (> DELIVER_LINES = 4000).
    // Remove middle packages (10..1189) so the diff is strictly deletion-only (no comma edits).
    const allIndices = Array.from({ length: 1200 }, (_, i) => i);
    const keptIndices = [...allIndices.slice(0, 10), ...allIndices.slice(1190)];
    const baseLock = makeLargePackageLock(allIndices);
    const shrunkLock = makeLargePackageLock(keptIndices);
    const editedLock = (() => {
      const parsed = JSON.parse(shrunkLock) as { name: string; lockfileVersion: number; packages: Record<string, { version: string; integrity: string }> };
      parsed.packages["node_modules/pkg-0000"] = { version: "2.0.0", integrity: "sha512-changed" };
      return JSON.stringify(parsed, null, 2) + "\n";
    })();

    // Large deletion-only package-lock.json -> digest unit is all-exempt and skipped.
    {
      const { dir, change } = await makeGitChange(
        { "package-lock.json": baseLock, "src/bug.ts": "safe operation\n" },
        { "package-lock.json": shrunkLock, "src/bug.ts": "unsafe operation\n" },
      );
      const run = await runWithFakeModel({ dir, change, bugFile: "src/bug.ts" });
      const lockUnit = run.plannedUnits.find((u) => u.files.includes("package-lock.json"))!;
      expect(lockUnit.digest?.kind).toBe("json");
      expect(lockUnit.hunks.every((h) => h.exempt)).toBe(true);
      expect(run.result.sessions.some((s) => s.unit === lockUnit.id)).toBe(false);
      expect(run.completion.status).toBe("complete");
      expect(run.mCompletion.status).toBe("complete");
      expect(run.result.report.findings).toHaveLength(1);
      expect(run.result.report.notes?.some((n) => /Skipped \d+ trivial deletion/.test(n))).toBe(true);
    }

    // Large edited package-lock.json (has modified line + deletions) -> digest unit stays required.
    {
      const { dir, change } = await makeGitChange(
        { "package-lock.json": baseLock, "src/bug.ts": "safe operation\n" },
        { "package-lock.json": editedLock, "src/bug.ts": "unsafe operation\n" },
      );
      const run = await runWithFakeModel({ dir, change, bugFile: "src/bug.ts" });
      const lockUnit = run.plannedUnits.find((u) => u.files.includes("package-lock.json"))!;
      expect(lockUnit.digest?.kind).toBe("json");
      expect(lockUnit.hunks.some((h) => h.exempt)).toBe(false);
      expect(run.result.sessions.filter((s) => s.unit === lockUnit.id)).toHaveLength(1);
      expect(run.completion.status).toBe("complete");
      expect(run.result.report.notes?.some((n) => /Skipped \d+ trivial deletion/.test(n)) ?? false).toBe(false);
    }
  });
});
