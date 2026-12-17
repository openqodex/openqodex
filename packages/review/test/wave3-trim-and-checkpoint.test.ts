import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildVerifyBrief, completionRecord, readCoverage, stagedDiffCache } from "@openqodex/core";
import type { FindAnswer, ReviewUnit, VerifyAnswer, VerifyBatch } from "@openqodex/core";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { fragmentSnapshotText } from "../src/line-fragments.js";
import { modelSession } from "../src/model-loop.js";
import type { ModelRequest, ModelReviewer } from "../src/reviewer.js";
import {
  VERIFY_EXTRA_HUNK_BYTES,
  VERIFY_NEARBY_HUNK_LINES,
  runStagedReview,
  verifyBatchCheckpointKey,
} from "../src/stages.js";
import type { StagedArgs, StagedCheckpointData } from "../src/stages.js";
import { MAX_BRIEF_BYTES, obligations } from "../src/units.js";
import { candidate, cleanupFixtures, fixture, reply, verdict } from "./staged-fixture.js";

afterAll(cleanupFixtures);

type Answerer = (
  answer: FindAnswer | VerifyAnswer,
  request: ModelRequest,
  brief: { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string },
) => unknown | Promise<unknown>;

function makeSetup(answerer?: Answerer, files: string[] = ["a.txt"]) {
  const f = fixture(files);
  const requests: ModelRequest[] = [];
  const openedRoles: string[] = [];
  const says: string[] = [];
  const realBriefs = new Map<string, { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string }>();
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
      const brief = (realBriefs.get(briefText) ?? JSON.parse(briefText.split("\nPrevious answer:")[0]!)) as {
        unit?: ReviewUnit;
        batch?: VerifyBatch;
        pass?: string;
      };
      const answer: FindAnswer | VerifyAnswer = brief.unit
        ? {
            version: "find-2",
            change_id: f.change.id,
            unit: brief.unit.id,
            examined: brief.unit.hunks.map((h) => h.id),
            analysis: brief.unit.hunks.length
              ? [
                  {
                    hunks: brief.unit.hunks.map((h) => h.id),
                    changed: "The operation changed.",
                    could_break: "Inputs can be unsafe.",
                    outcome: "ruled_out" as const,
                    why: "No defect here.",
                  },
                ]
              : [],
            candidates: [candidate(brief.unit.files[0]!)],
          }
        : {
            version: "verify-1",
            change_id: f.change.id,
            verdicts: brief.batch!.candidates.map((c) => verdict(c)),
          };
      return reply(answerer ? await answerer(answer, request, brief) : answer);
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
    say: (line) => says.push(line),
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
        budget: { deadlineMs: 60_000, authorize: async () => true },
      });
      return {
        send: (text) => session.send(text),
        attempts: session.attempts,
        get sentRounds() {
          return session.sentRounds;
        },
        kill: () => session.kill(),
        close: async () => {
          await session.close();
        },
      };
    },
  };
  return { ...f, args, requests, openedRoles, says, realBriefs, advance: (ms: number) => { clock += ms; } };
}

describe("Wave 3.1b: verifier hunk trimming and mandatory deleted-evidence sizing", () => {
  it("exports VERIFY_NEARBY_HUNK_LINES = 120 and VERIFY_EXTRA_HUNK_BYTES = 12 KB", () => {
    expect(VERIFY_NEARBY_HUNK_LINES).toBe(120);
    expect(VERIFY_EXTRA_HUNK_BYTES).toBe(12 * 1024);
  });

  it("omits distant unrelated hunks (> 120 lines) while keeping nearby hunks (<= 120 lines) and far same-file evidence hunks (distance 0)", async () => {
    const totalLines = 500;
    const lines = Array.from({ length: totalLines }, (_, i) => `const line_${i + 1} = ${i + 1};`);
    lines[9] = "const unsafeTarget = runUnsafe(); // line 10";
    lines[79] = "const nearbyHelper = 80; // line 80";
    lines[299] = "const unrelatedFar = 300; // line 300";
    lines[449] = "const citedEvidence = 450; // line 450";

    const f = makeSetup((answer, _req, brief) => {
      if (answer.version === "find-2") {
        answer.candidates = [
          {
            ...candidate("big.ts", "Unsafe call uses cited helper"),
            line_number: 10,
            evidence: [
              { file_path: "big.ts", line_number: 10, quote: "const unsafeTarget = runUnsafe();" },
              { file_path: "big.ts", line_number: 450, quote: "const citedEvidence = 450;" },
            ],
          },
        ];
        answer.analysis = [
          {
            hunks: brief.unit!.hunks.map((h) => h.id),
            changed: "Updated target and helper.",
            could_break: "Unsafe call can fail.",
            outcome: "candidate",
          },
        ];
      }
      return answer;
    }, ["big.ts"]);

    writeFileSync(join(f.dir, "big.ts"), `${lines.join("\n")}\n`);
    f.change.coverage.set("big.ts", makeLineSet([10, 80, 300, 450]));
    f.change.diffs = [
      {
        path: "big.ts",
        text: [
          "@@ -10,1 +10,1 @@",
          "-const unsafeTarget = safe();",
          `+${lines[9]}`,
          "@@ -80,1 +80,1 @@",
          "-const nearbyHelper = 0;",
          `+${lines[79]}`,
          "@@ -300,1 +300,1 @@",
          "-const unrelatedFar = 0;",
          `+${lines[299]}`,
          "@@ -450,1 +450,1 @@",
          "-const citedEvidence = 0;",
          `+${lines[449]}`,
        ].join("\n"),
      },
    ];
    const shared = { change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [] };
    const seenBatches: VerifyBatch[] = [];
    f.args.verifyBrief = (batch) => {
      const b = buildVerifyBrief(shared, batch);
      f.realBriefs.set(b.text, { batch });
      if (batch.shown && batch.shown.length > 0) seenBatches.push(structuredClone(batch));
      return b;
    };

    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    const verifyBriefs = f.requests.filter((req) => req.purpose === "verify").map((req) => req.messages[1]!.text);
    expect(verifyBriefs).toHaveLength(1);
    const brief = verifyBriefs[0]!;
    expect(brief).toContain("const unsafeTarget = runUnsafe();");
    expect(brief).toContain("const nearbyHelper = 80;");
    expect(brief).toContain("const citedEvidence = 450;");
    expect(brief).not.toContain("const unrelatedFar = 300;");
    expect(brief).toContain("other changed ranges in this file, not shown: 300-300; read with your tools");
    const finalBatch = seenBatches.at(-1)!;
    expect(finalBatch.shown).toHaveLength(3);
  });

  it("treats distance === -1 deleted-evidence hunks as mandatory own parts and splits batches instead of silently dropping them", async () => {
    // Two candidates in one unit on normal-length multi-line hunks:
    // - Candidate 1 (at line 1) cites a ~95 KB pure-deletion hunk (distance === -1).
    // - Candidate 2 (at line 30) is on a ~95 KB pure-addition hunk (distance === 0).
    // - Fixed instructions take ~95 KB.
    // Together: 95 + 95 + 95 = 285 KB > MAX_BRIEF_BYTES (250 KB), while each
    // candidate alone is ~190 KB <= 250 KB. Because distance === -1 is mandatory
    // `own`, addBatch must split [k1, k2] into 2 verifier batches instead of
    // keeping 1 batch and silently omitting candidate 1's deleted evidence.
    const removedLines = Array.from({ length: 420 }, (_, i) => `const removed_guard_${i} = "${"r".repeat(190)}";`);
    const midLines = Array.from({ length: 28 }, (_, i) => `const keep_${i} = ${i};`);
    const addedLines = Array.from({ length: 420 }, (_, i) => `const added_handler_${i} = "${"a".repeat(190)}";`);
    const fileLines = ["const anchor = 1;", ...midLines, ...addedLines];
    const f = makeSetup((answer, _req, brief) => {
      if (answer.version === "find-2") {
        answer.candidates = [
          {
            ...candidate("del.ts", "Guard removed"),
            line_number: 1,
            evidence: [{ file_path: "del.ts", line_number: 2, quote: "removed_guard_0", removed: true as const }],
          },
          {
            ...candidate("del.ts", "Added handler issue"),
            line_number: 30,
            evidence: [{ file_path: "del.ts", line_number: 30, quote: "added_handler_0" }],
          },
        ];
        answer.analysis = [
          {
            hunks: brief.unit!.hunks.map((h) => h.id),
            changed: "Removed guard block and added handler block.",
            could_break: "Unchecked request.",
            outcome: "candidate",
          },
        ];
      }
      return answer;
    }, ["del.ts"]);

    writeFileSync(join(f.dir, "del.ts"), `${fileLines.join("\n")}\n`);
    f.change.coverage.set(
      "del.ts",
      makeLineSet([1, ...Array.from({ length: addedLines.length }, (_, i) => 30 + i)]),
    );
    f.change.deletionPoints.set("del.ts", [{ after: 1, lines: removedLines.length, anchors: [1, 2] }]);
    f.change.diffs = [
      {
        path: "del.ts",
        text: [
          `@@ -1,${removedLines.length + 1} +1,1 @@`,
          " const anchor = 1;",
          ...removedLines.map((l) => `-${l}`),
          `@@ -${removedLines.length + 30},0 +30,${addedLines.length} @@`,
          ...addedLines.map((l) => `+${l}`),
        ].join("\n"),
      },
    ];
    // Build real obligations and keep them in one unit so both candidates enter one addBatch([k1, k2]) call.
    const inv = obligations(f.change, fragmentSnapshotText(f.dir), stagedDiffCache(f.change, []));
    f.args.inventory = inv;
    f.args.units = [{ id: "u1", files: ["del.ts"], hunks: inv, diffBytes: 100 }];
    const shared = {
      change: f.change,
      scan: f.scan,
      config: f.config,
      lenses: [],
      secrets: [],
      instructions: "Repository policy rule.\n".repeat(4200),
    };
    f.args.verifyBrief = (batch) => {
      const b = buildVerifyBrief(shared, batch);
      f.realBriefs.set(b.text, { batch });
      return b;
    };

    const r = await runStagedReview(f.args);
    const verifyBriefs = f.requests.filter((req) => req.purpose === "verify").map((req) => req.messages[1]!.text);
    expect(verifyBriefs).toHaveLength(2);
    for (const brief of verifyBriefs) {
      expect(Buffer.byteLength(brief, "utf8")).toBeLessThanOrEqual(MAX_BRIEF_BYTES);
    }
    expect(verifyBriefs.some((b) => b.includes("removed_guard_0"))).toBe(true);
    expect(verifyBriefs.some((b) => b.includes("added_handler_0"))).toBe(true);
    expect(r.missing).toEqual([]);
  });
});

describe("Wave 3.2a: Issue #571 mid-review checkpoint and resume", () => {
  it("resumes completed finder unit with 0 finder sessions for that unit and completes with full coverage", async () => {
    const files = ["a.txt", "b.txt"];
    let savedCheckpoint: StagedCheckpointData | null = null;

    // Run 1: unit u1 succeeds, unit u2 fails (simulated timeout/error).
    const run1 = makeSetup((answer, _req, brief) => {
      if (answer.version === "find-2" && brief.unit?.files.includes("b.txt")) {
        throw new Error("simulated timeout on unit 2");
      }
      return answer;
    }, files);
    const units: ReviewUnit[] = [
      { id: "u1", files: ["a.txt"], hunks: [{ id: "h1", path: "a.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
      { id: "u2", files: ["b.txt"], hunks: [{ id: "h2", path: "b.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
    ];
    run1.args.inventory = [...units[0]!.hunks, ...units[1]!.hunks];
    run1.args.units = units;
    run1.args.sessionConcurrency = 1;
    run1.args.checkpoint = {
      initial: null,
      save: (data) => {
        savedCheckpoint = structuredClone(data);
      },
    };

    const res1 = await runStagedReview(run1.args);
    expect(res1.report.verdict).toBe("incomplete");
    expect(savedCheckpoint).not.toBeNull();
    expect(savedCheckpoint!.finders.map((f) => f.unitId)).toEqual(["u1"]);

    // Run 2: resume using savedCheckpoint (on the same snapshot/change shape).
    const run2 = makeSetup(undefined, files);
    run2.change.id = run1.change.id;
    run2.change.shortId = run1.change.shortId;
    run2.args.inventory = [...units[0]!.hunks, ...units[1]!.hunks];
    run2.args.units = units;
    run2.args.sessionConcurrency = 1;
    run2.args.checkpoint = {
      initial: savedCheckpoint,
      save: (data) => {
        savedCheckpoint = structuredClone(data);
      },
    };

    const res2 = await runStagedReview(run2.args);
    expect(res2.missing).toEqual([]);
    expect(res2.report.verdict).not.toBe("incomplete");
    // Unit u1 finder was resumed (0 sessions opened for finder:u1:all).
    expect(run2.openedRoles.filter((r) => r.startsWith("finder:u1:"))).toEqual([]);
    // Unit u2 finder ran live.
    expect(run2.openedRoles.filter((r) => r.startsWith("finder:u2:"))).toHaveLength(1);
    expect(run2.says).toContain("Resumed 1 completed finder pass from checkpoint");
    // Full coverage credits both h1 (resumed) and h2 (live).
    const cov = readCoverage({
      change: run2.change,
      trace: [],
      obligations: res2.obligations,
      briefCarried: res2.briefCarried,
      delivered: res2.delivered,
    });
    expect(cov.unread).toEqual([]);
    expect(cov.covered).toBe(2);
    expect(res2.report.findings).toHaveLength(2);
  });

  it("resumes completed verifier batch 1 while running failed verifier batch 2", async () => {
    const files = ["a.txt", "b.txt"];
    let savedCheckpoint: StagedCheckpointData | null = null;
    const units: ReviewUnit[] = [
      { id: "u1", files: ["a.txt"], hunks: [{ id: "h1", path: "a.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
      { id: "u2", files: ["b.txt"], hunks: [{ id: "h2", path: "b.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
    ];

    const run1 = makeSetup((answer, _req, brief) => {
      if (answer.version === "verify-1" && brief.batch?.file === "b.txt") {
        throw new Error("simulated verifier failure on batch 2");
      }
      return answer;
    }, files);
    run1.args.inventory = [...units[0]!.hunks, ...units[1]!.hunks];
    run1.args.units = units;
    run1.args.sessionConcurrency = 1;
    run1.args.checkpoint = {
      initial: null,
      save: (data) => {
        savedCheckpoint = structuredClone(data);
      },
    };

    const res1 = await runStagedReview(run1.args);
    expect(res1.report.verdict).toBe("incomplete");
    expect(savedCheckpoint!.finders).toHaveLength(2);
    expect(savedCheckpoint!.verifiers).toHaveLength(1);
    expect(savedCheckpoint!.verifiers[0]!.roleBase).toBe("verifier:u1:1");

    const run2 = makeSetup(undefined, files);
    run2.change.id = run1.change.id;
    run2.change.shortId = run1.change.shortId;
    run2.args.inventory = [...units[0]!.hunks, ...units[1]!.hunks];
    run2.args.units = units;
    run2.args.sessionConcurrency = 1;
    run2.args.checkpoint = { initial: savedCheckpoint };

    const res2 = await runStagedReview(run2.args);
    expect(res2.missing).toEqual([]);
    expect(res2.report.verdict).not.toBe("incomplete");
    // Both finders and verifier:u1:1 were resumed; only verifier:u2:1 opened live.
    expect(run2.openedRoles).toEqual(["verifier:u2:1"]);
    expect(run2.says).toContain("Resumed 2 completed finder passes from checkpoint");
    expect(run2.says).toContain("Resumed 1 completed verifier batch from checkpoint");
  });

  it("fails closed and re-runs fresh when checkpoint answer is tampered or hunk ids changed", async () => {
    const f = makeSetup(undefined, ["a.txt"]);
    const units: ReviewUnit[] = [
      { id: "u1", files: ["a.txt"], hunks: [{ id: "h1", path: "a.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
    ];
    f.args.inventory = units[0]!.hunks;
    f.args.units = units;
    f.args.checkpoint = {
      initial: {
        version: 1,
        finders: [
          {
            unitId: "u1",
            passRole: "finder:u1:all",
            hunkIds: ["h1"],
            answer: {
              version: "find-2",
              change_id: f.change.id,
              unit: "u1",
              examined: ["h1"],
              analysis: [{ hunks: ["h1"], changed: "Changed.", could_break: "Breaks.", outcome: "candidate" }],
              candidates: [
                {
                  ...candidate("a.txt", "Forged quote"),
                  evidence: [{ file_path: "a.txt", line_number: 1, quote: "THIS QUOTE DOES NOT EXIST" }],
                },
              ],
            },
            briefCarried: units[0]!.hunks,
            digestCarried: [],
            delivered: [],
          },
        ],
        verifiers: [],
      },
    };

    const res = await runStagedReview(f.args);
    expect(res.missing).toEqual([]);
    // Tampered finder entry was discarded and re-run live.
    expect(f.openedRoles.filter((r) => r.startsWith("finder:u1:"))).toHaveLength(1);
    expect(f.says.some((s) => s.includes("Resumed"))).toBe(false);

    // Also verify changed hunkIds invalidates a otherwise-valid saved entry.
    const f2 = makeSetup(undefined, ["a.txt"]);
    f2.args.inventory = units[0]!.hunks;
    f2.args.units = units;
    f2.args.checkpoint = {
      initial: {
        version: 1,
        finders: [
          {
            unitId: "u1",
            passRole: "finder:u1:all",
            hunkIds: ["h999"],
            answer: {
              version: "find-2",
              change_id: f2.change.id,
              unit: "u1",
              examined: ["h1"],
              analysis: [{ hunks: ["h1"], changed: "Changed.", could_break: "Breaks.", outcome: "ruled_out", why: "Ok." }],
              candidates: [],
            },
            briefCarried: units[0]!.hunks,
            digestCarried: [],
            delivered: [],
          },
        ],
        verifiers: [],
      },
    };
    const res2 = await runStagedReview(f2.args);
    expect(res2.missing).toEqual([]);
    expect(f2.openedRoles.filter((r) => r.startsWith("finder:u1:"))).toHaveLength(1);
  });

  it("stops calling checkpoint.save when a boundary breach occurs", async () => {
    const f = makeSetup(undefined, ["a.txt", "b.txt"]);
    const units: ReviewUnit[] = [
      { id: "u1", files: ["a.txt"], hunks: [{ id: "h1", path: "a.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
      { id: "u2", files: ["b.txt"], hunks: [{ id: "h2", path: "b.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
    ];
    f.args.inventory = [...units[0]!.hunks, ...units[1]!.hunks];
    f.args.units = units;
    f.args.sessionConcurrency = 1;
    let saveCalls = 0;
    f.args.checkpoint = {
      initial: null,
      save: () => {
        saveCalls++;
      },
    };
    f.args.openSession = () => ({
      send: async () => ({
        finalText: "",
        calls: [],
        usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null },
        sessionId: "breach",
        failure: "the reviewer left its boundary",
        boundary: true,
      }),
      close: () => {},
    });

    const res = await runStagedReview(f.args);
    expect(res.causes.some((c) => c.cause === "boundary_breach")).toBe(true);
    expect(saveCalls).toBe(0);
    expect(
      completionRecord({
        change: f.change,
        reviewer: {
          driver: "model",
          version: "fixture",
          pid: null,
          started_at: "now",
          ended_at: "now",
          duration_ms: 0,
          rounds: 0,
          usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null },
          sessions: res.sessions,
        },
        snapshot: { tree: null, before: "same", after: "same" },
        candidates: { total: res.required, disposed: res.disposed },
        coverage: readCoverage({ change: f.change, trace: [], obligations: res.obligations, briefCarried: res.briefCarried, delivered: res.delivered }),
        trace: [],
        submissionErrors: [],
        wholeRepo: false,
        missing: res.missing,
        boundary: true,
      }).status,
    ).toBe("incomplete");
  });

  it("computes deterministic verifyBatchCheckpointKey that changes when candidate content changes", () => {
    const c1 = { id: "k1", kind: "finder" as const, candidate: candidate("a.txt", "Bug A"), foundBy: ["finder:u1:all"] };
    const c2 = { id: "k1", kind: "finder" as const, candidate: candidate("a.txt", "Bug B"), foundBy: ["finder:u1:all"] };
    const batchA: VerifyBatch = { file: "a.txt", hunks: [], candidates: [c1] };
    const batchB: VerifyBatch = { file: "a.txt", hunks: [], candidates: [c2] };
    expect(verifyBatchCheckpointKey(batchA, "verifier:u1:1")).toBe(verifyBatchCheckpointKey(batchA, "verifier:u1:1"));
    expect(verifyBatchCheckpointKey(batchA, "verifier:u1:1")).not.toBe(verifyBatchCheckpointKey(batchB, "verifier:u1:1"));
    expect(verifyBatchCheckpointKey(batchA, "verifier:u1:1")).not.toBe(verifyBatchCheckpointKey(batchA, "verifier:u1:2"));
  });

  it("refuses to save a finder pass when hunks remain undelivered or when the unit has byte fragments", async () => {
    // Case A: finder brief carries nothing and deliverRanges cannot deliver h1 (snapshot lacks a.txt),
    // so h1 remains undelivered when the finder finishes. It must NOT be saved to the checkpoint.
    const f1 = makeSetup(undefined, ["a.txt"]);
    rmSync(join(f1.dir, "a.txt"), { force: true });
    const units1: ReviewUnit[] = [
      { id: "u1", files: ["a.txt"], hunks: [{ id: "h1", path: "a.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
    ];
    f1.args.inventory = units1[0]!.hunks;
    f1.args.units = units1;
    f1.args.findBrief = (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(), carried: [] });
    f1.change.diffs = [];
    f1.args.model = false;
    f1.args.traced = false;
    f1.args.openSession = () => ({
      send: async () => ({
        finalText: JSON.stringify({
          version: "find-2",
          change_id: f1.change.id,
          unit: "u1",
          examined: ["h1"],
          analysis: [{ hunks: ["h1"], changed: "Changed.", could_break: "None.", outcome: "ruled_out", why: "Ok." }],
          candidates: [],
        }),
        calls: [],
        usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null },
        sessionId: "s1",
        failure: null,
      }),
      close: () => {},
    });
    const saved1: StagedCheckpointData[] = [];
    f1.args.checkpoint = {
      initial: null,
      save: (data) => {
        saved1.push(structuredClone(data));
      },
    };
    const res1 = await runStagedReview(f1.args);
    const cov1 = readCoverage({
      change: f1.change,
      trace: [],
      obligations: res1.obligations,
      briefCarried: res1.briefCarried,
      delivered: res1.delivered,
    });
    expect(cov1.unread.length).toBeGreaterThan(0);
    expect(saved1.every((d) => d.finders.length === 0)).toBe(true);

    // Case B: unit containing a byte-fragment hunk must neither be saved nor resumed.
    const f2 = makeSetup(undefined, ["a.txt"]);
    const fragHunk = {
      id: "h1",
      path: "a.txt",
      start: 1,
      end: 1,
      deletion: false as const,
      fragment: { from: 1, to: 10 },
      lineBytes: 50,
    };
    const units2: ReviewUnit[] = [{ id: "u1", files: ["a.txt"], hunks: [fragHunk], diffBytes: 20 }];
    f2.args.inventory = [fragHunk];
    f2.args.units = units2;
    const saved2: StagedCheckpointData[] = [];
    f2.args.checkpoint = {
      initial: null,
      save: (data) => {
        saved2.push(structuredClone(data));
      },
    };
    await runStagedReview(f2.args);
    expect(saved2.every((d) => d.finders.length === 0)).toBe(true);
  });

  it("refuses to resume a checkpoint saved by a different reviewer driver/model/effort (mixed-model refusal)", async () => {
    const files = ["a.txt", "b.txt"];
    let savedCheckpoint: StagedCheckpointData | null = null;
    const units: ReviewUnit[] = [
      { id: "u1", files: ["a.txt"], hunks: [{ id: "h1", path: "a.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
      { id: "u2", files: ["b.txt"], hunks: [{ id: "h2", path: "b.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
    ];

    const run1 = makeSetup((answer, _req, brief) => {
      if (answer.version === "find-2" && brief.unit?.files.includes("b.txt")) {
        throw new Error("simulated timeout on unit 2");
      }
      return answer;
    }, files);
    run1.args.inventory = [...units[0]!.hunks, ...units[1]!.hunks];
    run1.args.units = units;
    run1.args.sessionConcurrency = 1;
    run1.args.checkpoint = {
      reviewer: { driver: "claude", model: "opus", effort: "medium" },
      load: () => null,
      save: (data) => {
        savedCheckpoint = structuredClone(data);
      },
    };
    await runStagedReview(run1.args);
    expect(savedCheckpoint).not.toBeNull();
    expect(savedCheckpoint!.reviewer).toEqual({ driver: "claude", model: "opus", effort: "medium" });
    expect(savedCheckpoint!.changeId).toBe(run1.change.id);

    // Run 2 serves with codex: even if load returns claude's checkpoint, runStagedReview fails closed and re-runs u1 live.
    const run2 = makeSetup(undefined, files);
    run2.change.id = run1.change.id;
    run2.change.shortId = run1.change.shortId;
    run2.args.inventory = [...units[0]!.hunks, ...units[1]!.hunks];
    run2.args.units = units;
    run2.args.sessionConcurrency = 1;
    run2.args.checkpoint = {
      reviewer: { driver: "codex", model: "gpt-5", effort: "medium" },
      load: () => savedCheckpoint,
    };
    const res2 = await runStagedReview(run2.args);
    expect(res2.missing).toEqual([]);
    expect(run2.openedRoles.filter((r) => r.startsWith("finder:u1:"))).toHaveLength(1);
    expect(run2.says.some((s) => s.includes("Resumed"))).toBe(false);
  });

  it("refuses to resume a checkpoint saved for a different changeId even when unit and hunk IDs match", async () => {
    const files = ["a.txt"];
    let savedCheckpoint: StagedCheckpointData | null = null;
    const units: ReviewUnit[] = [
      { id: "u1", files: ["a.txt"], hunks: [{ id: "h1", path: "a.txt", start: 1, end: 1, deletion: false }], diffBytes: 20 },
    ];
    const run1 = makeSetup(undefined, files);
    run1.args.inventory = units[0]!.hunks;
    run1.args.units = units;
    run1.args.checkpoint = {
      initial: null,
      save: (data) => {
        savedCheckpoint = structuredClone(data);
      },
    };
    await runStagedReview(run1.args);
    expect(savedCheckpoint!.changeId).toBe(run1.change.id);

    const run2 = makeSetup(undefined, files);
    run2.change.id = "f".repeat(64);
    run2.change.shortId = "ffffffffffff";
    run2.args.inventory = units[0]!.hunks;
    run2.args.units = units;
    run2.args.checkpoint = {
      initial: savedCheckpoint,
    };
    const res2 = await runStagedReview(run2.args);
    expect(res2.missing).toEqual([]);
    expect(run2.openedRoles.filter((r) => r.startsWith("finder:u1:"))).toHaveLength(1);
    expect(run2.says.some((s) => s.includes("Resumed"))).toBe(false);
  });

  it("redacts raw secrets from checkpoint data before calling checkpoint.save", async () => {
    const rawSecret = "sk-live-secret-token-987654321";
    const f = makeSetup((answer, _req, brief) => {
      if (answer.version === "find-2" && brief.unit) {
        return {
          ...answer,
          candidates: [
            {
              ...candidate("a.txt", `Secret leak ${rawSecret}`),
              claim: `Leaks ${rawSecret} in log.`,
              evidence: [{ file_path: "a.txt", line_number: 1, quote: `const k = "${rawSecret}";` }],
            },
          ],
        };
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), `const k = "${rawSecret}";\n`);
    const units: ReviewUnit[] = [
      { id: "u1", files: ["a.txt"], hunks: [{ id: "h1", path: "a.txt", start: 1, end: 1, deletion: false }], diffBytes: 40 },
    ];
    f.args.inventory = units[0]!.hunks;
    f.args.units = units;
    f.args.secrets = [rawSecret];
    const savedSnapshots: string[] = [];
    f.args.checkpoint = {
      initial: null,
      save: (data) => {
        savedSnapshots.push(JSON.stringify(data));
      },
    };
    await runStagedReview(f.args);
    expect(savedSnapshots.length).toBeGreaterThan(0);
    for (const json of savedSnapshots) {
      expect(json).not.toContain(rawSecret);
      expect(json).toContain("[redacted]");
    }
  });
});
