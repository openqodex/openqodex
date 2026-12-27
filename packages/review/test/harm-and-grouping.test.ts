// What a staged review does with a true problem that asks nothing of the
// developer, and with one mistake repeated at several places.
//
// Ways it could fail, written before the code:
//  1. A confirmed finder's problem passes without an effect, or with one
//     nobody knows, or the whole batch is refused for it instead of that one.
//  2. A severe problem, a security one or one that breaks a written rule is
//     called harmless, and disappears.
//  3. A written rule counts as broken with no citation, with one that does not
//     hold, or as a mere note. Or a wrong result does as a note, which never
//     blocks, though the owners did not ask for one or it is severe.
//  4. A harmless problem goes back for a consequence or a fix nobody reads, or
//     for one that is too long. Or a problem that is printed passes without.
//  5. An answer from before verify-2, which knows no effects, passes.
//  6. A duplicate, which names no effect, goes back for one, or stands as a
//     finding of its own when the one it names asks nothing. Or one whose link
//     does not hold is hidden with the harmless one it named.
//  7. A scanner's verdict goes back for its effect, or for having none.
//  8. Repeats go unseen because one verifier read them all, or a review with
//     nothing to compare pays for the session that compares.
//  9. The reconciler is not told what a problem does to somebody or whether it
//     is sure enough to lead, or is told that by another floor than the
//     review's or its own lens's. Or it is asked about one the report does not
//     show as its own: a harmless, an older or a disproved one, or a duplicate.
// 10. A group hides more than a repeat: a scanner's problem, a finding or a
//     security problem behind a note, a sure problem behind an unsure one, one
//     that is in another group. Or a member that may not be hidden costs the
//     others their group.
// 11. The brief asks for a shape or a lead its own reader refuses, or an answer
//     in the shape before it is read as saying something, or breaks the review.
// 12. The one comment on a repeated mistake leaves out a place or how severe
//     the worst one is, because the places are in different files, or because
//     a verifier was asked again after the grouping.
// 13. The report, verdicts.json and the ledger tell different stories of a
//     harmless problem, or of a repeated one.
// 14. A review goes on from progress whose verdicts name no effect.
// 15. The reconciler takes two bugs of one kind for one mistake: two that share
//     a file or a theme, or wrong text in two locale files.
// 16. A verifier asked again after the grouping moves a problem, says something
//     else is wrong or gives it another fix, and it stays hidden in its old
//     group. Or that costs the others their group, or the verifier's own link
//     is put down to the grouping, also when both name the same two.
// 17. One verifier asked again leaves its boundary, and the report keeps the
//     links as they were before the other one answered.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { validateLedger } from "@openqodex/core";
import type { Candidate, FindAnswer, InstructionFile, LedgerEvent, ReviewUnit, VerifyAnswer, VerifyBatch, VerifyCandidate, VerifyEffect, VerifyVerdict } from "@openqodex/core";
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
// What the owners ask a reviewer to flag, in instructions no citation can name.
const ASKED = "Flag each query that reads more columns than it returns.";
const finder = (id = "k1", over: Partial<ReturnType<typeof candidate>> = {}): VerifyCandidate => ({ id, kind: "finder", foundBy: ["finder:u1:all"], candidate: { ...candidate("a.txt"), ...over } });
const suspect: VerifyCandidate = { id: "c1", kind: "scanner", candidate: scanner("a.txt") };
// What a verdict says of a problem the old code had too, with the old line.
const older = { cause: "already_there", cause_evidence: { file_path: "a.txt", line_number: 1, side: "base", quote: "old operation" } } as const;
const olderAt = (line: number) => ({ ...older, cause_evidence: { ...older.cause_evidence, file_path: "a.ts", line_number: line, quote: `old operation ${line}` } });

describe("the effect a verifier gives a confirmed problem", () => {
  const f = fixture(["a.txt"]);
  const check = (said: { of: VerifyCandidate; change?: Partial<Record<keyof VerifyVerdict, unknown>> }[], version = "verify-2", instructions?: string) => checkVerifyAnswer(
    { version, change_id: f.change.id, verdicts: said.map(({ of, change }) => ({ ...verdict(of), effect: undefined, severity: "minor", ...change })) },
    { file: "a.txt", hunks: hunkRefs(f.change), candidates: said.map((s) => s.of) }, f.change, snapshotText(f.dir), lineCounter(f.dir), f.scan, { instructions, instructionFiles: [STYLE] },
  );
  const harmless = ["weak_check", "reader_only", "none"];
  const everyHarmless = (name: string, change: Partial<VerifyVerdict>, error: string | null, of = finder()) => harmless.map((effect) => ({ name: `${effect}, ${name}`, of, change: { effect, ...change }, error }));

  const aFinding = "a wrong result has `tier` `finding`, not `observation`";

  // One row per effect and per thing it may contradict.
  it.each<{ name: string; of: VerifyCandidate; change: Partial<Record<keyof VerifyVerdict, unknown>>; instructions?: string; error: string | null }>([
    { name: "none given", of: finder(), change: {}, error: "say what happens when the developer ignores it" },
    { name: "null", of: finder(), change: { effect: null }, error: "say what happens when the developer ignores it" },
    { name: "an unknown word", of: finder(), change: { effect: "cosmetic" }, error: "say what happens when the developer ignores it" },
    { name: "none given, by an older problem", of: finder(), change: older, error: "say what happens when the developer ignores it" },
    { name: "wrong_result, a minor one", of: finder(), change: { effect: "wrong_result" }, error: null },
    { name: "wrong_result, a critical security one that breaks a rule too", of: finder(), change: { effect: "wrong_result", severity: "critical", category: "security", rule: RULE }, error: null },
    { name: "wrong_result, a note", of: finder(), change: { effect: "wrong_result", tier: "observation" }, error: aFinding },
    { name: "wrong_result, a note, when the instructions are blank", of: finder(), change: { effect: "wrong_result", tier: "observation" }, instructions: " \n", error: aFinding },
    // What the owners ask to hear of may break nothing. What is severe breaks something.
    ...["minor", "nitpick", "info"].map((severity) => ({ name: `wrong_result, a ${severity} note the owners may have asked for`, of: finder(), change: { effect: "wrong_result", tier: "observation", severity }, instructions: ASKED, error: null })),
    ...["major", "critical"].map((severity) => ({ name: `wrong_result, a ${severity} note, whatever the owners ask for`, of: finder(), change: { effect: "wrong_result", tier: "observation", severity }, instructions: ASKED, error: aFinding })),
    { name: "written_rule, with its rule", of: finder(), change: { effect: "written_rule", severity: "major", rule: RULE }, error: null },
    { name: "written_rule, with no rule", of: finder(), change: { effect: "written_rule" }, error: "`written_rule` needs a rule that holds in `rule`: none is cited" },
    { name: "written_rule, with a rule nobody wrote", of: finder(), change: { effect: "written_rule", rule: { ...RULE, quote: "Cache every query for an hour" } }, error: "`written_rule` needs a rule that holds in `rule`: its rule quote is not in STYLE.md" },
    { name: "written_rule, with its rule, as a note", of: finder(), change: { effect: "written_rule", tier: "observation", rule: RULE }, error: "a broken written rule has `tier` `finding`, not `observation`" },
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
  ])("$name", ({ of, change, instructions, error }) => {
    const { errors } = check([{ of, change }], undefined, instructions);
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

  it.each(["verify-1", "verify-3"])("refuses an answer in the shape %s, whatever effect it names", (version) => {
    const { answer, errors } = check([{ of: finder(), change: { effect: "wrong_result" } }], version);
    expect(errors).toEqual([expect.stringMatching(/^version: /)]);
    expect(answer.verdicts).toEqual([]);
  });

  describe("of a duplicate", () => {
    const effectsOf = (said: Parameters<typeof check>[0]) => {
      const { answer, errors } = check(said);
      return { errors, effects: Object.fromEntries(answer.verdicts.map((v) => [v.id, `${v.effect}${v.duplicate_of ? ` of ${v.duplicate_of}` : ""}`])) };
    };

    it.each<{ name: string; said: Parameters<typeof check>[0]; effects: Record<string, string> }>([
      { name: "is that of the one it names", said: [{ of: finder("k1"), change: { effect: "weak_check" } }, { of: finder("k2"), change: { duplicate_of: "k1" } }], effects: { k1: "weak_check", k2: "weak_check of k1" } },
      { name: "is its own when it names one", said: [{ of: finder("k1"), change: { effect: "weak_check" } }, { of: finder("k2"), change: { duplicate_of: "k1", effect: "wrong_result" } }], effects: { k1: "weak_check", k2: "wrong_result of k1" } },
      { name: "is found along a chain", said: [{ of: finder("k1"), change: { duplicate_of: "k2" } }, { of: finder("k2"), change: { duplicate_of: "k3" } }, { of: finder("k3"), change: { effect: "reader_only" } }], effects: { k1: "reader_only of k2", k2: "reader_only of k3", k3: "reader_only" } },
      { name: "is a wrong result when it names a scanner's problem, whatever that one's effect", said: [{ of: suspect, change: { effect: "none" } }, { of: finder("k2"), change: { duplicate_of: "c1" } }], effects: { c1: "none", k2: "wrong_result of c1" } },
    ])("$name", ({ said, effects }) => {
      expect(effectsOf(said)).toEqual({ errors: [], effects });
    });

    // The two are in two files and share no fix, so the link does not hold.
    it.each<{ name: string; effect?: VerifyEffect; errors: unknown[] }>([
      { name: "is asked for when it names none", errors: [expect.stringContaining("candidate k2.effect: say what happens when the developer ignores it")] },
      { name: "is the one it names", effect: "wrong_result", errors: [] },
    ])("far from the harmless one it is said to repeat $name", ({ effect, errors }) => {
      const g = fixture(["a.txt", "b.txt"]);
      const [one, other] = [finder("k1"), { ...finder("k2"), candidate: candidate("b.txt") } as VerifyCandidate];
      const verdicts = [{ ...verdict(one), severity: "minor", effect: "weak_check" }, { ...verdict(other), severity: "minor", effect, duplicate_of: "k1" }];
      const r = checkVerifyAnswer({ version: "verify-2", change_id: g.change.id, verdicts }, { file: "a.txt", hunks: hunkRefs(g.change), candidates: [one, other] }, g.change, snapshotText(g.dir), lineCounter(g.dir));
      expect(r.errors).toEqual(errors);
      expect(r.answer.verdicts.map((v) => [v.id, v.effect, v.duplicate_of ?? null])).toEqual([["k1", "weak_check", null], ["k2", effect, null]]);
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
  id, kind: id.startsWith("c") ? "scanner" : "finder", file_path: "a.ts", line_number: 10, line_end: 12, severity: "minor", category: "bug", confidence: 0.9, confidenceFloor: 0.7, tier: "finding",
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
      id: "k1", kind: "finder", file_path: "a.ts", line_number: 10, line_end: 12, severity: "minor", category: "bug", tier: "finding", eligible_lead: true,
      title: "Problem k1", problem: "The call leaves out the tenant.", consequence: "The caller gets the rows of another tenant.", fix: "Pass the tenant.",
    }]);
  });
});

describe("the lead of a group", () => {
  const sure = (brief: string) => (jsonIn(brief)[0] as { id: string; eligible_lead: boolean }[]).filter((i) => i.eligible_lead).map((i) => i.id);

  it("may be each problem at its own confidence floor or over it", () => {
    const items = [[0.65, 0.7], [0.7, 0.7], [0.8, 0.7], [0.8, 0.85], [0.9, 0.85]].map(([confidence, confidenceFloor], i) => item(`k${i + 1}`, { confidence, confidenceFloor }));
    expect(sure(buildReconcileBrief("abc", items))).toEqual(["k2", "k3", "k5"]);
  });

  // A note that is sure may not lead a finding, so it does not ask for a sure lead.
  it("is asked for among those that may be one, when one of them is a finding", () => {
    const rule = /^3\. (.*)$/m.exec(buildReconcileBrief("abc", [item("k1"), item("k2")]))?.[1];
    expect(rule).toBe("`lead` is the item the developer reads, so choose the one whose text states the mistake best. If the group contains a `finding` with `eligible_lead` true, choose a lead with `eligible_lead` true. `also` lists the others. Never put a `scanner` item in `also`: it must be the `lead`.");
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
    // As sure as another finding, raised by a lens that asks for more.
    item("under its lens", { confidence: 0.8, confidenceFloor: 0.85 }), item("over its lens", { confidence: 0.85, confidenceFloor: 0.85 }),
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
    { name: "a sure finding behind one that is unsure for its lens", groups: [{ lead: "under its lens", also: ["k1", "over its lens", "note"] }], folds: ["note > under its lens"] },
    { name: "one that is unsure for its lens behind an unsure one", groups: [{ lead: "unsure", also: ["under its lens", "over its lens"] }], folds: ["under its lens > unsure"] },
    { name: "one that is unsure for its lens behind one that is sure for it", groups: [{ lead: "over its lens", also: ["under its lens", "k1"] }], folds: ["under its lens > over its lens", "k1 > over its lens"] },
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
  confidenceFloor?: number;
  // The places a lens raised, and the confidence it asks for. The finder's brief
  // names the lens, and so does the manifest unless `inBrief` says otherwise.
  lens?: { at: string[]; confidenceFloor: number; inBrief?: boolean };
  // The role whose session leaves its boundary, and what the review then misses.
  leaves?: string;
  missing?: unknown[];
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
  const lens = script.lens && { name: "tenant", description: "", body: "", confidenceFloor: script.lens.confidenceFloor };
  if (lens && !script.lens!.inBrief) f.manifest.lenses.push({ name: lens.name, confidenceFloor: lens.confidenceFloor });
  const opened: string[] = [];
  let compared: string[] = [];
  let mayLead: string[] = [];
  const answerOf = (role: string, text: string): unknown => {
    if (role === RECONCILE_ROLE) {
      const items = jsonIn(text)[0] as (ReconcileItem & { eligible_lead: boolean })[];
      compared = items.map((i) => i.id);
      mayLead = items.filter((i) => i.eligible_lead).map((i) => i.id);
      return script.reconciler ?? { version: "reconcile-2", change_id: f.change.shortId, groups: script.groups ?? [] };
    }
    const [brief, before] = text.split("\nPrevious answer:\n");
    const { unit, batch } = JSON.parse(brief!) as { unit?: ReviewUnit; batch?: VerifyBatch };
    if (unit) {
      const candidates = places.filter((p) => unit.files.includes(p.file)).map(({ at, file, line }) => ({ ...candidate(file, `Problem at ${at}`), line_number: line, evidence: [{ file_path: file, line_number: line, quote: `operation ${line}` }], ...(script.lens?.at.includes(at) ? { lens: "tenant" } : {}) }));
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
    findBrief: (unit) => ({ text: JSON.stringify({ unit }), diffFiles: new Set(unit.files), carried: unit.hunks, ...(lens ? { lenses: [lens] } : {}) }),
    verifyBrief: (batch) => ({ text: JSON.stringify({ batch }) }),
    openSession: (role) => {
      opened.push(role);
      return { send: async (text) => ({ finalText: JSON.stringify(answerOf(role, text)), calls: [], usage: { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null }, sessionId: null, failure: null, ...(role === script.leaves ? { boundary: true as const } : {}) }), close() {} };
    },
    // One session after another, so the others have answered before it leaves.
    ...(script.leaves !== undefined ? { sessionConcurrency: 1 } : {}),
    ...(script.checkpoint ? { checkpoint: script.checkpoint } : {}),
    ...(script.confidenceFloor !== undefined ? { confidenceFloor: script.confidenceFloor } : {}),
  };
  const r = await runStagedReview(perFile(args));
  // Whatever the script, the review completes and its three records agree.
  expect(r.missing).toEqual(script.missing ?? []);
  expect(validateLedger(r.ledger.events)).toEqual({ ok: true, errors: [] });
  expect(disagreements(r)).toEqual([]);
  const at = <At extends LedgerEvent["at"]>(kind: At) => r.ledger.events.filter((e): e is Extract<LedgerEvent, { at: At }> => e.at === kind);
  return { r, opened, compared, mayLead, at, findings: r.report.findings.map((x) => [`${x.severity} at ${x.file_path}:${x.line_number}`, ...x.notes]) };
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
      "a.ts:3": {}, "a.ts:4": minor, "a.ts:6": { ...minor, effect: "weak_check", consequence: "", fix: "" }, "a.ts:9": olderAt(9), "a.ts:12": { verdict: "refuted", reason: 'a.ts:11 "operation 11" stops the input first.' }, "a.ts:15": { duplicate_of: "k1", effect: undefined, same_fix: "Check the input once in the shared guard." },
    });
    expect(opened).toContain(RECONCILE_ROLE);
    expect(r.verdicts.find((v) => v.id === "k5")?.verdict).toBe("refuted");
    expect(compared).toEqual(["k1", "k2"]);
    expect(findings).toEqual([["major at a.ts:3"], ["minor at a.ts:4"]]);
    expect(JSON.stringify([r.report, r.submission])).not.toContain("Problem at a.ts:6");
    expect(r.verdicts.find((v) => v.id === "k3")).toMatchObject({ verdict: "confirmed", outcome: "no_action", folded_into: null, title: "Problem at a.ts:6" });
    expect(at("verdict").find((e) => e.id === "k3")).toMatchObject({ verdict: "confirmed", effect: "weak_check" });
    expect(at("placed").find((e) => e.id === "k3")).toMatchObject({ group: "hidden", rule: "no_action" });
  });

  it("tells the reconciler which ones may lead by the floor the review runs at", async () => {
    const problems = { "a.ts:3": { confidence: 0.8 }, "a.ts:20": { confidence: 0.9 } };
    expect((await review(problems)).mayLead).toEqual(["k1", "k2"]);
    expect((await review(problems, { confidenceFloor: 0.85 })).mayLead).toEqual(["k2"]);
  });

  // Both are surer than the review asks for, and the first not as sure as its lens asks for.
  it.each([
    { from: "manifest", inBrief: false },
    { from: "finder's brief", inBrief: true },
  ])("lets no problem lead that is unsure for its own lens, by the floor in the $from", async ({ inBrief }) => {
    const problems = { "a.ts:3": { confidence: 0.8 }, "a.ts:20": { confidence: 0.8 } };
    const compare = (lead: string, also: string[]) => review(problems, { lens: { at: ["a.ts:3"], confidenceFloor: 0.9, inBrief }, groups: [{ lead, also, ...MISSING }] });
    const refused = await compare("k1", ["k2"]);
    expect(refused.mayLead).toEqual(["k2"]);
    expect(refused.findings).toEqual([["major at a.ts:20"]]);
    expect(refused.r.report.possible.map((x) => `${x.file_path}:${x.line_number}`)).toEqual(["a.ts:3"]);
    expect(refused.at("merged")).toEqual([]);
    const taken = await compare("k2", ["k1"]);
    expect(taken.findings).toEqual([["major at a.ts:20", "Also at line 3"]]);
    expect(taken.at("merged").map(({ id, into, by }) => [id, into, by])).toEqual([["k1", "k2", "reconcile"]]);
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

  // k1, k2 and k1001 are one mistake, and `others` are in no group. Each scanner's
  // refutation names a file that is not there. Only the report's own check sees
  // that, and it asks the verifier of that batch again, who may then say more of
  // another problem: `corrected`. `times`: how often it is asked again until it
  // names the right file. Each file is a batch of its own: a.ts has k1 and k2, and
  // b.ts has k1001.
  const others = ["a.ts:22", "a.ts:24", "a.ts:26", "a.ts:28", "b.ts:12", "b.ts:16", "b.ts:20", "b.ts:22", "b.ts:24", "c.ts:9"];
  const askedAgain = (suspects: string[], corrected: Record<string, Partial<VerifyVerdict>> = {}, { times = 1, ...script }: Pick<Script, "leaves" | "missing"> & { times?: number } = {}) => review(
    Object.fromEntries(["a.ts:3", "a.ts:4", "b.ts:5", ...others].map((at) => [at, minor])),
    {
      ...script,
      scanners: suspects.map((file, i) => scanner(file, `c${i + 1}`)),
      groups: [{ lead: "k1", also: ["k2", "k1001"], ...MISSING }],
      verify: (answer, role) => {
        const time = Number(/:assembly(\d+)$/.exec(role)?.[1] ?? 0);
        for (const v of answer.verdicts) Object.assign(v, v.id.startsWith("c") ? { verdict: "refuted", file_path: time === times ? suspects[Number(v.id.slice(1)) - 1] : "missing.ts" } : time === 1 ? corrected[v.id] : {});
      },
    },
  );
  // What the report says of the three. The others stay as they were.
  const ofTheGroup = ({ findings }: Awaited<ReturnType<typeof review>>): string[][] => {
    const alone = others.map((at) => `minor at ${at}`);
    expect(findings.filter((f) => alone.includes(f[0]!))).toEqual(alone.map((place) => [place]));
    return findings.filter((f) => !alone.includes(f[0]!));
  };
  // Who folded each problem away, by the ledger. verdicts.json gives the
  // reconciler's reason for its own folds, and the verifier's for the rest.
  const mergedBy = ({ r, at }: Awaited<ReturnType<typeof review>>): string[] => {
    const merged = at("merged").map(({ id, into, by }) => `${id} > ${into} by ${by}`);
    expect(r.verdicts.filter((v) => v.outcome === "duplicate").map((v) => `${v.id} > ${v.folded_into} by ${v.reason === `merged with ${v.folded_into}: ${MISSING.cause}` ? "reconcile" : "verify"}`)).toEqual(merged);
    return merged;
  };

  it.each([
    { name: "its own batch", suspect: "a.ts", again: "verifier:1:assembly1" },
    { name: "another batch", suspect: "b.ts", again: "verifier:2:assembly1" },
  ])("keeps a group and its places when the verifier of $name is asked again", async ({ suspect, again }) => {
    const reviewed = await askedAgain([suspect]);
    expect(reviewed.opened.filter((role) => role.includes(":assembly"))).toEqual([again]);
    expect(ofTheGroup(reviewed)).toEqual([["minor at a.ts:3", "Also at line 4", "Also at b.ts:5"]]);
    // The grouping is never put down to the verifier.
    expect(reviewed.at("verdict").filter((e) => e.duplicate_of !== null)).toEqual([]);
    expect(mergedBy(reviewed)).toEqual(["k2 > k1 by reconcile", "k1001 > k1 by reconcile"]);
  });

  // The reconciler compared the places, the problems and the fixes as they were before.
  const anotherFix = { fix: "Release the lock when the call fails." };
  const anotherProblem = { problem: "The call holds the lock while it waits." };
  it.each<{ name: string; suspect?: string; corrected: Record<string, Partial<VerifyVerdict>>; times?: number; findings: string[][]; merged: string[] }>([
    { name: "a copy that moved", corrected: { k2: { line_number: 12 } }, findings: [["minor at a.ts:3", "Also at b.ts:5"], ["minor at a.ts:12"]], merged: ["k1001 > k1 by reconcile"] },
    { name: "a copy that covers more lines", corrected: { k2: { line_end: 8 } }, findings: [["minor at a.ts:3", "Also at b.ts:5"], ["minor at a.ts:4"]], merged: ["k1001 > k1 by reconcile"] },
    { name: "a copy that needs another fix", corrected: { k2: anotherFix }, findings: [["minor at a.ts:3", "Also at b.ts:5"], ["minor at a.ts:4"]], merged: ["k1001 > k1 by reconcile"] },
    { name: "a copy that has another problem", corrected: { k2: anotherProblem }, findings: [["minor at a.ts:3", "Also at b.ts:5"], ["minor at a.ts:4"]], merged: ["k1001 > k1 by reconcile"] },
    { name: "a copy in the other batch that needs another fix", suspect: "b.ts", corrected: { k1001: anotherFix }, findings: [["minor at a.ts:3", "Also at line 4"], ["minor at b.ts:5"]], merged: ["k2 > k1 by reconcile"] },
    // Nobody asked again about k1001, so its answer still has the old link.
    { name: "every copy of a lead that moved", corrected: { k1: { line_number: 14 } }, findings: [["minor at a.ts:4"], ["minor at a.ts:14"], ["minor at b.ts:5"]], merged: [] },
    { name: "every copy of a lead that needs another fix", corrected: { k1: anotherFix }, findings: [["minor at a.ts:3"], ["minor at a.ts:4"], ["minor at b.ts:5"]], merged: [] },
    { name: "every copy of a lead that has another problem", corrected: { k1: anotherProblem }, findings: [["minor at a.ts:3"], ["minor at a.ts:4"], ["minor at b.ts:5"]], merged: [] },
    // The verifier now says itself that k2 repeats k1, which names no place.
    { name: "a copy that moved, which the verifier then folds itself", corrected: { k2: { line_number: 5, duplicate_of: "k1" } }, findings: [["minor at a.ts:3", "Also at b.ts:5"]], merged: ["k2 > k1 by verify", "k1001 > k1 by reconcile"] },
    { name: "the same copy when asked once more, shown what it said", corrected: { k2: { line_number: 5, duplicate_of: "k1" } }, times: 2, findings: [["minor at a.ts:3", "Also at b.ts:5"]], merged: ["k2 > k1 by verify", "k1001 > k1 by reconcile"] },
    // It says so of the very two that the reconciler put together.
    { name: "a copy that the verifier then folds itself, where it was", corrected: { k2: { duplicate_of: "k1" } }, findings: [["minor at a.ts:3", "Also at b.ts:5"]], merged: ["k2 > k1 by verify", "k1001 > k1 by reconcile"] },
    { name: "that copy too when asked once more, shown what it said", corrected: { k2: { duplicate_of: "k1" } }, times: 2, findings: [["minor at a.ts:3", "Also at b.ts:5"]], merged: ["k2 > k1 by verify", "k1001 > k1 by reconcile"] },
    { name: "nothing when only the words around them change", corrected: { k1: { title: "The first call" }, k2: { consequence: "The second caller gets any row.", line_end: 4 } }, findings: [["minor at a.ts:3", "Also at line 4", "Also at b.ts:5"]], merged: ["k2 > k1 by reconcile", "k1001 > k1 by reconcile"] },
  ])("takes out of a group, after its verifier is asked again, $name", async ({ suspect = "a.ts", corrected, times, findings, merged }) => {
    const reviewed = await askedAgain([suspect], corrected, { times });
    expect(reviewed.opened.filter((role) => role.includes(":assembly"))).toHaveLength(times ?? 1);
    expect(ofTheGroup(reviewed)).toEqual(findings);
    expect(mergedBy(reviewed)).toEqual(merged);
  });

  // The verifier of a.ts has answered again when another leaves its boundary, and
  // nobody is asked after that. So the last answers before it are what stands.
  it.each<{ name: string; leaves: "b.ts" | "c.ts"; corrected: Record<string, Partial<VerifyVerdict>>; findings: string[][]; merged: string[] }>([
    { name: "keeps a group whole", leaves: "c.ts", corrected: {}, findings: [["minor at a.ts:3", "Also at line 4", "Also at b.ts:5"]], merged: ["k2 > k1 by reconcile", "k1001 > k1 by reconcile"] },
    { name: "keeps a copy of its own in the group", leaves: "b.ts", corrected: {}, findings: [["minor at a.ts:3", "Also at line 4", "Also at b.ts:5"]], merged: ["k2 > k1 by reconcile", "k1001 > k1 by reconcile"] },
    { name: "takes every copy out of a group whose lead moved", leaves: "c.ts", corrected: { k1: { line_number: 14 } }, findings: [["minor at a.ts:4"], ["minor at a.ts:14"], ["minor at b.ts:5"]], merged: [] },
  ])("$name when the verifier of $leaves, asked again after another, leaves its boundary", async ({ leaves, corrected, findings, merged }) => {
    const second = leaves === "b.ts" ? "verifier:2:assembly1" : "verifier:3:assembly1";
    const reviewed = await askedAgain(["a.ts", leaves], corrected, { leaves: second, missing: ["the reviewer left its boundary", expect.stringMatching(/^candidates c2 were not verified: /)] });
    expect(reviewed.opened.filter((role) => role.includes(":assembly"))).toEqual(["verifier:1:assembly1", second]);
    expect(ofTheGroup(reviewed)).toEqual(findings);
    expect(mergedBy(reviewed)).toEqual(merged);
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
