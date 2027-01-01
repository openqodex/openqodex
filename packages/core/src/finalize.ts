// Turns what the agent wrote into a report, with no model. Every check
// either passes or throws OpenQodexError naming what is wrong; a finding is
// never repaired, so the agent fixes its file and runs finalize again.
//
// The config hash in the manifest (RunManifest.config_hash) is compared by
// the caller, which owns the hashing; this module checks everything else
// the manifest binds: the change id and the lenses the brief selected.
import { z } from "zod";
import { matchesGlob } from "./glob.js";
import { redactByFingerprint } from "./redact.js";
import { atOrAbove, severityRank } from "./severity.js";
import type {
  AgentFinding,
  AgentSubmission,
  Candidate,
  Category,
  Change,
  Config,
  FindingV2,
  InstructionFile,
  Report,
  ReportFinding,
  RuleCitation,
  RunManifest,
  ScannerSource,
  ScanResult,
  Severity,
  Verdict,
} from "./types.js";
import { isScannerOrigin, OpenQodexError } from "./types.js";

// The lowest confidence a finding may have unless the caller sets its own
// floor (checkSubmission's confidenceFloor); a lens's higher floor still wins.
export const GLOBAL_CONFIDENCE_FLOOR = 0.7;
export const POSSIBLE_CONFIDENCE_FLOOR = 0.5;

const severity = z.enum(["critical", "major", "minor", "nitpick", "info"]);
const category = z.enum(["bug", "security", "performance", "maintainability", "style"]);

const findingSchema = z.object({
  severity,
  category,
  confidence: z.number().min(0).max(1),
  file_path: z.string().min(1),
  line_number: z.number().int().min(1),
  line_end: z.number().int().min(1).optional(),
  title: z.string().min(1),
  description: z.string(),
  suggested_change: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  candidate: z.string().nullable().optional(),
});

const submissionSchema = z.object({
  version: z.literal(1),
  change_id: z.string().min(1),
  summary: z.string(),
  findings: z.array(findingSchema),
  dropped: z.array(z.object({ candidate: z.string().min(1), reason: z.string().min(1) })).optional(),
  reviewer: z.enum(["subagent", "same-agent"]).optional(),
});

// The first line of the report's summary says who reviewed, so a review by
// the agent that wrote the code is never silent.
const REVIEWER_LINE = {
  subagent: "Reviewed by a separate subagent.",
  "same-agent": "Reviewed by the coding agent you are using.",
} as const;

// The manifest version `review` writes now. From 2 on, a submission must say
// who reviewed; a run briefed before that may leave it out. From 3 on, the
// manifest names the openqodex version that wrote the brief.
export const MANIFEST_VERSION = 3;

const REVIEWER_UNRECORDED = "The reviewer was not recorded: this run was briefed before openqodex asked for it.";

function summaryWithReviewer(sub: AgentSubmission): string {
  return `${sub.reviewer === undefined ? REVIEWER_UNRECORDED : REVIEWER_LINE[sub.reviewer]}\n${sub.summary}`;
}

function formatPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const part of path) {
    out += typeof part === "number" ? `[${part}]` : out ? `.${String(part)}` : String(part);
  }
  return out || "the top level";
}

function parseSubmission(submission: unknown): AgentSubmission {
  const parsed = submissionSchema.safeParse(submission);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue ? formatPath(issue.path) : "the top level";
    throw new OpenQodexError(`agent findings are invalid at ${where}: ${issue?.message ?? "invalid"}`);
  }
  const value = parsed.data;
  value.findings.forEach((f, i) => {
    if (f.line_end !== undefined && f.line_end < f.line_number) {
      throw new OpenQodexError(`agent findings are invalid at findings[${i}].line_end: it is before line_number`);
    }
  });
  return {
    ...value,
    findings: value.findings.map((f) => ({
      ...f,
      suggested_change: f.suggested_change ?? null,
      source: f.source ?? null,
    })),
  };
}

function sameChange(id: string, change: Change): boolean {
  return id === change.id || id === change.shortId;
}

const STALE = "the change moved since the brief; run openqodex review again";

// Citation checks, in order, for every finding and every dropped entry.
// `clean` redacts by fingerprint: every fragment of the agent's text that
// goes into an error message passes through it first.
function checkCitations(
  sub: AgentSubmission,
  scan: ScanResult,
  manifest: RunManifest,
  clean: (text: string) => string,
): void {
  const tokens = new Set(scan.candidates.map((c) => c.token));
  const byId = new Map(scan.candidates.map((c) => [c.id, c]));
  const lenses = new Set(manifest.lenses.map((l) => l.name));
  const raisedBy = new Map<string, number>();
  sub.findings.forEach((f, i) => {
    const at = `finding ${i} ("${clean(f.title)}")`;
    const src = f.source;
    if (src !== null) {
      const lensName = src.startsWith("lens:") ? src.slice("lens:".length) : null;
      const ok = tokens.has(src) || (lensName !== null && lenses.has(lensName));
      if (!ok) {
        throw new OpenQodexError(
          `${at} cites source "${clean(src)}", which is neither a scanner token in this scan nor a lens selected for this change; set source to one of those or to null`,
        );
      }
    }
    if (f.candidate !== undefined && f.candidate !== null) {
      const c = byId.get(f.candidate);
      if (!c) throw new OpenQodexError(`${at} raises candidate "${clean(f.candidate)}", which is not in this scan`);
      if (c.token !== src) {
        throw new OpenQodexError(`${at} raises candidate ${c.id}, whose token is "${c.token}", but its source is "${src === null ? "null" : clean(src)}"`);
      }
      raisedBy.set(c.id, i);
    }
  });
  (sub.dropped ?? []).forEach((d, j) => {
    if (!byId.has(d.candidate)) {
      throw new OpenQodexError(`dropped[${j}] names candidate "${clean(d.candidate)}", which is not in this scan`);
    }
    const raised = raisedBy.get(d.candidate);
    if (raised !== undefined) {
      throw new OpenQodexError(`candidate ${d.candidate} is both raised by finding ${raised} and listed in dropped[${j}]`);
    }
  });
}

function disabled(source: string | null, config: Config): boolean {
  return source !== null && config.disabledRules.some((glob) => matchesGlob(source, glob));
}

function touchesChange(f: AgentFinding, change: Change): string | null {
  if (!change.files.some((file) => file.path === f.file_path)) return "the file is not in this change";
  const lines = change.coverage.get(f.file_path);
  const end = f.line_end ?? f.line_number;
  if (lines?.overlaps(f.line_number, end)) return null;
  // A deletion has no line of its own: the lines just above and just below it
  // in the new file, those that exist, stand for it.
  for (const p of change.deletionPoints.get(f.file_path) ?? []) {
    for (const n of p.anchors) if (f.line_number <= n && n <= end) return null;
  }
  const where = end > f.line_number ? `lines ${f.line_number} to ${end} are` : `line ${f.line_number} is`;
  return `${where} not a line this change added or modified`;
}

// The longest range a version 2 finding may cite, first line to last.
const MAX_FINDING_SPAN = 200;

// A version 2 finding's range: it starts on a changed line or a deletion
// anchor, and ends within the file and within MAX_FINDING_SPAN lines of its
// start. Overlapping a changed line is not enough: `1` to `999999` overlaps
// every change. Null when the range is sound.
function citesChange(path: string, start: number, end: number, change: Change, lineCount: (path: string) => number | null): string | null {
  if (!change.files.some((file) => file.path === path)) return "the file is not in this change; cite a changed line, or a line next to a deletion";
  const changed = change.coverage.get(path)?.has(start) || (change.deletionPoints.get(path) ?? []).some((p) => p.anchors.includes(start));
  if (!changed) return `line ${start} of ${path} is not a line this change added or modified; start the range on a changed line, or a line next to a deletion`;
  const count = lineCount(path);
  if (count !== null && end > count) return `line ${end} of ${path} does not exist; it has ${count} lines`;
  const span = end - start + 1;
  if (span > MAX_FINDING_SPAN) return `the range spans ${span} lines; the limit is ${MAX_FINDING_SPAN}, so cite the lines that show the problem`;
  return null;
}

// `review --all`: the whole repository is the change, so a finding is in
// scope when its file is a text file in the inventory and its lines are
// within the file's line count. Anything else is a wrong citation, rejected
// like one, so nothing lands outside the change.
function checkInRepo(sub: AgentSubmission, lines: Map<string, number>, clean: (text: string) => string): void {
  sub.findings.forEach((f, i) => {
    const at = `finding ${i} ("${clean(f.title)}")`;
    const count = lines.get(f.file_path);
    if (count === undefined) {
      throw new OpenQodexError(`${at} names ${clean(f.file_path)}, which is not a text file in this review's inventory`);
    }
    const end = f.line_end ?? f.line_number;
    if (end > count) {
      throw new OpenQodexError(`${at} cites line ${end > f.line_number ? `${f.line_number} to ${end}` : f.line_number} of ${clean(f.file_path)}, which has ${count} lines`);
    }
  });
}

const normalKeyTitle = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "") || title;

// What makes two findings the same finding, for merging two reviewers'
// findings, and for dedup here beside sameDefect: the file, the range, the
// category, and the candidate, or the source (with normalized title when the
// source is an uncited lens name so two distinct defects under one lens at
// the same range stay apart), or the title when neither is cited.
export function findingKey(f: Pick<ReportFinding, "file_path" | "line_number" | "line_end" | "category" | "candidate" | "source" | "title">): string {
  const what = f.candidate
    ? `candidate\0${f.candidate}`
    : f.source?.startsWith("lens:")
      ? `source\0${f.source}\0title\0${normalKeyTitle(f.title)}`
      : f.source
        ? `source\0${f.source}`
        : `title\0${f.title}`;
  return [f.file_path, f.line_number, f.line_end, f.category, what].join("\0");
}

// One defect two finders titled differently (issue 315): neither cites a
// candidate, both cite the same source or none, and they share the file and
// the category on overlapping lines. The title does not count. Lines that
// only share a file, or a different source, keep two findings apart; two
// real defects of one category on the same lines merge, the accepted cost.
export function sameDefect(a: ReportFinding, b: ReportFinding): boolean {
  return a.candidate === null && b.candidate === null && a.source === b.source && a.file_path === b.file_path
    && a.category === b.category && a.line_number <= b.line_end && b.line_number <= a.line_end;
}

// One finding for one defect: the text of the one that says more, the lines
// of both, and the higher severity of the two.
function merged(a: ReportFinding, b: ReportFinding): ReportFinding {
  const says = (f: ReportFinding) => f.description.length + (f.suggested_change?.length ?? 0);
  const text = says(b) > says(a) ? b : a;
  return {
    ...text,
    severity: severityRank(b.severity) > severityRank(a.severity) ? b.severity : a.severity,
    line_number: Math.min(a.line_number, b.line_number),
    line_end: Math.max(a.line_end, b.line_end),
  };
}

// Never one defect, so only the same finding (findingKey) matches: for two
// findings the staged verifier did not link (duplicate_of), and for a
// possible issue beside a counted finding the threshold hides.
const keptApart = (): boolean => false;

// Removes only duplicates, in two steps. First the same finding
// (findingKey): one defect merges, and one citing a candidate keeps the
// higher severity, then the first. Then one defect (sameDefect), only for two
// findings that are each other's one overlap: a broad finding over two
// findings on lines apart is three defects, all kept, whatever the order.
// `parts` learns the two findings behind each merged one.
function dedup(findings: ReportFinding[], same = sameDefect, parts?: Map<ReportFinding, ReportFinding[]>): ReportFinding[] {
  const byKey = new Map<string, ReportFinding>();
  for (const f of findings) {
    const key = findingKey(f);
    const prev = byKey.get(key);
    byKey.set(key, !prev ? f : same(prev, f) ? merged(prev, f) : severityRank(f.severity) > severityRank(prev.severity) ? f : prev);
  }
  const kept = [...byKey.values()];
  if (same === keptApart) return kept;
  const overlaps = kept.map((a) => kept.filter((b) => b !== a && same(a, b)));
  const gone = new Set<ReportFinding>();
  const out: ReportFinding[] = [];
  kept.forEach((a, i) => {
    if (gone.has(a)) return;
    const twin = overlaps[i]!.length === 1 ? overlaps[i]![0]! : null;
    if (twin && overlaps[kept.indexOf(twin)]!.length === 1) {
      gone.add(twin);
      const m = merged(a, twin);
      parts?.set(m, [a, twin]);
      out.push(m);
    } else out.push(a);
  });
  return out;
}

// The possible issues no counted finding already reports: one with the key
// of a counted finding, or one that is one defect with a counted finding
// when each is the other's one overlap, so a broad finding never takes two
// possible issues. A caller passes only the counted findings the report
// shows when it matches by one defect, so a possible issue never leaves for
// a finding the threshold hides. A possible issue merged from two (`parts`)
// leaves only when one counted finding overlaps either part and it overlaps
// both, so the one the counted finding never touched is not lost with it.
export function uncounted(possible: ReportFinding[], counted: ReportFinding[], same = sameDefect, parts?: Pick<ReadonlyMap<ReportFinding, ReportFinding[]>, "get">): ReportFinding[] {
  const keys = new Set(counted.map(findingKey));
  return possible.filter((p) => {
    const raw = parts?.get(p);
    if (raw ? raw.every((q) => keys.has(findingKey(q))) : keys.has(findingKey(p))) return false;
    const two = raw ?? [p];
    const near = counted.filter((c) => two.some((q) => same(c, q)));
    return near.length !== 1 || !two.every((q) => same(near[0]!, q)) || possible.filter((q) => same(near[0]!, q)).length !== 1;
  });
}

// The two possible issues behind each merged one a checked report lists,
// keyed by the report's own objects, so a later match by one defect (a
// second reviewer's findings, in possibleAfterSecond) passes them to
// uncounted too.
const possibleParts = new WeakMap<ReportFinding, ReportFinding[]>();
export const mergedParts: Pick<ReadonlyMap<ReportFinding, ReportFinding[]>, "get"> = possibleParts;

// One redaction pass over every string value in a finished report, run after
// the coverage decisions so they still match on the raw paths.
function redactAll<T>(value: T, clean: (text: string) => string): T {
  if (typeof value === "string") return clean(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactAll(v, clean)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactAll(v, clean)])) as T;
  }
  return value;
}

// review.severity_threshold: a finding below it is counted, not listed. A
// finding at or above block_on_severity is always listed, whatever the
// threshold, so a blocked verdict always names what blocked it. So is one
// that cites a candidate in `own` (an added suppression comment, a changed
// settings file): the scanner it silences shows nothing there, so hiding
// it too would leave the change with no trace in the report.
function shown(f: Pick<ReportFinding, "severity" | "candidate">, config: Config, own: ReadonlySet<string>): boolean {
  if (f.candidate !== null && own.has(f.candidate)) return true;
  if (atOrAbove(f.severity, config.severityThreshold)) return true;
  return config.blockOnSeverity !== null && atOrAbove(f.severity, config.blockOnSeverity);
}

// The ids of the candidates OpenQodex raises about the change itself.
function ownIds(scan: ScanResult): Set<string> {
  return new Set(scan.candidates.filter(isOwnCandidate).map((c) => c.id));
}

export function verdictFor(threshold: Severity | null, severities: Severity[]): Verdict {
  return threshold && severities.some((s) => atOrAbove(s, threshold)) ? "blocked" : "passed";
}

// The line every output of a legacy review carries: the agent the developer
// works in reviewed the change.
export const SAME_AGENT_REVIEW = "Reviewed by the coding agent you are using.";

export function finalizeReview(args: {
  change: Change;
  scan: ScanResult;
  manifest: RunManifest;
  config: Config;
  submission: unknown;
  // Set when the run reviewed the whole repository (`review --all`): the
  // line count of every text file in its inventory.
  wholeRepo?: { lines: Map<string, number> };
}): Report {
  const { change, scan, manifest, config } = args;
  const sub = parseSubmission(args.submission);
  if (sub.reviewer === undefined && manifest.version >= 2) {
    throw new OpenQodexError('agent findings are invalid at reviewer: say who reviewed, "subagent" or "same-agent"');
  }
  if (!sameChange(sub.change_id, change) || !sameChange(manifest.change_id, change)) {
    throw new OpenQodexError(STALE);
  }
  const clean = (text: string) => redactByFingerprint(text, scan.secretFingerprints);
  checkCitations(sub, scan, manifest, clean);
  if (args.wholeRepo) checkInRepo(sub, args.wholeRepo.lines, clean);
  const floors = new Map(manifest.lenses.map((l) => [l.name, l.confidenceFloor]));

  const findings: ReportFinding[] = [];
  const possible: ReportFinding[] = [];
  const outside: ReportFinding[] = outsideFromScan(scan, change);
  const lowConfidence: Report["low_confidence"] = [];
  const raised = new Set<string>();

  for (const f of sub.findings) {
    if (f.candidate) raised.add(f.candidate);
    if (disabled(f.source, config)) continue;
    const lensFloor = f.source?.startsWith("lens:") ? floors.get(f.source.slice("lens:".length)) : undefined;
    const floor = Math.max(GLOBAL_CONFIDENCE_FLOOR, lensFloor ?? 0);
    if (f.confidence < floor && f.confidence < POSSIBLE_CONFIDENCE_FLOOR) {
      lowConfidence.push({ title: f.title, file_path: f.file_path, confidence: f.confidence, floor });
      continue;
    }
    const outsideReason = args.wholeRepo ? null : touchesChange(f, change);
    const entry: ReportFinding = {
      origin: "agent",
      severity: f.severity,
      category: f.category,
      confidence: f.confidence,
      file_path: f.file_path,
      line_number: f.line_number,
      line_end: f.line_end ?? f.line_number,
      title: f.title,
      description: f.description,
      suggested_change: f.suggested_change,
      source: f.source,
      candidate: f.candidate ?? null,
      notes: [...(outsideReason ? [outsideReason] : []), ...fixedNotes(scan.candidates.find((c) => c.id === f.candidate))],
    };
    if (outsideReason && f.confidence < floor) {
      entry.floor = floor;
      // wording: session
      entry.notes.push("confidence under the floor, not counted");
    }
    (outsideReason ? outside : f.confidence < floor ? possible : findings).push(entry);
  }

  const droppedIds = new Map((sub.dropped ?? []).map((d) => [d.candidate, d.reason]));
  const live = scan.candidates.filter((c) => !disabled(c.token, config));
  const notReviewed = live.filter((c) => !raised.has(c.id) && !droppedIds.has(c.id));
  const dropped = live
    .filter((c) => droppedIds.has(c.id))
    .map((c) => ({ candidate: c, reason: droppedIds.get(c.id) ?? "" }));

  const deduped = dedup(findings);
  const own = ownIds(scan);
  const kept = deduped.filter((f) => shown(f, config, own));
  // The exact key of a finding as submitted, never of a merged one: a merged
  // finding's lines are new, so its key is no finder's finding.
  const parts = new Map<ReportFinding, ReportFinding[]>();
  const keptPossible = uncounted(dedup(uncounted(possible, findings, keptApart), sameDefect, parts), kept, sameDefect, parts).filter((f) => {
    if (shown(f, config, own)) return true;
    const lensFloor = f.source?.startsWith("lens:") ? floors.get(f.source.slice("lens:".length)) : undefined;
    const floor = Math.max(GLOBAL_CONFIDENCE_FLOOR, lensFloor ?? 0);
    lowConfidence.push({ title: f.title, file_path: f.file_path, confidence: f.confidence!, floor });
    return false;
  });
  const verdict = verdictFor(config.blockOnSeverity, [
    ...kept.map((f) => f.severity),
    ...notReviewed.map((c) => c.reviewSeverity),
  ]);

  const report: Report = {
    version: 1,
    kind: "review",
    reviewed_by: SAME_AGENT_REVIEW,
    impact: null,
    change_id: change.id,
    base: { ref: change.baseRef, sha: change.baseSha },
    generated_at: new Date().toISOString(),
    verdict,
    block_on_severity: config.blockOnSeverity,
    summary: summaryWithReviewer(sub),
    findings: kept,
    possible: keptPossible,
    below_threshold: deduped.length - kept.length,
    outside_change: outside,
    low_confidence: lowConfidence,
    not_reviewed: notReviewed,
    dropped,
    scanners: scan.scanners,
    not_reviewed_paths: change.notReviewed,
    stats: change.stats,
  };
  return redactAll(report, clean);
}

// ---------- submission version 2 (`review` with its own reviewer) ----------

const findingV2Schema = z.object({
  severity,
  category,
  confidence: z.number().min(0).max(1),
  file_path: z.string().min(1),
  line_number: z.number().int().min(1),
  line_end: z.number().int().min(1).optional(),
  title: z.string().min(1),
  problem: z.string().min(1),
  consequence: z.string().min(1),
  fix: z.string().min(1),
  suggested_change: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  candidate: z.string().nullable().optional(),
  rule: z.object({ file: z.string().min(1), heading: z.string().min(1).nullable().default(null), quote: z.string().min(1) }).nullable().optional(),
});

// Why a finding's rule citation does not hold against the instruction files
// the review supplied, or null when it does: the file must be one of them
// (a leading "./" aside), its quote must be at least three words, in that
// file's text as whole words and, when a heading is given, in that
// heading's section. Whitespace is normalised, curly quotes are made
// straight, emphasis and backticks are taken out, and "> " quote marks are
// taken off the lines of the quote and of the file, so a rule copied across
// a line break, from a blockquote or without its markdown still matches.
const spaced = (text: string) => text.replace(/\s+/g, " ").trim();
const unquoted = (quote: string) => quote.replace(/^[ \t]*>[ \t]?/gm, "");
const straight = (text: string) => text.replace(/[\u2018\u2019\u201a\u201b]/g, "'").replace(/[\u201c\u201d\u201e\u201f]/g, '"');
const ruleText = (text: string) => spaced(straight(unquoted(text)).replace(/[*_`]/g, ""));
const rulePath = (file: string) => file.replace(/^\.\//, "");
const WORD_CHAR = /[\p{L}\p{N}]/u;
// Whether `quote` is in `text` neither starting nor ending inside a word.
function hasWords(text: string, quote: string): boolean {
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    const opens = !(WORD_CHAR.test(text[at - 1] ?? "") && WORD_CHAR.test(quote[0]!));
    const closes = !(WORD_CHAR.test(text[at + quote.length] ?? "") && WORD_CHAR.test(quote[quote.length - 1]!));
    if (opens && closes) return true;
  }
  return false;
}
// Why a rule citation does not hold, or null when it does.
export function ruleProblem(rule: { file: string; heading?: string | null; quote: string }, files: readonly InstructionFile[]): string | null {
  const file = files.find((f) => f.path === rulePath(rule.file));
  if (!file) return `its rule cites ${rule.file}, which is not an instruction file of this review`;
  const quote = ruleText(rule.quote);
  if (quote.split(" ").filter(Boolean).length < 3) return "its rule quote is too short to identify a rule";
  if (!hasWords(ruleText(file.text), quote)) return `its rule quote is not in ${rule.file}`;
  if (!rule.heading) return null;
  const sections = ruleSections(file.text, rule.heading);
  if (sections.length === 0) return `its rule heading is not in ${rule.file}`;
  if (!sections.some((section) => hasWords(ruleText(section), quote))) return `its rule quote is not under its heading in ${rule.file}`;
  return null;
}

// The text of each section `heading` names. A markdown heading (`#` to
// `######`, or a line underlined with `=` or `-`, levels 1 and 2) whose text
// is the heading, or starts with it as a rule id followed by a colon, dot or
// dash, as "R-7" starts "R-7: No raw SQL", runs to the next heading of the same or a higher level. A
// rule label, a list item or a bold line whose text starts with the heading, runs to the next label at its indent or less, or
// the next heading. Titles are compared in any case, without a trailing
// colon, and with curly quotes made straight. Lines inside code fences are
// never headings or labels.
function ruleSections(text: string, heading: string): string[] {
  const plain = (title: string) => spaced(straight(title).replace(/[*_`]/g, "")).replace(/\s*:$/, "").toLowerCase();
  const want = plain(heading.replace(/^#+\s*/, ""));
  const lines = text.split(/\r?\n/);
  let fence: string | null = null;
  const marks = lines.map((line, i) => {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) { if (open && open[0] === fence[0] && open.length >= fence.length) fence = null; return null; }
    if (open) { fence = open; return null; }
    const h = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (h) return { level: h[1]!.length, indent: 0, title: plain(h[2]!) };
    const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[i + 1] ?? "")?.[1];
    if (underline && /^ {0,3}\S/.test(line) && !/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(line)) return { level: underline[0] === "=" ? 1 : 2, indent: 0, title: plain(line) };
    const label = /^([ \t]*)(?:(?:[-*+]|\d+[.)])[ \t]+|(?=\*\*|__))(.*)$/.exec(line);
    return label ? { level: 7, indent: label[1]!.length, title: plain(label[2]!) } : null;
  });
  const sections: string[] = [];
  marks.forEach((mark, i) => {
    if (!mark) return;
    const rest = mark.title.slice(want.length);
    const named = want !== "" && mark.title.startsWith(want) && (mark.level < 7 ? rest === "" || /^\s*(?::|[.\-\u2013\u2014](?![\p{L}\p{N}]))/u.test(rest) : !WORD_CHAR.test(rest.slice(0, 1)));
    if (!named) return;
    let end = i + 1;
    while (end < lines.length) {
      const next = marks[end];
      if (next && (mark.level < 7 ? next.level <= mark.level : next.level < 7 || next.indent <= mark.indent)) break;
      end++;
    }
    sections.push(lines.slice(i, end).join("\n"));
  });
  return sections;
}

const submissionV2Schema = z.object({
  version: z.literal(2),
  change_id: z.string().min(1),
  summary: z.string(),
  findings: z.array(findingV2Schema),
  dropped: z.array(z.object({ candidate: z.string().min(1), reason: z.string().min(1), file_path: z.string().min(1), line_number: z.number().int().min(1) })),
});

// The command-line tool's one-step answer may tier each finding; one left
// untiered is a finding. Without the tier the field is dropped, as before.
const submissionV2TieredSchema = submissionV2Schema.extend({ findings: z.array(findingV2Schema.extend({ tier: z.enum(["finding", "observation"]).optional() })) });

// The most observations a report lists; the rest are counted as omitted.
export const MAX_OBSERVATIONS = 12;

export const MAX_SENTENCE_WORDS = 20;
export const FIELD_SENTENCE_LIMITS = { problem: 2, consequence: 1, fix: 1 } as const;
const EM_DASH = String.fromCharCode(0x2014);
const LINE_BREAK = /[\r\n]/;
// Every C0 and C1 control character, line breaks and tabs included: a prose
// field is one line of plain text.
// oxlint-disable-next-line no-control-regex
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/;

// Strip inline backtick spans (`...`) and double-quoted snippets ("...")
// before checking prose em dashes, so quoting source code that contains an em
// dash does not trigger a false prose rejection while apostrophes and raw
// control characters never bypass plain-text checks.
function stripQuotedCodeSpans(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const ch = text[i]!;
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      let close = -1;
      for (let j = i + ticks; j <= text.length - ticks; j++) {
        if (text[j] !== "`") continue;
        let run = 1;
        while (j + run < text.length && text[j + run] === "`") run++;
        if (run === ticks) {
          close = j;
          break;
        }
        j += run - 1;
      }
      if (close !== -1) {
        out += " ";
        i = close + ticks;
        continue;
      }
      out += text.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    if (ch === '"') {
      let close = -1;
      for (let j = i + 1; j < text.length; j++) {
        if (text[j] === "\\") {
          j++;
          continue;
        }
        if (text[j] === '"') {
          close = j;
          break;
        }
      }
      if (close !== -1) {
        out += " ";
        i = close + 1;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

const BUILTIN_SCANNERS = ["semgrep", "gitleaks", "sqllint", "osv-scanner", "actionlint", "hadolint", "shellcheck", "ruff", "brakeman", "rubocop", "bandit", "oxlint", "golangci", "zizmor", "trivy", "squawk", "kube-linter", "tflint", "kubeconform", "cargo-deny", "checkov", "sqlfluff"];

export function sentences(text: string): string[] {
  return text
    .trim()
    // A full stop ends a sentence before any text. A bang or a question mark ends one only before a
    // capital, a digit, a quote, a backtick or a bracket: Ruby names such as destroy! and admin? sit
    // mid-sentence before a lowercase word.
    .split(/(?:(?<=\.)\s+(?=\S)|(?<=[!?])\s+(?=[\p{Lu}\p{N}"'`([]))/u)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

const wordCount = (sentence: string) => sentence.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Scanner names (any case) and rule ids (as written) that may not appear in
// the reviewer's prose: the source has its own line in the report. A rule id
// made of letters only ("expression") is an ordinary word and is not banned;
// its token ("actionlint:expression") still is.
export function scannerTerms(scan: ScanResult): { term: string; re: RegExp; what: string }[] {
  const ran = scan.scanners.map((s) => String(s.scanner));
  // A custom scanner is also named without its "custom:" prefix.
  const names = new Set([...BUILTIN_SCANNERS, ...ran, ...ran.filter((n) => n.startsWith("custom:")).map((n) => n.slice("custom:".length))]);
  const bound = (t: string, flags: string) => new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(t)}(?=[^A-Za-z0-9_-]|$)`, flags);
  const terms = [...names].filter((n) => n.length >= 3).map((n) => ({ term: n, re: bound(n, "i"), what: "scanner name" }));
  const rules = new Set<string>();
  for (const c of scan.candidates) {
    rules.add(c.token);
    if (/[0-9._/:-]/.test(c.ruleId)) rules.add(c.ruleId);
  }
  for (const r of rules) terms.push({ term: r, re: bound(r, ""), what: "rule id" });
  return terms;
}

// The rules of a field pasted on one line: no em dash in prose, and no control
// character or line break anywhere. Backticked or double-quoted code snippets
// may quote an em dash from source code; raw control characters are never
// allowed anywhere because code quotes use escape text (such as \x00).
export function plainTextErrors(at: string, text: string): string[] {
  const errors: string[] = [];
  const prose = stripQuotedCodeSpans(text);
  if (prose.includes(EM_DASH)) errors.push(`${at}: has an em dash; use a comma, a colon or a full stop`);
  if (LINE_BREAK.test(text) || CONTROL_CHAR.test(text)) errors.push(`${at}: has a control character or a line break; write one line of plain text`);
  return errors;
}

// The mechanical style rules of one prose field that reject an answer.
// `banned` is null for text that may name a scanner (a dropped candidate's
// reason).
export function proseErrors(at: string, text: string, banned: ReturnType<typeof scannerTerms> | null): string[] {
  const errors = plainTextErrors(at, text);
  for (const b of banned ?? []) {
    if (b.re.test(text)) errors.push(`${at}: names the ${b.what} "${b.term}"; describe the problem in your own words, the source is shown on its own line`);
  }
  return errors;
}

// The length the brief asks for: MAX_SENTENCE_WORDS words a sentence, and at
// most `sentenceLimit` sentences. A long field never rejects an answer by
// itself. A correction round costs more than the extra words, and a verifier
// out of rounds drops a real bug. These notes go only with a round that
// another error forces.
export function lengthNotes(at: string, text: string, sentenceLimit: number | null): string[] {
  const notes: string[] = [];
  const parts = sentences(text);
  if (sentenceLimit !== null && parts.length > sentenceLimit) notes.push(`${at}: has ${parts.length} sentences; the limit is ${sentenceLimit}`);
  parts.forEach((s, i) => {
    const n = wordCount(s);
    if (n > MAX_SENTENCE_WORDS) notes.push(`${at}: sentence ${i + 1} has ${n} words; the limit is ${MAX_SENTENCE_WORDS}`);
  });
  return notes;
}

// The scanner candidates a reviewer must raise or drop: those no disabled
// rule covers. The brief's check counts them, and a review that stops before
// an answer passes lists them as not reviewed.
export function requiredCandidates(scan: ScanResult, config: Config): Candidate[] {
  return scan.candidates.filter((c) => !disabled(c.token, config));
}

// The rules a version 2 finding is judged and printed by. checkSubmission and
// the staged review's assembly (assemble.ts) both use these, so they never
// judge one finding differently.
export function findingRules(args: { scan: ScanResult; manifest: RunManifest; config: Config; confidenceFloor?: number; instructionFiles?: readonly InstructionFile[] }) {
  const { scan, manifest, config } = args;
  const own = ownIds(scan);
  const byId = new Map(scan.candidates.map((c) => [c.id, c]));
  const floors = new Map(manifest.lenses.map((l) => [l.name, l.confidenceFloor]));
  const floorOf = (source: string | null): number => {
    const lensFloor = source?.startsWith("lens:") ? floors.get(source.slice("lens:".length)) : undefined;
    return Math.max(args.confidenceFloor ?? GLOBAL_CONFIDENCE_FLOOR, lensFloor ?? 0);
  };
  const toFinding = (f: Omit<FindingV2, "source"> & { source?: string | null }): ReportFinding => {
    let rule: RuleCitation | null = null;
    const problem = f.rule ? ruleProblem(f.rule, args.instructionFiles ?? []) : null;
    // A finding stands on its own evidence: a citation that does not hold is
    // dropped, never the finding, and a note on the finding says why.
    if (f.rule && problem === null) {
      const path = rulePath(f.rule.file);
      const source = (args.instructionFiles ?? []).find((file) => file.path === path)?.source;
      rule = { file: path, heading: f.rule.heading ?? null, quote: unquoted(f.rule.quote).trim(), ...(source ? { source } : {}) };
    }
    return {
      origin: "agent",
      severity: f.severity,
      category: f.category,
      confidence: f.confidence,
      file_path: f.file_path,
      line_number: f.line_number,
      line_end: f.line_end ?? f.line_number,
      title: f.title,
      description: `${f.problem} ${f.consequence} ${f.fix}`,
      suggested_change: f.suggested_change ?? null,
      source: f.source ?? null,
      candidate: f.candidate ?? null,
      notes: [...fixedNotes(byId.get(f.candidate ?? "")), ...(problem !== null ? [`Rule citation dropped: ${problem}`] : [])],
      problem: f.problem,
      consequence: f.consequence,
      fix: f.fix,
      ...(rule ? { rule } : {}),
    };
  };
  return {
    disabled: (source: string | null) => disabled(source, config),
    // Whether the severity threshold lists a finding.
    shown: (f: Pick<ReportFinding, "severity" | "candidate">) => shown(f, config, own),
    floorOf,
    toFinding,
    redact: <T>(value: T): T => redactAll(value, (text) => redactByFingerprint(text, scan.secretFingerprints)),
  };
}

// `required`: the candidates that need a disposition (requiredCandidates);
// `disposed`: how many of them have exactly one. `notes`: the length notes
// (lengthNotes) of a rejected answer, never a reason to reject it. `hidden`:
// the findings `report.below_threshold` counts, for a merge with another
// reviewer's report. Their text belongs in no report and no saved file.
export type SubmissionCheck = { ok: true; report: Report; hidden: ReportFinding[]; required: number; disposed: number } | { ok: false; errors: string[]; notes: string[]; required: number; disposed: number };

// Checks a version 2 submission with no model and returns every rejection at
// once, numbered, so the reviewer can fix them all in one round; or the
// report. `lineCount` gives a file's line count in the snapshot, or null when
// it is not a file there: a dropped candidate's cited line must exist.
export function checkSubmission(args: {
  change: Change;
  scan: ScanResult;
  manifest: RunManifest;
  config: Config;
  submission: unknown;
  lineCount: (path: string) => number | null;
  wholeRepo?: { lines: Map<string, number> };
  // The lowest confidence a finding may have, the same value the brief
  // states (buildReviewerBrief's confidenceFloor); GLOBAL_CONFIDENCE_FLOOR
  // when left out. A lens's higher floor still wins.
  confidenceFloor?: number;
  // The instruction files the brief quoted: a finding's rule must quote one.
  instructionFiles?: readonly InstructionFile[];
  // Set by the staged review. Its verifier rules which findings are one
  // defect (duplicate_of), and two it did not link stay apart here, whatever
  // their lines: merging them could move a counted finding into the
  // observations.
  verified?: boolean;
  // Set for the command-line tool's one-step review: a finding may carry
  // `tier: "observation"`. An observation at its floor goes to
  // `observations`, kept whatever review.severity_threshold says and never
  // counted; one under its floor goes to `low_confidence`. Left out, the
  // answer has no tier and the report no observations.
  tier?: boolean;
}): SubmissionCheck {
  const { change, scan, manifest, config } = args;
  const clean = (text: string) => redactByFingerprint(text, scan.secretFingerprints);
  const errors: string[] = [];
  const notes: string[] = [];
  const live = requiredCandidates(scan, config);
  const done = (disposed: number): SubmissionCheck => ({ ok: false, errors: errors.map((e, i) => `${i + 1}. ${clean(e)}`), notes: notes.map(clean), required: live.length, disposed });

  const parsed = (args.tier ? submissionV2TieredSchema : submissionV2Schema).safeParse(args.submission) as ReturnType<typeof submissionV2TieredSchema.safeParse>;
  if (!parsed.success) {
    for (const issue of parsed.error.issues) errors.push(`${formatPath(issue.path)}: ${issue.message}`);
    return done(0);
  }
  const sub = parsed.data;
  if (!sameChange(sub.change_id, change)) errors.push(`change_id: "${sub.change_id}" is not this change; use ${change.shortId}`);

  const banned = scannerTerms(scan);
  const tokens = new Set(scan.candidates.map((c) => c.token));
  const byId = new Map(scan.candidates.map((c) => [c.id, c]));
  const lenses = new Set(manifest.lenses.map((l) => l.name));
  const dispositions = new Map<string, number>();
  const dispose = (id: string) => dispositions.set(id, (dispositions.get(id) ?? 0) + 1);

  sub.findings.forEach((f, i) => {
    const at = `findings[${i}] ("${f.title}")`;
    if (f.line_end !== undefined && f.line_end < f.line_number) errors.push(`${at}.line_end: it is before line_number`);
    errors.push(...proseErrors(`${at}.title`, f.title, banned));
    notes.push(...lengthNotes(`${at}.title`, f.title, null));
    for (const field of ["problem", "consequence", "fix"] as const) {
      errors.push(...proseErrors(`${at}.${field}`, f[field], banned));
      notes.push(...lengthNotes(`${at}.${field}`, f[field], FIELD_SENTENCE_LIMITS[field]));
    }
    const src = f.source ?? null;
    if (src !== null && !tokens.has(src) && !(src.startsWith("lens:") && lenses.has(src.slice("lens:".length)))) {
      errors.push(`${at}.source: "${src}" is neither a candidate token in this review nor a listed pattern; use one of those or null`);
    }
    if (f.candidate) {
      const c = byId.get(f.candidate);
      if (!c) errors.push(`${at}.candidate: "${f.candidate}" is not a candidate in this review`);
      else {
        dispose(c.id);
        if (c.token !== src) errors.push(`${at}.source: it raises ${c.id}, so source must be "${c.token}"`);
      }
    }
    if (args.wholeRepo) {
      const count = args.wholeRepo.lines.get(f.file_path);
      const end = f.line_end ?? f.line_number;
      if (count === undefined) errors.push(`${at}.file_path: ${f.file_path} is not a text file in this review`);
      else if (end > count) errors.push(`${at}.line_number: line ${end} of ${f.file_path} does not exist; it has ${count} lines`);
    } else {
      const wrong = citesChange(f.file_path, f.line_number, f.line_end ?? f.line_number, change, args.lineCount);
      if (wrong !== null) errors.push(`${at}: ${wrong}`);
    }
  });

  sub.dropped.forEach((d, j) => {
    const at = `dropped[${j}] (${d.candidate})`;
    if (!byId.has(d.candidate)) errors.push(`${at}: "${d.candidate}" is not a candidate in this review`);
    else dispose(d.candidate);
    errors.push(...proseErrors(`${at}.reason`, d.reason, null));
    notes.push(...lengthNotes(`${at}.reason`, d.reason, 2));
    const count = args.lineCount(d.file_path);
    if (count === null) errors.push(`${at}: ${d.file_path} is not a file in the code under review; cite the line that shows why`);
    else if (d.line_number > count) errors.push(`${at}: it cites line ${d.line_number} of ${d.file_path}, which has ${count} lines`);
  });

  for (const c of live) {
    const n = dispositions.get(c.id) ?? 0;
    if (n === 0) errors.push(`candidate ${c.id} (${c.filePath}:${c.lineStart}) has no disposition: raise it in a finding or add it to dropped with a reason and a line`);
    if (n > 1) errors.push(`candidate ${c.id} has more than one disposition: raise it once or drop it once`);
  }
  const disposed = live.filter((c) => dispositions.get(c.id) === 1).length;
  if (errors.length > 0) return done(disposed);

  const { floorOf, toFinding } = findingRules(args);
  // Only a tiered answer (args.tier) holds observations.
  const observed = sub.findings.filter((f) => f.tier === "observation");
  const findings: ReportFinding[] = [];
  const possible: ReportFinding[] = [];
  const lowConfidence: Report["low_confidence"] = [];
  for (const f of observed.length === 0 ? sub.findings : sub.findings.filter((f) => f.tier !== "observation")) {
    const source = f.source ?? null;
    if (disabled(source, config)) continue;
    const floor = floorOf(source);
    if (f.confidence < floor && f.confidence < POSSIBLE_CONFIDENCE_FLOOR) {
      lowConfidence.push({ title: f.title, file_path: f.file_path, confidence: f.confidence, floor });
      continue;
    }
    (f.confidence < floor ? possible : findings).push(toFinding(f));
  }
  // An observation needs a finding's floor, as in the staged review; under
  // it, it is neither shown nor a possible issue.
  const observations: ReportFinding[] = [];
  for (const f of observed) {
    if (disabled(f.source ?? null, config)) continue;
    const floor = floorOf(f.source ?? null);
    // wording: session
    if (f.confidence < floor) lowConfidence.push({ title: f.title, file_path: f.file_path, confidence: f.confidence, floor, reason: "observation under the floor" });
    else observations.push(toFinding(f));
  }
  const droppedBy = new Map(sub.dropped.map((d) => [d.candidate, d]));
  const same = args.verified ? keptApart : sameDefect;
  const deduped = dedup(findings, same);
  const own = ownIds(scan);
  const kept = deduped.filter((f) => shown(f, config, own));
  const hidden = deduped.filter((f) => !shown(f, config, own));
  // The exact key of a finding as submitted, as in finalizeReview.
  const parts = new Map<ReportFinding, ReportFinding[]>();
  const keptPossible = uncounted(dedup(uncounted(possible, findings, keptApart), same, parts), kept, same, parts).filter((f) => {
    if (shown(f, config, own)) return true;
    lowConfidence.push({ title: f.title, file_path: f.file_path, confidence: f.confidence!, floor: floorOf(f.source) });
    return false;
  });
  // An observation that is one defect with a finding or a possible issue is
  // that item, never also an observation. Scanner-origin observations below
  // the severity threshold (without an explicit repo rule) go to
  // below_threshold instead of surfacing as observations.
  const uncountedObs = uncounted(dedup(observations, same), [...deduped, ...keptPossible], same);
  const visibleObs: ReportFinding[] = [];
  for (const obs of uncountedObs) {
    if (isScannerOrigin(obs) && !obs.rule && !shown(obs, config, own)) hidden.push(obs);
    else visibleObs.push(obs);
  }
  const ranked = visibleObs
    .sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (b.confidence ?? 0) - (a.confidence ?? 0));
  const report: Report = {
    version: 1,
    kind: "review",
    impact: null,
    change_id: change.id,
    base: { ref: change.baseRef, sha: change.baseSha },
    generated_at: new Date().toISOString(),
    verdict: verdictFor(config.blockOnSeverity, kept.map((f) => f.severity)),
    block_on_severity: config.blockOnSeverity,
    summary: sub.summary,
    findings: kept,
    possible: keptPossible,
    below_threshold: hidden.length,
    outside_change: outsideFromScan(scan, change),
    low_confidence: lowConfidence,
    not_reviewed: [],
    dropped: live
      .filter((c) => droppedBy.has(c.id))
      .map((c) => {
        const d = droppedBy.get(c.id)!;
        return { candidate: c, reason: d.reason, cited: { file_path: d.file_path, line_number: d.line_number } };
      }),
    scanners: scan.scanners,
    not_reviewed_paths: change.notReviewed,
    stats: change.stats,
    ...(args.tier ? { observations: ranked.slice(0, MAX_OBSERVATIONS), observations_omitted: Math.max(0, ranked.length - MAX_OBSERVATIONS) } : {}),
  };
  const out = redactAll(report, clean);
  keptPossible.forEach((f, i) => {
    const two = parts.get(f);
    if (two) possibleParts.set(out.possible[i]!, redactAll(two, clean));
  });
  return { ok: true, report: out, hidden: redactAll(hidden, clean), required: live.length, disposed };
}

// What each scanner's findings are about, for a scan-only report.
const SECURITY_SCANNERS = new Set<ScannerSource>(["gitleaks", "semgrep", "bandit", "brakeman", "osv-scanner"]);

export function scannerCategory(source: ScannerSource): Category {
  return SECURITY_SCANNERS.has(source) || source.startsWith("custom:") ? "security" : "maintainability";
}

function fixedNotes(c: Candidate | undefined): string[] {
  if (c?.fixedIn === undefined) return [];
  return [c.fixedIn.length ? `Scanner: fixed in ${c.fixedIn.join(", ")}` : "Scanner: no fixed version published"];
}

const OUTSIDE_TREE_NOTE = "In the tree before this change.";
const OUTSIDE_LOCKFILE_NOTE = "OpenQodex matched no changed line of this lockfile to this advisory.";
const OUTSIDE_BASE_NOTE = "Already in the base lockfile before this change.";

export function outsideFromScan(scan: ScanResult, change: Change): ReportFinding[] {
  const changed = new Set(change.files.map((f) => f.path));
  return (scan.outside ?? []).map((c) => ({
    ...candidateFinding(c),
    candidate: null,
    notes: [
      c.outsideReason === "base_advisory"
        ? OUTSIDE_BASE_NOTE
        : changed.has(c.filePath)
          ? OUTSIDE_LOCKFILE_NOTE
          : OUTSIDE_TREE_NOTE,
    ],
  }));
}

// A scanner's hit as a finding no reviewer raised.
export function candidateFinding(c: Candidate): ReportFinding {
  return {
    origin: "scanner",
    severity: c.reviewSeverity,
    category: scannerCategory(c.source),
    confidence: null,
    file_path: c.filePath,
    line_number: c.lineStart,
    line_end: Math.max(c.lineStart, c.lineEnd),
    title: c.ruleId,
    description: c.message,
    suggested_change: null,
    source: c.token,
    candidate: c.id,
    notes: [],
  };
}

// The rule of the candidate a scanner raises for a changed file it reads as
// its own settings or ignore list.
export const SETTINGS_RULE = "settings-file";

// The rule of the candidate a scanner raises for a suppression comment the
// change adds, such as `# nosec`, which makes that scanner skip the line.
export const SUPPRESSION_RULE = "openqodex.suppression-added";

// True for a candidate OpenQodex raises about the change itself rather than
// a scanner's hit: a changed settings file or an added suppression comment.
// The scanner still obeys either one. In a review the reviewer keeps or drops
// it like any candidate; in a scan nobody can, so it counts as minor.
export function isOwnCandidate(f: { source: ScannerSource; ruleId: string }): boolean {
  return !f.source.startsWith("custom:") && (f.ruleId === SETTINGS_RULE || f.ruleId === SUPPRESSION_RULE);
}

export function scanReport(args: { change: Change; scan: ScanResult; config: Config }): Report {
  const { change, scan, config } = args;
  const clean = (text: string) => redactByFingerprint(text, scan.secretFingerprints);
  const live = scan.candidates
    .filter((c) => !disabled(c.token, config))
    .map((c): ReportFinding => (isOwnCandidate(c) ? { ...candidateFinding(c), severity: "minor" } : candidateFinding(c)));
  const own = ownIds(scan);
  const findings = live.filter((f) => shown(f, config, own));
  const report: Report = {
    version: 1,
    kind: "scan",
    impact: null,
    change_id: change.id,
    base: { ref: change.baseRef, sha: change.baseSha },
    generated_at: new Date().toISOString(),
    verdict: verdictFor(
      config.blockOnSeverity,
      findings.map((f) => f.severity),
    ),
    block_on_severity: config.blockOnSeverity,
    summary: null,
    findings,
    below_threshold: live.length - findings.length,
    outside_change: outsideFromScan(scan, change),
    possible: [],
    low_confidence: [],
    not_reviewed: [],
    dropped: [],
    scanners: scan.scanners,
    not_reviewed_paths: change.notReviewed,
    stats: change.stats,
  };
  return redactAll(report, clean);
}
