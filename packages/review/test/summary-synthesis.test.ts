// Issue #573: deterministic multi-unit summary synthesis tests.
// Failure cases guarded:
// 1. Summary leads with a 1-line import sort or `.md` changeset instead of the
//    largest code changes (40-line auth change, then 25-line second code file).
// 2. A unit is weighed by its bytes instead of its changed lines, or a
//    prose/lockfile/config/digest unit ranks ahead of a code unit.
// 3. A docs-only change fails to lead with its largest prose unit.
// 4. Shuffling unit completion order changes the summary text.
// 5. The second pass's sentence replaces the first pass's, or a one-unit
//    review's exact summary string changes.
// 6. Unmentioned files omit or mis-pluralize "It also changes N other files."
//    or exceed the ~280-character multi-sentence cap.
// 7. A changed file with no hunk (a binary) adds "It also changes 1 other file."
//    to a one-unit review.
// 8. A file cut into two units is described twice.
// A review whose finders write no summary is in open-finder.test.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, buildFindBrief, buildVerifyBrief, configHash, getChange } from "@openqodex/core";
import type { Change, FindAnswer, ReviewUnit, RunManifest, ScanResult, VerifyAnswer, VerifyBatch } from "@openqodex/core";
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
  summaryFor: (unit: ReviewUnit) => string;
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
          version: "find-3",
          change_id: change.shortId,
          unit: unit.id,
          examined: ids,
          summary: opts.summaryFor(unit),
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
  it("leads with the 40-line auth change, then the 25-line second code file, never leading with import sort or .md across 4 units", async () => {
    // Long enough for each of the two to be a unit of its own.
    const pad = "x".repeat(1250);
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

    const run = await runSummaryReview({ dir, change, summaryFor: (unit) => sentences[unit.files[0]!]! });

    expect(run.plannedUnits.map((u) => u.files)).toEqual([[".changeset/release.md"], ["src/auth.ts"], ["src/billing.ts"], ["src/imports.ts"]]);
    expect(run.result.report.summary).toBe(
      "Reviewed units u1, u2, u3, u4. Auth middleware enforces signed session tokens on admin routes. Billing worker retries failed webhook deliveries with exponential backoff. Import statements were sorted alphabetically. It also changes 1 other file.",
    );
  });

  it("leads with the largest prose unit on a docs-only change", async () => {
    const pad = "word ".repeat(220);
    const { dir, change } = await makeGitChange(
      {
        "docs/a-small.md": "# Small\n",
        "docs/b-guide.md": "# Guide\n",
      },
      {
        "docs/a-small.md": "# Small\n\nLine 1.\nLine 2.\n",
        "docs/b-guide.md": "# Guide\n\n" + Array.from({ length: 30 }, (_, i) => `Section line ${i + 1}: ${pad}.`).join("\n") + "\n",
      },
    );

    const run = await runSummaryReview({
      dir,
      change,
      summaryFor: (unit) =>
        unit.files[0] === "docs/a-small.md"
          ? "Short intro paragraph updated."
          : "Deployment guide documents the new staging environment and verification checks.",
    });

    expect(run.plannedUnits.map((u) => u.files)).toEqual([["docs/a-small.md"], ["docs/b-guide.md"]]);
    expect(run.result.report.summary).toBe(
      "Reviewed units u1, u2. Deployment guide documents the new staging environment and verification checks. Short intro paragraph updated.",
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

    for (let trial = 0; trial < 10; trial++) {
      const shuffle = makeSeededShuffle(1000 + trial * 37);
      const order = shuffle(["u1:all", "u2:all", "u3:all", "u4:all"]);
      const delayByKey = new Map(order.map((key, idx) => [key, (idx + 1) * 4]));
      const run = await runSummaryReview({
        dir,
        change,
        delayMs: (unit, pass) => delayByKey.get(`${unit.id}:${pass}`) ?? 0,
        summaryFor: (unit) => sentences[unit.files[0]!]!,
      });
      expect(run.plannedUnits.map((u) => u.files)).toEqual([["a-config.json"], ["b-auth.ts"], ["c-billing.ts"], ["d-queue.ts"]]);
      expect(run.result.report.summary, order.join(", ")).toBe(
        "Reviewed units u1, u2, u3, u4. Auth guard validates JWT audience claims. Billing ledger reconciles partial refunds. Queue consumer bounds retry backoff. It also changes 1 other file.",
      );
    }
  });

  const finding = (unit: string, summary?: string, passRole = `finder:${unit}:all`, order = 0) => ({
    run: { order },
    passRole,
    answer: { version: "find-3" as const, change_id: "abc", unit, examined: [], ...(summary === undefined ? {} : { summary }), candidates: [] },
  });

  it("preserves the exact summary string of a one-unit review, whose second pass speaks only when the first wrote nothing", async () => {
    const { dir, change } = await makeGitChange(
      { "src/app.ts": "export const x = 1;\n" },
      { "src/app.ts": "export const x = 2;\n" },
    );

    const run = await runSummaryReview({ dir, change, summaryFor: () => "The operation changed. Second sentence ignored." });

    expect(run.plannedUnits).toHaveLength(1);
    expect(run.result.report.summary).toBe("Reviewed units u1. The operation changed.");

    // The second pass is listed first: its place in the list decides nothing.
    const twoPasses = (first?: string) =>
      synthesizeSummary({
        units: run.plannedUnits,
        changedFiles: ["src/app.ts"],
        findings: [finding("u1", "The second pass rewords it.", "finder:u1:deep", 0), finding("u1", first, "finder:u1:all", 1)],
      });
    expect(twoPasses("The operation changed.")).toBe("Reviewed units u1. The operation changed.");
    expect(twoPasses()).toBe("Reviewed units u1. The second pass rewords it.");
  });

  it("does not count a binary file with no hunk as another changed file in a one-unit review", async () => {
    const { dir, change } = await makeGitChange(
      { "src/app.ts": "export const x = 1;\n", "assets/logo.bin": "\u0000\u0001base" },
      { "src/app.ts": "export const x = 2;\n", "assets/logo.bin": "\u0000\u0001head" },
    );
    expect(change.files.map((f) => f.path)).toContain("assets/logo.bin");

    const run = await runSummaryReview({ dir, change, summaryFor: () => "The operation changed." });

    expect(run.plannedUnits).toHaveLength(1);
    expect(run.result.report.summary).toBe("Reviewed units u1. The operation changed.");
  });

  const unitOf = (id: string, path: string, lines: number, diffBytes: number): ReviewUnit => ({
    id,
    files: [path],
    diffBytes,
    hunks: [{ id: `h${id.slice(1)}`, path, start: 1, end: lines, deletion: false }],
  });

  it("weighs a unit by its changed lines rather than its bytes, ranks digest/lockfile/config last, and caps near 280 chars", () => {
    const summary = synthesizeSummary({
      units: [
        unitOf("u1", "src/tiny.ts", 2, 20_000),
        unitOf("u2", "src/medium.ts", 30, 2_000),
        { ...unitOf("u3", "package-lock.json", 5000, 0), digest: { id: "d1", kind: "json", text: "summary", processed: ["h3"], omitted: [] } },
        unitOf("u4", "src/big.ts", 80, 1_000),
        unitOf("u5", "src/extra.ts", 10, 500),
      ],
      changedFiles: ["src/tiny.ts", "src/medium.ts", "package-lock.json", "src/big.ts", "src/extra.ts"],
      findings: [
        finding("u1", "Tiny helper tweaks one import."),
        finding("u2", "Medium scheduler batches pending verification jobs and preserves deterministic candidate ordering across retries."),
        finding("u3", "Lockfile bumped 5000 lines."),
        finding("u4", "Core parser rewrites token streaming to keep memory bounded across multi-megabyte diffs without loading entire files at once."),
        finding("u5", "Extra utility formats durations."),
      ],
    });

    // u4 (80 lines) leads, u2 (30 lines) second. Adding u5 (10 lines) exceeds
    // the 280-char cap, so it stops and counts the 3 remaining files.
    expect(summary).toBe(
      "Reviewed units u1, u2, u3, u4, u5. Core parser rewrites token streaming to keep memory bounded across multi-megabyte diffs without loading entire files at once. Medium scheduler batches pending verification jobs and preserves deterministic candidate ordering across retries. It also changes 3 other files.",
    );
  });

  it("describes a file cut into two units once", () => {
    const summary = synthesizeSummary({
      units: [unitOf("u1", "src/big.ts", 80, 90_000), unitOf("u2", "src/big.ts", 40, 45_000), unitOf("u3", "src/small.ts", 5, 500)],
      changedFiles: ["src/big.ts", "src/small.ts"],
      findings: [finding("u1", "The parser reads in chunks."), finding("u2", "The parser's tail reads in chunks."), finding("u3", "The limit is a constant.")],
    });
    expect(summary).toBe("Reviewed units u1, u2, u3. The parser reads in chunks. The limit is a constant.");
  });
});
