// Issue #573: deterministic multi-unit summary synthesis tests.
// Failure cases guarded:
// 1. Summary leads with a 1-line import sort or `.md` changeset instead of the
//    largest code changes (40-line auth change, then 25-line second code file).
// 2. Entry weighting uses the unit's total size instead of the entry's own hunks,
//    or ranks prose/lockfile/config/digest entries ahead of code entries.
// 3. A docs-only change fails to lead with its largest prose entry.
// 4. Shuffling unit completion order changes the summary text.
// 5. Two-pass finder answers double-count changed lines or alter a one-unit
//    single-topic review's exact summary string.
// 6. Unmentioned files omit or mis-pluralize "It also changes N other files."
//    or exceed the ~280-character multi-entry cap.
// 7. A changed file with no hunk (a binary) adds "It also changes 1 other file."
//    to a one-unit, one-topic review.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, buildFindBrief, buildVerifyBrief, configHash, getChange } from "@openqodex/core";
import type { Change, FindAnalysis, FindAnswer, ReviewUnit, RunManifest, ScanResult, VerifyAnswer, VerifyBatch } from "@openqodex/core";
import { runStagedReview, synthesizeSummary } from "../src/stages.js";
import type { StagedArgs } from "../src/stages.js";
import { modelSession } from "../src/model-loop.js";
import type { ModelRequest, ModelReviewer } from "../src/reviewer.js";
import { git } from "./repos.js";
import { reply, verdict } from "./staged-fixture.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

async function makeGitChange(
  baseFiles: Record<string, string>,
  headFiles: Record<string, string>,
): Promise<{ dir: string; change: Change }> {
  const dir = tempDir("oq-573-repo-");
  git(dir, "init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(baseFiles)) write(dir, path, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  const base = git(dir, "rev-parse", "HEAD");
  for (const [path, text] of Object.entries(headFiles)) write(dir, path, text);
  const change = await getChange({ repoRoot: dir, scope: { base }, exclude: [], tempRoot: tempDir("oq-573-diffs-") });
  return { dir, change };
}

type RunOpts = {
  dir: string;
  change: Change;
  units?: ReviewUnit[];
  analysisFor: (unit: ReviewUnit, pass: string) => FindAnalysis[];
  delayMs?: (unit: ReviewUnit, pass: string) => number;
};

async function runSummaryReview(opts: RunOpts) {
  const { dir, change } = opts;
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
        const wait = opts.delayMs?.(unit, meta.pass!) ?? 0;
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        const ids = unit.digest ? [unit.digest.id] : unit.hunks.map((h) => h.id);
        const answer: FindAnswer = {
          version: "find-2",
          change_id: change.shortId,
          unit: unit.id,
          examined: ids,
          analysis: opts.analysisFor(unit, meta.pass!),
          candidates: [],
        };
        return reply(answer);
      }
      const batch = meta.batch!;
      const answer: VerifyAnswer = {
        version: "verify-1",
        change_id: change.shortId,
        verdicts: batch.candidates.map((c) => verdict(c)),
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
    ...(opts.units ? { units: opts.units } : {}),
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
  return { result, plannedUnits };
}

function makeSeededShuffle(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  return <T>(items: readonly T[]): T[] => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }
    return copy;
  };
}

describe("Issue #573: deterministic multi-unit summary synthesis", () => {
  it("leads with the 40-line auth change, then the 25-line second code file, never leading with import sort or .md across 3 units", async () => {
    const pad = "x".repeat(900);
    const authLines = Array.from({ length: 40 }, (_, i) => `export const authRule_${i} = "${pad}";`).join("\n") + "\n";
    const billingLines = Array.from({ length: 25 }, (_, i) => `export const billingRule_${i} = "${pad}";`).join("\n") + "\n";

    const { dir, change } = await makeGitChange(
      {
        "src/imports.ts": "import { b } from './b';\nimport { a } from './a';\n",
        ".changeset/release.md": "---\nopenqodex: patch\n---\n\nOld note.\n",
        "src/auth.ts": "export const authInit = true;\n",
        "src/billing.ts": "export const billingInit = true;\n",
      },
      {
        "src/imports.ts": "import { a } from './a';\nimport { b } from './b';\n",
        ".changeset/release.md": "---\nopenqodex: patch\n---\n\nAdded release note.\n",
        "src/auth.ts": authLines,
        "src/billing.ts": billingLines,
      },
    );

    const sentences: Record<string, string> = {
      "src/imports.ts": "Import statements were sorted alphabetically. No logic changed.",
      ".changeset/release.md": "Release notes describe the patch. Formatting stays the same.",
      "src/auth.ts": "Auth middleware enforces signed session tokens on admin routes. Extra detail omitted.",
      "src/billing.ts": "Billing worker retries failed webhook deliveries with exponential backoff. Extra detail omitted.",
    };

    const run = await runSummaryReview({
      dir,
      change,
      analysisFor: (unit) =>
        unit.hunks.map((h) => ({
          hunks: [h.id],
          changed: sentences[h.path]!,
          could_break: "Could affect callers.",
          outcome: "ruled_out" as const,
          why: "Checked carefully.",
        })),
    });

    expect(run.plannedUnits).toHaveLength(3);
    const summary = run.result.report.summary;
    expect(summary).toMatch(/^Reviewed units u1, u2, u3\. Auth middleware enforces signed session tokens on admin routes\. Billing worker retries failed webhook deliveries with exponential backoff\./);
    expect(summary.indexOf("Auth middleware")).toBeLessThan(summary.indexOf("Billing worker"));
    expect(summary).not.toMatch(/^Reviewed units [^.]+\. Import statements/);
    expect(summary).not.toMatch(/^Reviewed units [^.]+\. Release notes/);
    expect(summary).toContain("It also changes 1 other file.");
  });

  it("leads with the largest prose entry on a docs-only change", async () => {
    const smallDoc = "# Small\n\nLine 1.\nLine 2.\n";
    const largeDoc = "# Guide\n\n" + Array.from({ length: 30 }, (_, i) => `Section line ${i + 1}.`).join("\n") + "\n";

    const { dir, change } = await makeGitChange(
      {
        "docs/a-small.md": "# Small\n",
        "docs/b-guide.md": "# Guide\n",
      },
      {
        "docs/a-small.md": smallDoc,
        "docs/b-guide.md": largeDoc,
      },
    );

    const run = await runSummaryReview({
      dir,
      change,
      analysisFor: (unit) =>
        unit.hunks.map((h) => ({
          hunks: [h.id],
          changed:
            h.path === "docs/a-small.md"
              ? "Short intro paragraph updated."
              : "Deployment guide documents the new staging environment and verification checks.",
          could_break: "Readers may follow outdated steps.",
          outcome: "ruled_out" as const,
          why: "Docs match current code.",
        })),
    });

    expect(run.result.report.summary).toBe(
      "Reviewed units u1. Deployment guide documents the new staging environment and verification checks. Short intro paragraph updated.",
    );
  });

  it("produces the exact same summary string across 10 random shuffles of unit completion order", async () => {
    const pad = "y".repeat(1200);
    const { dir, change } = await makeGitChange(
      {
        "a-config.json": '{"a": 1}\n',
        "b-auth.ts": "export const a = 1;\n",
        "c-billing.ts": "export const b = 1;\n",
        "d-queue.ts": "export const c = 1;\n",
      },
      {
        "a-config.json": `{"a": "${pad.repeat(30)}"}\n`,
        "b-auth.ts": Array.from({ length: 35 }, (_, i) => `export const auth_${i} = "${pad}";`).join("\n") + "\n",
        "c-billing.ts": Array.from({ length: 20 }, (_, i) => `export const bill_${i} = "${pad}";`).join("\n") + "\n",
        "d-queue.ts": Array.from({ length: 12 }, (_, i) => `export const queue_${i} = "${pad}";`).join("\n") + "\n",
      },
    );

    const sentences: Record<string, string> = {
      "a-config.json": "Default JSON config updated.",
      "b-auth.ts": "Auth guard validates JWT audience claims.",
      "c-billing.ts": "Billing ledger reconciles partial refunds.",
      "d-queue.ts": "Queue consumer bounds retry backoff.",
    };

    const results: string[] = [];
    for (let trial = 0; trial < 10; trial++) {
      const shuffle = makeSeededShuffle(1000 + trial * 37);
      const order = shuffle(["u1:local", "u1:contracts", "u2:local", "u2:contracts", "u3:local", "u3:contracts", "u4:local", "u4:contracts"]);
      const delayByKey = new Map(order.map((key, idx) => [key, (idx + 1) * 4]));
      const run = await runSummaryReview({
        dir,
        change,
        delayMs: (unit, pass) => delayByKey.get(`${unit.id}:${pass}`) ?? 0,
        analysisFor: (unit, pass) =>
          unit.hunks.map((h) => ({
            hunks: [h.id],
            changed: pass === "local" ? sentences[h.path]! : `Contracts pass note for ${h.path}.`,
            could_break: "Could affect callers.",
            outcome: "ruled_out" as const,
            why: "Verified safe.",
          })),
      });
      expect(run.plannedUnits.length).toBeGreaterThanOrEqual(3);
      results.push(run.result.report.summary);
    }

    const first = results[0]!;
    expect(first).toContain("Auth guard validates JWT audience claims.");
    expect(first.indexOf("Auth guard")).toBeLessThan(first.indexOf("Billing ledger"));
    expect(first.indexOf("Billing ledger")).toBeLessThan(first.indexOf("Queue consumer"));
    expect(first).toContain("It also changes 1 other file.");
    for (const s of results) expect(s).toBe(first);
  });

  it("preserves today's exact summary string for a one-unit, two-pass (and one-pass) review with one analysis topic", async () => {
    const { dir, change } = await makeGitChange(
      { "src/app.ts": "export const x = 1;\n" },
      { "src/app.ts": "export const x = 2;\n" },
    );

    const run = await runSummaryReview({
      dir,
      change,
      analysisFor: (unit, pass) => [
        {
          hunks: unit.hunks.map((h) => h.id),
          changed: pass === "local" ? "The operation changed. Second sentence ignored." : "Contracts pass rewording must not replace pass 1.",
          could_break: "Inputs can be unsafe.",
          outcome: "ruled_out" as const,
          why: "No defect here.",
        },
      ],
    });

    expect(run.plannedUnits).toHaveLength(1);
    expect(run.result.report.summary).toBe("Reviewed units u1. The operation changed.");

    // Direct one-pass check produces the same exact string.
    const onePass = synthesizeSummary({
      units: run.plannedUnits,
      findings: [
        {
          run: { order: 0 },
          passRole: "finder:u1:local",
          answer: {
            version: "find-2",
            change_id: change.shortId,
            unit: "u1",
            examined: ["h1"],
            analysis: [{ hunks: ["h1"], changed: "The operation changed.", could_break: "None.", outcome: "ruled_out", why: "Safe." }],
            candidates: [],
          },
        },
      ],
      changedFiles: ["src/app.ts"],
    });
    expect(onePass).toBe("Reviewed units u1. The operation changed.");
  });

  it("does not count a binary file with no hunk as another changed file in a one-topic review", async () => {
    const { dir, change } = await makeGitChange(
      { "src/app.ts": "export const x = 1;\n", "assets/logo.bin": "\u0000\u0001base" },
      { "src/app.ts": "export const x = 2;\n", "assets/logo.bin": "\u0000\u0001head" },
    );
    expect(change.files.map((f) => f.path)).toContain("assets/logo.bin");

    const run = await runSummaryReview({
      dir,
      change,
      analysisFor: (unit) => [
        { hunks: unit.hunks.map((h) => h.id), changed: "The operation changed.", could_break: "None.", outcome: "ruled_out" as const, why: "Safe." },
      ],
    });

    expect(run.plannedUnits).toHaveLength(1);
    expect(run.result.report.summary).toBe("Reviewed units u1. The operation changed.");
  });

  it("weights entries by their own hunks rather than unit total size, ranks digest/lockfile/config last, and caps near 280 chars", () => {
    const units: ReviewUnit[] = [
      {
        id: "u1",
        files: ["src/big-unit.ts", "src/tiny.ts"],
        diffBytes: 10_000,
        hunks: [
          { id: "h1", path: "src/tiny.ts", start: 1, end: 2, deletion: false },
          { id: "h2", path: "src/big-unit.ts", start: 1, end: 80, deletion: false },
        ],
      },
      {
        id: "u2",
        files: ["src/medium.ts"],
        diffBytes: 2_000,
        hunks: [{ id: "h3", path: "src/medium.ts", start: 1, end: 30, deletion: false }],
      },
      {
        id: "u3",
        files: ["package-lock.json"],
        diffBytes: 0,
        hunks: [{ id: "h4", path: "package-lock.json", start: 1, end: 5000, deletion: false }],
        digest: { id: "d1", kind: "json", text: "summary", processed: ["h4"], omitted: [] },
      },
      {
        id: "u4",
        files: ["src/extra.ts"],
        diffBytes: 500,
        hunks: [{ id: "h5", path: "src/extra.ts", start: 1, end: 10, deletion: false }],
      },
    ];

    const summary = synthesizeSummary({
      units,
      changedFiles: ["src/tiny.ts", "src/big-unit.ts", "src/medium.ts", "package-lock.json", "src/extra.ts"],
      findings: [
        {
          run: { order: 0 },
          passRole: "finder:u1:local",
          answer: {
            version: "find-2",
            change_id: "abc",
            unit: "u1",
            examined: ["h1", "h2"],
            analysis: [
              { hunks: ["h1"], changed: "Tiny helper tweaks one import.", could_break: "None.", outcome: "ruled_out", why: "Safe." },
              {
                hunks: ["h2"],
                changed:
                  "Core parser rewrites token streaming to keep memory bounded across multi-megabyte diffs without loading entire files at once.",
                could_break: "Offsets.",
                outcome: "ruled_out",
                why: "Safe.",
              },
            ],
            candidates: [],
          },
        },
        {
          run: { order: 10 },
          passRole: "finder:u2:local",
          answer: {
            version: "find-2",
            change_id: "abc",
            unit: "u2",
            examined: ["h3"],
            analysis: [
              {
                hunks: ["h3"],
                changed:
                  "Medium scheduler batches pending verification jobs and preserves deterministic candidate ordering across retries.",
                could_break: "Ordering.",
                outcome: "ruled_out",
                why: "Safe.",
              },
            ],
            candidates: [],
          },
        },
        {
          run: { order: 20 },
          passRole: "finder:u3:local",
          answer: {
            version: "find-2",
            change_id: "abc",
            unit: "u3",
            examined: ["d1"],
            analysis: [{ hunks: ["d1"], changed: "Lockfile bumped 5000 lines.", could_break: "Deps.", outcome: "ruled_out", why: "Safe." }],
            candidates: [],
          },
        },
        {
          run: { order: 30 },
          passRole: "finder:u4:local",
          answer: {
            version: "find-2",
            change_id: "abc",
            unit: "u4",
            examined: ["h5"],
            analysis: [{ hunks: ["h5"], changed: "Extra utility formats durations.", could_break: "None.", outcome: "ruled_out", why: "Safe." }],
            candidates: [],
          },
        },
      ],
    });

    // u1's h2 (80 lines) leads, u2's h3 (30 lines) second; adding u4's h5 (10 lines)
    // exceeds the 280-char cap so it stops and summarizes the 3 remaining files.
    expect(summary).toBe(
      "Reviewed units u1, u2, u3, u4. Core parser rewrites token streaming to keep memory bounded across multi-megabyte diffs without loading entire files at once. Medium scheduler batches pending verification jobs and preserves deterministic candidate ordering across retries. It also changes 3 other files.",
    );
    expect(summary).not.toContain("Lockfile bumped");
    expect(summary).not.toContain("Tiny helper");
  });
});
