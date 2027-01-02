// The end of a staged review. Every finder and verifier has answered, and this
// decides for each candidate, by its id, where it goes, which rule puts it
// there and which candidate it is folded into. The report, the submission, the
// rows of verdicts.json and the ledger's places are all written from those
// decisions, so they cannot tell different stories.
//
// It reads no file, calls no model and changes nothing it is given. The order
// the candidates come in does not matter.
import { candidateFinding, checkSubmission, findingKey, findingRules, GLOBAL_CONFIDENCE_FLOOR, MAX_OBSERVATIONS, POSSIBLE_CONFIDENCE_FLOOR, ruleProblem, verdictFor } from "./finalize.js";
import type { LedgerEvent } from "./ledger.js";
import { repeatNotes } from "./render/common.js";
import { severityRank } from "./severity.js";
import type { Candidate, Change, Config, FindCandidate, FindingV2, InstructionFile, Report, ReportFinding, RunManifest, ScanResult, Severity, SubmissionV2, VerifyCandidate, VerifyVerdict } from "./types.js";
import { isScannerOrigin } from "./types.js";

// Unresolved finder candidates at or above this confidence are surfaced in
// report.possible (non-blocking) instead of low_confidence.
export const UNRESOLVED_POSSIBLE_FLOOR = 0.6;

// A candidate the verifiers were given (or a near-duplicate finder candidate
// folded into one before verification), its verdict with the reason, and what
// the review then did with it. `by` and `verdict` are null when no verifier
// answered for it (`not_verified`, or a pre-verification fold). `folded_into`
// names the candidate a duplicate was folded into, when there was one.
export type VerdictOutcome = "finding" | "possible" | "low_confidence" | "observation" | "observation_omitted" | "below_threshold" | "rule_disabled" | "refuted" | "already_there" | "no_action" | "duplicate" | "unresolved" | "not_verified";
export type VerdictRecord = {
  id: string; kind: VerifyCandidate["kind"]; raised_by: string[]; title: string; file_path: string; line_number: number;
  by: string | null; verdict: VerifyVerdict["verdict"] | null; reason: string | null; duplicate_of: string | null; folded_into: string | null;
  severity: VerifyVerdict["severity"] | null; confidence: number | null; tier: VerifyVerdict["tier"] | null; outcome: VerdictOutcome;
};

// Where the ledger says a candidate ended (its `placed` event).
export type Placement = Pick<Extract<LedgerEvent, { at: "placed" }>, "id" | "group" | "rule" | "folded_into">;

// A candidate the verifiers were given and what became of it.
export type StagedCandidate = {
  candidate: VerifyCandidate;
  // The near-duplicates folded into it before a verifier read it.
  folded?: readonly { candidate: FindCandidate; foundBy: string[] }[];
  // The verdict, the role that gave it, and its rank among all verdicts as the
  // review planned them. The report lists findings by rank, and of two equal
  // ones it keeps the first.
  answer?: { verdict: VerifyVerdict; by: string; rank: number };
  // Why no verdict of this candidate counts, even one it has.
  unverified?: string;
  // Set on an unverified scanner candidate given up on alone, while the rest
  // of its batch stands.
  isolated?: boolean;
  // The reconciler's merge, when its duplicate_of came from there.
  reconciled?: { keep: string; reason: string };
};

export type StagedAssemblyInput = {
  change: Change;
  scan: ScanResult;
  manifest: RunManifest;
  config: Config;
  confidenceFloor?: number;
  instructionFiles?: readonly InstructionFile[];
  lineCount: (path: string) => number | null;
  summary: string;
  candidates: readonly StagedCandidate[];
  // What the finders' evidence check dropped. Only the report lists these.
  dropped: readonly { title: string; file_path: string; confidence: number; reason: string }[];
  // The report's notes: `notes` come first and `coverageNotes` last.
  notes: readonly string[];
  coverageNotes: readonly string[];
  // Set when some of the change was not reviewed.
  incomplete: boolean;
  generatedAt: string;
};

export type StagedAssemblyResult =
  | {
      ok: true;
      report: Report;
      // What `report.below_threshold` counts, as SubmissionCheck's `hidden`. One
      // with origin "scanner" is a hit no verifier could check.
      hidden: ReportFinding[];
      // The findings and the scanners' candidates, so a replay without a model
      // reaches the same verdict.
      submission: SubmissionV2;
      verdicts: VerdictRecord[];
      placements: Placement[];
      // The folds no earlier merge leads to.
      merges: { id: string; into: string }[];
    }
  // An answer broke a rule. `id` names its candidate, so its verifier can be
  // asked again.
  | { ok: false; errors: { id: string | null; text: string }[] };

const DECLARED_DESIGN_START = /^\s*(?:[-*+>#]\s*)*(?:\*\*|__|[*_`([])*\s*declared\s+design\s*(?:\*\*|__|[*_`)\]])*\s*:/i;
const DECLARED_DESIGN_ANY = /\bdeclared\s+design\s*(?:\*\*|__|[*_`)\]])*\s*:/i;
// Whether the verdict says that the repository chose this on purpose.
export const isDeclaredDesign = (v: VerifyVerdict): boolean =>
  DECLARED_DESIGN_START.test(v.reason) || (v.verdict === "confirmed" && v.tier === "observation" && DECLARED_DESIGN_ANY.test(v.reason));

// Whether a confirmed problem is one for the developer. One that breaks
// nothing is not, unless something else says that it matters: a scanner raised
// it, it is severe or about security, a written rule names it, or the
// repository declares it as its design.
export function isActionableVerdict(c: VerifyCandidate, v: VerifyVerdict, instructionFiles: readonly InstructionFile[] = []): boolean {
  if (v.effect === undefined || v.effect === "wrong_result" || v.effect === "written_rule" || c.kind === "scanner") return true;
  return v.category === "security" || c.candidate.category === "security" || severityRank(v.severity) >= severityRank("major")
    || (!!v.rule && ruleProblem(v.rule, instructionFiles) === null) || isDeclaredDesign(v);
}

type Rules = ReturnType<typeof findingRules>;
type HiddenRule = Extract<VerdictOutcome, "refuted" | "already_there" | "no_action" | "duplicate" | "below_threshold" | "rule_disabled" | "observation_omitted">;
type Place = { group: Exclude<Placement["group"], "hidden">; rule: string } | { group: "hidden"; rule: HiddenRule; folded_into?: string | null };

// A confirmed candidate.
type Item = {
  id: string;
  candidate: VerifyCandidate;
  verdict: VerifyVerdict;
  reconciled?: { keep: string; reason: string };
  finding: FindingV2;
  // The finding as the report prints it.
  entry: ReportFinding;
  // Its confidence against the floor of its source: "counted" at the floor,
  // "possible" under it, "low" when it is under POSSIBLE_CONFIDENCE_FLOOR too.
  // A problem of an open cause is at most "possible", unless the severity
  // threshold hides it anyway.
  weight: "counted" | "possible" | "low" | "disabled";
  // Whether it counts as an observation: its tier says so, and it is not one
  // with a problem of an open cause.
  note: boolean;
  group: Group;
  // The confirmed candidate its duplicate_of names.
  duplicateOf?: Item;
  // Whether it has a line in low_confidence.
  traced: boolean;
};

// The items the report takes for one problem (findingKey): the same lines and
// category from the same source, and the same title when no scanner raised it.
type Group = {
  items: Item[];
  // The most severe counted item, whose text the report prints, and whether
  // the severity threshold lists it.
  best?: Item;
  listed: boolean;
  // "finding" when it is listed and one of its counted items is a finding,
  // else "observation" when any item is one.
  tier: VerifyVerdict["tier"] | null;
  // The item that stands for the group. The others are its duplicates.
  keeper?: Item;
  // The groups a duplicate_of links it to, in either direction.
  linked: Set<Group>;
  // The item of another group this one is folded into.
  into?: Item;
  // The severity it got from a finding folded into it.
  raised?: Severity;
  // Set on an observation whose duplicate is a finding: that one is shown.
  superseded: boolean;
  // The list it is on, or "omitted" for an observation past the last listed.
  shownAs?: "finding" | "observation" | "possible" | "omitted";
  // The shown group that speaks for this one.
  owner?: Group;
  // Where else the problem is: lines of other files, and more lines of its own.
  elsewhere: { file_path: string; line_number: number }[];
  alsoAt: Set<number>;
  // Those lines of other files where the reconciler saw it repeated.
  alsoIn: Set<string>;
};

const hidden = (rule: HiddenRule): Place => ({ group: "hidden", rule });
const isObservation = (item: Item): boolean => item.note;
const foldedInto = (survivor: string | null): Place => ({ group: "hidden", rule: "duplicate", folded_into: survivor });
// A confirmed problem nobody can tell the cause of: shown with that question,
// and never blocking. An observation never blocks, so it stays one.
const openCause = (v: VerifyVerdict): boolean => v.cause === "cannot_tell" && v.tier === "finding";
// What a possible issue leaves open.
const openQuestion = (open: string, reason: string): string => `${open}${reason.trim() ? `: ${reason.trim()}` : ""}`;
const rootOf = (item: Item): Item => (item.group.into ? rootOf(item.group.into) : item);
// What raised a candidate, as its finding cites it.
export const sourceOf = (c: VerifyCandidate): string | null => (c.kind === "scanner" ? c.candidate.token : c.candidate.lens ? `lens:${c.candidate.lens}` : null);
const bySeverity = (a: ReportFinding, b: ReportFinding): number => severityRank(b.severity) - severityRank(a.severity) || (b.confidence ?? 0) - (a.confidence ?? 0);
// A finding is as severe as its most severe counted finding, or one folded
// into it. An observation in the same place never counts.
const severityOf = (group: Group): Severity => group.raised ?? group.keeper!.finding.severity;

function findingOf(c: VerifyCandidate, v: VerifyVerdict): FindingV2 {
  return {
    severity: v.severity, category: v.category, confidence: v.confidence, file_path: v.file_path, line_number: v.line_number, ...(v.line_end !== undefined ? { line_end: v.line_end } : {}), title: v.title,
    problem: v.problem, consequence: v.consequence, fix: v.fix, suggested_change: v.suggested_change ?? null, source: sourceOf(c), candidate: c.kind === "scanner" ? c.id : null, ...(v.rule ? { rule: v.rule } : {}),
  };
}

// An unresolved candidate as a possible issue: what its finder claims, and why
// that stands open.
function openFinding(c: FindCandidate, source: string | null, reason: string): ReportFinding {
  const evidence = c.evidence.filter((e) => !e.removed && e.file_path !== c.file_path).map(({ file_path, line_number }) => ({ file_path, line_number }));
  return {
    origin: "agent", severity: c.severity, category: c.category, confidence: c.confidence, file_path: c.file_path, line_number: c.line_number, line_end: c.line_end ?? c.line_number, title: c.title,
    description: c.claim, problem: c.claim, consequence: "", fix: "", suggested_change: null, source, candidate: null,
    notes: [openQuestion("verifier could not disprove or confirm", reason)],
    ...(evidence.length ? { evidence } : {}),
  };
}

// The most severe item as the report shows it, the first of equals. A note
// that leads a group shows a severity its own finding does not have.
function strongest(items: readonly Item[]): Item | undefined {
  let best: Item | undefined;
  for (const item of items) if (!best || severityRank(item.entry.severity) > severityRank(best.entry.severity)) best = item;
  return best;
}

// The groups with an item of this weight, by the first such item.
const groupsWith = (items: readonly Item[], weight: Item["weight"]): Group[] => [...new Set(items.filter((i) => i.weight === weight).map((i) => i.group))];

// An observation never speaks for a problem of an open cause, or the problem
// would be hidden behind it. Neither does a problem in the same place that the
// severity threshold hides. So an observation that is one with such a problem,
// by its place or by its links, counts for nothing of its own, and it ends as
// that problem's duplicate.
function showOpenCauses(items: readonly Item[], rules: Rules): void {
  const open = new Set(items.filter((i) => openCause(i.verdict) && i.weight === "possible" && rules.shown(i.entry)).map((i) => i.group));
  const reached = new Set(open);
  for (const group of reached) for (const next of group.linked) reached.add(next);
  for (const item of items) {
    if (item.weight === "disabled" || !(item.note ? reached.has(item.group) : open.has(item.group) && !rules.shown(item.entry))) continue;
    item.note = false;
    item.weight = "low";
  }
}

// Every confirmed candidate in its group, with what the group is on its own.
function itemsOf(confirmed: readonly Pick<Item, "candidate" | "verdict" | "reconciled" | "finding">[], rules: Rules): Item[] {
  const groups = new Map<string, Group>();
  const items = confirmed.map(({ candidate, verdict, reconciled, finding }): Item => {
    const printed = rules.toFinding(finding);
    const key = findingKey(printed);
    const group = groups.get(key) ?? { items: [], listed: false, tier: null, linked: new Set(), superseded: false, elsewhere: [], alsoAt: new Set(), alsoIn: new Set() };
    groups.set(key, group);
    const sure = finding.confidence >= rules.floorOf(finding.source);
    const open = openCause(verdict);
    const weight = rules.disabled(finding.source) ? "disabled" : sure && !(open && rules.shown(printed)) ? "counted" : sure || finding.confidence >= POSSIBLE_CONFIDENCE_FLOOR ? "possible" : "low";
    const entry = open ? { ...printed, notes: [openQuestion("verifier could not tell whether this change caused it", verdict.reason), ...printed.notes] } : printed;
    const item: Item = { id: candidate.id, candidate, verdict, reconciled, finding, entry: rules.redact(entry), weight, note: verdict.tier === "observation", group, traced: false };
    group.items.push(item);
    return item;
  });
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    item.duplicateOf = byId.get(item.verdict.duplicate_of ?? "");
    if (!item.duplicateOf) continue;
    item.group.linked.add(item.duplicateOf.group);
    item.duplicateOf.group.linked.add(item.group);
  }
  showOpenCauses(items, rules);
  // A finding-tier possible issue passing the severity threshold wins over an
  // observation sharing its key when no counted finding holds the key.
  for (const group of groups.values()) {
    const hasProblem = group.items.some((i) => i.weight === "counted" && !isObservation(i) && !openCause(i.verdict));
    if (hasProblem || !group.items.some((i) => !isObservation(i) && i.weight === "possible" && rules.shown(i.entry))) continue;
    for (const item of group.items) {
      if (!item.note || item.weight === "disabled") continue;
      item.note = false;
      item.weight = "low";
    }
  }
  // The lead the reconciler chose stands for every place of a repeated mistake.
  // So it is as severe as the worst of them before the severity threshold is
  // asked, or a trifle would leave each of its copies listed on its own.
  const sound = (item: Item): boolean => item.weight === "counted" && !openCause(item.verdict);
  for (const item of items) {
    const lead = item.reconciled && byId.get(item.reconciled.keep);
    const { severity } = item.finding;
    if (!lead || !sound(item) || !sound(lead) || isObservation(item) !== isObservation(lead) || severityRank(severity) <= severityRank(lead.entry.severity)) continue;
    lead.entry = { ...lead.entry, severity };
    // The saved answer has no tier, so a replay takes a scanner's note for a
    // finding: it keeps its own severity there.
    if (!isObservation(lead)) lead.finding = { ...lead.finding, severity };
  }
  for (const group of groups.values()) {
    const counted = group.items.filter((i) => i.weight === "counted");
    const problem = strongest(counted.filter((i) => !isObservation(i) && !openCause(i.verdict)));
    group.best = strongest(counted);
    group.listed = group.best !== undefined && rules.shown(group.best.entry);
    group.tier = group.listed && problem ? "finding" : group.items.some(isObservation) ? "observation" : null;
    if (group.tier === "finding") group.keeper = problem;
    else if (group.tier === "observation") group.keeper = strongest(counted.filter(isObservation)) ?? group.best ?? group.items.find(isObservation);
    else group.keeper = group.best ?? strongest(group.items.filter((i) => i.weight === "possible"));
  }
  return items;
}

// Folds each group into the first shown one its duplicates lead to, however
// many steps away.
function foldDuplicates(items: readonly Item[], rules: Rules, shownObservations: ReadonlySet<Group>): void {
  for (const item of items) {
    item.group.into = undefined;
    item.group.raised = undefined;
    item.group.superseded = false;
  }
  const folds = new Map<Group, Item>();
  for (const item of items) {
    const { group } = item;
    // An observation never folds away the finding in its own place.
    if (isObservation(item) && group.tier === "finding") continue;
    const seen = new Set<Item>();
    let at = item;
    let into: Item | undefined;
    while (at.duplicateOf && !into && !seen.has(at)) {
      seen.add(at);
      at = at.duplicateOf;
      // Only an observation folds into one: a finding is never hidden by it.
      // A finding counts as shown only when its own finding-tier severity clears
      // the threshold (not lifted only by an observation sharing its key).
      const shown = isObservation(at)
        ? isObservation(item) && shownObservations.has(at.group)
        : at.group.tier === "finding" && rules.shown({ ...at.group.best!.entry, severity: severityOf(at.group) });
      if (shown && at.group !== group) into = at;
    }
    if (into) folds.set(group, into);
    else if (group.listed && !isObservation(item) && isObservation(at) && at.group !== group && at.group.tier === "observation") at.group.superseded = true;
  }
  // Two items in one place can close a circle (one into B, B into the other),
  // which would fold every group in it away. The first one listed stays.
  const listed = groupsWith(items, "counted").filter((g) => g.listed);
  for (const start of folds.keys()) {
    const path: Group[] = [];
    let at = start;
    while (folds.has(at) && !path.includes(at)) {
      path.push(at);
      at = folds.get(at)!.group;
    }
    if (!path.includes(at)) continue;
    const circle = path.slice(path.indexOf(at));
    folds.delete(listed.find((g) => circle.includes(g)) ?? at);
  }
  for (const [group, into] of folds) group.into = into;
  // A folded finding hands on its severity when that is higher, so a folded
  // major still blocks.
  for (const [group, into] of folds) {
    if (group.tier !== "finding") continue;
    const root = rootOf(into).group;
    if (severityRank(severityOf(group)) > severityRank(severityOf(root))) root.raised = severityOf(group);
  }
}

// A shown group speaks for every group its duplicates reach, in either
// direction, so none of those is listed too. Of several, the nearest does.
function claim(shown: readonly Group[]): void {
  for (const group of shown) group.owner = group;
  const reached = [...shown];
  for (const group of reached) {
    for (const next of group.linked) {
      if (next.owner) continue;
      next.owner = group.owner;
      reached.push(next);
    }
  }
}

// The report's lists of confirmed candidates, each as groups in print order.
function listsOf(items: readonly Item[], rules: Rules): { findings: Group[]; observations: Group[]; possible: Group[]; lowConfidence: Report["low_confidence"]; belowThreshold: Group[] } {
  const counted = groupsWith(items, "counted");
  const byBest = (a: Group, b: Group): number => bySeverity(a.best!.entry, b.best!.entry);
  // A scanner's observation under the severity threshold is not listed, unless
  // it breaks a written rule. Of two equal ones, the one the severity threshold
  // lists comes first.
  const byObserved = (a: Group, b: Group): number => byBest(a, b) || Number(b.listed) - Number(a.listed);
  const observed = counted.filter((g) => g.tier === "observation" && (g.listed || !isScannerOrigin(g.best!.entry) || g.best!.entry.rule)).sort(byObserved);
  // Folding or superseding earlier observations can shift later ones into the
  // top MAX_OBSERVATIONS; re-fold until every surviving top observation is an
  // eligible fold target, so no duplicate observation is shown twice.
  const shownObservations = new Set(observed.slice(0, MAX_OBSERVATIONS));
  let observations: Group[];
  for (;;) {
    foldDuplicates(items, rules, shownObservations);
    observations = observed.filter((g) => !g.into && !g.superseded);
    let grew = false;
    for (const group of observations.slice(0, MAX_OBSERVATIONS)) {
      if (shownObservations.has(group)) continue;
      shownObservations.add(group);
      grew = true;
    }
    if (!grew) break;
  }

  // A finding that only an observation in its place made severe enough is not
  // listed either.
  const findings = counted.filter((g) => g.tier === "finding" && !g.into && rules.shown({ ...g.best!.entry, severity: severityOf(g) }));
  for (const group of findings) group.shownAs = "finding";
  for (const [i, group] of observations.entries()) group.shownAs = i < MAX_OBSERVATIONS ? "observation" : "omitted";
  claim([...findings, ...observations]);

  const underFloor = groupsWith(items, "possible").filter((g) => !g.best);
  const possible: Group[] = [];
  for (const group of underFloor.filter((g) => g.tier === null && rules.shown(g.keeper!.entry)).sort((a, b) => bySeverity(a.keeper!.entry, b.keeper!.entry))) {
    if (group.owner) continue;
    group.shownAs = "possible";
    possible.push(group);
    claim([group]);
  }

  // The rest under its floor has a line with its confidence, unless something
  // shown speaks for it. A possible issue does not speak for an observation.
  const observationLines = new Set(items.filter((i) => isObservation(i) && i === i.group.keeper && !i.group.best && i.weight !== "disabled"));
  const lines = new Set([
    ...items.filter((i) => i.weight === "low"),
    ...underFloor.map((g) => strongest(g.items.filter((i) => i.weight === "possible"))!).filter((i) => !rules.shown(i.entry)),
    ...observationLines,
  ]);
  for (const item of lines) item.traced = !item.group.into && (!item.group.owner || (isObservation(item) && item.group.owner.shownAs === "possible"));

  return {
    findings,
    observations,
    possible,
    lowConfidence: [...lines].filter((i) => i.traced).map((i) => ({
      title: i.entry.title, file_path: i.entry.file_path, confidence: i.finding.confidence, floor: rules.floorOf(i.finding.source),
      // wording: session
      ...(observationLines.has(i) ? { reason: "observation under the floor" } : {}),
    })),
    belowThreshold: counted.filter((g) => !g.shownAs && (g.tier === "finding" ? !g.into : !g.listed)),
  };
}

// The problems the old code already had, each listed once. Nothing blocks on
// them, so no floor and no severity threshold hides one. Of two that are one
// problem the more severe is listed, and of equals the one the other names.
function olderOf(items: readonly Item[]): Group[] {
  const groups = [...new Set(items.filter((i) => i.weight !== "disabled").map((i) => i.group))];
  const names = (g: Group): number => Number(g.items.some((i) => i.duplicateOf !== undefined && i.duplicateOf.group !== g));
  for (const group of groups) group.keeper = strongest(group.items);
  const older: Group[] = [];
  for (const group of groups.sort((a, b) => severityRank(severityOf(b)) - severityRank(severityOf(a)) || names(a) - names(b))) {
    if (group.owner) continue;
    older.push(group);
    claim([group]);
  }
  return older.sort((a, b) => bySeverity(a.keeper!.entry, b.keeper!.entry));
}

function placeOfOlder(item: Item): Place {
  if (item.weight === "disabled") return hidden("rule_disabled");
  const { keeper } = item.group.owner!;
  return { group: "hidden", rule: "already_there", ...(item === keeper ? {} : { folded_into: keeper!.id }) };
}

// Where a confirmed candidate goes, once the lists are made.
function placeOf(item: Item, listed: (severity: Severity) => boolean): Place {
  const { group } = item;
  if (group.shownAs === "omitted") return hidden("observation_omitted");
  if (group.shownAs) return item === group.keeper ? { group: group.shownAs, rule: group.shownAs !== "possible" ? "confirmed" : openCause(item.verdict) ? "cannot_tell" : "below_floor" } : foldedInto(group.keeper!.id);
  if (group.into) return foldedInto(rootOf(group.into).group.keeper!.id);
  if (item.traced) return { group: "low_confidence", rule: "below_floor" };
  if (item.weight === "disabled") return hidden("rule_disabled");
  // It has no survivor: the finding shown instead was called its duplicate.
  if (group.superseded) return foldedInto(null);
  // What is left is hidden by the severity threshold, or something else stands
  // for it: a shown item its links reach, or the keeper of its own place. The
  // threshold hides, and the report counts, only what is sure enough to count.
  const underThreshold = group.best !== undefined && (group.tier === "observation" || !listed(item.finding.severity));
  return underThreshold ? hidden("below_threshold") : foldedInto((group.owner ?? group).keeper?.id ?? null);
}

// A shown item keeps the lines in other files that its finder's verdict rests
// on, and those of the items folded into it. It also names the place of each
// one the reconciler grouped with it, whichever of them is the one shown. What
// an item is folded into is what its place says: one that is listed or hidden
// on its own keeps its lines to itself.
function gatherLines(items: readonly Item[], places: ReadonlyMap<string, Place>): void {
  const byId = new Map(items.map((item) => [item.id, item]));
  const grouped = new Set(items.flatMap((item) => (item.reconciled ? [item.id, item.reconciled.keep] : [])));
  for (const item of items) {
    const place = places.get(item.id)!;
    const root = (place.group === "hidden" && byId.get(place.folded_into ?? "")) || item;
    const { elsewhere, alsoAt, alsoIn } = root.group;
    const reliedOn = item.verdict.relied_on ?? [];
    const cited = item.candidate.kind === "finder" ? item.candidate.candidate.evidence.filter((e) => !e.removed && reliedOn.some((r) => r.file_path === e.file_path && r.line_number === e.line_number)) : [];
    const merged = grouped.has(item.id) && root !== item ? [item.finding] : [];
    for (const { file_path, line_number } of [...cited, ...merged]) {
      if (file_path !== root.finding.file_path && !elsewhere.some((e) => e.file_path === file_path && e.line_number === line_number)) elsewhere.push({ file_path, line_number });
    }
    for (const { file_path, line_number } of merged) {
      if (file_path !== root.finding.file_path) alsoIn.add(`${file_path}:${line_number}`);
      else if (line_number !== root.finding.line_number) alsoAt.add(line_number);
    }
  }
}

// The folds that no earlier merge leads to, so the report made them itself.
// Candidates with no merge yet come first: theirs often completes the way of
// another. `merged`: what each candidate was merged into before the report.
function ownMerges(placements: readonly Placement[], merged: Map<string, string>): { id: string; into: string }[] {
  const leadsTo = (from: string, into: string): boolean => {
    const seen = new Set<string>();
    for (let id: string | undefined = from; id !== undefined && !seen.has(id); id = merged.get(id)) {
      if (id === into) return true;
      seen.add(id);
    }
    return false;
  };
  const folds = placements.flatMap((p) => (p.folded_into ? [{ id: p.id, into: p.folded_into }] : []));
  const out: { id: string; into: string }[] = [];
  for (const fold of [...folds.filter((f) => !merged.has(f.id)), ...folds.filter((f) => merged.has(f.id))]) {
    if (leadsTo(fold.id, fold.into)) continue;
    merged.set(fold.id, fold.into);
    out.push(fold);
  }
  return out;
}

// The rows of verdicts.json and the ledger's places: one of each for every
// candidate, followed by those of the copies folded into it beforehand.
function rowsOf(candidates: readonly StagedCandidate[], places: ReadonlyMap<string, Place>, rules: Rules): Pick<Extract<StagedAssemblyResult, { ok: true }>, "verdicts" | "placements" | "merges"> {
  const verdicts: VerdictRecord[] = [];
  const placements: Placement[] = [];
  const merged = new Map<string, string>();
  for (const { candidate: c, folded = [], answer, reconciled } of candidates) {
    const place = places.get(c.id)!;
    const v = answer?.verdict;
    // An unresolved candidate is called that here, unless it is shown or was
    // given up on. Only its place says what became of it.
    const unresolved = v?.verdict === "unresolved" && (place.group === "low_confidence" || (place.group === "hidden" && place.rule !== "below_threshold"));
    const outcome = unresolved ? "unresolved" : place.group === "hidden" ? place.rule : place.group;
    const survivor = place.group === "hidden" && !unresolved ? place.folded_into : null;
    verdicts.push({
      id: c.id, kind: c.kind,
      ...(c.kind === "finder"
        ? { raised_by: c.foundBy, title: c.candidate.title, file_path: c.candidate.file_path, line_number: c.candidate.line_number }
        : { raised_by: [c.candidate.token], title: c.candidate.message, file_path: c.candidate.filePath, line_number: c.candidate.lineStart }),
      by: answer?.by ?? null, verdict: v?.verdict ?? null,
      reason: reconciled && outcome === "duplicate" ? rules.redact(`merged with ${reconciled.keep}: ${reconciled.reason}`) : (v?.reason ?? null),
      duplicate_of: v?.duplicate_of ?? null, folded_into: survivor ?? null,
      severity: v?.severity ?? null, confidence: v?.confidence ?? null, tier: v?.tier ?? null, outcome,
    });
    placements.push({ id: c.id, ...place });
    if (v?.duplicate_of) merged.set(c.id, v.duplicate_of);
    for (const [i, { candidate: copy, foundBy }] of folded.entries()) {
      const id = `${c.id}:folded${i + 1}`;
      verdicts.push({
        id, kind: "finder", raised_by: foundBy, title: copy.title, file_path: copy.file_path, line_number: copy.line_number, by: null, verdict: null, reason: `folded into ${c.id}`,
        duplicate_of: null, folded_into: c.id, severity: copy.severity, confidence: copy.confidence, tier: null, outcome: "duplicate",
      });
      placements.push({ id, ...foldedInto(c.id) });
      merged.set(id, c.id);
    }
  }
  return { verdicts, placements, merges: ownMerges(placements, merged) };
}

export function assembleStagedReport(input: StagedAssemblyInput): StagedAssemblyResult {
  const { change, scan, manifest, config, confidenceFloor, instructionFiles, lineCount } = input;
  const rules = findingRules(input);
  const listed = (severity: Severity): boolean => rules.shown({ severity, candidate: null });

  // Finders' candidates by number, then the scanners' in the scan's order.
  const inScan = new Map(scan.candidates.map((c, i) => [c.id, i]));
  const candidates = [...input.candidates].sort(({ candidate: a }, { candidate: b }) => (inScan.get(a.id) ?? -1) - (inScan.get(b.id) ?? -1) || a.id.localeCompare(b.id, "en", { numeric: true }));
  const unverified = new Set(candidates.filter((c) => !c.answer || c.unverified !== undefined).map((c) => c.candidate.id));

  // The verdicts that count, checked as one submission. A real problem that
  // asks nothing of the developer is set aside first: it may have no fix, and
  // no other one may be folded into it.
  const settled = candidates.flatMap((c) => (c.answer && !unverified.has(c.candidate.id) ? [{ ...c, ...c.answer }] : [])).sort((a, b) => a.rank - b.rank);
  const isOlder = (c: { verdict: VerifyVerdict }): boolean => c.verdict.cause === "already_there";
  const asksNothing = (c: (typeof settled)[number]): boolean => c.verdict.verdict === "confirmed" && !isOlder(c) && !isActionableVerdict(c.candidate, c.verdict, instructionFiles);
  const confirmed = settled.filter((c) => c.verdict.verdict === "confirmed" && !asksNothing(c)).map((c) => ({ ...c, finding: findingOf(c.candidate, c.verdict) }));
  const submission: SubmissionV2 = {
    version: 2, change_id: change.id, summary: input.summary,
    findings: confirmed.map((c) => c.finding),
    dropped: settled.flatMap(({ candidate: c, verdict: v }) => (c.kind === "scanner" && v.verdict === "refuted" ? [{ candidate: c.id, reason: v.reason, file_path: v.file_path, line_number: v.line_number }] : [])),
  };
  const checked = checkSubmission({ change, scan: { ...scan, candidates: scan.candidates.filter((c) => !unverified.has(c.id)) }, manifest, config, submission, lineCount, confidenceFloor, instructionFiles, verified: true });
  if (!checked.ok) {
    return {
      ok: false,
      errors: checked.errors.map((error) => {
        const [at, list, index] = /(findings|dropped)\[(\d+)\]/.exec(error) ?? [];
        const id = list === "findings" ? confirmed[Number(index)]?.candidate.id : list === "dropped" ? submission.dropped[Number(index)]?.candidate : /candidate ([ck]\d+)/.exec(error)?.[1];
        return { id: id ?? null, text: (at && id ? error.replace(at, `candidate ${id}`) : error).replace(/^\d+\.\s+/, "") };
      }),
    };
  }

  const items = itemsOf(confirmed.filter((c) => !isOlder(c)), rules);
  const { findings, observations, possible, lowConfidence, belowThreshold } = listsOf(items, rules);
  const olderItems = itemsOf(confirmed.filter(isOlder), rules);
  const older = olderOf(olderItems);
  const places = new Map([
    ...settled.filter(asksNothing).map((c) => [c.candidate.id, hidden("no_action")] as const),
    ...items.map((item) => [item.id, placeOf(item, listed)] as const),
    ...olderItems.map((item) => [item.id, placeOfOlder(item)] as const),
  ]);

  // The candidates with no confirmed verdict. Whatever their verdict says of the
  // cause, none is older than the change: that is said only of a real defect.
  const groupOf = new Map(items.map((item) => [findingKey(rules.toFinding(item.finding)), item.group]));
  const unresolved: ReportFinding[] = [];
  const unresolvedIn = new Map<string, string>();
  const notReviewed: Candidate[] = [];
  const unchecked: string[] = [];
  const hiddenUnchecked: ReportFinding[] = [];
  const trace = (c: FindCandidate, source: string | null, reason: string): void => {
    lowConfidence.push({ title: rules.redact(c.title), file_path: rules.redact(c.file_path), confidence: c.confidence, floor: Math.max(rules.floorOf(source), POSSIBLE_CONFIDENCE_FLOOR), reason });
  };
  for (const { candidate: c, answer, unverified: cause = "reviewer_failed", isolated } of candidates) {
    if (places.has(c.id)) continue;
    if (unverified.has(c.id)) {
      if (c.kind === "finder") trace(c.candidate, sourceOf(c), "not verified");
      else if (isolated && !rules.shown({ severity: c.candidate.reviewSeverity, candidate: c.id })) {
        places.set(c.id, hidden("below_threshold"));
        hiddenUnchecked.push(rules.redact(candidateFinding(c.candidate)));
        continue;
      } else {
        notReviewed.push(c.candidate);
        if (isolated) unchecked.push(`Unchecked scanner candidate ${c.id} (${c.candidate.filePath}:${c.candidate.lineStart}): the verifier exhausted its correction rounds.`);
      }
      places.set(c.id, { group: "not_verified", rule: cause });
    } else if (c.kind === "scanner" || answer!.verdict.verdict === "refuted") {
      places.set(c.id, hidden("refuted"));
    } else if (rules.disabled(sourceOf(c))) {
      places.set(c.id, hidden("rule_disabled"));
    } else if (c.candidate.confidence < UNRESOLVED_POSSIBLE_FLOOR) {
      trace(c.candidate, sourceOf(c), "unresolved by the verifier");
      places.set(c.id, { group: "low_confidence", rule: "unresolved" });
    } else {
      const finding = openFinding(c.candidate, sourceOf(c), answer!.verdict.reason);
      const key = findingKey(finding);
      const survivor = groupOf.get(key)?.owner?.keeper!.id ?? unresolvedIn.get(key);
      places.set(c.id, survivor === undefined ? { group: "possible", rule: "unresolved" } : foldedInto(survivor));
      if (survivor !== undefined) continue;
      unresolvedIn.set(key, c.id);
      unresolved.push(rules.redact(finding));
    }
  }

  gatherLines([...items, ...olderItems], places);
  const printed = ({ elsewhere, alsoAt, alsoIn }: Group, entry: ReportFinding): ReportFinding => {
    const also = repeatNotes([...alsoAt], rules.redact([...alsoIn]));
    return {
      ...entry,
      ...(elsewhere.length ? { evidence: rules.redact(elsewhere) } : {}),
      ...(also.length ? { notes: [...entry.notes, ...also] } : {}),
    };
  };
  const notes = [...input.notes, ...unchecked, ...input.coverageNotes];
  const underThreshold = [...belowThreshold.map((g) => printed(g, { ...g.best!.entry, severity: severityOf(g) })), ...hiddenUnchecked];
  return {
    ok: true,
    report: {
      ...checked.report,
      generated_at: input.generatedAt,
      verdict: input.incomplete ? "incomplete" : verdictFor(config.blockOnSeverity, [...findings.map(severityOf), ...notReviewed.map((c) => c.reviewSeverity)]),
      findings: findings.map((g) => printed(g, { ...g.best!.entry, severity: severityOf(g) })),
      possible: [...possible.map((g) => printed(g, g.keeper!.entry)), ...unresolved].sort(bySeverity),
      below_threshold: underThreshold.length,
      low_confidence: [...lowConfidence, ...input.dropped.map(({ title, file_path, confidence, reason }) => ({ title, file_path, confidence, floor: confidenceFloor ?? GLOBAL_CONFIDENCE_FLOOR, reason }))],
      not_reviewed: notReviewed,
      observations: observations.slice(0, MAX_OBSERVATIONS).map((g) => printed(g, g.best!.entry)),
      observations_omitted: Math.max(0, observations.length - MAX_OBSERVATIONS),
      ...(older.length ? { pre_existing: older.map((g) => printed(g, g.keeper!.entry)) } : {}),
      ...(notes.length ? { notes } : {}),
    },
    hidden: underThreshold,
    // Without observations and what was folded away. A survivor keeps the
    // severity it was raised to, so a replay blocks too. It never blocks on a
    // problem this change is not known to have caused: a scanner's candidate
    // needs a word, so it is dropped with why. A note is too, for the saved
    // answer has no tier, and a replay would take it for a finding.
    submission: {
      ...submission,
      findings: items.filter((i) => i.verdict.cause !== "cannot_tell" && (i.candidate.kind === "scanner" || (i.verdict.tier === "finding" && !i.group.into))).map(({ finding, group }) => (group.raised ? { ...finding, severity: group.raised } : finding)),
      dropped: [
        ...submission.dropped,
        ...confirmed.filter((c) => c.candidate.kind === "scanner" && (isOlder(c) || c.verdict.cause === "cannot_tell")).map((c) => ({
          candidate: c.candidate.id, reason: isOlder(c) ? "The problem was there before this change." : "It is not known whether this change caused the problem.",
          file_path: c.verdict.file_path, line_number: c.verdict.line_number,
        })),
      ],
    },
    ...rowsOf(candidates, places, rules),
  };
}
