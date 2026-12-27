// What a staged review does with a true problem that asks nothing of the
// developer, and with one mistake repeated at several places.
//
// Ways it could fail, written before the code:
//  1. A confirmed finder's problem passes without an effect, or with one
//     nobody knows, or the whole batch is refused for it instead of that one.
//  2. A severe problem, a security one or one that breaks a written rule is
//     called harmless, and disappears.
//  3. A written rule counts as broken with no citation, or with one that does
//     not hold.
//  4. A harmless problem goes back for a consequence or a fix nobody reads, or
//     for one that is too long. Or a problem that is printed passes without.
//  5. An answer from before verify-2 is refused, or one of its problems hidden.
//  6. A duplicate, which names no effect, goes back for one, or stands as a
//     finding of its own when the one it names asks nothing.
//  7. A scanner's verdict goes back for its effect, or for having none.
//  8. Repeats go unseen because one verifier read them all, or a review with
//     nothing to compare pays for the session that compares.
//  9. The reconciler is not told what a problem does to somebody, or is asked
//     about one the report does not show as its own: a harmless, an older or
//     a disproved one, or a duplicate.
// 10. A group hides more than a repeat: a scanner's problem, a finding or a
//     security problem behind a note, a sure problem behind an unsure one, one
//     that is in another group. Or a member that may not be hidden costs the
//     others their group.
// 11. The brief asks for a shape its own reader refuses, or an answer in the
//     shape before it is read as saying something, or breaks the review.
// 12. The one comment on a repeated mistake leaves out a place or how severe
//     the worst one is, because the places are in different files, or because
//     a verifier was asked again after the grouping.
// 13. The report, verdicts.json and the ledger tell different stories of a
//     harmless problem, or of a repeated one.
// 14. A review goes on from progress whose verdicts name no effect.
// 15. The reconciler takes two bugs of one kind for one mistake: two that share
//     a file or a theme, or wrong text in two locale files.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { validateLedger } from "@openqodex/core";
import type { Candidate, FindAnswer, InstructionFile, LedgerEvent, ReviewUnit, VerifyAnswer, VerifyBatch, VerifyCandidate, VerifyVerdict } from "@openqodex/core";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { checkVerifyAnswer } from "../src/evidence-check.js";
import { lineCounter, snapshotText } from "../src/snapshot.js";
import { RECONCILE_ROLE, buildReconcileBrief, parseReconcileAnswer, runStagedReview, shouldRunReconciliation, validateReconcileGroups } from "../src/stages.js";
import type { ReconcileGroup, ReconcileItem, StagedArgs, StagedCheckpoint, StagedCheckpointData } from "../src/stages.js";
import { hunkRefs } from "../src/units.js";
import { candidate, cleanupFixtures, disagreements, fixture, scanner, verdict } from "./staged-fixture.js";
import { perFile } from "./units-of.js";

afterAll(cleanupFixtures);

const STYLE: InstructionFile = { path: "STYLE.md", text: "# Style\n\n- Name every query parameter.\n", source: "work tree" };
const RULE = { file: "STYLE.md", heading: null, quote: "Name every query parameter" };
const finder = (id = "k1", over: Partial<ReturnType<typeof candidate>> = {}): VerifyCandidate => ({ id, kind: "finder", foundBy: ["finder:u1:all"], candidate: { ...candidate("a.txt"), ...over } });
const suspect: VerifyCandidate = { id: "c1", kind: "scanner", candidate: scanner("a.txt") };
// What a verdict says of a problem the old code had too, with the old line.
const older = { cause: "already_there", cause_evidence: { file_path: "a.txt", line_number: 1, side: "base", quote: "old operation" } } as const;
const olderAt = (line: number) => ({ ...older, cause_evidence: { ...older.cause_evidence, file_path: "a.ts", line_number: line, quote: `old operation ${line}` } });

describe("the effect a verifier gives a confirmed problem", () => {
  const f = fixture(["a.txt"]);
  const check = (said: { of: VerifyCandidate; change?: Partial<Record<keyof VerifyVerdict, unknown>> }[], version = "verify-2") => checkVerifyAnswer(
    { version, change_id: f.change.id, verdicts: said.map(({ of, change }) => ({ ...verdict(of), effect: undefined, severity: "minor", ...change })) },
    { file: "a.txt", hunks: hunkRefs(f.change), candidates: said.map((s) => s.of) }, f.change, snapshotText(f.dir), lineCounter(f.dir), f.scan, { instructionFiles: [STYLE] },
  );
  const harmless = ["weak_check", "reader_only", "none"];
  const everyHarmless = (name: string, change: Partial<VerifyVerdict>, error: string | null, of = finder()) => harmless.map((effect) => ({ name: `${effect}, ${name}`, of, change: { effect, ...change }, error }));

  // One row per effect and per thing it may contradict.
  it.each<{ name: string; of: VerifyCandidate; change: Partial<Record<keyof VerifyVerdict, unknown>>; error: string | null }>([
    { name: "none given", of: finder(), change: {}, error: "say what happens when the developer ignores it" },
    { name: "null", of: finder(), change: { effect: null }, error: "say what happens when the developer ignores it" },
    { name: "an unknown word", of: finder(), change: { effect: "cosmetic" }, error: "say what happens when the developer ignores it" },
    { name: "none given, by an older problem", of: finder(), change: older, error: "say what happens when the developer ignores it" },
    { name: "wrong_result, a minor one", of: finder(), change: { effect: "wrong_result" }, error: null },
    { name: "wrong_result, a critical security one that breaks a rule too", of: finder(), change: { effect: "wrong_result", severity: "critical", category: "security", rule: RULE }, error: null },
    { name: "wrong_result, a note", of: finder(), change: { effect: "wrong_result", tier: "observation" }, error: null },
    { name: "written_rule, with its rule", of: finder(), change: { effect: "written_rule", severity: "major", rule: RULE }, error: null },
    { name: "written_rule, with no rule", of: finder(), change: { effect: "written_rule" }, error: "`written_rule` needs a rule that holds in `rule`: none is cited" },
    { name: "written_rule, with a rule nobody wrote", of: finder(), change: { effect: "written_rule", rule: { ...RULE, quote: "Cache every query for an hour" } }, error: "`written_rule` needs a rule that holds in `rule`: its rule quote is not in STYLE.md" },
    ...everyHarmless("a minor one", {}, null),
    ...everyHarmless("a nitpick", { severity: "nitpick" }, null),
    ...everyHarmless("a note", { tier: "observation" }, null),
    ...everyHarmless("with a rule nobody wrote", { rule: { ...RULE, quote: "Cache every query for an hour" } }, null),
    ...everyHarmless("a major one", { severity: "major" }, "either lower the severity or explain the concrete wrong_result"),
    ...everyHarmless("a critical one", { severity: "critical" }, "either lower the severity or explain the concrete wrong_result"),
    ...everyHarmless("a security one", { category: "security" }, "a security defect cannot have effect"),
    ...everyHarmless("one its finder raised as security", {}, "a security defect cannot have effect", finder("k1", { category: "security" })),
    ...everyHarmless("one that breaks a written rule", { rule: RULE }, "it cites a rule that holds"),
    // An effect belongs to a finder's confirmed problem alone.
    { name: "none given, by a scanner's problem", of: suspect, change: { severity: "critical" }, error: null },
    ...everyHarmless("a scanner's severe problem", { severity: "critical" }, null, suspect),
    { name: "none given, by a disproved problem", of: finder(), change: { verdict: "refuted", reason: 'a.txt:1 "unsafe operation" shows it.' }, error: null },
    { name: "none given, by an open question", of: finder(), change: { verdict: "unresolved" }, error: null },
  ])("$name", ({ of, change, error }) => {
    const { errors } = check([{ of, change }]);
    expect(errors).toEqual(error === null ? [] : [expect.stringContaining(error)]);
    // So the one candidate is asked for again, and not its whole batch.
    if (error !== null) expect(errors[0]).toMatch(/^candidate k1\.effect: /);
  });

  it("takes a declared design of any severity as one that breaks nothing", () => {
    // The changed file states it in a comment, two lines around the change.
    const g = fixture(["a.ts"]);
    const say = { effect: "none", severity: "major", tier: "observation", file_path: "a.ts" };
    const of: VerifyCandidate = { id: "k1", kind: "finder", foundBy: [], candidate: { ...candidate("a.ts"), evidence: [{ file_path: "a.ts", line_number: 2, quote: "// Counts only, by design." }] } };
    const read = (path: string) => (path === "a.ts" ? "unsafe operation\n// Counts only, by design.\n" : null);
    const judge = (reason: string) => checkVerifyAnswer({ version: "verify-2", change_id: g.change.id, verdicts: [{ ...verdict(of), ...say, reason }] }, { file: "a.ts", hunks: hunkRefs(g.change), candidates: [of] }, g.change, read, () => 2).errors;
    expect(judge('declared design: a.ts:2 states "Counts only, by design."')).toEqual([]);
    expect(judge('a.ts:2 states "Counts only, by design."')).toEqual([expect.stringContaining("either lower the severity or explain the concrete wrong_result")]);
  });

  describe("and what it then has to write", () => {
    const long = "It counts. It counts again. It counts once more.";
    const empty = { consequence: "", fix: " " };
    it.each(harmless)("asks for no consequence, no fix and no shorter text with %s", (effect) => {
      expect(check([{ of: finder(), change: { effect, ...empty } }])).toMatchObject({ errors: [], lengthErrors: [] });
      expect(check([{ of: finder(), change: { effect, consequence: long, fix: long } }]).lengthErrors).toEqual([]);
      // What it is about is still said, for verdicts.json.
      expect(check([{ of: finder(), change: { effect, title: "", problem: "" } }]).errors).toEqual(["candidate k1.title: must not be empty", "candidate k1.problem: must not be empty"]);
    });

    it.each<{ name: string; of: VerifyCandidate; change: Partial<VerifyVerdict> }>([
      { name: "a wrong result", of: finder(), change: { effect: "wrong_result" } },
      { name: "an older problem, which is listed whatever its effect", of: finder(), change: { effect: "none", ...older } },
      { name: "a broken written rule", of: finder(), change: { effect: "written_rule", rule: RULE } },
      { name: "a scanner's problem", of: suspect, change: { effect: "none" } },
    ])("asks for a consequence and a fix of $name", ({ of, change }) => {
      expect(check([{ of, change: { ...change, ...empty } }]).errors).toEqual([`candidate ${of.id}.consequence: must not be empty`, `candidate ${of.id}.fix: must not be empty`]);
      expect(check([{ of, change: { ...change, consequence: long } }]).lengthErrors).toEqual([expect.stringContaining(`candidate ${of.id}.consequence: has 3 sentences`)]);
    });
  });

  it("reads an answer from before verify-2 as naming wrong results", () => {
    const r = check([{ of: finder("k1") }, { of: finder("k2"), change: { severity: "critical" } }, { of: suspect }, { of: finder("k3"), change: { verdict: "unresolved" } }], "verify-1");
    expect(r.errors).toEqual([]);
    expect(r.answer.version).toBe("verify-2");
    expect(r.answer.verdicts.map((v) => v.effect)).toEqual(["wrong_result", "wrong_result", undefined, undefined]);
    // An effect such an answer does name stands.
    expect(check([{ of: finder(), change: { effect: "weak_check" } }], "verify-1").answer.verdicts[0]!.effect).toBe("weak_check");
    expect(check([{ of: finder() }], "verify-3").errors).not.toEqual([]);
  });

  describe("of a duplicate", () => {
    const effectsOf = (said: Parameters<typeof check>[0]) => {
      const { answer, errors } = check(said);
      return { errors, effects: Object.fromEntries(answer.verdicts.map((v) => [v.id, `${v.effect}${v.duplicate_of ? ` of ${v.duplicate_of}` : ""}`])) };
    };
    const far = { line_number: 1, line_end: 1 };

    it.each<{ name: string; said: Parameters<typeof check>[0]; effects: Record<string, string> }>([
      { name: "is that of the one it names", said: [{ of: finder("k1"), change: { effect: "weak_check" } }, { of: finder("k2"), change: { duplicate_of: "k1" } }], effects: { k1: "weak_check", k2: "weak_check of k1" } },
      { name: "is its own when it names one", said: [{ of: finder("k1"), change: { effect: "weak_check" } }, { of: finder("k2"), change: { duplicate_of: "k1", effect: "wrong_result" } }], effects: { k1: "weak_check", k2: "wrong_result of k1" } },
      { name: "is found along a chain", said: [{ of: finder("k1"), change: { duplicate_of: "k2" } }, { of: finder("k2"), change: { duplicate_of: "k3" } }, { of: finder("k3"), change: { effect: "reader_only" } }], effects: { k1: "reader_only of k2", k2: "reader_only of k3", k3: "reader_only" } },
      { name: "is a wrong result when it names a scanner's problem, whatever that one's effect", said: [{ of: suspect, change: { effect: "none" } }, { of: finder("k2"), change: { duplicate_of: "c1" } }], effects: { c1: "none", k2: "wrong_result of c1" } },
    ])("$name", ({ said, effects }) => {
      expect(effectsOf(said)).toEqual({ errors: [], effects });
    });

    it("is kept when the link is not, because the two are far apart and share no fix", () => {
      const g = fixture(["a.txt", "b.txt"]);
      const [one, other] = [finder("k1"), { ...finder("k2"), candidate: candidate("b.txt") } as VerifyCandidate];
      const verdicts = [{ ...verdict(one), ...far, effect: "wrong_result" }, { ...verdict(other), ...far, effect: undefined, duplicate_of: "k1" }];
      const r = checkVerifyAnswer({ version: "verify-2", change_id: g.change.id, verdicts }, { file: "a.txt", hunks: hunkRefs(g.change), candidates: [one, other] }, g.change, snapshotText(g.dir), lineCounter(g.dir));
      expect(r.errors).toEqual([]);
      expect(r.answer.verdicts.map((v) => [v.id, v.effect, v.duplicate_of ?? null])).toEqual([["k1", "wrong_result", null], ["k2", "wrong_result", null]]);
    });

    it("does not hang on duplicates that name each other", () => {
      const { errors } = effectsOf([{ of: finder("k1"), change: { duplicate_of: "k2" } }, { of: finder("k2"), change: { duplicate_of: "k1" } }]);
      expect(errors).toEqual(["candidate k1.duplicate_of: duplicate links form a cycle", "candidate k2.duplicate_of: duplicate links form a cycle"]);
    });
  });
});

// A confirmed problem as the reconciler reads it: k ids are a finder's and c
// ids a scanner's.
const item = (id: string, over: Partial<ReconcileItem> = {}): ReconcileItem => ({
  id, kind: id.startsWith("c") ? "scanner" : "finder", file_path: "a.ts", line_number: 10, line_end: 12, severity: "minor", category: "bug", confidence: 0.9, tier: "finding",
  title: `Problem ${id}`, problem: "The call leaves out the tenant.", consequence: "The caller gets the rows of another tenant.", fix: "Pass the tenant.", ...over,
});
// The JSON blocks of a brief: the items it lists, and the answer it asks for.
const jsonIn = (brief: string): unknown[] => [...brief.matchAll(/```json\n([^]*?)\n```/g)].map((m) => JSON.parse(m[1]!));

describe("the confirmed problems that are compared", () => {
  it.each<{ name: string; ids: string[]; runs: boolean }>([
    { name: "two of a finder's", ids: ["k1", "k2"], runs: true },
    { name: "a finder's and a scanner's", ids: ["c1", "k1"], runs: true },
    { name: "one of a finder's", ids: ["k1"], runs: false },
    { name: "those of scanners alone", ids: ["c1", "c2", "c3", "c4"], runs: false },
    { name: "none", ids: [], runs: false },
  ])("are $name: $runs", ({ ids, runs }) => {
    expect(shouldRunReconciliation(ids.map((id) => item(id)))).toBe(runs);
  });

  it("are given with what each does to somebody, and with nothing the rules do not ask about", () => {
    const [listed] = jsonIn(buildReconcileBrief("abc", [item("k1")]));
    expect(listed).toEqual([{
      id: "k1", kind: "finder", file_path: "a.ts", line_number: 10, line_end: 12, severity: "minor", category: "bug", tier: "finding",
      title: "Problem k1", problem: "The call leaves out the tenant.", consequence: "The caller gets the rows of another tenant.", fix: "Pass the tenant.",
    }]);
  });
});

describe("the answer that groups repeats", () => {
  const change = { id: "a".repeat(64), shortId: "a".repeat(12) };
  const group = { lead: "k1", also: ["k2"], cause: "The tenant is missing.", fix: "Pass it." };

  it("is read in the shape its brief asks for, and in no older one", () => {
    const [, asked] = jsonIn(buildReconcileBrief(change.shortId, [item("k1")]));
    expect(parseReconcileAnswer(JSON.stringify(asked), change)).toEqual(asked);
    expect(asked).toMatchObject({ version: "reconcile-2", change_id: change.shortId });
    for (const old of [{ merges: [{ keep: "k1", drop: "k2", reason: "Same." }] }, { groups: [group] }]) {
      expect(parseReconcileAnswer(JSON.stringify({ version: "reconcile-1", change_id: change.id, ...old }), change)).toBeNull();
    }
  });

  it("is asked for one repeated code mistake, and never for bugs of one theme or for wrong text in two locale files", () => {
    const rule = /^2\. (.*)$/m.exec(buildReconcileBrief(change.shortId, [item("k1"), item("k2")]))?.[1];
    expect(rule).toContain("Never group distinct bugs that merely share a file, a function, a feature area or a broad theme.");
    expect(rule).toContain("Never group separate errors in the data, content, copy or translations of different files either: wrong text in two locale files is two separate bugs.");
    expect(rule).toContain("Group only what rule 1 allows: the exact same broken code mechanism, missing check, missing argument or copied code bug.");
    expect(rule).toContain("When unsure, keep them separate");
  });

  // What becomes of each group: "k2 > k1" says k2 is folded into k1.
  const items = [
    item("c1"), item("c2"), item("k1"), item("k2"), item("k3"), item("k4"), item("note", { tier: "observation" }), item("note2", { tier: "observation" }),
    item("security", { category: "security" }), item("security note", { category: "security", tier: "observation" }), item("unsure", { confidence: 0.6 }),
  ];
  it.each<{ name: string; groups: Partial<ReconcileGroup>[]; folds: string[] }>([
    { name: "one mistake at three places", groups: [{ also: ["k2", "k3"] }], folds: ["k2 > k1", "k3 > k1"] },
    { name: "two mistakes", groups: [{ also: ["k2"] }, { lead: "k3", also: ["k4"] }], folds: ["k2 > k1", "k4 > k3"] },
    { name: "ids with spaces around them", groups: [{ lead: " k1 ", also: ["k2 "] }, { lead: " k2", also: ["k3"] }, { lead: "k3", also: [" k2", "k4"] }], folds: ["k2 > k1", "k4 > k3"] },
    // What may stand behind what.
    { name: "a finding behind a scanner's", groups: [{ lead: "c1", also: ["k1"] }], folds: ["k1 > c1"] },
    { name: "a scanner's behind a finding", groups: [{ also: ["c1", "k2"] }], folds: ["k2 > k1"] },
    { name: "a scanner's behind another scanner's", groups: [{ lead: "c1", also: ["c2", "k2"] }], folds: ["k2 > c1"] },
    { name: "a note behind a finding", groups: [{ also: ["note"] }], folds: ["note > k1"] },
    { name: "a finding behind a note", groups: [{ lead: "note", also: ["k1", "note2"] }], folds: ["note2 > note"] },
    { name: "a security problem behind a finding", groups: [{ also: ["security"] }], folds: ["security > k1"] },
    { name: "a security problem and a security note behind a note", groups: [{ lead: "note", also: ["security", "security note"] }], folds: [] },
    { name: "an unsure finding behind a sure one", groups: [{ also: ["unsure"] }], folds: ["unsure > k1"] },
    { name: "a sure finding behind an unsure one", groups: [{ lead: "unsure", also: ["k1", "note"] }], folds: ["note > unsure"] },
    // Ids that make no group.
    { name: "the lead behind itself", groups: [{ also: ["k1", "k2"] }], folds: ["k2 > k1"] },
    { name: "an id nobody raised behind a finding", groups: [{ also: ["k99", "k2"] }], folds: ["k2 > k1"] },
    { name: "a lead nobody raised", groups: [{ lead: "k99", also: ["k1", "k2"] }], folds: [] },
    { name: "nobody behind the lead", groups: [{ also: [] }], folds: [] },
    { name: "an id named twice", groups: [{ also: ["k2", "k2"] }], folds: ["k2 > k1"] },
    // An id in two groups stays in the first, and in no circle.
    { name: "a member of an earlier group", groups: [{ also: ["k2"] }, { lead: "k3", also: ["k2", "k4"] }], folds: ["k2 > k1", "k4 > k3"] },
    { name: "the lead of an earlier group", groups: [{ also: ["k2"] }, { lead: "k3", also: ["k1", "k4"] }], folds: ["k2 > k1", "k4 > k3"] },
    { name: "a group led by a member of an earlier one", groups: [{ also: ["k2"] }, { lead: "k2", also: ["k3"] }], folds: ["k2 > k1"] },
    { name: "two that lead each other", groups: [{ also: ["k2"] }, { lead: "k2", also: ["k1"] }], folds: ["k2 > k1"] },
    { name: "the members of a group that was refused", groups: [{ lead: "note", also: ["k2"] }, { also: ["k2", "note"] }], folds: ["k2 > k1", "note > k1"] },
    // A group that does not say what is shared, or how to mend it.
    { name: "a group with no cause, beside one with both", groups: [{ also: ["k2"], cause: " " }, { lead: "k3", also: ["k4"] }], folds: ["k4 > k3"] },
    { name: "a group with no fix, beside one with both", groups: [{ also: ["k2"], fix: "" }, { lead: "k3", also: ["k4"] }], folds: ["k4 > k3"] },
  ])("folds $name: $folds", ({ groups, folds }) => {
    const merges = validateReconcileGroups(groups.map((g) => ({ ...group, ...g })), items);
    expect(merges.map((m) => `${m.drop} > ${m.keep}`)).toEqual(folds);
    for (const m of merges) expect(m.reason).toBe(group.cause);
  });

  it("takes the review's own confidence floor for what is sure", () => {
    const lead = item("k1", { confidence: 0.8 });
    const folds = (confidenceFloor: number) => validateReconcileGroups([group], [lead, item("k2")], { confidenceFloor }).length;
    expect([folds(0.8), folds(0.85)]).toEqual([1, 0]);
  });
});

// A real staged review whose reviewer sessions are scripted. Its finders raise
// a problem at each place of `problems`, its verifiers confirm each with what
// `problems` says of it, and its reconciler answers with `groups`. Each file is
// a unit of its own, so a.ts raises k1, k2 and so on, b.ts k1001 and c.ts k2001.
const LINES = Array.from({ length: 30 }, (_, i) => i + 1);
type Script = {
  groups?: ReconcileGroup[];
  // The reconciler's whole answer, instead of `groups`.
  reconciler?: unknown;
  scanners?: Candidate[];
  // Edits a verifier's first answer. Asked again, it gives the answer it is
  // shown, edited too.
  verify?: (answer: VerifyAnswer, role: string) => void;
  checkpoint?: StagedCheckpoint;
};
async function review(problems: Record<string, Partial<VerifyVerdict>>, script: Script = {}) {
  const places = Object.keys(problems).map((at) => ({ at, file: at.split(":")[0]!, line: Number(at.split(":")[1]) }));
  const f = fixture([...new Set(places.map((p) => p.file))]);
  // Every line of every file was another one before.
  const lines = (before: string) => LINES.map((n) => `${before}operation ${n}\n`).join("");
  for (const file of f.change.changedPaths) {
    writeFileSync(join(f.dir, file), lines(""));
    f.change.coverage.set(file, makeLineSet(LINES));
  }
  f.change.diffs = f.change.diffs!.map((d) => ({ path: d.path, text: d.text!.replace(/@@[^]*$/, `@@ -1,${LINES.length} +1,${LINES.length} @@\n${lines("-old ")}${lines("+")}`) }));
  f.scan.candidates.push(...(script.scanners ?? []));
  const opened: string[] = [];
  let compared: string[] = [];
  const answerOf = (role: string, text: string): unknown => {
    if (role === RECONCILE_ROLE) {
      compared = (jsonIn(text)[0] as ReconcileItem[]).map((i) => i.id);
      return script.reconciler ?? { version: "reconcile-2", change_id: f.change.shortId, groups: script.groups ?? [] };
    }
    const [brief, before] = text.split("\nPrevious answer:\n");
    const { unit, batch } = JSON.parse(brief!) as { unit?: ReviewUnit; batch?: VerifyBatch };
    if (unit) {
      const candidates = places.filter((p) => unit.files.includes(p.file)).map(({ at, file, line }) => ({ ...candidate(file, `Problem at ${at}`), line_number: line, evidence: [{ file_path: file, line_number: line, quote: `operation ${line}` }] }));
      return { version: "find-3", change_id: f.change.id, unit: unit.id, examined: unit.hunks.map((h) => h.id), summary: "The operation changed.", candidates } satisfies FindAnswer;
    }
    const confirm = (c: VerifyCandidate): VerifyVerdict => c.kind === "scanner" ? verdict(c)
      : { ...verdict(c), effect: "wrong_result", line_number: c.candidate.line_number, ...problems[`${c.candidate.file_path}:${c.candidate.line_number}`] };
    const answer: VerifyAnswer = before ? JSON.parse(before.split("\n")[0]!) as VerifyAnswer : { version: "verify-2", change_id: f.change.id, verdicts: batch!.candidates.map(confirm) };
    script.verify?.(answer, role);
    return answer;
  };
  const args: StagedArgs = {
    snapshotDir: f.dir, change: f.change, scan: f.scan, config: f.config, manifest: f.manifest, secrets: [], deadline: Date.now() + 300_000, now: Date.now, traced: false, say: () => {},
    findBrief: (unit) => ({ text: JSON.stringify({ unit }), diffFiles: new Set(unit.files), carried: unit.hunks }),
    verifyBrief: (batch) => ({ text: JSON.stringify({ batch }) }),
    openSession: (role) => {
      opened.push(role);
      return { send: async (text) => ({ finalText: JSON.stringify(answerOf(role, text)), calls: [], usage: { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null }, sessionId: null, failure: null }), close() {} };
    },
    ...(script.checkpoint ? { checkpoint: script.checkpoint } : {}),
  };
  const r = await runStagedReview(perFile(args));
  // Whatever the script, the review completes and its three records agree.
  expect(r.missing).toEqual([]);
  expect(validateLedger(r.ledger.events)).toEqual({ ok: true, errors: [] });
  expect(disagreements(r)).toEqual([]);
  const at = <At extends LedgerEvent["at"]>(kind: At) => r.ledger.events.filter((e): e is Extract<LedgerEvent, { at: At }> => e.at === kind);
  return { r, opened, compared, at, findings: r.report.findings.map((x) => [`${x.severity} at ${x.file_path}:${x.line_number}`, ...x.notes]) };
}

describe("a staged review", () => {
  const minor = { severity: "minor" } as const;
  const MISSING = { cause: "The new tenant argument is missing.", fix: "Pass the tenant at each call." };

  it("tells the developer of a mistake once, with every place and how severe the worst is, though one verifier read them all", async () => {
    const { r, opened, at, findings } = await review(
      // k4 is the verifier's own duplicate, of another mistake.
      { "a.ts:3": minor, "a.ts:20": minor, "a.ts:9": minor, "a.ts:10": { ...minor, duplicate_of: "k3", effect: undefined }, "b.ts:5": {}, "c.ts:7": minor },
      { groups: [{ lead: "k1", also: ["k2", "k1001", "k2001"], ...MISSING }] },
    );
    expect(opened.filter((role) => role.startsWith("verifier:"))).toEqual(["verifier:1", RECONCILE_ROLE]);
    expect(findings).toEqual([["major at a.ts:3", "Also at line 20", "Also at b.ts:5", "Also at c.ts:7"], ["minor at a.ts:9"]]);
    expect(r.submission.findings.map((x) => `${x.severity} at ${x.file_path}:${x.line_number}`)).toEqual(["major at a.ts:3", "minor at a.ts:9"]);
    // The folded ones say why, in verdicts.json and in the ledger.
    const reason = `merged with k1: ${MISSING.cause}`;
    expect(r.verdicts.filter((v) => v.outcome === "duplicate").map((v) => [v.id, v.folded_into, v.reason])).toEqual([["k2", "k1", reason], ["k4", "k3", "The changed operation accepts unsafe input."], ["k1001", "k1", reason], ["k2001", "k1", reason]]);
    expect(at("merged").map((e) => [e.id, e.into, e.by, e.reason])).toEqual([["k4", "k3", "verify", undefined], ...["k2", "k1001", "k2001"].map((id) => [id, "k1", "reconcile", MISSING.cause])]);
  });

  it("compares only what it shows as findings of their own, and keeps a harmless problem out of the report and in the record", async () => {
    const { r, opened, compared, at, findings } = await review({
      "a.ts:3": {}, "a.ts:4": minor, "a.ts:6": { ...minor, effect: "weak_check", consequence: "", fix: "" }, "a.ts:9": olderAt(9), "a.ts:12": { verdict: "refuted" }, "a.ts:15": { duplicate_of: "k1", effect: undefined, same_fix: "Check the input once in the shared guard." },
    });
    expect(opened).toContain(RECONCILE_ROLE);
    expect(compared).toEqual(["k1", "k2"]);
    expect(findings).toEqual([["major at a.ts:3"], ["minor at a.ts:4"]]);
    expect(JSON.stringify([r.report, r.submission])).not.toContain("Problem at a.ts:6");
    expect(r.verdicts.find((v) => v.id === "k3")).toMatchObject({ verdict: "confirmed", outcome: "no_action", folded_into: null, title: "Problem at a.ts:6" });
    expect(at("verdict").find((e) => e.id === "k3")).toMatchObject({ verdict: "confirmed", effect: "weak_check" });
    expect(at("placed").find((e) => e.id === "k3")).toMatchObject({ group: "hidden", rule: "no_action" });
  });

  it("opens no session to compare a single problem that asks something of the developer", async () => {
    const { opened, findings } = await review({ "a.ts:3": {}, "a.ts:6": { ...minor, effect: "reader_only" }, "a.ts:9": olderAt(9) });
    expect(opened).toEqual(["finder:u1:all", "verifier:1"]);
    expect(findings).toEqual([["major at a.ts:3"]]);
  });

  it("completes with each problem on its own when the reconciler answers in the old shape", async () => {
    const reconciler = { version: "reconcile-1", change_id: "a".repeat(12), merges: [{ keep: "k1", drop: "k2", reason: "Same guard." }] };
    const { opened, findings } = await review({ "a.ts:3": {}, "a.ts:20": {} }, { reconciler });
    expect(opened).toContain(RECONCILE_ROLE);
    expect(findings).toEqual([["major at a.ts:3"], ["major at a.ts:20"]]);
  });

  // The scanner's refutation names a file that is not there. Only the report's
  // own check sees that, and it asks the verifier of that batch again.
  it.each([
    { name: "its own batch", suspect: "a.ts", again: "verifier:1:assembly1" },
    { name: "another batch", suspect: "b.ts", again: "verifier:2:assembly1" },
  ])("keeps a group and its places when the verifier of $name is asked again", async ({ suspect, again }) => {
    const { r, opened, at, findings } = await review(
      { "a.ts:3": minor, "a.ts:4": minor, "a.ts:22": minor, "a.ts:24": minor, "a.ts:26": minor, "a.ts:28": minor, "b.ts:5": minor },
      {
        scanners: [scanner(suspect)],
        groups: [{ lead: "k1", also: ["k2", "k1001"], ...MISSING }],
        verify: (answer, role) => {
          const c1 = answer.verdicts.find((v) => v.id === "c1");
          if (c1) Object.assign(c1, { verdict: "refuted", file_path: role.includes(":assembly") ? suspect : "missing.ts" });
        },
      },
    );
    expect(opened.filter((role) => role.includes(":assembly"))).toEqual([again]);
    expect(findings).toEqual([["minor at a.ts:3", "Also at line 4", "Also at b.ts:5"], ...[22, 24, 26, 28].map((line) => [`minor at a.ts:${line}`])]);
    expect(r.verdicts.filter((v) => v.outcome === "duplicate").map((v) => [v.id, v.reason])).toEqual(["k2", "k1001"].map((id) => [id, `merged with k1: ${MISSING.cause}`]));
    // The grouping is never put down to the verifier.
    expect(at("verdict").filter((e) => e.duplicate_of !== null)).toEqual([]);
    expect(at("merged").map(({ id, into, by }) => [id, into, by])).toEqual([["k2", "k1", "reconcile"], ["k1001", "k1", "reconcile"]]);
  });

  it("goes on from progress saved since verify-2, and starts again from any saved before", async () => {
    let saved: StagedCheckpointData | null = null;
    const opens = async (initial: unknown) => {
      const { opened, findings } = await review({ "a.ts:3": {} }, { checkpoint: { reviewer: { driver: "model", model: "fixture" }, initial: initial as StagedCheckpointData | null, save: (data) => { saved = structuredClone(data); } } });
      expect(findings).toEqual([["major at a.ts:3"]]);
      return opened;
    };
    expect(await opens(null)).toEqual(["finder:u1:all", "verifier:1"]);
    const progress = saved!;
    expect(await opens(progress)).toEqual([]);
    expect(await opens({ ...(progress as StagedCheckpointData), version: 1 })).toEqual(["finder:u1:all", "verifier:1"]);
  });
});
