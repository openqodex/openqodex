// The end of a staged review: the place of every candidate, and the report, the
// saved submission and the rows of verdicts.json that follow from it.
//
// Failures guarded, written before the code:
//  1. A candidate ends in the wrong place, or the rule that is named is not
//     why. The table below has one row per way a candidate can end.
//  2. The report, verdicts.json and the ledger's places tell different
//     stories of one candidate (`contradictions`, checked on every row).
//  3. A duplicate names no survivor, or one that was itself folded away: along
//     a chain, in either direction of a link, or by the same place and title.
//  4. Candidates that name each other as duplicates hang the review, or fold
//     each other away until none is shown.
//  5. A folded major leaves its minor survivor minor, so the review passes, or
//     a replay of the saved submission does not block where the review did.
//     The severity of a note reaches a finding.
//  6. Two candidates that look alike (one title, one file, one confidence) are
//     taken for each other: one gets the other's place or line.
//  7. The order the candidates arrive in changes the report, or which one of
//     two equals is kept.
//  8. A verifier quotes a secret, and its note lands among the findings, or the
//     secret is printed.
//  9. Something the report also carries is lost or out of order: the lines a
//     dropped candidate gets, the notes, what no verifier checked.
// 10. An answer that breaks a rule is not put down to its candidate, so the
//     wrong verifier is asked again.
// 11. The input is changed: a verdict, a candidate, the config or the scan.
// 12. A confirmed problem older than the change blocks, or stands among the
//     findings or the possible issues, whatever its tier, confidence or
//     severity. Or it takes a finding of the change away with it.
// 13. An older problem is lost: a confirmed one is not listed, two that are one
//     problem are counted twice, or its row and its place do not say why.
// 14. A problem whose cause is open blocks, is called unsure, or is shown
//     without the open question.
// 15. A replay of the saved submission blocks on either of them, a note
//     included, or a scanner's candidate among them is left without a
//     disposition.
// 16. The word that the old code had it hides a problem nobody settled: it is
//     in no list. Or it stands for the reason a problem was disproved.
// 17. A problem that never counted is put down to the severity threshold, though
//     another one stands for it, and the report's count does not hold it.
// 18. A possible or an older issue loses the lines of what was folded into it.
//     Or a shown one gets the lines of a problem that has its own place.
// 19. A problem of a disabled rule that nobody settled is traced all the same.
// 20. A problem that asks nothing of the developer (a check that proves too
//     little, a misled reader, no failure) is listed, counted, traced or
//     replayed, takes the slot of a note, or breaks the review because its
//     verifier gave it no fix. Or its row and its place do not say why.
// 21. A problem to act on is hidden by its effect: a scanner's, a security
//     one, a critical or major one, a broken written rule, a declared design,
//     an older one, or one from before verdicts named an effect.
// 22. A problem that names one nobody has to act on as its twin is hidden with
//     it.
// 23. A place of a repeated mistake is lost: one in another file, or the
//     lead's own when a copy of it is the one that is shown. Or the mistake is
//     listed once per place, because its lead alone is a trifle.
// 24. A copy that is not sure, is a note or has an open cause makes a trifle
//     that leads it a finding.
// 25. A copy lowers the severity that a worse one before it gave their lead.
//     Or a milder note in the lead's place is shown in its stead.
// 26. What the severity threshold hides is counted but not handed on for a
//     merge with another reviewer's report, or it has a severity that is not
//     its own, passes for a problem a reviewer raised, or prints a secret.
import { describe, expect, it } from "vitest";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { assembleStagedReport, type StagedAssemblyInput, type StagedCandidate } from "./assemble.js";
import { checkSubmission, SUPPRESSION_RULE } from "./finalize.js";
import { fingerprintSecrets } from "./redact.js";
import { contradictions, makeChange, makeConfig, makeManifest, makeScan } from "./test-fixtures.js";
import type { Candidate, Config, FindCandidate, Severity, VerifyEffect, VerifyVerdict } from "./types.js";

const LINES = Array.from({ length: 400 }, (_, i) => i + 1);
const change = makeChange({
  files: ["a.ts", "b.ts"].map((path) => ({ path, status: "modified", oldPath: null, binary: false })),
  changedPaths: ["a.ts", "b.ts"],
  coverage: new Map([["a.ts", makeLineSet(LINES)], ["b.ts", makeLineSet(LINES)]]),
});

type Rest = Partial<Omit<StagedCandidate, "candidate" | "answer">> & { rank?: number };
const answer = (id: string, n: number, said: Partial<VerifyVerdict> | null, rank: number): Pick<StagedCandidate, "answer"> => said === null ? {} : {
  answer: {
    by: "verifier:u1:1",
    rank,
    verdict: { id, verdict: "confirmed", reason: `Reason ${n}.`, severity: "major", category: "bug", confidence: 0.9, file_path: "a.ts", line_number: n * 10, title: `Problem ${n}`, problem: "The check is gone.", consequence: "Bad input gets in.", fix: "Put the check back.", tier: "finding", ...said },
  },
};
// The finder's candidate k<n>, raised on line n * 10 of a.ts. `said` is what
// the verifier changed of its answer, a confirmed major at 0.9 confidence;
// null when no verifier answered.
const k = (n: number, said: Partial<VerifyVerdict> | null = {}, { rank = n, raised, ...rest }: Rest & { raised?: Partial<FindCandidate> } = {}): StagedCandidate => ({
  candidate: {
    id: `k${n}`, kind: "finder", foundBy: ["finder:u1:all"],
    candidate: { severity: "major", category: "bug", confidence: 0.8, file_path: "a.ts", line_number: n * 10, title: `Problem ${n}`, claim: `Problem ${n}, says the finder.`, evidence: [{ file_path: "a.ts", line_number: n * 10, quote: "code" }], ...raised },
  },
  ...answer(`k${n}`, n, said, rank),
  ...rest,
});
// The scanner's candidate c<n>, on the same lines.
const c = (n: number, said: Partial<VerifyVerdict> | null = {}, { rank = 100 + n, raised, ...rest }: Rest & { raised?: Partial<Candidate> } = {}): StagedCandidate => ({
  candidate: {
    id: `c${n}`, kind: "scanner",
    candidate: { id: `c${n}`, token: `ruff:X${n}`, source: "ruff", ruleId: `X${n}`, filePath: "a.ts", lineStart: n * 10, lineEnd: n * 10, severity: "high", reviewSeverity: "major", message: `Lint ${n}`, reference: null, ...raised },
  },
  ...answer(`c${n}`, n, said, rank),
  ...rest,
});
// The same finding as k<n> to the report: its place and its title.
const like = (n: number, said: Partial<VerifyVerdict> = {}): Partial<VerifyVerdict> => ({ line_number: n * 10, title: `Problem ${n}`, ...said });
const note = (said: Partial<VerifyVerdict> = {}): Partial<VerifyVerdict> => ({ tier: "observation", ...said });
// A problem the old code already had, and one nobody can tell the cause of.
const older = (said: Partial<VerifyVerdict> = {}): Partial<VerifyVerdict> => ({ cause: "already_there", ...said });
const open = (said: Partial<VerifyVerdict> = {}): Partial<VerifyVerdict> => ({ cause: "cannot_tell", ...said });
// A true one that asks nothing of the developer.
const harmless = (said: Partial<VerifyVerdict> = {}): Partial<VerifyVerdict> => ({ severity: "minor", effect: "weak_check", ...said });

type Over = Partial<Omit<StagedAssemblyInput, "config" | "candidates">> & { config?: Partial<Config> };
// A major blocks and anything under a minor is hidden, unless told otherwise.
function inputOf(candidates: StagedCandidate[], { config, ...over }: Over = {}): StagedAssemblyInput {
  return {
    change,
    scan: makeScan({ candidates: candidates.flatMap(({ candidate }) => (candidate.kind === "scanner" ? [candidate.candidate] : [])), scanners: [], secretFingerprints: [] }),
    manifest: makeManifest(change, { lenses: [{ name: "shape", confidenceFloor: 0.7 }, { name: "strict", confidenceFloor: 0.85 }] }),
    config: makeConfig({ blockOnSeverity: "major", severityThreshold: "minor", ...config }),
    summary: "Reviewed units u1.",
    candidates,
    dropped: [],
    lineCount: () => 400,
    notes: [],
    coverageNotes: [],
    incomplete: false,
    generatedAt: "2026-12-26T00:00:00.000Z",
    ...over,
  };
}
function assemble(candidates: StagedCandidate[], over: Over = {}) {
  const input = inputOf(candidates, over);
  const r = assembleStagedReport(input);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  expect(contradictions({ ...r, rejected: input.dropped.length })).toEqual([]);
  expect(r.hidden).toHaveLength(r.report.below_threshold);
  return r;
}
type Assembled = ReturnType<typeof assemble>;
const placesOf = (r: Assembled) => Object.fromEntries(r.placements.map((p) => [p.id, [p.group, p.rule, ...("folded_into" in p ? [String(p.folded_into)] : [])].join(" ")]));
const outcomesOf = (r: Assembled) => Object.fromEntries(r.verdicts.map((v) => [v.id, `${v.outcome}${v.folded_into === null ? "" : ` ${v.folded_into}`}`]));
const linesOf = (list: { title: string; severity: string }[] | undefined) => (list ?? []).map((f) => `${f.title} ${f.severity}`);

// What a row shows. A list it leaves out is empty, a verdict it leaves out has
// passed, and nothing is hidden by the severity threshold unless it says so.
type Shows = { findings?: string[]; possible?: string[]; observations?: string[]; older?: string[]; low?: string[]; below?: number; omitted?: number; verdict?: string; places: Record<string, string> };
type Row = { name: string; from: StagedCandidate[]; over?: Over; shows: Shows };

describe("the place of a candidate, one row per way to end", () => {
  const isolated = { unverified: "answer_rejected", isolated: true };
  const gaveUp: Partial<VerifyVerdict> = { verdict: "unresolved", reason: "the verifier exhausted its correction rounds" };
  const unsettled = (said: Partial<VerifyVerdict> = {}): Partial<VerifyVerdict> => ({ verdict: "unresolved", ...said });
  const lens = { raised: { lens: "shape" } };
  const noLens: Over = { config: { disabledRules: ["lens:sh*"] } };
  // Of these the fourth is the least sure, so it is the thirteenth listed.
  const thirteen = Array.from({ length: 13 }, (_, i) => k(i + 1, note({ severity: "minor", ...(i === 3 ? { confidence: 0.75 } : {}) })));
  const shownNotes = (ns: number[]) => Object.fromEntries(ns.map((n) => [`k${n}`, "observation confirmed"]));

  const rows: Row[] = [
    // Confirmed problems, by severity.
    { name: "a problem at the block severity is a finding and blocks", from: [k(1)], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed" } } },
    { name: "a problem under the block severity is a finding and does not block", from: [k(1, { severity: "minor" })], shows: { findings: ["Problem 1 minor"], places: { k1: "finding confirmed" } } },
    { name: "a problem under the severity threshold is hidden and counted", from: [k(1, { severity: "nitpick" })], shows: { below: 1, places: { k1: "hidden below_threshold" } } },
    { name: "a problem that blocks is shown even under the severity threshold", from: [k(1)], over: { config: { severityThreshold: "critical" } }, shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed" } } },
    { name: "a critical problem blocks nothing when no severity does", from: [k(1, { severity: "critical" })], over: { config: { blockOnSeverity: null } }, shows: { findings: ["Problem 1 critical"], places: { k1: "finding confirmed" } } },
    { name: "a suppression comment the change adds is a finding at any severity", from: [c(1, { severity: "info" }, { raised: { ruleId: SUPPRESSION_RULE, token: `ruff:${SUPPRESSION_RULE}` } })], shows: { findings: ["Problem 1 info"], places: { c1: "finding confirmed" } } },

    // Confirmed problems under the confidence floor.
    { name: "a problem a little under the floor is a possible issue and never blocks", from: [k(1, { confidence: 0.5, severity: "critical" })], shows: { possible: ["Problem 1 critical"], places: { k1: "possible below_floor" } } },
    { name: "a problem under 0.5 confidence is only traced", from: [k(1, { confidence: 0.49 })], shows: { low: ["Problem 1 0.49 of 0.7"], places: { k1: "low_confidence below_floor" } } },
    { name: "a possible issue under the severity threshold is only traced", from: [k(1, { confidence: 0.6, severity: "nitpick" })], shows: { low: ["Problem 1 0.6 of 0.7"], places: { k1: "low_confidence below_floor" } } },
    { name: "the higher floor of its lens makes a problem a possible issue", from: [k(1, { confidence: 0.8 }, { raised: { lens: "strict" } })], shows: { possible: ["Problem 1 major"], places: { k1: "possible below_floor" } } },
    { name: "the caller's lower floor makes a problem a finding", from: [k(1, { confidence: 0.6 })], over: { confidenceFloor: 0.6 }, shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed" } } },

    // Notes (observation tier).
    { name: "a note is an observation and never blocks", from: [k(1, note())], shows: { observations: ["Problem 1 major"], places: { k1: "observation confirmed" } } },
    { name: "a finder's note is shown under the severity threshold", from: [k(1, note({ severity: "info" }))], shows: { observations: ["Problem 1 info"], places: { k1: "observation confirmed" } } },
    { name: "a scanner's note under the severity threshold is hidden and counted", from: [c(1, note({ severity: "nitpick" }))], shows: { below: 1, places: { c1: "hidden below_threshold" } } },
    { name: "a scanner's note at the severity threshold is an observation", from: [c(1, note({ severity: "minor" }))], shows: { observations: ["Problem 1 minor"], places: { c1: "observation confirmed" } } },
    {
      name: "a scanner's note that breaks a written rule is shown under the severity threshold",
      from: [c(1, note({ severity: "nitpick", rule: { file: "STYLE.md", heading: null, quote: "Name every query parameter" } }))],
      over: { instructionFiles: [{ path: "STYLE.md", text: "Name every query parameter.", source: "work tree" }] },
      shows: { observations: ["Problem 1 nitpick"], places: { c1: "observation confirmed" } },
    },
    {
      name: "the note after the twelfth, the least sure one, is left out and counted, and keeps its duplicate",
      from: [...thirteen, k(14, { confidence: 0.6, duplicate_of: "k4" })],
      shows: {
        observations: [1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((n) => `Problem ${n} minor`),
        omitted: 1,
        places: { ...shownNotes([1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13]), k4: "hidden observation_omitted", k14: "hidden duplicate k4" },
      },
    },
    {
      name: "a note does not fold into the one it names when that one is left out",
      from: [...thirteen, k(14, note({ duplicate_of: "k4" }))],
      shows: {
        observations: ["Problem 14 major", ...[1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `Problem ${n} minor`)],
        omitted: 2,
        places: { ...shownNotes([1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 14]), k4: "hidden observation_omitted", k13: "hidden observation_omitted" },
      },
    },
    {
      name: "a duplicate note that shifts into the top twelve after an earlier fold is not shown twice",
      from: [
        ...Array.from({ length: 12 }, (_, i) => k(i + 1, note({ severity: "minor", ...(i === 1 || i === 2 ? { duplicate_of: "k1" } : {}) }))),
        k(13, note({ severity: "minor", confidence: 0.75 })),
        k(14, note({ severity: "minor", confidence: 0.75, duplicate_of: "k13" })),
      ],
      shows: {
        observations: [1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((n) => `Problem ${n} minor`),
        places: { ...shownNotes([1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]), k2: "hidden duplicate k1", k3: "hidden duplicate k1", k14: "hidden duplicate k13" },
      },
    },
    {
      name: "a higher-severity duplicate note folds cleanly once its target shifts into the top twelve",
      from: [
        ...Array.from({ length: 12 }, (_, i) => k(i + 1, note({ severity: "minor", ...(i === 1 || i === 2 ? { duplicate_of: "k1" } : {}) }))),
        k(13, note({ severity: "minor", confidence: 0.75 })),
        k(14, note({ severity: "major", duplicate_of: "k13" })),
      ],
      shows: {
        observations: [1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((n) => `Problem ${n} minor`),
        places: { ...shownNotes([1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]), k2: "hidden duplicate k1", k3: "hidden duplicate k1", k14: "hidden duplicate k13" },
      },
    },
    { name: "a note gives way to the finding that is its duplicate", from: [k(1, note()), k(2, { duplicate_of: "k1" })], shows: { findings: ["Problem 2 major"], verdict: "blocked", places: { k1: "hidden duplicate null", k2: "finding confirmed" } } },
    { name: "a note stays when the finding that names it is under the severity threshold", from: [k(1, note()), k(2, { severity: "nitpick", duplicate_of: "k1" })], shows: { observations: ["Problem 1 major"], below: 1, places: { k1: "observation confirmed", k2: "hidden below_threshold" } } },
    { name: "a note under the floor is only traced, with its reason", from: [k(1, note({ confidence: 0.6 }))], shows: { low: ["Problem 1 0.6 of 0.7, observation under the floor"], places: { k1: "low_confidence below_floor" } } },
    { name: "a note under 0.5 confidence is traced once, with its reason", from: [k(1, note({ confidence: 0.4, severity: "nitpick" }))], shows: { low: ["Problem 1 0.4 of 0.7, observation under the floor"], places: { k1: "low_confidence below_floor" } } },

    { name: "a note of a disabled rule is hidden and not counted", from: [k(1, note(), lens)], over: noLens, shows: { places: { k1: "hidden rule_disabled" } } },
    { name: "a note under the floor keeps its trace beside the possible issue it names", from: [k(1, { confidence: 0.6 }), k(2, note({ confidence: 0.6, duplicate_of: "k1" }))], shows: { possible: ["Problem 1 major"], low: ["Problem 2 0.6 of 0.7, observation under the floor"], places: { k1: "possible below_floor", k2: "low_confidence below_floor" } } },

    // Candidates no verifier could settle.
    { name: "an unsettled problem raised at 0.6 is a possible issue and never blocks", from: [k(1, unsettled(), { raised: { confidence: 0.6, severity: "critical" } })], shows: { possible: ["Problem 1 critical"], places: { k1: "possible unresolved" } } },
    { name: "an unsettled problem raised under 0.6 is only traced", from: [k(1, unsettled(), { raised: { confidence: 0.59 } })], shows: { low: ["Problem 1 0.59 of 0.7, unresolved by the verifier"], places: { k1: "low_confidence unresolved" } } },
    { name: "an unsettled problem a finding already names is its duplicate", from: [k(1), k(2, unsettled(), { raised: { line_number: 10, title: "Problem 1" } })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1" } } },
    { name: "an unsettled problem an unsettled one already names is its duplicate", from: [k(1, unsettled()), k(2, unsettled(), { raised: { line_number: 10, title: "Problem 1" } })], shows: { possible: ["Problem 1 major"], places: { k1: "possible unresolved", k2: "hidden duplicate k1" } } },
    { name: "an unsettled problem named by a problem that was folded away is the survivor's duplicate", from: [k(1), k(2, { duplicate_of: "k1" }), k(3, unsettled(), { raised: { line_number: 20, title: "Problem 2" } })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1", k3: "hidden duplicate k1" } } },
    { name: "an unsettled problem of a disabled rule is hidden, however unsure its finder was", from: [k(1, unsettled(), lens), k(2, unsettled(), { raised: { lens: "shape", confidence: 0.5 } })], over: noLens, shows: { places: { k1: "hidden rule_disabled", k2: "hidden rule_disabled" } } },

    // Candidates that were disproved, or that no verdict counts for.
    { name: "a disproved problem is hidden", from: [k(1, { verdict: "refuted" })], shows: { places: { k1: "hidden refuted" } } },
    { name: "a disproved scanner candidate is hidden", from: [c(1, { verdict: "refuted" })], shows: { places: { c1: "hidden refuted" } } },
    { name: "a problem whose verifier ran out of time is traced as not verified", from: [k(1, null, { unverified: "deadline_timeout" })], over: { incomplete: true }, shows: { low: ["Problem 1 0.8 of 0.7, not verified"], verdict: "incomplete", places: { k1: "not_verified deadline_timeout" } } },
    { name: "a verdict that no longer counts leaves its problem not verified", from: [k(1, {}, { unverified: "boundary_breach" })], over: { incomplete: true }, shows: { low: ["Problem 1 0.8 of 0.7, not verified"], verdict: "incomplete", places: { k1: "not_verified boundary_breach" } } },
    { name: "a scanner candidate whose verifier left its boundary is not reviewed", from: [c(1, null, { unverified: "boundary_breach" })], over: { incomplete: true }, shows: { verdict: "incomplete", places: { c1: "not_verified boundary_breach" } } },
    { name: "a scanner candidate whose verifier ran out of time is not reviewed at any severity", from: [c(1, null, { unverified: "deadline_timeout", raised: { reviewSeverity: "nitpick" } })], over: { incomplete: true }, shows: { verdict: "incomplete", places: { c1: "not_verified deadline_timeout" } } },
    { name: "a candidate without an answer or a cause is not verified either", from: [k(1, null), c(1, null)], over: { incomplete: true }, shows: { low: ["Problem 1 0.8 of 0.7, not verified"], verdict: "incomplete", places: { k1: "not_verified reviewer_failed", c1: "not_verified reviewer_failed" } } },
    { name: "a scanner candidate given up on alone is not reviewed, and blocks at its own severity", from: [c(1, gaveUp, isolated)], shows: { verdict: "blocked", places: { c1: "not_verified answer_rejected" } } },
    { name: "a scanner candidate given up on alone is hidden under the severity threshold", from: [c(1, gaveUp, { ...isolated, raised: { reviewSeverity: "nitpick" } })], shows: { below: 1, places: { c1: "hidden below_threshold" } } },
    { name: "a problem of a disabled rule is hidden and not counted", from: [k(1, {}, lens)], over: noLens, shows: { places: { k1: "hidden rule_disabled" } } },

    // Problems older than the change. Every kind of verdict has a row.
    { name: "a problem this change caused is a finding, as one from before causes were named", from: [k(1, { cause: "this_change" })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed" } } },
    { name: "an older problem is listed apart and never blocks", from: [k(1, older({ severity: "critical" }))], shows: { older: ["Problem 1 critical"], places: { k1: "hidden already_there" } } },
    { name: "a scanner's older problem is listed apart and never blocks", from: [c(1, older({ severity: "critical" }))], shows: { older: ["Problem 1 critical"], places: { c1: "hidden already_there" } } },
    { name: "an older problem under the floor and the severity threshold is listed all the same", from: [k(1, older({ confidence: 0.4, severity: "nitpick" }))], shows: { older: ["Problem 1 nitpick"], places: { k1: "hidden already_there" } } },
    { name: "an older note is an older issue, not an observation", from: [k(1, older(note()))], shows: { older: ["Problem 1 major"], places: { k1: "hidden already_there" } } },
    { name: "an older problem that was disproved is hidden for that, and not listed", from: [k(1, older({ verdict: "refuted" })), c(2, older({ verdict: "refuted" }))], shows: { places: { k1: "hidden refuted", c2: "hidden refuted" } } },
    { name: "a problem nobody settled is not lost to the word that it is older", from: [k(1, older(unsettled()), { raised: { severity: "critical" } }), k(2, older(unsettled()), { raised: { confidence: 0.5 } })], shows: { possible: ["Problem 1 critical"], low: ["Problem 2 0.5 of 0.7, unresolved by the verifier"], places: { k1: "possible unresolved", k2: "low_confidence unresolved" } } },
    { name: "a problem nobody settled that is called older is still hidden by its disabled rule", from: [k(1, older(unsettled()), lens)], over: noLens, shows: { places: { k1: "hidden rule_disabled" } } },
    { name: "an older problem of a disabled rule is hidden by the rule, and not listed", from: [k(1, older(), lens)], over: noLens, shows: { places: { k1: "hidden rule_disabled" } } },
    { name: "a word on the cause does not count when the verdict does not", from: [k(1, older(), { unverified: "boundary_breach" }), c(1, older(gaveUp), isolated)], shows: { low: ["Problem 1 0.8 of 0.7, not verified"], verdict: "blocked", places: { k1: "not_verified boundary_breach", c1: "not_verified answer_rejected" } } },
    { name: "two older ones that are one problem are listed once", from: [k(1, older()), k(2, older({ duplicate_of: "k1" }))], shows: { older: ["Problem 1 major"], places: { k1: "hidden already_there", k2: "hidden already_there k1" } } },
    { name: "a chain of older ones is listed once, by its last", from: [k(1, older({ duplicate_of: "k2" })), k(2, older({ duplicate_of: "c3" })), c(3, older())], shows: { older: ["Problem 3 major"], places: { k1: "hidden already_there c3", k2: "hidden already_there c3", c3: "hidden already_there" } } },
    { name: "two older ones in one place with one title are listed once", from: [k(1, older()), k(2, older(like(1)))], shows: { older: ["Problem 1 major"], places: { k1: "hidden already_there", k2: "hidden already_there k1" } } },
    { name: "two older ones that name each other are not both lost", from: [k(1, older({ duplicate_of: "k2" })), k(2, older({ duplicate_of: "k1" }))], shows: { older: ["Problem 1 major"], places: { k1: "hidden already_there", k2: "hidden already_there k1" } } },
    { name: "of two older ones that are one problem the more severe is listed", from: [k(1, older({ severity: "minor" })), k(2, older({ severity: "critical", duplicate_of: "k1" }))], shows: { older: ["Problem 2 critical"], places: { k1: "hidden already_there k2", k2: "hidden already_there" } } },
    { name: "a finding that names an older one still blocks", from: [k(1, older()), k(2, { duplicate_of: "k1" })], shows: { findings: ["Problem 2 major"], older: ["Problem 1 major"], verdict: "blocked", places: { k1: "hidden already_there", k2: "finding confirmed" } } },
    { name: "an older one in the place of a finding neither takes it away nor raises it", from: [k(1, older(like(2, { severity: "critical" }))), k(2, { severity: "minor" })], shows: { findings: ["Problem 2 minor"], older: ["Problem 2 critical"], places: { k1: "hidden already_there", k2: "finding confirmed" } } },
    { name: "an older one that names a finding does not raise it", from: [k(1, { severity: "minor" }), k(2, older({ severity: "critical", duplicate_of: "k1" }))], shows: { findings: ["Problem 1 minor"], older: ["Problem 2 critical"], places: { k1: "finding confirmed", k2: "hidden already_there" } } },

    // Problems nobody can tell the cause of.
    { name: "a sure problem of an open cause is a possible issue and never blocks", from: [k(1, open({ severity: "critical", confidence: 1 }))], shows: { possible: ["Problem 1 critical"], places: { k1: "possible cannot_tell" } } },
    { name: "a scanner's problem of an open cause is a possible issue and never blocks", from: [c(1, open())], shows: { possible: ["Problem 1 major"], places: { c1: "possible cannot_tell" } } },
    { name: "a problem of an open cause a little under the floor is a possible issue for its cause", from: [k(1, open({ confidence: 0.5 }))], shows: { possible: ["Problem 1 major"], places: { k1: "possible cannot_tell" } } },
    { name: "a problem of an open cause under 0.5 confidence is only traced", from: [k(1, open({ confidence: 0.49 }))], shows: { low: ["Problem 1 0.49 of 0.7"], places: { k1: "low_confidence below_floor" } } },
    { name: "a sure problem of an open cause under the severity threshold is hidden and counted, and not called unsure", from: [k(1, open({ severity: "nitpick" }))], shows: { below: 1, places: { k1: "hidden below_threshold" } } },
    { name: "an unsure problem of an open cause under the severity threshold is only traced", from: [k(1, open({ severity: "nitpick", confidence: 0.6 }))], shows: { low: ["Problem 1 0.6 of 0.7"], places: { k1: "low_confidence below_floor" } } },
    { name: "a note of an open cause is still a note", from: [k(1, open(note()))], shows: { observations: ["Problem 1 major"], places: { k1: "observation confirmed" } } },
    { name: "a problem of an open cause and a disabled rule is hidden", from: [k(1, open(), lens)], over: noLens, shows: { places: { k1: "hidden rule_disabled" } } },
    { name: "an open cause does not bring a disproved or an unsettled problem back", from: [k(1, open({ verdict: "refuted" })), k(2, open(unsettled()))], shows: { possible: ["Problem 2 major"], places: { k1: "hidden refuted", k2: "possible unresolved" } } },
    { name: "a problem of an open cause folds into the finding it names, and does not raise it", from: [k(1, { severity: "minor" }), k(2, open({ severity: "critical", duplicate_of: "k1" }))], shows: { findings: ["Problem 1 minor"], places: { k1: "finding confirmed", k2: "hidden duplicate k1" } } },
    { name: "a finding stays when the one it names has an open cause, which becomes its duplicate", from: [k(1, open()), k(2, { duplicate_of: "k1" })], shows: { findings: ["Problem 2 major"], verdict: "blocked", places: { k1: "hidden duplicate k2", k2: "finding confirmed" } } },
    { name: "a problem of an open cause in the place of a finding is its duplicate", from: [k(1, open({ severity: "critical" })), k(2, like(1))], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "hidden duplicate k2", k2: "finding confirmed" } } },
    { name: "two problems of an open cause that are one are listed once", from: [k(1, open()), k(2, open({ severity: "minor", duplicate_of: "k1" })), k(3, open(like(1)))], shows: { possible: ["Problem 1 major"], places: { k1: "possible cannot_tell", k2: "hidden duplicate k1", k3: "hidden duplicate k1" } } },
    { name: "a problem of an open cause that names an older one stands on its own", from: [k(1, older()), k(2, open({ duplicate_of: "k1" }))], shows: { possible: ["Problem 2 major"], older: ["Problem 1 major"], places: { k1: "hidden already_there", k2: "possible cannot_tell" } } },
    { name: "a possible issue takes the rule of the one that is kept", from: [k(1, open({ severity: "minor" })), k(2, like(1, { confidence: 0.6 }))], shows: { possible: ["Problem 1 major"], places: { k1: "hidden duplicate k2", k2: "possible below_floor" } } },
    // Only a finding speaks for one of them. The default output counts notes
    // without naming them, so a problem behind a note would be lost to it.
    { name: "a note in the place of a problem of an open cause is its duplicate", from: [k(1, note({ severity: "critical" })), k(2, open(like(1)))], shows: { possible: ["Problem 1 major"], places: { k1: "hidden duplicate k2", k2: "possible cannot_tell" } } },
    { name: "a note under the floor in the place of a problem of an open cause is its duplicate, with no trace", from: [k(1, open()), k(2, like(1, note({ confidence: 0.6 })))], shows: { possible: ["Problem 1 major"], places: { k1: "possible cannot_tell", k2: "hidden duplicate k1" } } },
    { name: "a note that names a problem of an open cause is its duplicate", from: [k(1, open()), k(2, note({ duplicate_of: "k1" }))], shows: { possible: ["Problem 1 major"], places: { k1: "possible cannot_tell", k2: "hidden duplicate k1" } } },
    { name: "a note that a problem of an open cause names is its duplicate", from: [k(1, note()), k(2, open({ duplicate_of: "k1" }))], shows: { possible: ["Problem 2 major"], places: { k1: "hidden duplicate k2", k2: "possible cannot_tell" } } },
    { name: "a note is the duplicate of a problem of an open cause its links reach through another", from: [k(1, note({ duplicate_of: "k3" })), k(2, open({ duplicate_of: "k3" })), k(3, { severity: "minor", confidence: 0.6 })], shows: { possible: ["Problem 2 major"], places: { k1: "hidden duplicate k2", k2: "possible cannot_tell", k3: "hidden duplicate k2" } } },
    { name: "a note and a problem of an open cause that a finding names are both its duplicates", from: [k(1, open()), k(2, note({ duplicate_of: "k1" })), k(3, { duplicate_of: "k1" })], shows: { findings: ["Problem 3 major"], verdict: "blocked", places: { k1: "hidden duplicate k3", k2: "hidden duplicate k3", k3: "finding confirmed" } } },
    { name: "a finding under the severity threshold does not hide a problem of an open cause in its place", from: [k(1, { severity: "nitpick" }), k(2, open(like(1)))], shows: { possible: ["Problem 1 major"], places: { k1: "hidden duplicate k2", k2: "possible cannot_tell" } } },
    { name: "a note stays beside a problem of an open cause that the severity threshold hides", from: [k(1, note()), k(2, open({ severity: "nitpick", duplicate_of: "k1" }))], shows: { observations: ["Problem 1 major"], below: 1, places: { k1: "observation confirmed", k2: "hidden below_threshold" } } },
    { name: "a problem of an open cause is no finding for the note in its place and the finding that names it", from: [k(1, open({ severity: "nitpick" })), k(2, like(1, note())), k(3, { duplicate_of: "k1" })], shows: { findings: ["Problem 3 major"], observations: ["Problem 1 major"], verdict: "blocked", places: { k1: "hidden duplicate k2", k2: "observation confirmed", k3: "finding confirmed" } } },

    // Duplicates the verifier named.
    { name: "a duplicate is folded into the finding it names", from: [k(1), k(2, { duplicate_of: "k1" })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1" } } },
    { name: "a finder's duplicate is folded into the scanner's finding", from: [k(1, { duplicate_of: "c1" }), c(1)], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "hidden duplicate c1", c1: "finding confirmed" } } },
    { name: "a duplicate of a disproved problem stands on its own", from: [k(1, { verdict: "refuted" }), k(2, { duplicate_of: "k1" })], shows: { findings: ["Problem 2 major"], verdict: "blocked", places: { k1: "hidden refuted", k2: "finding confirmed" } } },
    { name: "a chain of duplicates folds into its last finding", from: [k(1, { duplicate_of: "k2" }), k(2, { duplicate_of: "k3" }), k(3)], shows: { findings: ["Problem 3 major"], verdict: "blocked", places: { k1: "hidden duplicate k3", k2: "hidden duplicate k3", k3: "finding confirmed" } } },
    { name: "a chain passes a link under the floor to reach a finding", from: [k(1, { duplicate_of: "k2" }), k(2, { duplicate_of: "k3", confidence: 0.6 }), k(3)], shows: { findings: ["Problem 3 major"], verdict: "blocked", places: { k1: "hidden duplicate k3", k2: "hidden duplicate k3", k3: "finding confirmed" } } },
    { name: "a finding stays when the one it names is under the floor, which becomes its duplicate", from: [k(1, { confidence: 0.6 }), k(2, { duplicate_of: "k1" })], shows: { findings: ["Problem 2 major"], verdict: "blocked", places: { k1: "hidden duplicate k2", k2: "finding confirmed" } } },
    { name: "two problems that name each other keep the first", from: [k(1, { duplicate_of: "k2" }), k(2, { duplicate_of: "k1" })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1" } } },
    { name: "three problems that name each other in a circle keep the first", from: [k(1, { duplicate_of: "k2" }), k(2, { duplicate_of: "k3" }), k(3, { duplicate_of: "k1" })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1", k3: "hidden duplicate k1" } } },
    { name: "a problem that names one of a circle folds into the first of it", from: [k(1, { duplicate_of: "k3" }), k(2, { duplicate_of: "k3" }), k(3, { duplicate_of: "k2" })], shows: { findings: ["Problem 2 major"], verdict: "blocked", places: { k1: "hidden duplicate k2", k2: "finding confirmed", k3: "hidden duplicate k2" } } },
    { name: "a problem that names itself is a finding", from: [k(1, { duplicate_of: "k1" })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed" } } },
    { name: "two copies that point at each other through a third keep one finding", from: [k(1, { duplicate_of: "k2", severity: "minor" }), k(2, { duplicate_of: "k3" }), k(3, like(1, { severity: "minor" }))], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1", k3: "hidden duplicate k1" } } },

    { name: "a copy that names the copy in its own place folds where that one does", from: [k(1, { duplicate_of: "k2" }), k(2), k(3, like(1, { duplicate_of: "k1" }))], shows: { findings: ["Problem 2 major"], verdict: "blocked", places: { k1: "hidden duplicate k2", k2: "finding confirmed", k3: "hidden duplicate k2" } } },

    // Duplicates of other kinds.
    { name: "the same place and title twice is one finding, the first", from: [k(1), k(2, like(1))], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1" } } },
    { name: "the same place and title twice is one finding, the more severe", from: [k(1, { severity: "minor" }), k(2, like(1))], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "hidden duplicate k2", k2: "finding confirmed" } } },
    { name: "a duplicate of the copy that was not kept names the one that was", from: [k(1, { severity: "minor" }), k(2, like(1)), k(3, { duplicate_of: "k1" })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "hidden duplicate k2", k2: "finding confirmed", k3: "hidden duplicate k2" } } },
    { name: "a finding is kept over a more severe note in its place, at its own severity", from: [k(1, note({ severity: "critical" })), k(2, like(1, { severity: "minor" }))], shows: { findings: ["Problem 1 minor"], places: { k1: "hidden duplicate k2", k2: "finding confirmed" } } },
    { name: "a note that names another finding does not take the one in its place along", from: [k(1), k(2, like(1, note({ duplicate_of: "k3" }))), k(3)], shows: { findings: ["Problem 1 major", "Problem 3 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1", k3: "finding confirmed" } } },
    { name: "a copy of a finding far under the floor has no line of its own", from: [k(1), k(2, like(1, { confidence: 0.4 })), k(3, like(1, note({ confidence: 0.4 })))], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1", k3: "hidden duplicate k1" } } },
    { name: "two notes in one place are one observation", from: [k(1, note()), k(2, like(1, note()))], shows: { observations: ["Problem 1 major"], places: { k1: "observation confirmed", k2: "hidden duplicate k1" } } },
    { name: "two possible issues in one place are one", from: [k(1, { confidence: 0.6 }), k(2, like(1, { confidence: 0.6, severity: "critical" }))], shows: { possible: ["Problem 1 critical"], places: { k1: "hidden duplicate k2", k2: "possible below_floor" } } },
    { name: "a note folds into the note it names, at that note's severity", from: [k(1, note({ severity: "minor" })), k(2, note({ duplicate_of: "k1" }))], shows: { observations: ["Problem 1 minor"], places: { k1: "observation confirmed", k2: "hidden duplicate k1" } } },
    { name: "a possible issue folds into the one it names, whichever is more severe", from: [k(1, { confidence: 0.6, severity: "minor" }), k(2, { confidence: 0.6, duplicate_of: "k1" })], shows: { possible: ["Problem 2 major"], places: { k1: "hidden duplicate k2", k2: "possible below_floor" } } },
    { name: "a possible issue is the duplicate of the nearest finding its links reach", from: [k(1, { duplicate_of: "k3" }), k(2, { duplicate_of: "k4" }), k(3, { confidence: 0.6, duplicate_of: "k4" }), k(4, { confidence: 0.6 })], shows: { findings: ["Problem 1 major", "Problem 2 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "finding confirmed", k3: "hidden duplicate k1", k4: "hidden duplicate k2" } } },
    { name: "a possible issue that a shown note names is the note's duplicate", from: [k(1, note({ duplicate_of: "k2" })), k(2, { confidence: 0.6 })], shows: { observations: ["Problem 1 major"], places: { k1: "observation confirmed", k2: "hidden duplicate k1" } } },
    { name: "a note under the floor folds into the finding it names, with no trace", from: [k(1), k(2, note({ confidence: 0.6, duplicate_of: "k1" }))], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1" } } },
    { name: "a note under the floor that a shown note names is that note's duplicate at any severity", from: [k(1, note({ duplicate_of: "k2" })), k(2, note({ confidence: 0.6, severity: "nitpick" }))], shows: { observations: ["Problem 1 major"], places: { k1: "observation confirmed", k2: "hidden duplicate k1" } } },
    { name: "a finding only a note's severity lifted over the threshold is hidden with the note, and does not absorb its duplicate", from: [k(1, { severity: "nitpick" }), k(2, like(1, note())), k(3, { confidence: 0.4, duplicate_of: "k1" })], shows: { below: 1, low: ["Problem 3 0.4 of 0.7"], places: { k1: "hidden below_threshold", k2: "hidden duplicate k1", k3: "low_confidence below_floor" } } },
    {
      name: "a note stays shown when the finding it names is only lifted over the threshold by a note in its place",
      from: [k(1, { severity: "minor" }), k(2, like(1, note({ severity: "major" }))), k(3, note({ severity: "major", duplicate_of: "k1" }))],
      over: { config: { severityThreshold: "major", blockOnSeverity: null } },
      shows: { observations: ["Problem 3 major"], below: 1, places: { k1: "hidden below_threshold", k2: "hidden duplicate k3", k3: "observation confirmed" } },
    },
    { name: "a possible issue wins over a counted note in its place", from: [k(1, { confidence: 0.6 }), k(2, like(1, note()))], shows: { possible: ["Problem 1 major"], places: { k1: "possible below_floor", k2: "hidden duplicate k1" } } },
    { name: "a possible issue wins over an under-floor note in its place", from: [k(1, { confidence: 0.6 }), k(2, like(1, note({ confidence: 0.6 })))], shows: { possible: ["Problem 1 major"], places: { k1: "possible below_floor", k2: "hidden duplicate k1" } } },
    { name: "a possible issue wins over a low-confidence note in its place", from: [k(1, { confidence: 0.6 }), k(2, like(1, note({ confidence: 0.4 })))], shows: { possible: ["Problem 1 major"], places: { k1: "possible below_floor", k2: "hidden duplicate k1" } } },
    { name: "a counted note wins over a possible issue under the severity threshold in its place", from: [k(1, { confidence: 0.6, severity: "nitpick" }), k(2, like(1, note({ severity: "minor" })))], shows: { observations: ["Problem 1 minor"], places: { k1: "hidden duplicate k2", k2: "observation confirmed" } } },
    { name: "a finding under the severity threshold is the duplicate of the note in its place", from: [k(1, { severity: "nitpick" }), k(2, like(1, note({ severity: "info" })))], shows: { observations: ["Problem 1 nitpick"], places: { k1: "hidden duplicate k2", k2: "observation confirmed" } } },
    { name: "a possible issue under the severity threshold that a finding names is the finding's duplicate", from: [k(1, { duplicate_of: "k2" }), k(2, { confidence: 0.6, severity: "nitpick" })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden duplicate k1" } } },
    { name: "a possible issue under the severity threshold that another one names is that one's duplicate", from: [k(1, { confidence: 0.6, duplicate_of: "k2" }), k(2, { confidence: 0.6, severity: "nitpick" })], shows: { possible: ["Problem 1 major"], places: { k1: "possible below_floor", k2: "hidden duplicate k1" } } },
    { name: "two possible issues in one place under the severity threshold have one trace", from: [k(1, { confidence: 0.6, severity: "nitpick" }), k(2, like(1, { confidence: 0.6, severity: "nitpick" }))], shows: { low: ["Problem 1 0.6 of 0.7"], places: { k1: "low_confidence below_floor", k2: "hidden duplicate k1" } } },
    { name: "a finding under the severity threshold that a shown one names is hidden and counted all the same", from: [k(1, note({ duplicate_of: "k2" })), k(2, { severity: "nitpick" })], shows: { observations: ["Problem 1 major"], below: 1, places: { k1: "observation confirmed", k2: "hidden below_threshold" } } },
    { name: "a possible issue in the place of a finding under the severity threshold is hidden with it", from: [k(1, { severity: "nitpick" }), k(2, like(1, { severity: "nitpick", confidence: 0.6 }))], shows: { below: 1, places: { k1: "hidden below_threshold", k2: "hidden below_threshold" } } },

    // Problems that ask nothing of the developer, beside others. The table of
    // effects below has one row per effect and per reason to act all the same.
    { name: "a problem that names one nobody has to act on stands on its own", from: [k(1, harmless()), k(2, { severity: "minor", effect: "wrong_result", duplicate_of: "k1" })], shows: { findings: ["Problem 2 minor"], places: { k1: "hidden no_action", k2: "finding confirmed" } } },
    { name: "a scanner's problem that names one nobody has to act on stands on its own", from: [k(1, harmless()), c(1, { duplicate_of: "k1" })], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "hidden no_action", c1: "finding confirmed" } } },
    { name: "a problem nobody has to act on is hidden for that, whatever it names", from: [k(1), k(2, harmless({ duplicate_of: "k1" }))], shows: { findings: ["Problem 1 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden no_action" } } },
    { name: "a chain ends at a problem nobody has to act on", from: [k(1), k(2, harmless({ duplicate_of: "k1" })), k(3, { duplicate_of: "k2" })], shows: { findings: ["Problem 1 major", "Problem 3 major"], verdict: "blocked", places: { k1: "finding confirmed", k2: "hidden no_action", k3: "finding confirmed" } } },
    { name: "a problem in the place of one nobody has to act on is a finding", from: [k(1, harmless()), k(2, like(1, { severity: "minor" }))], shows: { findings: ["Problem 1 minor"], places: { k1: "hidden no_action", k2: "finding confirmed" } } },
    { name: "an unsettled problem in the place of one nobody has to act on stays open", from: [k(1, harmless()), k(2, unsettled(), { raised: { line_number: 10, title: "Problem 1" } })], shows: { possible: ["Problem 1 major"], places: { k1: "hidden no_action", k2: "possible unresolved" } } },
    { name: "a note nobody has to act on takes none of the twelve places", from: thirteen.map((one, i) => (i === 0 ? k(1, note(harmless())) : one)), shows: { observations: [2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 4].map((n) => `Problem ${n} minor`), places: { ...shownNotes([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]), k1: "hidden no_action" } } },

    // Look-alikes: one title, one file and one confidence on two lines.
    { name: "a duplicate is not put down to the trace of its look-alike", from: [k(1, { confidence: 0.4 }), k(2, { confidence: 0.4, title: "Problem 1" }), k(3, { duplicate_of: "k2" })], shows: { findings: ["Problem 3 major"], low: ["Problem 1 0.4 of 0.7"], verdict: "blocked", places: { k1: "low_confidence below_floor", k2: "hidden duplicate k3", k3: "finding confirmed" } } },
    { name: "a traced problem is not put down to the unsettled one shown in its place", from: [k(1, { confidence: 0.6, severity: "nitpick" }), k(2, unsettled(), { raised: { line_number: 10, title: "Problem 1" } })], shows: { possible: ["Problem 1 major"], low: ["Problem 1 0.6 of 0.7"], places: { k1: "low_confidence below_floor", k2: "possible unresolved" } } },
  ];

  it.each(rows)("$name", ({ from, over, shows }) => {
    const r = assemble(from, over);
    const { report } = r;
    expect({
      findings: linesOf(report.findings),
      possible: linesOf(report.possible),
      observations: linesOf(report.observations),
      older: linesOf(report.pre_existing),
      low: report.low_confidence.map((l) => `${l.title} ${l.confidence} of ${l.floor}${l.reason ? `, ${l.reason}` : ""}`),
      below: report.below_threshold,
      omitted: report.observations_omitted,
      verdict: report.verdict,
      places: placesOf(r),
    }).toEqual({ findings: [], possible: [], observations: [], older: [], low: [], below: 0, omitted: 0, verdict: "passed", ...shows });
    // A report with no older issue has no list of them, as before there was one.
    expect("pre_existing" in report).toBe((shows.older ?? []).length > 0);
  });
});

// Where a minor problem ends, by its effect. "Acts" is its place at an effect
// the developer acts on, or at none, as in a record from before verify-2.
// "Asks nothing" is its place at one of the three others, with no fix given.
describe("what a problem's effect decides", () => {
  const rule = { file: "STYLE.md", heading: null, quote: "Name every query parameter" };
  const over: Over = { instructionFiles: [{ path: "STYLE.md", text: "Name every query parameter.", source: "work tree" }], config: { disabledRules: ["lens:sh*"] } };
  const design = note({ reason: 'declared design: a.ts:9 states "Counts only, by design."' });
  const reasons: { name: string; from: (effect: Partial<VerifyVerdict>) => StagedCandidate; acts: string; asksNothing: string }[] = [
    { name: "a finder's", from: (e) => k(1, { severity: "minor", ...e }), acts: "finding confirmed", asksNothing: "hidden no_action" },
    { name: "one under the severity threshold", from: (e) => k(1, { severity: "nitpick", ...e }), acts: "hidden below_threshold", asksNothing: "hidden no_action" },
    { name: "a note", from: (e) => k(1, note({ severity: "minor", ...e })), acts: "observation confirmed", asksNothing: "hidden no_action" },
    { name: "one a little under the floor", from: (e) => k(1, { severity: "minor", confidence: 0.6, ...e }), acts: "possible below_floor", asksNothing: "hidden no_action" },
    { name: "one far under the floor", from: (e) => k(1, { severity: "minor", confidence: 0.4, ...e }), acts: "low_confidence below_floor", asksNothing: "hidden no_action" },
    { name: "one of an open cause", from: (e) => k(1, open({ severity: "minor", ...e })), acts: "possible cannot_tell", asksNothing: "hidden no_action" },
    { name: "one of a disabled rule", from: (e) => k(1, { severity: "minor", ...e }, { raised: { lens: "shape" } }), acts: "hidden rule_disabled", asksNothing: "hidden no_action" },
    { name: "one whose rule citation does not hold", from: (e) => k(1, { severity: "minor", rule: { ...rule, quote: "Cache every query for an hour" }, ...e }), acts: "finding confirmed", asksNothing: "hidden no_action" },
    // These are for the developer whatever the effect says.
    { name: "a broken written rule whose citation holds", from: (e) => k(1, { severity: "minor", rule, ...e, fix: "Name it." }), acts: "finding confirmed", asksNothing: "finding confirmed" },
    { name: "a major one", from: (e) => k(1, { ...e, fix: "Mend it." }), acts: "finding confirmed", asksNothing: "finding confirmed" },
    { name: "a critical one", from: (e) => k(1, { severity: "critical", ...e, fix: "Mend it." }), acts: "finding confirmed", asksNothing: "finding confirmed" },
    { name: "a security one", from: (e) => k(1, { severity: "minor", category: "security", ...e, fix: "Mend it." }), acts: "finding confirmed", asksNothing: "finding confirmed" },
    { name: "one its finder raised as security", from: (e) => k(1, { severity: "minor", ...e, fix: "Mend it." }, { raised: { category: "security" } }), acts: "finding confirmed", asksNothing: "finding confirmed" },
    { name: "a declared design", from: (e) => k(1, { ...design, severity: "minor", ...e, fix: "Leave it." }), acts: "observation confirmed", asksNothing: "observation confirmed" },
    { name: "one the old code had", from: (e) => k(1, older({ severity: "minor", ...e, fix: "Mend it." })), acts: "hidden already_there", asksNothing: "hidden already_there" },
    { name: "a scanner's", from: (e) => c(1, { severity: "minor", ...e, fix: "Mend it." }), acts: "finding confirmed", asksNothing: "finding confirmed" },
    { name: "a scanner's note", from: (e) => c(1, note({ severity: "minor", ...e, fix: "Mend it." })), acts: "observation confirmed", asksNothing: "observation confirmed" },
    // An effect says nothing of a problem that is not confirmed.
    { name: "a disproved one", from: (e) => k(1, { severity: "minor", ...e, verdict: "refuted" }), acts: "hidden refuted", asksNothing: "hidden refuted" },
    { name: "an unsettled one", from: (e) => k(1, { severity: "minor", ...e, verdict: "unresolved" }), acts: "possible unresolved", asksNothing: "possible unresolved" },
    { name: "one no verdict counts for", from: (e) => k(1, { severity: "minor", ...e }, { unverified: "boundary_breach" }), acts: "not_verified boundary_breach", asksNothing: "not_verified boundary_breach" },
  ];
  const effects: (VerifyEffect | undefined)[] = ["wrong_result", "written_rule", undefined, "weak_check", "reader_only", "none"];
  const asksNothing = new Set<VerifyEffect | undefined>(["weak_check", "reader_only", "none"]);

  it.each(reasons.flatMap((row) => effects.map((effect) => ({ ...row, effect, ends: asksNothing.has(effect) ? row.asksNothing : row.acts }))))("$name with effect $effect ends as $ends", ({ from, effect, ends }) => {
    // One that asks nothing needs no consequence and no fix.
    const one = from({ ...(effect ? { effect } : {}), ...(asksNothing.has(effect) ? { consequence: "Nothing.", fix: "" } : {}) });
    const r = assemble([one], over);
    const id = one.candidate.id;
    expect(placesOf(r)).toEqual({ [id]: ends });
    if (ends !== "hidden no_action") return;
    expect(outcomesOf(r)).toEqual({ [id]: "no_action" });
    const { report, submission } = r;
    expect([report.findings, report.observations, report.possible, report.low_confidence, submission.findings, submission.dropped]).toEqual([[], [], [], [], [], []]);
    expect(report).not.toHaveProperty("pre_existing");
    expect([report.below_threshold, report.observations_omitted, report.verdict]).toEqual([0, 0, "passed"]);
  });
});

describe("folding by id", () => {
  it("lists a copy folded before the verifiers after its survivor, whatever becomes of that one", () => {
    const copy = { candidate: { severity: "minor" as const, category: "bug" as const, confidence: 0.55, file_path: "a.ts", line_number: 20, title: "problem 2!", claim: "The same.", evidence: [] }, foundBy: ["finder:u1:deep"] };
    const r = assemble([k(1), k(2, { duplicate_of: "k1" }, { folded: [copy] })]);
    expect(r.verdicts.map((v) => v.id)).toEqual(["k1", "k2", "k2:folded1"]);
    expect(r.verdicts[2]).toEqual({
      id: "k2:folded1", kind: "finder", raised_by: ["finder:u1:deep"], title: "problem 2!", file_path: "a.ts", line_number: 20, by: null, verdict: null, reason: "folded into k2",
      duplicate_of: null, folded_into: "k2", severity: "minor", confidence: 0.55, tier: null, outcome: "duplicate",
    });
    expect(r.placements.at(-1)).toEqual({ id: "k2:folded1", group: "hidden", rule: "duplicate", folded_into: "k2" });
    // The fold before the verifiers and the verifier's word lead there already.
    expect(r.merges).toEqual([]);
  });

  it("says who merged a candidate the reconciler folded, and keeps where it was", () => {
    const merged = (n: number, said: Partial<VerifyVerdict>) => k(n, { duplicate_of: "k1", ...said }, { reconciled: { keep: "k1", reason: "One helper fixes both." } });
    // k5 is on the survivor's own line, and k6 is the verifier's duplicate.
    const r = assemble([k(1), merged(2, {}), merged(3, {}), merged(4, { file_path: "b.ts" }), merged(5, { line_number: 10 }), k(6, { duplicate_of: "k1" })]);
    expect(placesOf(r)).toEqual({ k1: "finding confirmed", ...Object.fromEntries([2, 3, 4, 5, 6].map((n) => [`k${n}`, "hidden duplicate k1"])) });
    expect(r.verdicts.map((v) => v.reason)).toEqual(["Reason 1.", ...Array<string>(4).fill("merged with k1: One helper fixes both."), "Reason 6."]);
    expect(r.report.findings[0]).toMatchObject({ evidence: [{ file_path: "b.ts", line_number: 40 }], notes: ["Also at lines 20, 30", "Also at b.ts:40"] });
    // The survivor is not sure enough to count, so the other one still stands.
    expect(assemble([k(1, { confidence: 0.6 }), merged(2, {})]).verdicts[1]).toMatchObject({ id: "k2", outcome: "finding", reason: "Reason 2." });
  });

  // One mistake the reconciler saw at several places. The developer has to
  // mend it at each of them, so the one that is shown names all the others.
  const again = (n: number, said: Partial<VerifyVerdict> = {}) => k(n, { severity: "minor", duplicate_of: "k1", ...said }, { reconciled: { keep: "k1", reason: "The new tenant argument is missing." } });
  it.each<{ name: string; list?: "findings" | "possible" | "observations" | "pre_existing"; from: StagedCandidate[]; shows: string; at: string; notes: string[]; places: Record<string, string> }>([
    {
      name: "a finding, as severe as the worst of them",
      from: [k(1, { severity: "minor" }), again(2), again(3, { file_path: "b.ts", severity: "critical" }), again(4, { file_path: "b.ts" })],
      shows: "Problem 1 critical", at: "a.ts:10", notes: ["Also at line 20", "Also at b.ts:30", "Also at b.ts:40"],
      places: { k1: "finding confirmed", k2: "hidden duplicate k1", k3: "hidden duplicate k1", k4: "hidden duplicate k1" },
    },
    {
      name: "a finding more severe than its copies",
      from: [k(1), again(2)],
      shows: "Problem 1 major", at: "a.ts:10", notes: ["Also at line 20"],
      places: { k1: "finding confirmed", k2: "hidden duplicate k1" },
    },
    {
      name: "a scanner's finding",
      from: [c(1, { severity: "minor" }), k(2, { duplicate_of: "c1", file_path: "b.ts" }, { reconciled: { keep: "c1", reason: "The new tenant argument is missing." } })],
      shows: "Problem 1 major", at: "a.ts:10", notes: ["Also at b.ts:20"],
      places: { c1: "finding confirmed", k2: "hidden duplicate c1" },
    },
    {
      name: "a note",
      list: "observations",
      from: [k(1, note({ severity: "minor" })), again(2, note({ file_path: "b.ts" }))],
      shows: "Problem 1 minor", at: "a.ts:10", notes: ["Also at b.ts:20"],
      places: { k1: "observation confirmed", k2: "hidden duplicate k1" },
    },
    {
      name: "a finding whose own severity is under the threshold",
      from: [k(1, { severity: "nitpick" }), again(2), again(3, { file_path: "b.ts" })],
      shows: "Problem 1 minor", at: "a.ts:10", notes: ["Also at line 20", "Also at b.ts:30"],
      places: { k1: "finding confirmed", k2: "hidden duplicate k1", k3: "hidden duplicate k1" },
    },
    {
      name: "a finding under the threshold that shares its place with another",
      from: [k(5, like(1, { severity: "nitpick" }), { rank: 0 }), k(1, { severity: "nitpick" }), again(2)],
      shows: "Problem 1 minor", at: "a.ts:10", notes: ["Also at line 20"],
      places: { k1: "finding confirmed", k2: "hidden duplicate k1", k5: "hidden duplicate k1" },
    },
    {
      name: "a note, as severe as the worst of them",
      list: "observations",
      from: [k(1, note({ severity: "nitpick" })), again(2, note({ file_path: "b.ts" }))],
      shows: "Problem 1 minor", at: "a.ts:10", notes: ["Also at b.ts:20"],
      places: { k1: "observation confirmed", k2: "hidden duplicate k1" },
    },
    {
      name: "a note, as severe as the worst of them though a milder one comes last",
      list: "observations",
      from: [k(1, note({ severity: "info" })), again(2, note({ severity: "major" })), again(3, note({ file_path: "b.ts" }))],
      shows: "Problem 1 major", at: "a.ts:10", notes: ["Also at line 20", "Also at b.ts:30"],
      places: { k1: "observation confirmed", k2: "hidden duplicate k1", k3: "hidden duplicate k1" },
    },
    {
      name: "a note, as severe as the worst of them beside a milder one in its place",
      list: "observations",
      from: [k(5, note(like(1, { severity: "minor" })), { rank: 0 }), k(1, note({ severity: "info" })), again(2, note({ severity: "major" }))],
      shows: "Problem 1 major", at: "a.ts:10", notes: ["Also at line 20"],
      places: { k1: "observation confirmed", k2: "hidden duplicate k1", k5: "hidden duplicate k1" },
    },
    // These leads are not the ones shown, so their own place is named.
    {
      name: "a possible issue more severe than its lead",
      list: "possible",
      from: [k(1, { severity: "minor", confidence: 0.6 }), again(2, { severity: "major", confidence: 0.6, file_path: "b.ts" }), again(3, { confidence: 0.6, file_path: "b.ts" })],
      shows: "Problem 2 major", at: "b.ts:20", notes: ["Also at line 30", "Also at a.ts:10"],
      places: { k1: "hidden duplicate k2", k2: "possible below_floor", k3: "hidden duplicate k2" },
    },
    {
      name: "a finding whose lead has an open cause",
      from: [k(1, open({ severity: "minor" })), again(2, { file_path: "b.ts" })],
      shows: "Problem 2 minor", at: "b.ts:20", notes: ["Also at a.ts:10"],
      places: { k1: "hidden duplicate k2", k2: "finding confirmed" },
    },
    {
      name: "a finding whose lead is the verifier's duplicate of it",
      from: [k(1, { severity: "minor", duplicate_of: "k5" }), again(2, { file_path: "b.ts" }), k(5, { severity: "minor" })],
      shows: "Problem 5 minor", at: "a.ts:50", notes: ["Also at line 10", "Also at b.ts:20"],
      places: { k1: "hidden duplicate k5", k2: "hidden duplicate k5", k5: "finding confirmed" },
    },
  ])("names every place of a repeated mistake on $name", ({ list = "findings", from, shows, at, notes, places }) => {
    const r = assemble(from);
    const shown = r.report[list]!;
    expect(shown.map((f) => [`${f.title} ${f.severity}`, `${f.file_path}:${f.line_number}`, f.notes])).toEqual([[shows, at, notes]]);
    expect(placesOf(r)).toEqual(places);
  });

  it.each<{ name: string; copy: Partial<VerifyVerdict>; ends: string; lead?: Partial<VerifyVerdict> }>([
    { name: "that is not sure enough to count", copy: { confidence: 0.6 }, ends: "possible below_floor" },
    { name: "whose cause is open", copy: open(), ends: "possible cannot_tell" },
    { name: "that is a note", copy: note(), ends: "observation confirmed" },
    // Nor does a sure copy, when it is the lead's own cause that is open.
    { name: "when the lead's cause is open", copy: {}, ends: "finding confirmed", lead: open() },
  ])("leaves a lead under the severity threshold there for a copy $name", ({ copy, ends, lead = {} }) => {
    const r = assemble([k(1, { severity: "nitpick", ...lead }), again(2, { severity: "major", ...copy })]);
    expect(placesOf(r)).toEqual({ k1: "hidden below_threshold", k2: ends });
  });

  it("gives the survivor the lines in other files its duplicate's verdict rests on, and no others", () => {
    const at = (file_path: string, line_number: number, removed?: true) => ({ file_path, line_number, quote: "code", ...(removed ? { removed } : {}) });
    const evidence = [at("b.ts", 7), at("b.ts", 8), at("b.ts", 9, true), at("a.ts", 10)];
    const relied_on = [7, 9].map((line_number) => ({ file_path: "b.ts", line_number }));
    const r = assemble([k(1, { duplicate_of: "c1", relied_on }, { raised: { evidence } }), k(2, { duplicate_of: "k1", relied_on }, { raised: { evidence } }), c(1)]);
    expect(r.report.findings).toHaveLength(1);
    expect(r.report.findings[0]!.evidence).toEqual([{ file_path: "b.ts", line_number: 7 }]);
  });

  // A verdict that rests on a line of b.ts, and the evidence that names it.
  const rests = { relied_on: [{ file_path: "b.ts", line_number: 7 }] };
  const raised = { evidence: [{ file_path: "b.ts", line_number: 7, quote: "code" }] };
  const reconciled = { keep: "k1", reason: "One helper fixes both." };
  it.each<{ name: string; list: "findings" | "possible" | "pre_existing"; from: StagedCandidate[]; notes: string[] }>([
    { name: "a possible issue", list: "possible", from: [k(1, { confidence: 0.6 }), k(2, { confidence: 0.6, duplicate_of: "k1", ...rests }, { raised, reconciled })], notes: ["Also at line 20"] },
    { name: "an older issue", list: "pre_existing", from: [k(1, older()), k(2, older({ duplicate_of: "k1", ...rests }), { raised, reconciled })], notes: ["Also at line 20"] },
    { name: "a finding that names it", list: "findings", from: [k(1, { duplicate_of: "k2" }), k(2, { confidence: 0.6, ...rests }, { raised })], notes: [] },
  ])("keeps the lines of a duplicate for $name", ({ list, from, notes }) => {
    const { report } = assemble(from);
    expect(report[list]).toEqual([expect.objectContaining({ title: "Problem 1", evidence: [{ file_path: "b.ts", line_number: 7 }], notes })]);
  });

  it("gives a shown one no line of a problem that is listed or hidden on its own", () => {
    const traced = assemble([k(1, { confidence: 0.6 }), k(2, note({ confidence: 0.6, duplicate_of: "k1", ...rests }), { raised })]);
    expect(placesOf(traced)).toEqual({ k1: "possible below_floor", k2: "low_confidence below_floor" });
    const below = assemble([k(1, note()), k(2, { severity: "nitpick", duplicate_of: "k1", ...rests }, { raised })]);
    expect(placesOf(below)).toEqual({ k1: "observation confirmed", k2: "hidden below_threshold" });
    const disabled = assemble([k(1, { duplicate_of: "k2" }), k(2, rests, { raised: { ...raised, lens: "shape" } })], { config: { disabledRules: ["lens:sh*"] } });
    expect(placesOf(disabled)).toEqual({ k1: "finding confirmed", k2: "hidden rule_disabled" });
    for (const shown of [traced.report.possible, below.report.observations!, disabled.report.findings]) {
      expect(shown.map((f) => [f.title, f.evidence])).toEqual([["Problem 1", undefined]]);
    }
  });

  it("names a merge of its own only where no earlier merge leads", () => {
    // k3 names k1, whose copy k2 is the one that is kept. k6 names k7, and the
    // merge of k7 into k8 brings both there.
    const r = assemble([
      k(1, { severity: "minor" }), k(2, like(1)), k(3, { duplicate_of: "k1" }), k(4, { confidence: 0.6 }), k(5, { duplicate_of: "k4" }),
      k(6, { confidence: 0.6, severity: "minor", duplicate_of: "k7" }), k(7, { confidence: 0.6, severity: "minor" }), k(8, { confidence: 0.6, duplicate_of: "k6" }),
    ]);
    expect(placesOf(r)).toMatchObject({ k1: "hidden duplicate k2", k3: "hidden duplicate k2", k4: "hidden duplicate k5", k6: "hidden duplicate k8", k7: "hidden duplicate k8" });
    expect(r.merges).toEqual([{ id: "k1", into: "k2" }, { id: "k4", into: "k5" }, { id: "k7", into: "k8" }]);
  });
});

// What a replay of the saved submission counts, as `openqodex review` does
// when it checks a submission without a model.
const replay = (from: StagedCandidate[], over: Over = {}) => {
  const { scan, manifest, config, lineCount } = inputOf(from, over);
  const checked = checkSubmission({ change, scan, manifest, config, lineCount, submission: assemble(from, over).submission });
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  return { findings: linesOf(checked.report.findings), verdict: checked.report.verdict };
};

describe("the severity a folded finding hands on", () => {
  it.each<{ name: string; from: StagedCandidate[]; findings: string[]; verdict: string }>([
    { name: "a major raises its minor survivor, so the review still blocks", from: [k(1, { severity: "minor" }), k(2, { duplicate_of: "k1" })], findings: ["Problem 1 major"], verdict: "blocked" },
    { name: "a major goes along a chain to the last survivor", from: [k(1, { duplicate_of: "k2" }), k(2, { severity: "minor", duplicate_of: "k3" }), k(3, { severity: "minor" })], findings: ["Problem 3 major"], verdict: "blocked" },
    { name: "a major goes along a chain whose middle was answered first", from: [k(1, { severity: "minor", duplicate_of: "k2" }), k(2, { severity: "minor" }), k(3, { duplicate_of: "k1" })], findings: ["Problem 2 major"], verdict: "blocked" },
    { name: "the most severe of several counts, in any order", from: [k(1, { severity: "minor" }), k(2, { severity: "critical", duplicate_of: "k1" }), k(3, { duplicate_of: "k1" })], findings: ["Problem 1 critical"], verdict: "blocked" },
    { name: "a finder's major raises a scanner's minor", from: [k(1, { duplicate_of: "c1" }), c(1, { severity: "minor" })], findings: ["Problem 1 major"], verdict: "blocked" },
    { name: "a major raises a trifle that leads it", from: [k(1, { severity: "nitpick" }), k(2, { duplicate_of: "k1" }, { reconciled: { keep: "k1", reason: "One mistake twice." } })], findings: ["Problem 1 major"], verdict: "blocked" },
    { name: "a minor never lowers a major", from: [k(1), k(2, { severity: "minor", duplicate_of: "k1" })], findings: ["Problem 1 major"], verdict: "blocked" },
    { name: "a possible issue raises nothing", from: [k(1, { severity: "minor" }), k(2, { severity: "critical", confidence: 0.6, duplicate_of: "k1" })], findings: ["Problem 1 minor"], verdict: "passed" },
    { name: "a major note raises no saved trifle of a scanner that leads it", from: [c(1, note({ severity: "nitpick" })), k(2, note({ duplicate_of: "c1" }), { reconciled: { keep: "c1", reason: "One mistake twice." } })], findings: [], verdict: "passed" },
    { name: "a note raises nothing", from: [k(1, { severity: "minor" }), k(2, note({ severity: "critical", duplicate_of: "k1" }))], findings: ["Problem 1 minor"], verdict: "passed" },
    { name: "an older problem and one of an open cause raise nothing and block nothing", from: [k(1, { severity: "minor" }), k(2, older({ severity: "critical", duplicate_of: "k1" })), k(3, open({ severity: "critical", duplicate_of: "k1" })), k(4, older()), k(5, open()), c(6, older()), c(7, open()), c(8, open(note())), c(9, older(note()))], findings: ["Problem 1 minor"], verdict: "passed" },
  ])("$name", ({ from, findings, verdict }) => {
    const { report } = assemble(from);
    expect({ findings: linesOf(report.findings), verdict: report.verdict }).toEqual({ findings, verdict });
    expect(replay(from)).toEqual({ findings, verdict });
  });

  it("saves the findings and the scanner's candidates, and neither notes nor what was folded away", () => {
    const { submission } = assemble([k(1), k(2, { duplicate_of: "k1" }), k(3, note()), k(4, { confidence: 0.6 }), k(5, { verdict: "refuted" }), c(1, note()), c(2, { verdict: "refuted", line_number: 25 })]);
    expect(submission).toMatchObject({ version: 2, change_id: change.id, summary: "Reviewed units u1." });
    expect(submission.findings.map((f) => [f.title, f.source, f.candidate])).toEqual([["Problem 1", null, null], ["Problem 4", null, null], ["Problem 1", "ruff:X1", "c1"]]);
    expect(submission.dropped).toEqual([{ candidate: "c2", reason: "Reason 2.", file_path: "a.ts", line_number: 25 }]);
  });

  it("saves a scanner's candidate this change did not cause as dropped, and a finder's not at all", () => {
    const { submission, report } = assemble([k(1, older()), k(2, open()), k(3, open(note())), c(4, older()), c(5, open()), c(6, open(note())), c(7, older({ verdict: "refuted" }))]);
    expect(submission.findings).toEqual([]);
    expect(submission.dropped).toEqual([
      { candidate: "c7", reason: "Reason 7.", file_path: "a.ts", line_number: 70 },
      { candidate: "c4", reason: "The problem was there before this change.", file_path: "a.ts", line_number: 40 },
      { candidate: "c5", reason: "It is not known whether this change caused the problem.", file_path: "a.ts", line_number: 50 },
      { candidate: "c6", reason: "It is not known whether this change caused the problem.", file_path: "a.ts", line_number: 60 },
    ]);
    // The report lists those three, so it does not call them dropped.
    expect(report.dropped.map((d) => d.candidate.id)).toEqual(["c7"]);
  });
});

describe("order", () => {
  // Several of each kind, with equals in every list.
  const many = [
    k(1), k(2, { severity: "minor" }), k(3, like(2, { severity: "minor" })), k(4, { duplicate_of: "k2" }), k(5, note()), k(6, note()), k(7, note({ duplicate_of: "k5" })),
    k(8, { confidence: 0.6 }), k(9, { confidence: 0.6 }), k(10, { confidence: 0.4 }), k(11, { confidence: 0.4 }), k(12, { verdict: "unresolved" }), k(13, { verdict: "unresolved" }),
    k(14, { verdict: "refuted" }), k(15, null, { unverified: "reviewer_failed" }), k(16, null, { unverified: "reviewer_failed" }), c(1), c(2), c(3, { verdict: "refuted" }), c(4, { verdict: "refuted" }),
    k(17, older()), k(18, older()), k(19, older({ duplicate_of: "k17" })), k(20, open()), k(21, open()), c(5, older()), c(6, open()),
  ];
  const input = inputOf(many, { incomplete: true });
  const shuffled = (seed: number): StagedCandidate[] => {
    const out = [...many];
    let state = seed;
    for (let i = out.length - 1; i > 0; i--) {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      const j = state % (i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };

  it("gives the same bytes in whatever order the candidates come", () => {
    const first = JSON.stringify(assembleStagedReport(input));
    expect(JSON.parse(first)).toMatchObject({ ok: true });
    for (const candidates of [[...many].reverse(), ...Array.from({ length: 50 }, (_, i) => shuffled(i + 1))]) {
      expect(JSON.stringify(assembleStagedReport({ ...input, candidates }))).toBe(first);
    }
  });

  it("lists rows as the candidates were raised, k2 before k10, then the scan's own order", () => {
    const scan = { ...input.scan, candidates: [...input.scan.candidates].reverse() };
    const r = assembleStagedReport({ ...input, scan, candidates: shuffled(7) });
    expect(r.ok && r.verdicts.map((v) => v.id)).toEqual([...Array.from({ length: 21 }, (_, i) => `k${i + 1}`), "c6", "c5", "c4", "c3", "c2", "c1"]);
  });

  it("keeps the first answer of two equals, and lists findings as they were answered", () => {
    const r = assemble([k(1, {}, { rank: 3 }), k(2, like(1), { rank: 2 }), k(3, {}, { rank: 1 })]);
    expect(linesOf(r.report.findings)).toEqual(["Problem 3 major", "Problem 1 major"]);
    expect(placesOf(r)).toEqual({ k1: "hidden duplicate k2", k2: "finding confirmed", k3: "finding confirmed" });
  });

  it("ranks notes, older issues and possible issues by severity, then confidence", () => {
    const three = (said: Partial<VerifyVerdict>, sure: number) => [k(1, { ...said, severity: "minor", confidence: sure + 0.05 }), k(2, { ...said, confidence: sure }), k(3, { ...said, confidence: sure + 0.05 })];
    expect(linesOf(assemble(three(note(), 0.8)).report.observations)).toEqual(["Problem 3 major", "Problem 2 major", "Problem 1 minor"]);
    expect(linesOf(assemble(three(older(), 0.8)).report.pre_existing)).toEqual(["Problem 3 major", "Problem 2 major", "Problem 1 minor"]);
    // An unsettled one is ranked with them, at what its finder gave it.
    const possible = assemble([...three({}, 0.55), k(4, { verdict: "unresolved" }, { raised: { confidence: 0.6 } })]);
    expect(linesOf(possible.report.possible)).toEqual(["Problem 3 major", "Problem 4 major", "Problem 2 major", "Problem 1 minor"]);
    // Of two equal notes, one that is listed at any severity comes first.
    const suppression = (n: number, severity: Severity) => c(n, note({ severity }), { raised: { ruleId: SUPPRESSION_RULE, token: `ruff:${SUPPRESSION_RULE}` } });
    const equals = assemble([k(1, note({ severity: "nitpick" })), suppression(2, "nitpick"), suppression(3, "info")]);
    expect(linesOf(equals.report.observations)).toEqual(["Problem 2 nitpick", "Problem 1 nitpick", "Problem 3 info"]);
  });
});

describe("what else the report carries", () => {
  it("lists what no verdict counts for after the traces, then what the finders' check dropped", () => {
    const r = assemble([k(1, null, { unverified: "deadline_timeout" }), k(2, { confidence: 0.4 }, { raised: { lens: "strict" } }), k(3, { verdict: "unresolved" }, { raised: { confidence: 0.5, lens: "strict" } })], {
      incomplete: true,
      confidenceFloor: 0.75,
      dropped: [{ title: "Invented", file_path: "a.ts", confidence: 0.9, reason: "evidence not found" }],
    });
    expect(r.report.low_confidence).toEqual([
      { title: "Problem 2", file_path: "a.ts", confidence: 0.4, floor: 0.85 },
      { title: "Problem 1", file_path: "a.ts", confidence: 0.8, floor: 0.75, reason: "not verified" },
      { title: "Problem 3", file_path: "a.ts", confidence: 0.5, floor: 0.85, reason: "unresolved by the verifier" },
      { title: "Invented", file_path: "a.ts", confidence: 0.9, floor: 0.75, reason: "evidence not found" },
    ]);
  });

  it("says of an unsettled problem what its finder claimed, why it stands open and what else it cites", () => {
    const evidence = [{ file_path: "a.ts", line_number: 10, quote: "code" }, { file_path: "b.ts", line_number: 3, quote: "code" }, { file_path: "b.ts", line_number: 4, quote: "code", removed: true as const }];
    const r = assemble([k(1, { verdict: "unresolved", reason: " The caller is not in the change. " }, { raised: { evidence, line_end: 12, lens: "shape" } }), k(2, { verdict: "unresolved", reason: " " })]);
    expect(r.report.possible).toEqual([
      {
        origin: "agent", severity: "major", category: "bug", confidence: 0.8, file_path: "a.ts", line_number: 10, line_end: 12, title: "Problem 1", description: "Problem 1, says the finder.", problem: "Problem 1, says the finder.",
        consequence: "", fix: "", suggested_change: null, source: "lens:shape", candidate: null, notes: ["verifier could not disprove or confirm: The caller is not in the change."], evidence: [{ file_path: "b.ts", line_number: 3 }],
      },
      expect.objectContaining({ title: "Problem 2", source: null, notes: ["verifier could not disprove or confirm"] }),
    ]);
  });

  it("says of a problem whose cause is open what the open question is, and of an older one what the verifier wrote", () => {
    const r = assemble([k(1, open({ reason: " Does the old caller also pass null? " })), k(2, open({ reason: " " })), k(3, older({ reason: "The old loop had it too." }))]);
    const written = { origin: "agent", confidence: 0.9, problem: "The check is gone.", consequence: "Bad input gets in.", fix: "Put the check back.", source: null, candidate: null };
    expect(r.report.possible).toEqual([
      expect.objectContaining({ ...written, title: "Problem 1", notes: ["verifier could not tell whether this change caused it: Does the old caller also pass null?"] }),
      expect.objectContaining({ ...written, title: "Problem 2", notes: ["verifier could not tell whether this change caused it"] }),
    ]);
    expect(r.report.pre_existing).toEqual([expect.objectContaining({ ...written, title: "Problem 3", notes: [] })]);
  });

  it("lists every candidate no verifier checked, and adds a note for one given up on alone", () => {
    const from = [c(1, { verdict: "unresolved" }, { unverified: "answer_rejected", isolated: true }), c(2, null, { unverified: "deadline_timeout" })];
    const r = assemble(from, { incomplete: true, notes: ["First."], coverageNotes: ["Last."] });
    expect(r.report.not_reviewed.map((x) => x.id)).toEqual(["c1", "c2"]);
    expect(r.report.notes).toEqual(["First.", "Unchecked scanner candidate c1 (a.ts:10): the verifier exhausted its correction rounds.", "Last."]);
    expect(assemble([k(1)]).report).not.toHaveProperty("notes");
  });

  it("keeps the verifier's word in the row of a candidate it did not settle or that no verdict counts for", () => {
    const { verdicts } = assemble([k(1, { verdict: "unresolved", confidence: 0.3 }), k(2, { severity: "minor" }, { unverified: "boundary_breach" }), k(3, null, { unverified: "deadline_timeout" }), c(1)], { incomplete: true });
    expect(verdicts.map(({ id, kind, raised_by, title, by, verdict, reason, severity, confidence, tier }) => [id, kind, raised_by, title, by, verdict, reason, severity, confidence, tier])).toEqual([
      ["k1", "finder", ["finder:u1:all"], "Problem 1", "verifier:u1:1", "unresolved", "Reason 1.", "major", 0.3, "finding"],
      ["k2", "finder", ["finder:u1:all"], "Problem 2", "verifier:u1:1", "confirmed", "Reason 2.", "minor", 0.9, "finding"],
      ["k3", "finder", ["finder:u1:all"], "Problem 3", null, null, null, null, null, null],
      ["c1", "scanner", ["ruff:X1"], "Lint 1", "verifier:u1:1", "confirmed", "Reason 1.", "major", 0.9, "finding"],
    ]);
  });

  it("calls an unsettled duplicate unresolved in verdicts.json and leaves its survivor to the ledger", () => {
    const r = assemble([k(1), k(2, { verdict: "unresolved" }, { raised: { line_number: 10, title: "Problem 1" } })]);
    expect(outcomesOf(r)).toEqual({ k1: "finding", k2: "unresolved" });
    expect(r.merges).toEqual([{ id: "k2", into: "k1" }]);
  });

  it("keeps a note whose title quotes a secret a note, and the secret out of every line", () => {
    const secret = ["hunter2", "known", "secret"].join("-");
    const quotes = { title: `Leaks ${secret}`, problem: `It prints ${secret}.` };
    const scan = makeScan({ candidates: [], scanners: [], secretFingerprints: fingerprintSecrets([secret]) });
    const elsewhere = { file_path: `${secret}.ts`, line_number: 1 };
    const cites = { raised: { evidence: [{ ...elsewhere, quote: "code" }] } };
    const merged = { reconciled: { keep: "k2", reason: `Both print ${secret}.` } };
    const r = assemble([k(1, note(quotes)), k(2, { ...quotes, relied_on: [elsewhere] }, cites), k(3, { ...quotes, confidence: 0.4 }), k(4, { ...quotes, line_number: 20 }), k(5, { duplicate_of: "k2" }, merged), k(6, older(quotes)), k(7, open({ ...quotes, line_number: 90, reason: `Was ${secret} printed before?` }))], { scan });
    expect(linesOf(r.report.pre_existing)).toEqual(["Leaks [redacted] major"]);
    expect(r.report.possible[0]!.notes).toEqual(["verifier could not tell whether this change caused it: Was [redacted] printed before?"]);
    expect(linesOf(r.report.observations)).toEqual(["Leaks [redacted] major"]);
    expect(placesOf(r)).toEqual({ k1: "observation confirmed", k2: "finding confirmed", k3: "low_confidence below_floor", k4: "hidden duplicate k2", k5: "hidden duplicate k2", k6: "hidden already_there", k7: "possible cannot_tell" });
    expect(r.report.findings[0]!.evidence).toEqual([{ file_path: "[redacted].ts", line_number: 1 }]);
    expect(r.verdicts[4]!.reason).toBe("merged with k2: Both print [redacted].");
    expect(JSON.stringify(r.report)).not.toContain(secret);

    // The change has a file named after the secret, with the mistake again.
    const file = { ...change.files[1]!, path: elsewhere.file_path };
    const named = { ...change, files: [...change.files, file], coverage: new Map([...change.coverage, [file.path, makeLineSet(LINES)]]) };
    const repeated = assemble([k(1), k(2, { file_path: file.path, duplicate_of: "k1" }, { reconciled: { keep: "k1", reason: "One helper fixes both." } })], { scan, change: named });
    expect(repeated.report.findings[0]!.notes).toEqual(["Also at [redacted].ts:20"]);
    expect(JSON.stringify(repeated.report)).not.toContain(secret);
  });
});

describe("an answer the report cannot hold", () => {
  const dash = String.fromCharCode(0x2014);

  it("is put down to its candidate, whatever its place among the answers", () => {
    const r = assembleStagedReport(inputOf([k(1), k(2, { problem: `The check ${dash} gone.` }), c(1), c(2, { verdict: "refuted", file_path: "missing.ts" }), c(3, { verdict: "unresolved" })], { lineCount: (path) => (path === "missing.ts" ? null : 400) }));
    expect(r).toEqual({
      ok: false,
      errors: [
        { id: "k2", text: 'candidate k2 ("Problem 2").problem: has an em dash; use a comma, a colon or a full stop' },
        { id: "c2", text: "candidate c2 (c2): missing.ts is not a file in the code under review; cite the line that shows why" },
        { id: "c3", text: "candidate c3 (a.ts:30) has no disposition: raise it in a finding or add it to dropped with a reason and a line" },
      ],
    });
  });

  it("is not looked for in a candidate whose verdict no longer counts", () => {
    expect(placesOf(assemble([k(1, { problem: `The check ${dash} gone.` }, { unverified: "answer_rejected" })], { incomplete: true }))).toEqual({ k1: "not_verified answer_rejected" });
  });
});

it("hands on what the severity threshold hides, each at its own severity, and never in the report", () => {
  const secret = ["hunter2", "known", "secret"].join("-");
  const scanned = { reviewSeverity: "nitpick" as const, message: `Prints ${secret}.` };
  const stuck = c(5, null, { unverified: "answer_rejected", isolated: true, raised: scanned });
  const from = [k(1, { severity: "nitpick" }), k(2, like(1, note())), k(3, { severity: "info", problem: `It prints ${secret}.` }), k(4), stuck];
  const scan = makeScan({ candidates: [{ id: "c5", token: "ruff:X5", source: "ruff", ruleId: "X5", filePath: "a.ts", lineStart: 50, lineEnd: 50, severity: "high", reference: null, ...scanned }], scanners: [], secretFingerprints: fingerprintSecrets([secret]) });
  const r = assemble(from, { scan });
  expect(r.hidden.map((f) => [f.title, f.severity, f.origin, f.candidate])).toEqual([["Problem 1", "nitpick", "agent", null], ["Problem 3", "info", "agent", null], ["X5", "nitpick", "scanner", "c5"]]);
  expect(JSON.stringify(r.hidden)).not.toContain(secret);
  expect(r.report.findings.map((f) => f.title)).toEqual(["Problem 4"]);
  for (const text of ["Problem 1", "Problem 3", "X5"]) expect(JSON.stringify(r.report)).not.toContain(text);
});

it("changes nothing it is given", () => {
  const frozen = <T>(value: T): T => {
    if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
      Object.freeze(value);
      Object.values(value).forEach(frozen);
    }
    return value;
  };
  const input = frozen(inputOf(
    [k(1, { severity: "minor", duplicate_of: null }), k(2, { duplicate_of: "k1" }, { reconciled: { keep: "k1", reason: "One fix." } }), k(3, note()), k(4, { verdict: "unresolved" }), k(5, older()), k(6, open()), c(1), c(2, { verdict: "unresolved" }, { unverified: "answer_rejected", isolated: true })],
    { notes: ["First."], coverageNotes: ["Last."] },
  ));
  const r = assembleStagedReport(input);
  expect(r).toMatchObject({ ok: true, report: { findings: [{ title: "Problem 1", severity: "major" }, { title: "Problem 1" }], notes: ["First.", expect.stringContaining("c2"), "Last."] } });
});
