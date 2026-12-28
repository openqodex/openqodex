// The run ledger of a staged review: what happened to every candidate, read
// from real reviews. The sessions are scripted reviewer sessions (the
// stand-in the repo's rules allow); the staged review, its checks and the
// snapshot folder are real.
//
// Failures guarded, written before the code:
//  1. A candidate is missing, or its id is not the one verdicts.json has: a
//     survivor, one folded into it before the verifiers, a scanner's in or
//     outside a unit, or one the evidence check dropped.
//  2. A candidate names the wrong unit, pass or session: one of the deep
//     pass, one of a second session, or a fold that kept the deep pass's.
//  3. The mark is not made from the line the candidate names.
//  4. A merge is missing or put down to the wrong step: the fold before the
//     verifiers, a verifier, the reconciler (also within one batch) or the
//     report's last deduplication.
//  5. A corrected verdict is missing, one that changes only what caused the
//     defect included, a verdict that did not change repeats, or a merge of
//     the reconciler's reads as the verifier's word.
//  6. A candidate's place is not where the report put it, or the rule is not
//     why (one row per place, and every review here compared as a whole).
//  7. A review that ran out of time, broke off or gave up on a verifier
//     leaves a candidate without an end.
//  8. An answer thrown out because its session breached as it closed still
//     counts in the ledger.
//  9. Sessions that finish in another order, or a review resumed from its
//     checkpoint, write another ledger.
// 10. A secret reaches the ledger as text, or as part of what a mark hashes.
// 11. A path a finder made up is read outside the snapshot.
// 12. The ledger changes the review: a dropped candidate gains a field in
//     reviewer.json, or a reader can edit the record.
// 13. The files a plan with little time read less closely are named in neither
//     the plan nor the report, or a plan with time enough names some.
import { writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { candidateMark, fingerprintSecrets, summarizeLedger, validateLedger } from "@openqodex/core";
import type { Candidate, FindAnswer, FindCandidate, LedgerEvent, ReviewUnit, VerifyAnswer, VerifyBatch, VerifyVerdict } from "@openqodex/core";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { TIMED_OUT } from "../src/agents/driver.js";
import type { Turn } from "../src/agents/driver.js";
import { RECONCILE_ROLE, runStagedReview } from "../src/stages.js";
import type { ReconcileGroup, StagedArgs, StagedCheckpointData } from "../src/stages.js";
import { MAX_BRIEF_BYTES } from "../src/units.js";
import { perFile } from "./units-of.js";
import { candidate, cleanupFixtures, disagreements, fixture, scanner, verdict } from "./staged-fixture.js";

afterAll(() => {
  cleanupFixtures();
  removeTempDirs();
});

const LINES = Array.from({ length: 60 }, (_, i) => i + 1);
const usage = { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null };
const says = (answer: unknown): Turn => ({ finalText: JSON.stringify(answer), calls: [], usage, sessionId: null, failure: null });
const fails = (failure: string, boundary = false): Turn => ({ finalText: "", calls: [], usage, sessionId: null, failure, ...(boundary ? { boundary: true as const } : {}) });

// A candidate on one line, with that line as its proof.
const raise = (file: string, line: number, title: string, over: Partial<FindCandidate> = {}): FindCandidate => ({
  ...candidate(file, title), line_number: line, claim: `${title}, says the finder.`, evidence: [{ file_path: file, line_number: line, quote: `operation ${line}` }], ...over,
});
const markOf = (file: string, line: number, category = "bug", rule?: string) => candidateMark({ file_path: file, line_number: line, category, anchor_line: `operation ${line}`, rule });

type Script = {
  files?: string[];
  scanners?: Candidate[];
  // What a finder session raises: one candidate on line 3 unless given.
  find?: (role: string, unit: ReviewUnit) => FindCandidate[];
  // Edits a verifier's answer, which confirms every candidate as raised.
  verify?: (answer: VerifyAnswer, role: string) => void;
  groups?: ReconcileGroup[];
  // The turn a session gives instead of an answer, by role.
  instead?: (role: string) => Turn | undefined;
  // The breach a session reports once it is closed, by role.
  late?: (role: string) => string | null;
  // How long a session takes to answer, by role.
  delay?: (role: string) => number;
  tune?: (args: StagedArgs) => void;
  // Leaves the units to the review's own plan, instead of one a file.
  planned?: boolean;
};

// Runs a review. Whatever the script, its ledger keeps the contract's rules
// and ends the candidates verdicts.json lists, in the same order and where the
// report has them.
async function review(script: Script = {}) {
  const f = fixture(script.files ?? ["a.ts"]);
  for (const file of f.change.changedPaths) {
    writeFileSync(join(f.dir, file), LINES.map((n) => `operation ${n}\n`).join(""));
    f.change.coverage.set(file, makeLineSet(LINES));
  }
  // Every line of every file was another one before.
  const all = (sign: string, was: string) => LINES.map((n) => `${sign}${was}operation ${n}\n`).join("");
  f.change.diffs = f.change.diffs!.map((d) => ({ path: d.path, text: d.text!.replace(/@@[^]*$/, `@@ -1,${LINES.length} +1,${LINES.length} @@\n${all("-", "old ")}${all("+", "")}`) }));
  f.scan.candidates.push(...(script.scanners ?? []));
  const opened: string[] = [];
  const args: StagedArgs = {
    snapshotDir: f.dir, change: f.change, scan: f.scan, config: f.config, manifest: f.manifest, secrets: [], deadline: Date.now() + 300_000, now: Date.now, traced: false, say: () => {},
    findBrief: (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(unit.files), carried: unit.hunks }),
    verifyBrief: (batch) => ({ text: JSON.stringify({ batch }) }),
    openSession: (role) => {
      opened.push(role);
      let brief: { unit?: ReviewUnit; batch?: VerifyBatch } | null = null;
      return {
        async send(text) {
          await new Promise((resolve) => setTimeout(resolve, script.delay?.(role) ?? 0));
          const other = script.instead?.(role);
          if (other !== undefined) return other;
          if (role === RECONCILE_ROLE) return says({ version: "reconcile-2", change_id: f.change.shortId, groups: script.groups ?? [] });
          brief ??= JSON.parse(text.split("\nPrevious answer:")[0]!) as NonNullable<typeof brief>;
          if (brief.unit) {
            const hunks = brief.unit.hunks.map((h) => h.id);
            const answer: FindAnswer = { version: "find-3", change_id: f.change.id, unit: brief.unit.id, examined: hunks, summary: "The operation changed.", candidates: script.find ? script.find(role, brief.unit) : [raise(brief.unit.files[0]!, 3, "Missing check")] };
            return says(answer);
          }
          const answer: VerifyAnswer = { version: "verify-2", change_id: f.change.id, verdicts: brief.batch!.candidates.map((c) => ({ ...verdict(c), line_number: c.kind === "finder" ? c.candidate.line_number : c.candidate.lineStart })) };
          script.verify?.(answer, role);
          return says(answer);
        },
        close() {},
        breach: () => script.late?.(role) ?? null,
      };
    },
  };
  script.tune?.(args);
  const r = await runStagedReview(script.planned ? args : perFile(args));
  const { events } = r.ledger;
  expect(validateLedger(events)).toEqual({ ok: true, errors: [] });
  expect(events.filter((e) => e.at === "placed").map((e) => e.id)).toEqual(r.verdicts.map((v) => v.id));
  expect(disagreements(r)).toEqual([]);
  // Each step of one candidate, without its number.
  const steps = (id: string) => events.filter((e) => e.at !== "plan" && e.id === id).map(({ seq: _seq, v: _v, ...step }) => step);
  const place = (id: string) => steps(id).at(-1);
  const at = <At extends LedgerEvent["at"]>(kind: At) => events.filter((e): e is Extract<LedgerEvent, { at: At }> => e.at === kind);
  return { r, dir: f.dir, opened, events, steps, place, at };
}
const only = (answer: VerifyAnswer, id: string): VerifyVerdict => answer.verdicts.find((v) => v.id === id)!;
// The verifier's word that one edit repairs both, wherever they are.
const fold = (v: VerifyVerdict, into: string): void => { Object.assign(v, { duplicate_of: into, same_fix: "Check the input once in the shared guard." }); };
// A note that the owners' instructions may ask for: only then does the verifier's
// word that something breaks go with a note.
const note = (v: VerifyVerdict, confidence = 0.9): void => { Object.assign(v, { tier: "observation", severity: "minor", confidence }); };
const asked = (args: StagedArgs): void => { args.instructions = "Say which call has no test."; };
// The verifier's word that the old code had it, with the line it was then.
const older = (v: VerifyVerdict): void => { Object.assign(v, { cause: "already_there", cause_evidence: { file_path: v.file_path, line_number: v.line_number, side: "base", quote: `old operation ${v.line_number}` } }); };

describe("every candidate, from its raise to its place", () => {
  it("writes the whole story of a small review in order", async () => {
    const { events } = await review({
      scanners: [scanner("a.ts", "c1")],
      find: () => [
        raise("a.ts", 3, "Missing check"),
        raise("a.ts", 3, "missing check!", { confidence: 0.7 }),
        raise("a.ts", 9, "Check left out", { line_end: 10, severity: "minor" }),
        raise("a.ts", 5, "Invented", { evidence: [{ file_path: "a.ts", line_number: 5, quote: "nowhere in the file" }] }),
      ],
      verify: (answer) => {
        only(answer, "c1").verdict = "refuted";
        only(answer, "c1").reason = "The linter misread the line.";
        fold(only(answer, "k2"), "k1");
      },
    });
    const raised = { v: 1, at: "raised", kind: "finder", unit: "u1", pass: "all", session: "finder:u1:all", file_path: "a.ts", category: "bug", severity: "major", confidence: 0.8 };
    const verdictOf = { v: 1, at: "verdict", session: "verifier:1", severity: "major", confidence: 0.9, tier: "finding", duplicate_of: null, reason: "The changed operation accepts unsafe input." };
    expect(events).toEqual([
      { v: 1, seq: 1, at: "plan", units: [{ id: "u1", files: ["a.ts"], hunks: 1, diffBytes: expect.any(Number) }], mode: "standard" },
      { v: 1, seq: 2, at: "raised", id: "c1", mark: markOf("a.ts", 1, "maintainability", scanner("a.ts", "c1").token), kind: "scanner", unit: "u1", pass: null, session: null, file_path: "a.ts", line_number: 1, line_end: 1, category: "maintainability", title: "Unsafe operation", severity: "major" },
      { ...raised, seq: 3, id: "k1", mark: markOf("a.ts", 3), line_number: 3, title: "Missing check" },
      { ...raised, seq: 4, id: "k1:folded1", mark: markOf("a.ts", 3), line_number: 3, title: "missing check!", confidence: 0.7 },
      { v: 1, seq: 5, at: "merged", id: "k1:folded1", into: "k1", by: "prefold" },
      { ...raised, seq: 6, id: "k2", mark: markOf("a.ts", 9), line_number: 9, line_end: 10, title: "Check left out", severity: "minor" },
      { ...raised, seq: 7, id: "drop:u1:1", mark: markOf("a.ts", 5), line_number: 5, title: "Invented" },
      { v: 1, seq: 8, at: "rejected", id: "drop:u1:1", stage: "finder_evidence", reason: "evidence not found" },
      { ...verdictOf, seq: 9, id: "c1", verdict: "refuted", reason: "The linter misread the line." },
      { ...verdictOf, seq: 10, id: "k1", verdict: "confirmed", effect: "wrong_result" },
      { ...verdictOf, seq: 11, id: "k2", verdict: "confirmed", effect: "wrong_result", duplicate_of: "k1" },
      { v: 1, seq: 12, at: "merged", id: "k2", into: "k1", by: "verify" },
      { v: 1, seq: 13, at: "placed", id: "k1", group: "finding", rule: "confirmed" },
      { v: 1, seq: 14, at: "placed", id: "k1:folded1", group: "hidden", rule: "duplicate", folded_into: "k1" },
      { v: 1, seq: 15, at: "placed", id: "k2", group: "hidden", rule: "duplicate", folded_into: "k1" },
      { v: 1, seq: 16, at: "placed", id: "c1", group: "hidden", rule: "refuted" },
    ]);
  });

  it("names the files the plan had to read less closely, in the plan and in the report", async () => {
    const files = "abcdefgh".split("").map((name) => `${name}.ts`);
    // One session at a time holds one unit of eight files, four hold two.
    const planned = (sessions: number) => review({ files, planned: true, find: () => [], tune: (args) => { args.sessionConcurrency = sessions; } });
    const crowded = await planned(1);
    expect(crowded.at("plan")[0]).toMatchObject({ units: [{ files }], coarse: files });
    expect(crowded.r.report.notes).toEqual(["To end in time, the review read 8 files less closely, in bigger groups than usual: a.ts, b.ts, c.ts, d.ts, e.ts (+3 more)."]);
    const roomy = await planned(4);
    expect(roomy.at("plan")[0]!.units.map((u) => u.files.length)).toEqual([4, 4]);
    expect(roomy.at("plan")[0]).not.toHaveProperty("coarse");
    expect(roomy.r.report.notes ?? []).toEqual([]);
  });

  it("names the unit of a scanner candidate, or none when no unit holds its line", async () => {
    const { at, place } = await review({
      files: ["a.ts", "b.ts"],
      scanners: [scanner("b.ts", "c1"), scanner("lock.txt", "c2")],
      find: () => [],
      tune: (args) => {
        // The units are those of the two source files: the lockfile has none.
        perFile(args);
        writeFileSync(join(args.snapshotDir, "lock.txt"), "operation 1\n");
        args.change.files.push({ path: "lock.txt", status: "modified", oldPath: null, binary: false });
        args.change.changedPaths.push("lock.txt");
        args.change.coverage.set("lock.txt", makeLineSet([1]));
      },
    });
    expect(at("plan").map((e) => e.units.map((u) => u.id))).toEqual([["u1", "u2"]]);
    expect(at("raised").map((e) => [e.id, e.unit])).toEqual([["c1", "u2"], ["c2", null]]);
    expect(at("verdict").map((e) => [e.id, e.session])).toEqual([["c1", "verifier:1"], ["c2", "verifier:1"]]);
    expect(place("c2")).toEqual({ at: "placed", id: "c2", group: "finding", rule: "confirmed" });
  });

  it("names the pass and the session that raised a candidate, the deep pass's and a second session's included", async () => {
    const bad = (line: number) => raise("a.ts", line, "Invented", { evidence: [{ file_path: "a.ts", line_number: line, quote: "nowhere in the file" }] });
    const { at, steps } = await review({
      instead: (role) => (role === "finder:u1:all" ? fails("the reviewer exited with code 1") : undefined),
      find: (role) => role.endsWith(":deep")
        // The deep pass is surer of the first problem, so its candidate stays.
        ? [raise("a.ts", 3, "Missing check", { confidence: 0.95 }), raise("a.ts", 20, "Lost update"), bad(30)]
        : [raise("a.ts", 3, "Missing check"), bad(40)],
      tune: (args) => { args.config.deep = true; },
    });
    expect(at("plan")[0]!.mode).toBe("deep");
    expect(at("raised").map((e) => [e.id, e.line_number, e.confidence, e.pass, e.session])).toEqual([
      ["k1", 3, 0.95, "deep", "finder:u1:deep"],
      ["k1:folded1", 3, 0.8, "all", "finder:u1:all:retry1"],
      ["k2", 20, 0.8, "deep", "finder:u1:deep"],
      ["drop:u1:1", 40, 0.8, "all", "finder:u1:all:retry1"],
      ["drop:u1:2", 30, 0.8, "deep", "finder:u1:deep"],
    ]);
    expect(steps("drop:u1:2").at(-1)).toEqual({ at: "rejected", id: "drop:u1:2", stage: "finder_evidence", reason: "evidence not found" });
  });
});

// Two problems in each of two files. The first file has four more, which fill
// its verifier batch, so the second file's are read by another verifier.
const TWO_BATCHES = {
  files: ["a.ts", "b.ts"],
  find: (_: string, unit: ReviewUnit) => [raise(unit.files[0]!, 3, "Missing check"), raise(unit.files[0]!, 20, "Lost update"), ...(unit.id === "u1" ? [30, 35, 40, 45].map((line) => raise(unit.files[0]!, line, `Problem ${line}`)) : [])],
};

describe("merges, each by the step that made it", () => {
  it("puts the reconciler's merges down to it, across batches and within one", async () => {
    const { at, place } = await review({
      ...TWO_BATCHES,
      groups: [{ lead: "k1", also: ["k1001"], cause: "Neither file checks its input.", fix: "Check the input." }, { lead: "k3", also: ["k2"], cause: "Neither write takes the lock.", fix: "Take the lock." }],
    });
    expect(at("merged").map(({ id, into, by, reason }) => [id, into, by, reason])).toEqual([
      ["k1001", "k1", "reconcile", "Neither file checks its input."],
      ["k2", "k3", "reconcile", "Neither write takes the lock."],
    ]);
    expect(at("verdict").map((e) => [e.session, e.duplicate_of])).toEqual([...Array(6).fill(["verifier:1", null]), ...Array(2).fill(["verifier:2", null])]);
    expect(place("k1001")).toEqual({ at: "placed", id: "k1001", group: "hidden", rule: "duplicate", folded_into: "k1" });
  });

  it("puts the report's own deduplication down to it, and does not repeat a merge that already leads there", async () => {
    const { at, place } = await review({
      find: () => [
        raise("a.ts", 3, "Unsafe input", { lens: "correctness" }),
        raise("a.ts", 12, "unsafe input.", { lens: "correctness" }),
        raise("a.ts", 30, "Linked", { lens: "correctness" }),
      ],
      verify: (answer) => {
        // The first two are one problem to the report: same line, same lens,
        // same title. The second is the more severe, so it is the one shown.
        only(answer, "k1").severity = "minor";
        only(answer, "k2").line_number = 3;
        fold(only(answer, "k3"), "k1");
      },
      tune: (args) => { args.manifest.lenses.push({ name: "correctness", confidenceFloor: 0.7 }); },
    });
    expect(at("merged").map(({ id, into, by }) => [id, into, by])).toEqual([["k3", "k1", "verify"], ["k1", "k2", "assemble"]]);
    expect(place("k1")).toEqual({ at: "placed", id: "k1", group: "hidden", rule: "duplicate", folded_into: "k2" });
    expect(place("k2")).toEqual({ at: "placed", id: "k2", group: "finding", rule: "confirmed" });
    expect(place("k3")).toEqual({ at: "placed", id: "k3", group: "hidden", rule: "duplicate", folded_into: "k2" });
  });
});

describe("a correction after the verifiers", () => {
  // The scanner's refutation names a file that is not there, which only the
  // report's own check sees: it asks the batch's verifier again.
  const wrongFile = (answer: VerifyAnswer, role: string) => {
    const c1 = answer.verdicts.find((v) => v.id === "c1");
    if (c1 && !role.includes(":assembly")) { c1.verdict = "refuted"; c1.file_path = "missing.ts"; }
  };

  it("adds the corrected verdict, takes back the merge it withdrew and repeats nothing else", async () => {
    const { r, at, place } = await review({
      scanners: [scanner("a.ts", "c1")],
      find: () => [raise("a.ts", 3, "Missing check"), raise("a.ts", 20, "Lost update")],
      verify: (answer, role) => {
        wrongFile(answer, role);
        if (!role.includes(":assembly")) fold(only(answer, "k2"), "k1");
      },
    });
    expect(at("verdict").map((e) => [e.id, e.verdict, e.duplicate_of, e.session])).toEqual([
      ["c1", "refuted", null, "verifier:1"],
      ["k1", "confirmed", null, "verifier:1"],
      ["k2", "confirmed", "k1", "verifier:1"],
      ["c1", "confirmed", null, "verifier:1:assembly1"],
      ["k2", "confirmed", null, "verifier:1:assembly1"],
    ]);
    expect(place("k2")).toEqual({ at: "placed", id: "k2", group: "finding", rule: "confirmed" });
    expect(summarizeLedger(r.ledger.events)).toMatchObject({ merged: { verify: 0 }, verdicts: { confirmed: 3, refuted: 0 } });
  });

  it("adds a verdict whose cause alone was corrected, and names a cause only when the verifier did", async () => {
    const { r, at, place } = await review({
      scanners: [scanner("a.ts", "c1")],
      verify: (answer, role) => {
        wrongFile(answer, role);
        if (role.includes(":assembly")) older(only(answer, "k1"));
      },
    });
    expect(at("verdict").map((e) => [e.id, e.verdict, e.cause, e.session])).toEqual([
      ["c1", "refuted", undefined, "verifier:1"],
      ["k1", "confirmed", undefined, "verifier:1"],
      ["c1", "confirmed", undefined, "verifier:1:assembly1"],
      ["k1", "confirmed", "already_there", "verifier:1:assembly1"],
    ]);
    expect(at("verdict").map((e) => "cause" in e)).toEqual([false, false, false, true]);
    expect(place("k1")).toEqual({ at: "placed", id: "k1", group: "hidden", rule: "already_there" });
    expect(r.report.pre_existing!.map((f) => f.title)).toEqual(["Missing check"]);
  });

  it("never takes the reconciler's merge for the verifier's word when verdicts are read again", async () => {
    const { at, place } = await review({
      ...TWO_BATCHES,
      // In the second file, so the first file's batch is never asked again.
      scanners: [scanner("b.ts", "c1")],
      verify: wrongFile,
      groups: [{ lead: "k1", also: ["k2", "k1002"], cause: "None of them takes the lock.", fix: "Take the lock." }],
    });
    expect(at("verdict").map((e) => [e.id, e.duplicate_of])).toEqual(["k1", "k2", "k3", "k4", "k5", "k6", "c1", "k1001", "k1002", "c1"].map((id) => [id, null]));
    expect(at("merged").map(({ id, into, by }) => [id, into, by])).toEqual([["k2", "k1", "reconcile"], ["k1002", "k1", "reconcile"]]);
    expect(place("k2")).toEqual({ at: "placed", id: "k2", group: "hidden", rule: "duplicate", folded_into: "k1" });
  });

  it("keeps the verdict a breached correction would have replaced and omits synthetic unverified verdicts", async () => {
    const { at, place, r } = await review({
      scanners: [scanner("a.ts", "c1")],
      verify: wrongFile,
      late: (role) => (role.includes(":assembly") ? "the reviewer used a tool it was not given" : null),
    });
    expect(at("verdict").map((e) => [e.id, e.verdict, e.session])).toEqual([["c1", "refuted", "verifier:1"], ["k1", "confirmed", "verifier:1"]]);
    expect(place("c1")).toMatchObject({ group: "not_verified" });
    expect(summarizeLedger(r.ledger.events).verdicts).toEqual({ confirmed: 1, refuted: 0, unresolved: 0 });
  });
});

// Where a candidate ends, and the rule that put it there:
//
//   finding         confirmed         a confirmed problem, shown
//   possible        below_floor       confirmed, a little under the confidence floor
//   possible        cannot_tell       confirmed, but nobody can tell whether this change caused it
//   possible        unresolved        not settled, raised at 0.6 confidence or more
//   observation     confirmed         a confirmed note, shown
//   low_confidence  below_floor       confirmed, far under the floor, or a note under it
//   low_confidence  unresolved        not settled, raised under 0.6
//   hidden          refuted           the verifier disproved it
//   hidden          no_action         confirmed, but nothing breaks when the developer ignores it
//   hidden          already_there     the old code had it, folded into the older issue it repeats
//   hidden          duplicate         folded into a shown candidate, null when that one is unknown
//   hidden          rule_disabled     the config turned its rule off
//   hidden          below_threshold   under the config's severity threshold
//   hidden          observation_omitted  past the twelve notes the report shows
//   not_verified    (the cause)       no verdict counts: why, as the review's cause code
describe("the place of a candidate", () => {
  const two = [raise("a.ts", 3, "Missing check"), raise("a.ts", 20, "Lost update")];
  const lens = (args: StagedArgs) => { args.manifest.lenses.push({ name: "correctness", confidenceFloor: 0.7 }); };
  const disabled = (args: StagedArgs) => { lens(args); args.config.disabledRules = ["lens:correctness"]; };
  const stuck = (answer: VerifyAnswer) => { only(answer, "c1").problem = `Unsafe ${String.fromCharCode(0x2014)} input.`; };
  const verifiers = (turn: Turn) => (role: string) => (role.startsWith("verifier:") ? turn : undefined);

  it.each<{ name: string; id?: string; place: { group: string; rule: string; folded_into?: string | null }; script: Script }>([
    { name: "a confirmed problem", place: { group: "finding", rule: "confirmed" }, script: {} },
    { name: "a confirmed problem a little under the floor", place: { group: "possible", rule: "below_floor" }, script: { verify: (a) => { only(a, "k1").confidence = 0.6; } } },
    { name: "an unsettled problem raised with confidence", place: { group: "possible", rule: "unresolved" }, script: { verify: (a) => { only(a, "k1").verdict = "unresolved"; } } },
    { name: "a confirmed problem whose cause is open", place: { group: "possible", rule: "cannot_tell" }, script: { verify: (a) => { only(a, "k1").cause = "cannot_tell"; } } },
    { name: "a confirmed problem that breaks nothing", place: { group: "hidden", rule: "no_action" }, script: { verify: (a) => { Object.assign(only(a, "k1"), { effect: "reader_only", severity: "minor" }); } } },
    { name: "a confirmed problem the old code had", place: { group: "hidden", rule: "already_there" }, script: { verify: (a) => older(only(a, "k1")) } },
    { name: "a refuted problem the old code had too", place: { group: "hidden", rule: "refuted" }, script: { verify: (a) => { older(only(a, "k1")); only(a, "k1").verdict = "refuted"; only(a, "k1").reason = "a.ts:2 guards the input before this call."; } } },
    { name: "a problem refuted on the word that the old code had it", place: { group: "possible", rule: "unresolved" }, script: { verify: (a) => { older(only(a, "k1")); only(a, "k1").verdict = "refuted"; } } },
    { name: "an older problem raised twice", id: "k2", place: { group: "hidden", rule: "already_there", folded_into: "k1" }, script: { find: () => two, verify: (a) => { a.verdicts.forEach(older); fold(only(a, "k2"), "k1"); } } },
    { name: "a confirmed note", place: { group: "observation", rule: "confirmed" }, script: { verify: (a) => note(only(a, "k1")), tune: asked } },
    { name: "a confirmed problem far under the floor", place: { group: "low_confidence", rule: "below_floor" }, script: { verify: (a) => { only(a, "k1").confidence = 0.4; } } },
    { name: "a note under the floor", place: { group: "low_confidence", rule: "below_floor" }, script: { verify: (a) => note(only(a, "k1"), 0.6), tune: asked } },
    { name: "an unsettled problem raised with little confidence", place: { group: "low_confidence", rule: "unresolved" }, script: { find: () => [raise("a.ts", 3, "Missing check", { confidence: 0.55 })], verify: (a) => { only(a, "k1").verdict = "unresolved"; } } },
    { name: "a refuted problem", place: { group: "hidden", rule: "refuted" }, script: { verify: (a) => { only(a, "k1").verdict = "refuted"; only(a, "k1").reason = "a.ts:2 guards the input before this call."; } } },
    { name: "a duplicate the verifier named", id: "k2", place: { group: "hidden", rule: "duplicate", folded_into: "k1" }, script: { find: () => two, verify: (a) => fold(only(a, "k2"), "k1") } },
    // The note is not shown: the problem folded into it is, on its own.
    { name: "a note that gives way to its own duplicate", place: { group: "hidden", rule: "duplicate", folded_into: null }, script: { find: () => two, verify: (a) => { note(only(a, "k1")); fold(only(a, "k2"), "k1"); }, tune: asked } },
    { name: "an unsettled problem a shown finding already names", id: "k2", place: { group: "hidden", rule: "duplicate", folded_into: "k1" }, script: { find: () => [raise("a.ts", 3, "Missing check"), raise("a.ts", 5, "Missing check")], verify: (a) => { only(a, "k1").line_number = 5; only(a, "k2").verdict = "unresolved"; } } },
    { name: "an unsettled problem a possible one already names", id: "k1001", place: { group: "hidden", rule: "duplicate", folded_into: "k1" }, script: { files: ["a.ts", "b.ts"], find: () => [raise("a.ts", 3, "Missing check")], verify: (a) => { a.verdicts.forEach((v) => { v.verdict = "unresolved"; }); } } },
    { name: "a confirmed problem of a disabled rule", place: { group: "hidden", rule: "rule_disabled" }, script: { find: () => [raise("a.ts", 3, "Missing check", { lens: "correctness" })], tune: disabled } },
    { name: "an unsettled problem of a disabled rule", place: { group: "hidden", rule: "rule_disabled" }, script: { find: () => [raise("a.ts", 3, "Missing check", { lens: "correctness" })], verify: (a) => { only(a, "k1").verdict = "unresolved"; }, tune: disabled } },
    { name: "a confirmed problem under the severity threshold", place: { group: "hidden", rule: "below_threshold" }, script: { verify: (a) => { only(a, "k1").severity = "minor"; }, tune: (args) => { args.config.severityThreshold = "major"; } } },
    { name: "a scanner's problem under the threshold that no answer settled", id: "c1", place: { group: "hidden", rule: "below_threshold" }, script: { find: () => [], scanners: [{ ...scanner("a.ts", "c1"), reviewSeverity: "nitpick" }], verify: stuck, tune: (args) => { args.config.severityThreshold = "minor"; } } },
    { name: "a scanner's problem that no answer settled", id: "c1", place: { group: "not_verified", rule: "answer_rejected" }, script: { find: () => [], scanners: [scanner("a.ts", "c1")], verify: stuck } },
    { name: "the thirteenth note", id: "k13", place: { group: "hidden", rule: "observation_omitted" }, script: { find: () => Array.from({ length: 13 }, (_, i) => raise("a.ts", i * 4 + 1, `Note ${i + 1}`)), verify: (a) => a.verdicts.forEach((v) => note(v, v.id === "k13" ? 0.8 : 0.9)), tune: asked } },
    { name: "a problem whose verifier ran out of time", place: { group: "not_verified", rule: "deadline_timeout" }, script: { instead: verifiers(fails(TIMED_OUT)) } },
    { name: "a problem whose verifier failed", place: { group: "not_verified", rule: "reviewer_failed" }, script: { instead: verifiers(fails("the reviewer exited with code 1")) } },
    { name: "a problem whose verifier never gave an answer that holds", place: { group: "not_verified", rule: "answer_rejected" }, script: { instead: verifiers(says({ version: "verify-2", verdicts: [] })) } },
    { name: "a problem whose verifier left its boundary", place: { group: "not_verified", rule: "boundary_breach" }, script: { instead: verifiers(fails("the reviewer used a tool it was not given", true)) } },
    { name: "a problem whose verifier brief is too big", place: { group: "not_verified", rule: "brief_too_big" }, script: { tune: (args) => { args.verifyBrief = () => ({ text: "x".repeat(MAX_BRIEF_BYTES + 1) }); } } },
  ])("$name", async ({ id = "k1", place, script }) => {
    expect((await review(script)).place(id)).toEqual({ at: "placed", id, ...place });
  });
});

describe("a review that broke off", () => {
  it("still ends every candidate, and keeps the plan when no finder answered", async () => {
    const slow = await review({ ...TWO_BATCHES, instead: (role) => (role.startsWith("verifier:2") ? fails(TIMED_OUT) : undefined) });
    expect(slow.r.report.verdict).toBe("incomplete");
    expect(slow.steps("k1001").map((e) => e.at)).toEqual(["raised", "placed"]);
    expect(slow.place("k1")).toMatchObject({ group: "finding" });
    const silent = await review({ instead: () => fails(TIMED_OUT) });
    expect(silent.events.map((e) => e.at)).toEqual(["plan"]);
  });

  it("leaves out what a verifier said when its session breached as it closed", async () => {
    const { at, place } = await review({ late: (role) => (role === "verifier:1" ? "the reviewer used a tool it was not given" : null) });
    expect(at("verdict")).toEqual([]);
    expect(place("k1")).toEqual({ at: "placed", id: "k1", group: "not_verified", rule: "boundary_breach" });
  });

  it("leaves out what a finder raised when its session breached as it closed", async () => {
    const { events } = await review({ late: (role) => (role === "finder:u1:all" ? "the reviewer used a tool it was not given" : null) });
    expect(events.map((e) => e.at)).toEqual(["plan"]);
  });
});

describe("the same review writes the same ledger", () => {
  const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
  const script: Script = {
    files,
    scanners: [scanner("a.ts", "c1"), scanner("d.ts", "c2")],
    find: (_, unit) => [raise(unit.files[0]!, 3, "Missing check"), raise(unit.files[0]!, 3, "missing check!"), raise(unit.files[0]!, 9, "Invented", { evidence: [{ file_path: unit.files[0]!, line_number: 9, quote: "nowhere in the file" }] })],
    verify: (answer) => { answer.verdicts.filter((v) => v.id.startsWith("c")).forEach((v) => { v.verdict = "refuted"; }); },
  };

  it("in whatever order its sessions finish", async () => {
    const unitOf = (role: string) => Number(/u(\d)/.exec(role)?.[1] ?? 0);
    const forward = await review({ ...script, delay: (role) => unitOf(role) * 4 });
    const backward = await review({ ...script, delay: (role) => (6 - unitOf(role)) * 4 });
    expect(backward.r.ledger).toEqual(forward.r.ledger);
  });

  it("when it resumes from its checkpoint", async () => {
    let saved: StagedCheckpointData | null = null;
    const first = await review({ ...script, tune: (args) => { args.checkpoint = { save: (data) => { saved = data; } }; } });
    const resumed = await review({ ...script, tune: (args) => { args.checkpoint = { initial: saved }; } });
    expect(resumed.opened.filter((role) => role !== RECONCILE_ROLE)).toEqual([]);
    expect(resumed.r.ledger).toEqual(first.r.ledger);
  });
});

describe("what the ledger keeps to itself", () => {
  it("holds no secret, neither as text nor in what a mark is made of", async () => {
    const raw = "hunter2-raw-secret";
    const known = "hunter2-known-secret";
    const file = `${raw}.ts`;
    const { r, at } = await review({
      files: [file],
      find: () => [
        raise(file, 3, `Leaks ${raw} and ${known}`, { evidence: [{ file_path: file, line_number: 3, quote: `operation ${raw} ${known}` }] }),
        raise(file, 9, `Invents ${raw}`, { evidence: [{ file_path: file, line_number: 9, quote: "nowhere in the file" }] }),
      ],
      verify: (answer) => { only(answer, "k1").reason = `It prints ${raw} and ${known}.`; },
      tune: (args) => {
        args.secrets = [raw];
        args.scan.secretFingerprints = fingerprintSecrets([known]);
        writeFileSync(join(args.snapshotDir, file), LINES.map((n) => (n === 3 ? `operation ${raw} ${known}\n` : `operation ${n}\n`)).join(""));
      },
    });
    const text = JSON.stringify(r.ledger);
    expect(text).not.toContain(raw);
    expect(text).not.toContain(known);
    expect(at("plan")[0]!.units[0]!.files).toEqual(["[redacted].ts"]);
    expect(at("raised").map((e) => [e.file_path, e.title, e.mark])).toEqual([
      ["[redacted].ts", "Leaks [redacted] and [redacted]", candidateMark({ file_path: "[redacted].ts", line_number: 3, category: "bug", anchor_line: "operation [redacted] [redacted]" })],
      ["[redacted].ts", "Invents [redacted]", candidateMark({ file_path: "[redacted].ts", line_number: 9, category: "bug", anchor_line: "operation 9" })],
    ]);
    expect(at("verdict")[0]!.reason).toBe("It prints [redacted] and [redacted].");
  });

  it("never reads a file outside the snapshot for a mark", async () => {
    const outside = tempDir("oq-outside-");
    writeFileSync(join(outside, "private.ts"), "operation 1\n");
    const path = `../${basename(outside)}/private.ts`;
    const { dir, at } = await review({ find: () => [raise(path, 1, "Outside")] });
    // The path does lead from the snapshot to the file.
    expect(join(dir, path)).toBe(join(dirname(dir), basename(outside), "private.ts"));
    expect(at("raised")).toEqual([expect.objectContaining({ id: "drop:u1:1", mark: candidateMark({ file_path: path, line_number: 1, category: "bug" }) })]);
  });

  it("adds nothing to a session's record and cannot be edited", async () => {
    const { r } = await review({ find: () => [raise("a.ts", 9, "Invented", { evidence: [{ file_path: "a.ts", line_number: 9, quote: "nowhere in the file" }] }), raise("a.ts", 3, "Missing check")] });
    expect(JSON.stringify(r.sessions[0]!.dropped)).toBe(JSON.stringify([{ title: "Invented", file_path: "a.ts", line_number: 9, confidence: 0.8, reason: "evidence not found" }]));
    expect(() => r.ledger.events.pop()).toThrow(TypeError);
    expect(() => { (r.ledger.events[0] as { mode: string }).mode = "deep"; }).toThrow(TypeError);
  });
});
