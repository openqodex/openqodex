// The second reviewer (reviewChange's `options.secondReviewer`): a model
// that reviews the change again once the primary is done, never beside it.
// It gets the same brief, the same snapshot, the same five tools and the
// same budget, and the same checks judge its answer, with correction rounds
// and a completion record of its own. Its calls are asked of the budget as
// the second reviewer's, with the usage of the primary's calls counted in.
//
// How its work joins the primary's:
//   findings       merged by finalize's rule for the same finding
//                  (findingKey: the file, the range, the category, and the
//                  candidate, source or title), else for one defect
//                  (sameDefect: the file, the category and overlapping
//                  lines, with no candidate and the same source or none)
//                  when the two are each other's one overlap; either way
//                  also where one stands and the other names a repeat of its
//                  mistake; the higher severity is kept, then the primary's;
//                  `foundBy` names every reviewer that raised it
//   dispositions   both reviewers' kept, each marked with who made it
//   disagreements  each candidate one raised and the other dropped
//   failures       a budget refusal ends the whole review incomplete (the
//                  record says so in `missing`, the primary's findings stay);
//                  any other failure leaves the review as the primary made it
//                  and is named in the notes and the record
import { findingKey, mergedParts, repeatNotes, repeatPlaces, sameDefect, severityRank, shortenedMissing, uncounted, verdictFor } from "@openqodex/core";
import type { Candidate, Config, Disagreement, ModelCompletionRecord, Report, ReportFinding, SeatStatus } from "@openqodex/core";
import type { Conversation } from "./conversation.js";
import { modelSession } from "./model-loop.js";
import type { ModelSession, RetryClassifier, RetryPolicy, SeatPace } from "./model-loop.js";
import { redactStored } from "./redact.js";
import type { Budget, Disposition, ModelReviewer } from "./reviewer.js";
import type { ToolBox } from "./tools/index.js";
import type { CallRecord, ModelReviewEvidence } from "./usage.js";

// The second reviewer's run: its name (the model's), its answer when it
// passed every check (else null), the answer as given, and what the brain
// measured of its conversation.
export type SecondRun = { name: string; report: Report | null; submission: unknown; evidence: ModelReviewEvidence };

// Starts the second reviewer's session and runs its conversation through
// `converse` (the primary's brief, checks and correction rounds). `earlier`:
// the primary's calls, which the budget sees as usage so far. `started`
// gets the session as soon as it exists, so a stop can end it.
export async function runSecondReviewer(args: {
  reviewer: ModelReviewer;
  budget?: Budget;
  box: ToolBox;
  earlier: readonly CallRecord[];
  now: () => number;
  deadline?: number;
  retry?: RetryPolicy;
  pace?: SeatPace;
  classify?: RetryClassifier;
  started: (session: ModelSession) => void;
  converse: (session: ModelSession) => Promise<Conversation>;
  evidence: (session: ModelSession, talk: Conversation, startedAt: string) => ModelReviewEvidence | Promise<ModelReviewEvidence>;
}): Promise<SecondRun> {
  const session = modelSession({
    reviewer: args.reviewer,
    role: "second",
    box: args.box,
    budget: args.budget,
    now: args.now,
    earlier: args.earlier,
    ...(args.deadline !== undefined ? { deadline: args.deadline } : {}),
    ...(args.retry && args.pace ? { retry: args.retry, pace: args.pace, ...(args.classify ? { classify: args.classify } : {}) } : {}),
  });
  args.started(session);
  const startedAt = new Date(args.now()).toISOString();
  const talk = await args.converse(session).finally(() => session.close());
  return { name: args.reviewer.model, report: talk.report, submission: talk.submission, evidence: await args.evidence(session, talk, startedAt) };
}

// A finding where it stands, then at each place where it names a repeat of its
// mistake. A scanner's candidate is never grouped behind another, so only the
// first can cite one.
const atEachPlace = (f: ReportFinding): ReportFinding[] => [f, ...repeatPlaces(f).map((at) => ({ ...f, ...at, line_end: at.line_number, source: f.candidate === null ? f.source : null, candidate: null }))];

const overlap = (a: ReportFinding, b: ReportFinding): boolean => a.file_path === b.file_path && a.line_number <= b.line_end && b.line_number <= a.line_end;

// Two versions of one finding as one: the earlier, or the later when it is
// more severe. When only one cites a scanner's candidate it stands, as severe
// as the worse of the two, or no finding would cite that candidate. The
// earlier one's evidence in other files and its rule citation stay when the
// later version, which lacks them, takes over. The places of a repeated
// mistake that only the version left out names always stay, and so does its
// own when the other does not have it: no other finding names them.
function joinVersions(was: ReportFinding, f: ReportFinding): ReportFinding {
  const severity = severityRank(f.severity) > severityRank(was.severity) ? f.severity : was.severity;
  const later = f.candidate === was.candidate ? severity !== was.severity : f.candidate !== null;
  const evidence = was.evidence?.filter((e) => e.file_path !== f.file_path) ?? [];
  const kept = later ? { ...f, ...(!f.evidence && evidence.length > 0 ? { evidence } : {}), ...(!f.rule && was.rule ? { rule: was.rule, notes: f.notes.filter((n) => !n.startsWith("Rule citation dropped: ")) } : {}) } : was;
  const left = later ? was : f;
  const named = atEachPlace(kept);
  // Two that cite one candidate are at one place, whatever line each gives it.
  const more = atEachPlace(left).slice(sameCandidate(kept, left) ? 1 : 0).filter((at) => !named.some((n) => overlap(n, at)));
  const beside = more.filter((at) => at.file_path === kept.file_path);
  const elsewhere = more.filter((at) => at.file_path !== kept.file_path);
  return { ...kept, severity, notes: [...kept.notes, ...repeatNotes(beside.map((at) => at.line_number), elsewhere.map((at) => `${at.file_path}:${at.line_number}`))] };
}

// The two answers' findings as one list, the primary's first, each with the
// names of the reviewers that raised it. `alone`: the second reviewer's
// findings that joined no primary finding.
export function mergeFindings(primary: { name: string; findings: ReportFinding[] }, second: { name: string; findings: ReportFinding[] }): { findings: ReportFinding[]; foundBy: string[][]; alone: ReportFinding[] } {
  const merged = primary.findings.map((f) => ({ finding: f, foundBy: [primary.name] }));
  const sameFinding = (p: ReportFinding, f: ReportFinding): boolean => findingKey(p) === findingKey(f);
  const onlyOneAt = (place: ReportFinding, findings: readonly ReportFinding[]): boolean => findings.filter((f) => atEachPlace(f).some((at) => sameDefect(at, place))).length === 1;
  const oneOverlap = (p: ReportFinding, f: ReportFinding): boolean => sameDefect(p, f) && onlyOneAt(f, primary.findings) && onlyOneAt(p, second.findings);
  // The first primary finding that `matches` a second one at a place where one
  // of the two stands and the other names a repeat, or stands too.
  const atOnePlace = (f: ReportFinding, matches: (p: ReportFinding, f: ReportFinding) => boolean) =>
    merged[primary.findings.findIndex((p) => atEachPlace(p).some((at) => matches(at, f)) || atEachPlace(f).some((at) => matches(p, at)))];
  for (const f of second.findings) {
    // The same finding first. Else one defect, only when this finding and a
    // primary finding are each other's one overlap: each reviewer reports a
    // defect once, so two second findings on one primary finding are two
    // defects, and neither joins it.
    const near = primary.findings.filter((p) => sameDefect(p, f));
    const twin = near.length === 1 && second.findings.filter((s) => sameDefect(near[0]!, s)).length === 1 ? merged[primary.findings.indexOf(near[0]!)] : undefined;
    const same = merged.find((m) => findingKey(m.finding) === findingKey(f)) ?? atOnePlace(f, sameFinding) ?? twin ?? atOnePlace(f, oneOverlap);
    if (!same) merged.push({ finding: f, foundBy: [second.name] });
    else {
      // Several of its findings can be at the places of one of the primary's.
      if (same.foundBy.length === 1) same.foundBy.push(second.name);
      same.finding = joinVersions(same.finding, f);
    }
  }
  return { findings: merged.map((m) => m.finding), foundBy: merged.map((m) => m.foundBy), alone: merged.slice(primary.findings.length).map((m) => m.finding) };
}

// The primary's possible issues once the second reviewer's findings join:
// one with the key of a merged finding leaves, and so does one that is one
// defect with a second finding that joined no primary finding. A second
// finding that joined a primary finding takes no possible issue: the primary
// review already ruled on those two, and a staged verifier may have kept
// them apart. A possible issue finalize merged from two leaves only for a
// second finding that overlaps both. The issues the primary called older than
// the change (`pre_existing`) leave by the same rule.
export function possibleAfterSecond(possible: ReportFinding[], merged: { findings: ReportFinding[]; alone: ReportFinding[] }): ReportFinding[] {
  const keys = new Set(merged.findings.map(findingKey));
  return uncounted(possible, merged.alone, sameDefect, mergedParts).filter((f) => !keys.has(findingKey(f)));
}

// Each candidate one reviewer raised and the other dropped, in the order
// of the primary's dispositions.
export function disagreementsOf(primary: { name: string; dispositions: Disposition[] }, second: { name: string; dispositions: Disposition[] }): Disagreement[] {
  const theirs = new Map(second.dispositions.map((d) => [d.candidate, d]));
  const out: Disagreement[] = [];
  for (const mine of primary.dispositions) {
    const other = theirs.get(mine.candidate);
    if (!other || other.outcome === mine.outcome) continue;
    const [raised, dropped] = mine.outcome === "raised" ? [primary.name, second.name] : [second.name, primary.name];
    out.push({ candidate: mine.candidate, token: mine.token, raisedBy: raised, droppedBy: dropped, reason: (mine.outcome === "dropped" ? mine : other).reason });
  }
  return out;
}

// The record with the second reviewer's outcome in it: the disagreements,
// and a note when the second reviewer did not complete for a reason other
// than a budget refusal (which `missing` already holds, making the review
// incomplete). Notes and reasons are redacted like the record.
export function withSecondReviewer(record: ModelCompletionRecord, disagreements: Disagreement[], secrets: string[]): ModelCompletionRecord {
  const second = record.second;
  const refused = second?.attempts.some((a) => a.outcome === "refused") ?? false;
  const notes = second && second.status !== "complete" && !refused ? [`the second reviewer (${second.reviewer.model}) did not complete: ${shortenedMissing(second.missing).join("; ")}`] : [];
  const { trace_complete, ...rest } = record;
  return redactStored({ ...rest, disagreements, notes, trace_complete }, secrets);
}

// ---------- side by side: every seat's report as one ----------
//
// Each seat reviewed the whole change alone. Their reports join here,
// directly, never by folding mergeFindings over the seats (which loses
// names with three). Two items of different seats are one item when, in
// this order:
//   1. both cite one scanner candidate (lines and category do not matter)
//   2. their findingKey is equal
//   3. one defect: neither cites a candidate, same file and category,
//      overlapping lines, sources equal or one of them none, and each is the
//      other's only such match across the two seats
// Then the higher severity wins: a later seat's text takes over only with
// a higher severity, keeping the earlier evidence and rule citation when it
// has none, and every place of a repeated mistake that either names. By rule
// 3 the lines become the span of both. Two items of one seat are never joined
// here: each seat's list is already deduplicated.
// Two findings of different seats a few lines apart that did not join are
// both kept, and the later one carries a note naming the other.

// One seat's report, or null when it gave no answer that passed the checks.
export type SeatReport = { index: number; name: string; status: SeatStatus; report: Report | null };

// A seat's line: how many merged findings it raised, how many of those no
// other seat raised, and whether its report joined the merge.
export type SeatTally = { name: string; findings: number; alone: number; merged: boolean };

// `sources`: every source of the findings joined, so a later finding of
// another lens never joins through one with no source.
type Group = { finding: ReportFinding; foundBy: string[]; seats: Set<number>; sources: Set<string> };

const sameCandidate = (a: ReportFinding, b: ReportFinding): boolean => a.candidate !== null && a.candidate === b.candidate;
const sourcesAgree = (a: string | null, b: string | null): boolean => a === b || a === null || b === null;
const oneDefect = (a: ReportFinding, b: ReportFinding): boolean =>
  a.candidate === null && b.candidate === null && a.file_path === b.file_path && a.category === b.category && a.line_number <= b.line_end && b.line_number <= a.line_end && sourcesAgree(a.source, b.source);
// Two findings that may be one defect, for the note: one file, ranges at
// most three lines apart.
const NEAR_LINES = 3;
const near = (a: ReportFinding, b: ReportFinding): boolean => a.file_path === b.file_path && a.line_number <= b.line_end + NEAR_LINES && b.line_number <= a.line_end + NEAR_LINES;

// The seats' lists of one kind (findings, possible issues, observations,
// outside findings) as one list, each item with the seats that raised it.
function joinSeats(lists: { seat: number; name: string; items: readonly ReportFinding[] }[]): Group[] {
  const groups: Group[] = [];
  // One defect, by the group's every source, not only its representative's.
  const fits = (x: Group, f: ReportFinding) => oneDefect(x.finding, f) && (f.source === null || [...x.sources].every((src) => src === f.source));
  for (const { seat, name, items } of lists) {
    const claimed = new Set<Group>();
    const open = (g: Group) => !claimed.has(g) && !g.seats.has(seat);
    // Overlaps count against the groups as they stood before this seat, so
    // an earlier exact match of the seat never makes a later overlap look
    // unique.
    const before = groups.length;
    for (const f of items) {
      let defect = false;
      let g = groups.find((x) => open(x) && sameCandidate(x.finding, f)) ?? groups.find((x) => open(x) && findingKey(x.finding) === findingKey(f));
      if (g === undefined) {
        const matches = groups.slice(0, before).filter((x) => fits(x, f));
        if (matches.length === 1 && open(matches[0]!) && items.filter((y) => fits(matches[0]!, y)).length === 1) {
          g = matches[0];
          defect = true;
        }
      }
      if (g === undefined) {
        groups.push({ finding: f, foundBy: [name], seats: new Set([seat]), sources: new Set(f.source === null ? [] : [f.source]) });
        continue;
      }
      claimed.add(g);
      g.foundBy.push(name);
      g.seats.add(seat);
      if (f.source !== null) g.sources.add(f.source);
      const was = g.finding;
      g.finding = joinVersions(was, f);
      if (defect) g.finding = { ...g.finding, line_number: Math.min(was.line_number, f.line_number), line_end: Math.max(was.line_end, f.line_end) };
    }
  }
  return groups;
}

// Every source each merged item's group joined, which its representative
// alone may not carry.
const groupSources = new WeakMap<ReportFinding, Set<string>>();
const named = (groups: Group[]): ReportFinding[] =>
  groups.map((g) => {
    const f = { ...g.finding, found_by: [...g.foundBy] };
    groupSources.set(f, g.sources);
    return f;
  });

// Whether `item` of `items` is one of the merged findings: the same
// candidate, the same key, or one defect with exactly one of them when
// that one is one defect with no other item, so a broad finding never
// takes two. By overlap alone, only when both groups hold at most one
// source between them and no seat raised both: a seat that kept the two
// apart said they differ.
const amongFindings = (item: ReportFinding, items: readonly ReportFinding[], findings: readonly ReportFinding[]): boolean => {
  if (findings.some((f) => sameCandidate(f, item) || findingKey(f) === findingKey(item))) return true;
  const agree = (a: ReportFinding, b: ReportFinding) => oneDefect(a, b) && new Set([...(groupSources.get(a) ?? []), ...(groupSources.get(b) ?? [])]).size <= 1;
  const near = findings.filter((f) => agree(f, item));
  return near.length === 1 && items.filter((i) => agree(near[0]!, i)).length === 1 && !(near[0]!.found_by ?? []).some((n) => (item.found_by ?? []).includes(n));
};

// The notes of findings of different seats that may be one defect: the
// later one names the earlier.
function noteNeighbours(findings: ReportFinding[]): ReportFinding[] {
  return findings.map((f, j) => {
    const notes = findings.slice(0, j)
      .filter((e) => near(e, f) && !(e.found_by ?? []).some((n) => (f.found_by ?? []).includes(n)))
      .map((e) => `May be the same defect as "${e.title}" at ${e.file_path}:${e.line_number}, found by ${(e.found_by ?? []).join(", ")}.`);
    if (notes.length === 0) return f;
    // The copy keeps the sources its group joined.
    const noted = { ...f, notes: [...f.notes, ...notes] };
    const sources = groupSources.get(f);
    if (sources) groupSources.set(noted, sources);
    return noted;
  });
}

const OBSERVATION_CAP = 12;

// The seats' reports as one report, in config order whatever order the
// seats finished in. `base`: the report whose summary, scanners, impact and
// stats stand (the lead's). Left out of the merge: a seat with no answer
// that passed the checks, and a seat that left its boundary. `complete`: at
// least one seat finished a complete review and none left its boundary; the
// verdict is then computed from the merged findings and the candidates no
// seat disposed of, as a single review's is, else it is incomplete.
// `required`: every candidate that needs a disposition, listed unchecked
// when no seat joins.
export function mergeSeats(seats: readonly SeatReport[], opts: { config: Config; base: Report; required?: readonly Candidate[] }): { report: Report; complete: boolean; tallies: SeatTally[] } {
  const ordered = [...seats].sort((a, b) => a.index - b.index);
  const joined = ordered.filter((s): s is SeatReport & { report: Report } => s.report !== null && s.status !== "boundary");
  const lists = (pick: (r: Report) => readonly ReportFinding[] | undefined) => joinSeats(joined.map((s) => ({ seat: s.index, name: s.name, items: pick(s.report) ?? [] })));
  const findings = noteNeighbours(named(lists((r) => r.findings)));
  const possibleAll = named(lists((r) => r.possible));
  const possible = possibleAll.filter((p) => !amongFindings(p, possibleAll, findings));
  const observationsAll = named(lists((r) => r.observations));
  const allObservations = observationsAll.filter((o) => !amongFindings(o, observationsAll, findings));
  const bySeverity = (a: ReportFinding, b: ReportFinding): number => severityRank(b.severity) - severityRank(a.severity) || (b.confidence ?? 0) - (a.confidence ?? 0);
  allObservations.sort(bySeverity);
  const anyObservations = joined.some((s) => s.report.observations !== undefined);
  const omitted = joined.reduce((n, s) => n + (s.report.observations_omitted ?? 0), 0) + Math.max(0, allObservations.length - OBSERVATION_CAP);
  const outside = named(lists((r) => r.outside_change));
  // An older issue that another seat calls this change's is that finding.
  const olderAll = named(lists((r) => r.pre_existing));
  const older = olderAll.filter((o) => !amongFindings(o, olderAll, findings)).sort(bySeverity);

  // Each candidate, as each seat disposed of it.
  const raisedBy = new Map<string, string[]>();
  for (const s of joined) {
    const cited = new Set([...s.report.findings, ...s.report.possible, ...(s.report.observations ?? []), ...(s.report.pre_existing ?? []), ...s.report.outside_change].map((f) => f.candidate).filter((c): c is string => c !== null));
    for (const c of cited) raisedBy.set(c, [...(raisedBy.get(c) ?? []), s.name]);
  }
  const dropped: Report["dropped"] = [];
  const disagreements: Disagreement[] = [];
  for (const s of joined) {
    for (const d of s.report.dropped) {
      const raisers = raisedBy.get(d.candidate.id);
      if (raisers !== undefined) {
        disagreements.push({ candidate: d.candidate.id, token: d.candidate.token, raisedBy: raisers.join(", "), droppedBy: s.name, reason: d.reason });
        continue;
      }
      const kept = dropped.find((x) => x.candidate.id === d.candidate.id);
      if (kept) kept.dropped_by!.push(s.name);
      else dropped.push({ ...d, dropped_by: [s.name] });
    }
  }
  // A candidate is unchecked when no seat that joined disposed of it: it is
  // in every such seat's not_reviewed. A seat's display lists can be cut
  // (its observations), its not_reviewed is not. With no seat joined,
  // every candidate that needs a disposition.
  const notReviewed = joined.length === 0
    ? [...(opts.required ?? opts.base.not_reviewed)]
    : joined[0]!.report.not_reviewed.filter((c) => joined.every((s) => s.report.not_reviewed.some((x) => x.id === c.id)));

  const lowConfidence = new Map<string, Report["low_confidence"][number]>();
  for (const s of joined) for (const l of s.report.low_confidence) {
    const key = `${l.file_path}\0${l.title}`;
    const had = lowConfidence.get(key);
    if (had === undefined || l.confidence > had.confidence) lowConfidence.set(key, l);
  }
  // A note every seat carries (a part of the change, say) is listed once;
  // any other names its seat.
  const everyone = (n: string) => joined.length > 1 && joined.every((s) => (s.report.notes ?? []).includes(n));
  const shared = [...new Set(joined.flatMap((s) => s.report.notes ?? []))].filter(everyone);
  const notes = [...shared, ...joined.flatMap((s) => (s.report.notes ?? []).filter((n) => !everyone(n)).map((n) => `${s.name}: ${n}`))];
  const complete = ordered.some((s) => s.status === "complete") && !ordered.some((s) => s.status === "boundary");
  const verdict = complete ? verdictFor(opts.config.blockOnSeverity, [...findings.map((f) => f.severity), ...notReviewed.map((c) => c.reviewSeverity)]) : "incomplete";
  const { notes: _baseNotes, observations: _o, observations_omitted: _oo, pre_existing: _pe, disagreements: _d, sent_to: _st, keyless: _kl, ...base } = opts.base;
  const report: Report = {
    ...base,
    verdict,
    findings,
    possible,
    below_threshold: joined.reduce((n, s) => Math.max(n, s.report.below_threshold), 0),
    outside_change: outside,
    low_confidence: [...lowConfidence.values()],
    not_reviewed: notReviewed,
    dropped,
    disagreements,
    ...(anyObservations || allObservations.length > 0 ? { observations: allObservations.slice(0, OBSERVATION_CAP), observations_omitted: omitted } : {}),
    ...(older.length > 0 ? { pre_existing: older } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
  const tallies = ordered.map((s) => {
    const mine = findings.filter((f) => f.found_by!.includes(s.name));
    return { name: s.name, findings: mine.length, alone: mine.filter((f) => f.found_by!.length === 1).length, merged: joined.includes(s as SeatReport & { report: Report }) };
  });
  return { report, complete, tallies };
}
