import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { FindAnswer, ReviewUnit, VerifyAnswer, VerifyBatch } from "@openqodex/core";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { TIMED_OUT } from "../src/agents/driver.js";
import { modelSession } from "../src/model-loop.js";
import type { ModelRequest, ModelReviewer } from "../src/reviewer.js";
import {
  RECONCILE_ROLE,
  buildReconcileBrief,
  parseReconcileAnswer,
  runStagedReview,
  shouldRunReconciliation,
  validateReconcileMerges,
  verifyBatchCheckpointKey,
} from "../src/stages.js";
import type { ReconcileItem, StagedArgs, StagedCheckpointData } from "../src/stages.js";
import { cleanupFixtures, candidate, fixture, reply, scanner, sixOn, verdict } from "./staged-fixture.js";
import { perFile } from "./units-of.js";

afterAll(cleanupFixtures);

type SetupOpts = {
  files?: string[];
  onFind?: (answer: FindAnswer, unit: ReviewUnit, request: ModelRequest) => FindAnswer;
  onVerify?: (answer: VerifyAnswer, batch: VerifyBatch, request: ModelRequest, round: number) => VerifyAnswer;
  onReconcile?: (brief: string, request: ModelRequest) => unknown | Promise<unknown>;
};

function setup(opts: SetupOpts = {}) {
  const f = fixture(opts.files ?? ["a.ts", "b.ts"]);
  const requests: ModelRequest[] = [];
  const openedRoles: string[] = [];
  const verifyRounds = new Map<string, number>();
  const shared: import("../src/usage.js").CallRecord[] = [];
  const budgetState = { pending: Promise.resolve(), refused: false };
  let clock = Date.now();
  const model: ModelReviewer = {
    kind: "model",
    model: "fixture",
    maxOutputTokens: 4096,
    async complete(request) {
      requests.push(structuredClone(request));
      const briefText = request.messages.find((m) => m.role === "user")!.text;
      if (briefText.startsWith("# OpenQodex post-verification reconciliation")) {
        if (opts.onReconcile) {
          const out = await opts.onReconcile(briefText, request);
          if (typeof out === "string") {
            return { message: { text: out, toolCalls: [] }, usage: { model: "fixture", inputTokens: 10, outputTokens: 5, costUsd: 0.01 } };
          }
          return reply(out);
        }
        return reply({ version: "reconcile-1", change_id: f.change.shortId, merges: [] });
      }
      const parsed = JSON.parse(briefText.split("\nPrevious answer:")[0]!) as { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string };
      if (parsed.unit) {
        const base: FindAnswer = {
          version: "find-3",
          change_id: f.change.id,
          unit: parsed.unit.id,
          examined: parsed.unit.hunks.map((h) => h.id),
          summary: "The operation changed.",
          candidates: [candidate(parsed.unit.files[0]!)],
        };
        return reply(opts.onFind ? opts.onFind(base, parsed.unit, request) : base);
      }
      const batch = parsed.batch!;
      const roleKey = request.callId.replace(/-\d+$/, "");
      const round = (verifyRounds.get(roleKey) ?? 0) + 1;
      verifyRounds.set(roleKey, round);
      const base: VerifyAnswer = {
        version: "verify-1",
        change_id: f.change.id,
        verdicts: batch.candidates.map((c) => verdict(c)),
      };
      return reply(opts.onVerify ? opts.onVerify(base, batch, request, round) : base);
    },
  };
  const args: StagedArgs = {
    snapshotDir: f.dir,
    change: f.change,
    scan: f.scan,
    config: f.config,
    manifest: f.manifest,
    secrets: [],
    deadline: clock + 60_000,
    now: () => clock,
    traced: true,
    model: true,
    say: () => {},
    findBrief: (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(unit.files), carried: unit.hunks }),
    verifyBrief: (batch) => ({ text: JSON.stringify({ batch }) }),
    openSession: (role) => {
      openedRoles.push(role);
      const session = modelSession({
        reviewer: model,
        role,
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
  return { ...f, args, requests, openedRoles, advance: (ms: number) => { clock += ms; } };
}

describe("Lever 1: 2/1/1 active correction round (at most 1 round, never voids)", () => {
  it("triggers 1 active correction round on a 3-sentence problem and accepts the tightened answer", async () => {
    const f = setup({
      files: ["a.ts"],
      onVerify: (answer, _batch, _req, round) => {
        if (round === 1) {
          answer.verdicts[0]!.problem = "First sentence. Second sentence. Third sentence.";
        } else {
          answer.verdicts[0]!.problem = "First sentence. Second sentence.";
        }
        return answer;
      },
    });
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings).toHaveLength(1);
    expect(r.report.findings[0]!.problem).toBe("First sentence. Second sentence.");
    const verifyRounds = r.rounds.filter((rd) => rd.by === "verifier:1");
    expect(verifyRounds).toHaveLength(1);
    expect(verifyRounds[0]!.errors[0]).toContain("has 3 sentences; the limit is 2");
  });

  it("triggers at most 1 correction round and accepts cleanly even if the verifier stays verbose on round 2", async () => {
    const f = setup({
      files: ["a.ts"],
      onVerify: (answer) => {
        answer.verdicts[0]!.problem = "First sentence. Second sentence. Third sentence.";
        answer.verdicts[0]!.consequence = "Impact one. Impact two.";
        return answer;
      },
    });
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.verdict).toBe("passed");
    expect(r.report.findings).toHaveLength(1);
    expect(r.report.findings[0]!.problem).toBe("First sentence. Second sentence. Third sentence.");
    const verifySession = r.sessions.find((s) => s.role === "verifier:1");
    expect(verifySession?.rounds).toBe(2);
    expect(verifySession?.failure).toBeNull();
    expect(r.rounds.filter((rd) => rd.by === "verifier:1")).toHaveLength(1);
  });

  it("does not trigger a correction round for word-count-only notes on title or problem", async () => {
    const longSingleSentence = Array(24).fill("word").join(" ") + ".";
    const f = setup({
      files: ["a.ts"],
      onVerify: (answer) => {
        answer.verdicts[0]!.title = Array(22).fill("word").join(" ");
        answer.verdicts[0]!.problem = longSingleSentence;
        return answer;
      },
    });
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings).toHaveLength(1);
    expect(r.rounds.filter((rd) => rd.by === "verifier:1")).toHaveLength(0);
  });

  it("resumes a checkpointed verifier cleanly even if its saved problem has 3 sentences", async () => {
    let saved: StagedCheckpointData | null = null;
    const f1 = setup({
      files: ["a.ts"],
      onVerify: (answer) => {
        answer.verdicts[0]!.problem = "One. Two. Three.";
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
    expect(r1.report.findings).toHaveLength(1);
    expect(saved).not.toBeNull();

    const f2 = setup({ files: ["a.ts"] });
    f2.args.checkpoint = {
      reviewer: { driver: "model", model: "fixture" },
      initial: saved,
    };
    // Ensure checkpoint key matches by reusing the exact same fixture directory and change.
    f2.args.snapshotDir = f1.dir;
    f2.args.change = f1.change;
    const r2 = await runStagedReview(f2.args);
    expect(r2.missing).toEqual([]);
    expect(r2.report.findings).toHaveLength(1);
    expect(f2.openedRoles).toEqual([]);
    expect(verifyBatchCheckpointKey).toBeTypeOf("function");
  });
});

describe("Lever 2: unresolved -> possible includes redacted open-question reason", () => {
  it("includes the verifier's specific open question in report.possible notes and redacts secrets", async () => {
    const secret = "sk-live-secret-token-9876543210";
    const f = setup({
      files: ["a.ts"],
      onVerify: (answer) => {
        answer.verdicts[0]!.verdict = "unresolved";
        answer.verdicts[0]!.reason = `Cannot tell whether caller passes ${secret} through sanitize().`;
        return answer;
      },
    });
    const { createHash } = await import("node:crypto");
    f.scan.secretFingerprints.push({
      prefix: secret.slice(0, 4),
      length: secret.length,
      sha256: createHash("sha256").update(secret).digest("hex"),
    });
    const r = await runStagedReview(f.args);
    expect(r.report.possible).toHaveLength(1);
    expect(r.report.possible[0]!.notes).toEqual([
      "verifier could not disprove or confirm: Cannot tell whether caller passes [redacted] through sanitize().",
    ]);
    expect(JSON.stringify(r.report)).not.toContain(secret);
  });
});

describe("Lever 3: post-verification causal reconciliation helpers", () => {
  const item = (over: Partial<ReconcileItem> & { id: string }): ReconcileItem => ({
    kind: "finder",
    batchId: "verifier:u1:1",
    file_path: "src/a.ts",
    line_number: 10,
    line_end: 10,
    severity: "major",
    category: "bug",
    confidence: 0.9,
    tier: "finding",
    title: "Broken guard",
    problem: "Guard is missing.",
    fix: "Add guard.",
    ...over,
  });

  it("gates reconciliation on >= 2 batches and (>= 4 confirmed items OR cross-batch doc+code) with at least 1 finder", () => {
    // 1 batch with 5 items -> skip
    expect(
      shouldRunReconciliation([
        item({ id: "k1" }),
        item({ id: "k2" }),
        item({ id: "k3" }),
        item({ id: "k4" }),
        item({ id: "k5" }),
      ]),
    ).toBe(false);

    // 2 batches with 3 code items -> skip
    expect(
      shouldRunReconciliation([
        item({ id: "k1", batchId: "verifier:u1:1", file_path: "src/a.ts" }),
        item({ id: "k2", batchId: "verifier:u1:1", file_path: "src/a.ts" }),
        item({ id: "k1001", batchId: "verifier:u2:1", file_path: "src/b.ts" }),
      ]),
    ).toBe(false);

    // 2 batches with 4 items (all scanner) -> skip
    expect(
      shouldRunReconciliation([
        item({ id: "c1", kind: "scanner", batchId: "verifier:u1:1" }),
        item({ id: "c2", kind: "scanner", batchId: "verifier:u1:1" }),
        item({ id: "c3", kind: "scanner", batchId: "verifier:u2:1" }),
        item({ id: "c4", kind: "scanner", batchId: "verifier:u2:1" }),
      ]),
    ).toBe(false);

    // 2 batches with 4 items including finder -> run
    expect(
      shouldRunReconciliation([
        item({ id: "k1", batchId: "verifier:u1:1", file_path: "src/a.ts" }),
        item({ id: "k2", batchId: "verifier:u1:1", file_path: "src/a.ts" }),
        item({ id: "k1001", batchId: "verifier:u2:1", file_path: "src/b.ts" }),
        item({ id: "k1002", batchId: "verifier:u2:1", file_path: "src/b.ts" }),
      ]),
    ).toBe(true);

    // 2 batches with 1 doc + 1 code across different batches -> run
    expect(
      shouldRunReconciliation([
        item({ id: "k1", batchId: "verifier:u1:1", file_path: "src/cli.ts" }),
        item({ id: "k1001", batchId: "verifier:u2:1", file_path: "README.md" }),
      ]),
    ).toBe(true);

    // 2 batches with 1 doc + 1 build file across different batches -> run
    expect(
      shouldRunReconciliation([
        item({ id: "k1", batchId: "verifier:u1:1", file_path: "package.json" }),
        item({ id: "k1001", batchId: "verifier:u2:1", file_path: "docs/install.txt" }),
      ]),
    ).toBe(true);

    // 1 doc + 1 code in the SAME batch, and nothing in a 2nd batch -> skip
    expect(
      shouldRunReconciliation([
        item({ id: "k1", batchId: "verifier:u1:1", file_path: "src/cli.ts" }),
        item({ id: "k2", batchId: "verifier:u1:1", file_path: "README.md" }),
      ]),
    ).toBe(false);
  });

  it("enforces all merge safety invariants in validateReconcileMerges", () => {
    const items: ReconcileItem[] = [
      item({ id: "c1", kind: "scanner", batchId: "verifier:u1:1", file_path: "src/a.ts", category: "security" }),
      item({ id: "k1", kind: "finder", batchId: "verifier:u2:1", file_path: "src/b.ts", category: "security" }),
      item({ id: "k2", kind: "finder", batchId: "verifier:u3:1", file_path: "src/c.ts", category: "bug", tier: "observation" }),
      item({ id: "k3", kind: "finder", batchId: "verifier:u4:1", file_path: "src/d.ts", category: "bug", tier: "finding" }),
      item({ id: "k4", kind: "finder", batchId: "verifier:u5:1", file_path: "src/e.ts", category: "bug", tier: "finding" }),
      item({ id: "k5", kind: "finder", batchId: "verifier:u6:1", file_path: "src/f.ts", category: "bug", tier: "finding", confidence: 0.55 }),
    ];

    // Scanner cannot be dropped into finder
    expect(validateReconcileMerges([{ keep: "k1", drop: "c1", reason: "same" }], items)).toEqual([]);
    // Finder CAN be dropped into scanner
    expect(validateReconcileMerges([{ keep: "c1", drop: "k1", reason: "same root cause" }], items)).toEqual([
      { keep: "c1", drop: "k1", reason: "same root cause" },
    ]);
    // Security or finding-tier cannot be merged into observation
    expect(validateReconcileMerges([{ keep: "k2", drop: "k1", reason: "same" }], items)).toEqual([]);
    expect(validateReconcileMerges([{ keep: "k2", drop: "k3", reason: "same" }], items)).toEqual([]);
    // Counted finding cannot be merged into below-floor finding
    expect(validateReconcileMerges([{ keep: "k5", drop: "k3", reason: "same" }], items, { confidenceFloor: 0.7 })).toEqual([]);
    // Cycles are rejected cleanly
    expect(
      validateReconcileMerges(
        [
          { keep: "k3", drop: "k4", reason: "dup" },
          { keep: "k4", drop: "k3", reason: "reverse cycle" },
        ],
        items,
      ),
    ).toEqual([{ keep: "k3", drop: "k4", reason: "dup" }]);
    // Chains are flattened to the root survivor
    expect(
      validateReconcileMerges(
        [
          { keep: "k3", drop: "k4", reason: "first" },
          { keep: "c1", drop: "k3", reason: "second" },
        ],
        items,
      ),
    ).toEqual([
      { keep: "c1", drop: "k4", reason: "first" },
      { keep: "c1", drop: "k3", reason: "second" },
    ]);
    // Self-merge, unknown IDs, empty reason are ignored
    expect(
      validateReconcileMerges(
        [
          { keep: "k3", drop: "k3", reason: "self" },
          { keep: "k3", drop: "missing", reason: "ghost" },
          { keep: "k3", drop: "k4", reason: "   " },
        ],
        items,
      ),
    ).toEqual([]);
  });

  it("parses valid reconcile JSON (raw and fenced) and rejects bad JSON or wrong change_id", () => {
    const change = { id: "a".repeat(64), shortId: "a".repeat(12) };
    const valid = { version: "reconcile-1", change_id: change.shortId, merges: [{ keep: "k1", drop: "k1001", reason: "same" }] };
    expect(parseReconcileAnswer(JSON.stringify(valid), change)).toEqual(valid);
    expect(parseReconcileAnswer("```json\n" + JSON.stringify(valid) + "\n```", change)).toEqual(valid);
    expect(parseReconcileAnswer("not json", change)).toBeNull();
    expect(parseReconcileAnswer(JSON.stringify({ ...valid, change_id: "wrong" }), change)).toBeNull();
    expect(parseReconcileAnswer(JSON.stringify({ ...valid, version: "verify-1" }), change)).toBeNull();
  });

  it("redacts secrets in the reconcile brief", () => {
    const secret = "ghp_reconcileSecretValue123456";
    const brief = buildReconcileBrief("abcd1234", [item({ id: "k1", problem: `Leaks ${secret}.` })], [secret]);
    expect(brief).not.toContain(secret);
    expect(brief).toContain("[redacted]");
  });
});

describe("Lever 3: end-to-end post-verification causal reconciliation in runStagedReview", () => {
  // The first file fills a verifier batch, so what the other files raise is
  // read in the second one.
  const fullFirst = (answer: FindAnswer, unit: ReviewUnit) => (unit.id === "u1" ? { ...answer, candidates: sixOn(unit.files[0]!) } : answer);
  // Only the first of the six is confirmed.
  const oneOfSix = (answer: VerifyAnswer) => ({ ...answer, verdicts: answer.verdicts.map((v) => (/^Defect [2-6]$/.test(v.title) ? { ...v, verdict: "refuted" as const } : v)) });

  it("merges cross-batch finder duplicates, preserves dropped location in survivor evidence, and records duplicate outcome in verdicts", async () => {
    const f = setup({
      files: ["a.ts", "b.ts", "c.ts", "d.ts"],
      onFind: fullFirst,
      onVerify: oneOfSix,
      onReconcile: () => ({
        version: "reconcile-1",
        change_id: f.change.shortId,
        merges: [
          { keep: "k1", drop: "k1001", reason: "Same missing input validation fixed in one helper." },
          // Distinct defects k2001 and k3001 are left separate!
        ],
      }),
    });
    const r = await runStagedReview(perFile(f.args));
    expect(r.missing).toEqual([]);
    expect(f.openedRoles).toContain(RECONCILE_ROLE);
    expect(r.report.findings.map((item) => item.file_path)).toEqual(["a.ts", "c.ts", "d.ts"]);
    expect(r.submission.findings.map((item) => item.file_path)).toEqual(["a.ts", "c.ts", "d.ts"]);
    const survivor = r.report.findings.find((item) => item.file_path === "a.ts")!;
    expect(survivor.evidence).toContainEqual({ file_path: "b.ts", line_number: 1 });
    const droppedVerdict = r.verdicts.find((v) => v.id === "k1001")!;
    expect(droppedVerdict.outcome).toBe("duplicate");
    expect(droppedVerdict.duplicate_of).toBe("k1");
    expect(droppedVerdict.folded_into).toBe("k1");
    expect(droppedVerdict.reason).toBe("merged with k1: Same missing input validation fixed in one helper.");
  });

  it("merges a cross-batch finder duplicate into a scanner survivor without breaking scanner accounting", async () => {
    const f = setup({
      files: ["a.ts", "b.ts", "c.ts", "d.ts"],
      onFind: (answer, unit) => {
        // With the suspect on a.ts these fill the first batch.
        if (unit.files[0] === "a.ts") answer.candidates = sixOn("a.ts").slice(1);
        return answer;
      },
      onVerify: oneOfSix,
      onReconcile: () => ({
        version: "reconcile-1",
        change_id: f.change.shortId,
        merges: [
          // Valid: finder k1001 merged into scanner c1.
          { keep: "c1", drop: "k1001", reason: "Finder restates the same scanner defect." },
          // Invalid: attempt to drop scanner c1 into finder k2001 must be ignored.
          { keep: "k2001", drop: "c1", reason: "Should be rejected." },
        ],
      }),
    });
    f.scan.candidates.push(scanner("a.ts", "c1"));
    const r = await runStagedReview(perFile(f.args));
    expect(r.missing).toEqual([]);
    expect(r.required).toBe(1);
    expect(r.disposed).toBe(1);
    expect(r.report.findings.map((item) => item.file_path)).toEqual(["a.ts", "c.ts", "d.ts"]);
    const scannerFinding = r.report.findings.find((item) => item.candidate === "c1")!;
    expect(scannerFinding.evidence).toContainEqual({ file_path: "b.ts", line_number: 1 });
    expect(r.verdicts.find((v) => v.id === "k1001")?.outcome).toBe("duplicate");
    expect(r.verdicts.find((v) => v.id === "c1")?.outcome).toBe("finding");
  });

  it("triggers reconciliation for cross-batch doc-to-code findings even with only 2 total findings", async () => {
    const f = setup({
      files: ["app.ts", "README.md"],
      onFind: fullFirst,
      onVerify: oneOfSix,
      onReconcile: () => ({
        version: "reconcile-1",
        change_id: f.change.shortId,
        merges: [{ keep: "k1", drop: "k1001", reason: "Doc finding restates the code defect in app.ts." }],
      }),
    });
    const r = await runStagedReview(perFile(f.args));
    expect(r.missing).toEqual([]);
    expect(f.openedRoles).toContain(RECONCILE_ROLE);
    expect(r.report.findings.map((item) => item.file_path)).toEqual(["app.ts"]);
    expect(r.report.findings[0]!.evidence).toContainEqual({ file_path: "README.md", line_number: 1 });
    expect(r.verdicts.find((v) => v.id === "k1001")?.outcome).toBe("duplicate");
  });

  it("skips reconciliation when fewer than 2 batches or fewer than 4 code-only items", async () => {
    const twoItems = setup({ files: ["a.ts", "b.ts"], onFind: fullFirst, onVerify: oneOfSix });
    const oneBatch = setup({ files: ["a.ts", "b.ts", "c.ts", "d.ts"] });
    for (const [f, verifiers, found] of [[twoItems, 2, 2], [oneBatch, 1, 4]] as const) {
      const r = await runStagedReview(perFile(f.args));
      expect(r.missing).toEqual([]);
      expect(f.openedRoles.filter((role) => role.startsWith("verifier:"))).toHaveLength(verifiers);
      expect(f.openedRoles).not.toContain(RECONCILE_ROLE);
      expect(r.report.findings).toHaveLength(found);
    }
  });

  it("fails open on invalid JSON from the reconciler without marking the review incomplete", async () => {
    const f = setup({
      files: ["a.ts", "b.ts", "c.ts", "d.ts"],
      onFind: fullFirst,
      onVerify: oneOfSix,
      onReconcile: () => "this is not valid json at all",
    });
    const r = await runStagedReview(perFile(f.args));
    expect(r.missing).toEqual([]);
    expect(r.report.verdict).toBe("passed");
    expect(r.report.findings).toHaveLength(4);
    expect(f.openedRoles).toContain(RECONCILE_ROLE);
  });

  it("fails open when the reconciler throws or times out without setting timedOut or incomplete", async () => {
    const f = setup({ files: ["a.ts", "b.ts", "c.ts", "d.ts"], onFind: fullFirst, onVerify: oneOfSix });
    const baseOpen = f.args.openSession;
    let reconcilers = 0;
    f.args.openSession = (role) => {
      if (role === RECONCILE_ROLE) {
        reconcilers++;
        return {
          send: async () => ({
            finalText: "",
            calls: [],
            usage: { turns: 1, input_tokens: 0, output_tokens: 0, cost_usd: null },
            sessionId: null,
            failure: TIMED_OUT,
          }),
          close: () => {},
          kill: () => {},
        };
      }
      return baseOpen(role);
    };
    const r = await runStagedReview(perFile(f.args));
    expect(reconcilers).toBe(1);
    expect(r.missing).toEqual([]);
    expect(r.causes).toEqual([]);
    expect(r.report.verdict).toBe("passed");
    expect(r.report.findings).toHaveLength(4);
  });

  it("preserves same-file different-line merged locations in notes without violating cross-file evidence contract", async () => {
    const f = setup({
      files: ["a.ts", "b.ts", "c.ts", "d.ts"],
      onFind: (answer, unit) => {
        if (unit.files[0] === "a.ts") {
          answer.candidates = [
            { ...candidate("a.ts", "Bug 1"), line_number: 1, evidence: [{ file_path: "a.ts", line_number: 1, quote: "unsafe operation" }] },
            { ...candidate("a.ts", "Bug 2"), line_number: 10, evidence: [{ file_path: "a.ts", line_number: 10, quote: "unsafe operation" }] },
            ...sixOn("a.ts").slice(2),
          ];
        }
        return answer;
      },
      onVerify: (answer, batch) => {
        for (const v of answer.verdicts) {
          const c = batch.candidates.find((item) => item.id === v.id)!;
          if (c.kind === "finder") v.line_number = c.candidate.line_number;
        }
        return oneOfSix(answer);
      },
      onReconcile: () => ({
        version: "reconcile-1",
        change_id: f.change.shortId,
        merges: [{ keep: "k1", drop: "k2", reason: "Same guard missing in same file." }],
      }),
    });
    writeFileSync(join(f.dir, "a.ts"), "unsafe operation\n".repeat(12));
    f.change.coverage.set("a.ts", makeLineSet([1, 10]));
    f.change.diffs![0] = {
      path: "a.ts",
      text: "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+unsafe operation\n@@ -10 +10 @@\n-old\n+unsafe operation\n",
    };
    const r = await runStagedReview(perFile(f.args));
    expect(r.missing).toEqual([]);
    const survivor = r.report.findings.find((item) => item.file_path === "a.ts" && item.line_number === 1)!;
    expect(survivor.evidence).toBeUndefined();
    expect(survivor.notes).toContain("Also at line 10");
  });

  it("preserves the valid round-1 verifier answer when the optional length-tightening round fails or regresses", async () => {
    const f = setup({
      files: ["a.ts"],
      onVerify: (answer, _batch, _req, round) => {
        if (round === 1) {
          answer.verdicts[0]!.problem = "First sentence. Second sentence. Third sentence triggers tightening.";
          return answer;
        }
        // Round 2 regresses with unparseable JSON; round 1's valid answer must stand.
        return "not json at all";
      },
    });
    const r = await runStagedReview(f.args);
    expect(f.openedRoles.filter((role) => role.startsWith("verifier:"))).toEqual(["verifier:1"]);
    expect(r.missing).toEqual([]);
    expect(r.causes).toEqual([]);
    expect(r.report.findings).toHaveLength(1);
    expect(r.report.findings[0]!.problem).toBe("First sentence. Second sentence. Third sentence triggers tightening.");
  });

  it("preserves the valid round-1 verifier answer when the optional length-tightening round times out", async () => {
    const f = setup({
      files: ["a.ts"],
      onVerify: (answer) => {
        answer.verdicts[0]!.problem = "Sentence one. Sentence two. Sentence three.";
        return answer;
      },
    });
    const baseOpen = f.args.openSession;
    f.args.openSession = (role) => {
      const sess = baseOpen(role);
      if (!role.startsWith("verifier:")) return sess;
      let sends = 0;
      return {
        ...sess,
        send: async (msg) => {
          sends++;
          if (sends === 2) {
            return {
              finalText: "",
              calls: [],
              usage: { turns: 1, input_tokens: 0, output_tokens: 0, cost_usd: null },
              sessionId: null,
              failure: TIMED_OUT,
            };
          }
          return sess.send(msg);
        },
      };
    };
    const r = await runStagedReview(f.args);
    expect(f.openedRoles.filter((role) => role.startsWith("verifier:"))).toEqual(["verifier:1"]);
    expect(r.missing).toEqual([]);
    expect(r.causes).toEqual([]);
    expect(r.report.findings).toHaveLength(1);
    expect(r.report.findings[0]!.problem).toBe("Sentence one. Sentence two. Sentence three.");
  });
});
