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
//                  when the two are each other's one overlap, repeats
//                  counted; either way also where one stands and the other
//                  names a repeat of its mistake; the higher severity is
//                  kept, then the primary's; `foundBy` names every reviewer
//                  that raised it
//   dispositions   both reviewers' kept, each marked with who made it
//   disagreements  each candidate one raised and the other dropped
//   failures       a budget refusal ends the whole review incomplete (the
//                  record says so in `missing`, the primary's findings stay);
//                  any other failure leaves the review as the primary made it
//                  and is named in the notes and the record
import { findingKey, mergedParts, namesPlaces, repeatNotes, repeatPlaces, sameDefect, severityRank, shortenedMissing, uncounted, verdictFor } from "@openqodex/core";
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
  // A place inside a candidate's lines is one of its own (see placesOf).
  const among = kept.candidate !== null ? named.slice(1) : named;
  const more = atEachPlace(left).slice(sameCandidate(kept, left) ? 1 : 0).filter((at) => !among.some((n) => overlap(n, at)));
  const beside = new Set(more.filter((at) => at.file_path === kept.file_path).map((at) => at.line_number));
  const elsewhere = new Set(more.filter((at) => at.file_path !== kept.file_path).map((at) => `${at.file_path}:${at.line_number}`));
  return { ...kept, severity, notes: [...kept.notes, ...repeatNotes([...beside], [...elsewhere])] };
}

// A joined finding as the report shows it. One version can name as a repeat the
// line where the other stands; the report gives that place already. Only here,
// for joining still needs the note to tell which findings are at that line.
function withoutOwnPlace(f: ReportFinding): ReportFinding {
  const own = (at: { file_path: string; line_number: number }): boolean => at.file_path === f.file_path && at.line_number === f.line_number;
  if (!repeatPlaces(f).some(own)) return f;
  const notes = f.notes.flatMap((note) => {
    if (!namesPlaces(note)) return [note];
    const others = repeatPlaces({ ...f, notes: [note] }).filter((at) => !own(at));
    return repeatNotes(others.filter((at) => at.file_path === f.file_path).map((at) => at.line_number), others.filter((at) => at.file_path !== f.file_path).map((at) => `${at.file_path}:${at.line_number}`));
  });
  return { ...f, notes };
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
    // primary finding are each other's one overlap, repeats counted: each
    // reviewer reports a defect once, so two second findings on one primary
    // finding are two defects, and neither joins it.
    const twin = merged[primary.findings.findIndex((p) => oneOverlap(p, f))];
    const same = merged.find((m) => findingKey(m.finding) === findingKey(f)) ?? atOnePlace(f, sameFinding) ?? twin ?? atOnePlace(f, oneOverlap);
    if (!same) merged.push({ finding: f, foundBy: [second.name] });
    else {
      // Several of its findings can be at the places of one of the primary's.
      if (same.foundBy.length === 1) same.foundBy.push(second.name);
      same.finding = joinVersions(same.finding, f);
    }
  }
  return { findings: merged.map((m) => (m.foundBy.length > 1 ? withoutOwnPlace(m.finding) : m.finding)), foundBy: merged.map((m) => m.foundBy), alone: merged.slice(primary.findings.length).map((m) => m.finding) };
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
  const hasKey = (f: ReportFinding): boolean => {
    const raw = mergedParts.get(f);
    return raw ? raw.every((q) => keys.has(findingKey(q))) : keys.has(findingKey(f));
  };
  return uncounted(possible, merged.alone, sameDefect, mergedParts).filter((f) => !hasKey(f));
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
//   2. their findingKey is equal, also to the one that a joined item had when
//      its seat gave it
//   3. one defect: neither cites a candidate, same file and category,
//      overlapping lines, sources equal or one of them none, and each is the
//      other's only such match across the two seats, repeats counted
// Rules 2 and 3 also hold at a place where only one of the two stands and the
// other names a repeat of its mistake, each after the same rule where both
// stand. So an item can be one with several of another seat, each at another
// place, and then all of them are one. Two items of one seat are joined in no
// other way, for its list is already deduplicated, and never when they share a
// place: the seat said that they are two.
// Then the higher severity wins: a later seat's text takes over only with
// a higher severity, keeping the earlier evidence and rule citation when it
// has none, and every place of a repeated mistake that either names. Where
// both stand the lines become the span of both, but never those of a repeat's
// place.
// Two findings of different seats a few lines apart that did not join are
// both kept, and the later one carries a note naming the other.
// Findings the severity threshold hides join by the same rules, and only
// their number reaches the report: one that another seat shows is not hidden.

// One seat's report, or null when it gave no answer that passed the checks.
// `hidden`: the findings its `below_threshold` counts. One with origin
// "scanner" is a scanner's hit the seat could not check, so it raised nothing.
export type SeatReport = { index: number; name: string; status: SeatStatus; report: Report | null; hidden: readonly ReportFinding[] };

// A seat's line: how many merged findings it raised, how many of those no
// other seat raised, and whether its report joined the merge.
export type SeatTally = { name: string; findings: number; alone: number; merged: boolean };

// `versions`: every item joined, as its seat gave it. `into`: the group this
// one became part of.
type Group = { finding: ReportFinding; versions: { seat: number; name: string; item: ReportFinding }[]; into?: Group };
const current = (g: Group): Group => (g.into ? current(g.into) : g);

// A place of a group. `stands`: an item stands there, else one only names it as
// a repeat of its mistake. `keys`: the findingKey there, and that of each item
// which stood there as its seat gave it, for joining changes lines and words.
type Place = { group: Group; at: ReportFinding; stands: boolean; keys: string[] };
// Where the group stands, then every other place of its items, with all its
// lines: a note keeps only the first. One that cites a candidate is no defect
// by overlap, so a repeat inside its lines is a place of its own.
const placesOf = (group: Group): Place[] => [
  { group, at: group.finding, stands: true, keys: [group.finding, ...group.versions.map((v) => v.item).filter((item) => overlap(item, group.finding))].map(findingKey) },
  ...group.versions.flatMap(({ item }) => atEachPlace(item).map((at) => ({ group, at, stands: at === item, keys: [findingKey(at)] }))).filter(({ at }) => !overlap(at, group.finding) || (at.candidate === null && group.finding.candidate !== null)),
];

const sameCandidate = (a: ReportFinding, b: ReportFinding): boolean => a.candidate !== null && a.candidate === b.candidate;
const sourcesAgree = (a: string | null, b: string | null): boolean => a === b || a === null || b === null;
const oneDefect = (a: ReportFinding, b: ReportFinding): boolean =>
  a.candidate === null && b.candidate === null && a.file_path === b.file_path && a.category === b.category && a.line_number <= b.line_end && b.line_number <= a.line_end && sourcesAgree(a.source, b.source);
// Two findings that may be one defect, for the note: one file, ranges at
// most three lines apart.
const NEAR_LINES = 3;
const near = (a: ReportFinding, b: ReportFinding): boolean => a.file_path === b.file_path && a.line_number <= b.line_end + NEAR_LINES && b.line_number <= a.line_end + NEAR_LINES;

// The sources of a group's items. A scanner's own is not one: it says nothing
// of the places where its mistake is repeated.
const sourcesOf = (g: Group): string[] => g.versions.flatMap(({ item }) => (item.candidate === null && item.source !== null ? [item.source] : []));
const candidatesOf = (g: Group): string[] => g.versions.flatMap(({ item }) => item.candidate ?? []);
// By every item of two groups, not only the two that stand: an item with no
// source or no candidate never takes two lenses or two candidates into one.
const agree = (a: Group, b: Group): boolean => [sourcesOf, candidatesOf].every((of) => new Set([...of(a), ...of(b)]).size <= 1);
const sharePlace = (a: ReportFinding, b: ReportFinding): boolean => atEachPlace(a).some((x) => atEachPlace(b).some((y) => overlap(x, y)));
const twoOfOneSeat = (a: Group, b: Group): boolean => a !== b && a.versions.some((v) => b.versions.some((w) => v.seat === w.seat && sharePlace(v.item, w.item)));

// The seats' lists of one kind (findings, possible issues, observations,
// outside findings) as one list, each item with the seats that raised it.
function joinSeats(lists: { seat: number; name: string; items: readonly ReportFinding[] }[]): Group[] {
  let groups: Group[] = [];
  const ofOne = (places: Place[]) => new Set(places.map((p) => p.group)).size === 1;
  for (const { seat, name, items } of lists) {
    // Matches count against the groups as they stood before this seat, so an
    // item of the seat that joined one never makes a later match of another
    // look unique, nor hides where the group stood.
    const theirs = groups.flatMap(placesOf);
    const own = items.map((item): Group => ({ finding: item, versions: [{ seat, name, item }] }));
    const ours = own.flatMap(placesOf);
    groups.push(...own);
    for (const exact of [true, false]) for (const bothStand of [true, false]) {
      const match = (p: Place, q: Place) =>
        (exact ? sameCandidate(p.at, q.at) || p.keys.some((key) => q.keys.includes(key)) : oneDefect(p.at, q.at)) && agree(current(p.group), current(q.group));
      for (const q of ours) {
        const there = theirs.filter((p) => match(p, q));
        const p = there.find((p) => (bothStand ? p.stands && q.stands : p.stands || q.stands) && !twoOfOneSeat(current(p.group), current(q.group)) && (exact || (ofOne(there) && ofOne(ours.filter((o) => match(p, o))))));
        if (p === undefined) continue;
        // The lines of both too, for a finding that itself stands there.
        if (p.stands && q.stands) for (const g of [current(p.group), current(q.group)]) {
          const all = [g.finding, p.at, q.at];
          if (g.finding.candidate === null && all.every((at) => overlap(at, g.finding))) g.finding = { ...g.finding, line_number: Math.min(...all.map((at) => at.line_number)), line_end: Math.max(...all.map((at) => at.line_end)) };
        }
        // The first of the two in the list takes the other in.
        const [g, other] = [current(p.group), current(q.group)].sort((a, b) => groups.indexOf(a) - groups.indexOf(b)) as [Group, Group];
        if (g === other) continue;
        g.finding = joinVersions(g.finding, other.finding);
        g.versions.push(...other.versions);
        other.into = g;
      }
    }
    groups = groups.filter((g) => g.into === undefined);
  }
  return groups;
}

// What each merged item's group joined that its representative alone may not
// carry: every source, and every place of its items with all its lines, for a
// note keeps only the first and does not say whether an item stands there. A
// place counts too when joining widened the lines that stand up to it, as long
// as it goes on beyond them, and always when they cite a candidate, for those
// match no finding by overlap; an item that cites a candidate stands with them.
type Named = Pick<Place, "at" | "stands">;
const joinedOf = new WeakMap<ReportFinding, { sources: Set<string>; places: Named[] }>();
const goesBeyond = (at: ReportFinding, f: ReportFinding): boolean => !overlap(at, f) || (at.candidate === null && (f.candidate !== null || at.line_number < f.line_number || at.line_end > f.line_end));
const placesBeyond = (g: Group): Named[] => g.versions.flatMap(({ item }) => atEachPlace(item).map((at) => ({ at, stands: at === item }))).filter(({ at }) => goesBeyond(at, g.finding));
const named = (groups: Group[]): ReportFinding[] =>
  groups.map((g) => {
    const f = { ...(g.versions.length > 1 ? withoutOwnPlace(g.finding) : g.finding), found_by: [...new Set([...g.versions].sort((a, b) => a.seat - b.seat).map((v) => v.name))] };
    joinedOf.set(f, { sources: new Set(sourcesOf(g)), places: placesBeyond(g) });
    return f;
  });

// Two items that are the same finding, two merged ones that may be one defect
// by overlap alone, and two that one seat raised both of.
const sameItem = (a: ReportFinding, b: ReportFinding): boolean => sameCandidate(a, b) || findingKey(a) === findingKey(b);
const mayBeOne = (a: ReportFinding, b: ReportFinding): boolean => oneDefect(a, b) && sourcesFit(a, b);
const sourcesFit = (a: ReportFinding, b: ReportFinding): boolean => new Set([...(joinedOf.get(a)?.sources ?? []), ...(joinedOf.get(b)?.sources ?? [])]).size <= 1;
const shareSeat = (a: ReportFinding, b: ReportFinding): boolean => (a.found_by ?? []).some((n) => (b.found_by ?? []).includes(n));

// The places of `f`, by number, where it is one with `item` by `same`: 0 where
// it stands, then each one that goes beyond its own lines where it names a
// repeat of its mistake. An item of one of the two stands there, as in
// joinSeats. Seats may give one candidate different categories, so a repeat is
// compared in each category an item named it in, with the lines it has there;
// the category of `f` says nothing of a repeat that only another item names.
const placesApart = (f: ReportFinding): Named[][] => {
  const joined = joinedOf.get(f)?.places ?? [];
  const repeats = atEachPlace(f).filter((at) => !overlap(at, f));
  // No note is outside the lines of `f` for one that they were widened up to:
  // it has the lines of the items there that reach out of them, and no others.
  for (const { at } of joined) if (overlap(at, f) && !repeats.some((r) => overlap(r, at))) repeats.push(at);
  return [[{ at: f, stands: true }], ...repeats.map((at) => {
    const items = joined.filter((p) => overlap(p.at, at) && (!overlap(at, f) || overlap(p.at, f)));
    const places = items.length > 0 ? items : [{ at, stands: false }];
    return [...new Set(places.map((p) => p.at.category))].map((category) => {
      const there = places.filter((p) => p.at.category === category);
      return { at: { ...at, category, line_number: Math.min(...there.map((p) => p.at.line_number)), line_end: Math.max(...there.map((p) => p.at.line_end)) }, stands: there.some((p) => p.stands) };
    });
  })];
};
const placesMet = (f: ReportFinding, item: ReportFinding, same: (a: ReportFinding, b: ReportFinding) => boolean): number[] =>
  placesApart(f).flatMap((ps, i) => (placesApart(item).some((qs) => ps.some((p) => qs.some((q) => (p.stands || q.stands) && same(p.at, q.at)))) ? [i] : []));

// Whether `item` of `items` is one of the merged findings: the same
// candidate, the same key, or one defect with exactly one of them when
// that one is one defect with no other item, so a broad finding never
// takes two. By overlap alone, only when both groups hold at most one
// source between them and no seat raised both: a seat that kept the two
// apart said they differ.
const amongFindings = (item: ReportFinding, items: readonly ReportFinding[], findings: readonly ReportFinding[]): boolean => {
  if (findings.some((f) => sameItem(f, item))) return true;
  const near = findings.filter((f) => mayBeOne(f, item));
  return near.length === 1 && items.filter((i) => mayBeOne(near[0]!, i)).length === 1 && !shareSeat(near[0]!, item);
};

// The notes of findings of different seats that may be one defect: the
// later one names the earlier.
function noteNeighbours(findings: ReportFinding[]): ReportFinding[] {
  return findings.map((f, j) => {
    const notes = findings.slice(0, j)
      .filter((e) => near(e, f) && !(e.found_by ?? []).some((n) => (f.found_by ?? []).includes(n)))
      .map((e) => `May be the same defect as "${e.title}" at ${e.file_path}:${e.line_number}, found by ${(e.found_by ?? []).join(", ")}.`);
    if (notes.length === 0) return f;
    // The copy keeps what its group joined.
    const noted = { ...f, notes: [...f.notes, ...notes] };
    const joined = joinedOf.get(f);
    if (joined) joinedOf.set(noted, joined);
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
  const join = (pick: (s: SeatReport & { report: Report }) => readonly ReportFinding[] | undefined) => joinSeats(joined.map((s) => ({ seat: s.index, name: s.name, items: pick(s) ?? [] })));
  const lists = (pick: (r: Report) => readonly ReportFinding[] | undefined) => join((s) => pick(s.report));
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
  // Hidden by every seat that found it. A scanner's hit one seat could not
  // check is not hidden once another seat dropped it. A finding one seat
  // hides and another shows, there or as a repeat of its mistake, is shown:
  // it is left out before the seats' lists are joined, because a join widens
  // lines and may take in a neighbour. What is left is shown by overlap when
  // every shown item it overlaps, in any list, is one defect with it and with
  // each other: one defect can be a possible issue and an observation at once.
  const droppedIds = new Set(joined.flatMap((s) => s.report.dropped.map((d) => d.candidate.id)));
  const hides = (s: SeatReport) => s.hidden.filter((h) => h.origin !== "scanner" || !droppedIds.has(h.candidate!));
  const listed = (r: Report) => [...r.findings, ...r.possible, ...(r.observations ?? []), ...(r.pre_existing ?? [])];
  const shownElsewhere = (h: ReportFinding) =>
    joined.some((s) => listed(s.report).some((f) => placesMet(f, h, sameItem).length > 0) && joined.some((t) => t !== s && hides(t).some((x) => sameItem(x, h))));
  const hiddenAll = named(join((s) => hides(s).filter((h) => !shownElsewhere(h))));
  const shown = [...findings, ...possible, ...allObservations, ...older];
  const met = (f: ReportFinding, item: ReportFinding) => (sourcesFit(f, item) ? placesMet(f, item, oneDefect) : []);
  const hidden = hiddenAll.filter((h) => {
    const near = shown.filter((f) => met(f, h).length > 0);
    const oneDefectAll = near.every((a, i) => !shareSeat(a, h) && near.slice(i + 1).every((b) => met(a, b).length > 0 && !shareSeat(a, b)));
    const alone = near.every((f) => met(f, h).some((place) => hiddenAll.every((x) => x === h || !met(f, x).includes(place))));
    return near.length === 0 || !oneDefectAll || !alone;
  });

  // Each candidate, as each seat disposed of it.
  const raisedBy = new Map<string, string[]>();
  for (const s of joined) {
    const cited = new Set([...s.report.findings, ...s.report.possible, ...(s.report.observations ?? []), ...(s.report.pre_existing ?? []), ...s.report.outside_change, ...s.hidden.filter((h) => h.origin !== "scanner")].map((f) => f.candidate).filter((c): c is string => c !== null));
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
    below_threshold: hidden.length,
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
