// Wording shared by the renderers and the brief, so the terminal, the
// markdown report and the brief say the same thing the same way.
import { unreadRangeCount } from "../completion.js";
import { DISABLED_REASON } from "../config.js";
import { entryLabel } from "../reviewers.js";
import { SEVERITIES, atOrAbove } from "../severity.js";
import type { AnyCompletionRecord, Candidate, Disagreement, Report, ReportFinding, ScannerRunSummary, SeatRecord, Severity, Verdict } from "../types.js";

// Highest first, the order findings are shown in.
export const SEVERITIES_DESC: readonly Severity[] = [...SEVERITIES].reverse();

// The findings in the one order every output numbers them by: highest
// severity first, then as the report holds them. Finding n is element n - 1.
export function orderFindings<F extends { severity: Severity }>(findings: readonly F[]): F[] {
  return SEVERITIES_DESC.flatMap((s) => findings.filter((f) => f.severity === s));
}

// Observations keep the severity order, then the most confident first.
export function orderObservations(report: Report): ReportFinding[] {
  return orderFindings([...(report.observations ?? [])].sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1)));
}

export function orderPossible(report: Report): ReportFinding[] {
  return orderFindings(report.possible ?? []);
}

export function orderPreExisting(report: Report): ReportFinding[] {
  return orderFindings(report.pre_existing ?? []);
}

// What is still open about a possible issue: the verifier's own words, which a
// staged review keeps as a note, or that the reviewer was under the floor.
export function openQuestion(f: ReportFinding): string {
  return f.notes.find((note) => note.startsWith("verifier could not")) ?? `Is this a real problem? The reviewer was not sure (confidence ${f.confidence}).`;
}

export function observationsOmittedLine(report: Report): string | null {
  const omitted = report.observations_omitted ?? 0;
  return omitted > 0 ? `${plural(omitted, "more observation was", "more observations were")} left out.` : null;
}

// What a text output says of the items it only counts: one line for the notes
// and one for the older issues, and none about nothing.
export function countLines(report: Report): string[] {
  const notes = report.observations?.length ?? 0;
  const older = report.pre_existing?.length ?? 0;
  const said = [notes > 0 ? `${plural(notes, "style note", "style notes")} (details in report.json)` : null, observationsOmittedLine(report)].filter((part) => part !== null);
  return [
    ...(said.length > 0 ? [`Notes: ${said.join(". ")}`] : []),
    ...(older > 0 ? [`Pre-existing: ${plural(older, "older issue", "older issues")} on touched lines (details in report.json)`] : []),
  ];
}

// What report.json `review_mode` says, after "Review mode: ", or null for a
// report without one. The same words in report.md, the receipt and the page.
export function reviewModeText(report: Report): string | null {
  const m = report.review_mode;
  if (!m) return null;
  if (m.source === "config") return `${m.mode}, set by review.stages.`;
  if (m.source === "flag") return `${m.mode}, set by --stages ${m.mode}.`;
  const r = m.reason;
  const measured = r === null ? [] : [
    `${plural(r.lines, "changed line", "changed lines")} (limit ${r.lines_limit})`,
    ...(r.diff_fits ? [] : [`diff text past the one-step brief's ${Math.round(r.diff_bytes_limit / 1024)} KB`]),
    `${plural(r.candidates, "scanner candidate", "scanner candidates")} (limit ${r.candidates_limit})`,
  ];
  return `${m.mode}, chosen by --stages auto${measured.length > 0 ? `: ${measured.join(", ")}` : ""}.`;
}

export function lowConfidenceReason(entry: Report["low_confidence"][number]): string {
  return entry.reason ? ` (${entry.reason})` : "";
}

export function findingTitle(f: ReportFinding): string {
  return `${f.severity[0]?.toUpperCase()}${f.severity.slice(1)} ${f.category}: ${f.title}`;
}

// Text from a scanner or the agent made safe for a terminal: every run of
// whitespace (line breaks included) becomes one space, and every remaining
// C0 or C1 control character is dropped, so nothing can move the cursor,
// clear the screen or start a new line.
export function display(text: string): string {
// Matching control characters is the point here.
// oxlint-disable-next-line no-control-regex
  return text.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

// Every character markdown or HTML gives meaning to, escaped with a
// backslash: no heading, list, link, image, HTML tag, table cell, code span,
// fence or emphasis can start inside the text. A reader of the rendered page
// sees the same words.
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]()!<>#|~]/g, (c) => `\\${c}`);
}

// The correction rounds a reviewer made. The stored rounds counts every
// answer asked for, summed over the sessions of a staged review. Each
// session's first answer is not a correction, except in an assembly session:
// it only corrects the verifier's assembled answer.
export function correctionRounds(r: { rounds?: number; sessions?: { role: string; rounds: number }[] }): number {
  if (!Array.isArray(r.sessions)) return Math.max(0, (r.rounds ?? 1) - 1);
  return r.sessions.reduce((n, s) => n + Math.max(0, /:assembly\d+$/.test(s.role) ? s.rounds : s.rounds - 1), 0);
}

// What `usage.turns` counts, in one and in many. Only Claude Code reports the
// turns its model took. The drivers of Codex and Antigravity count one per
// prompt instead (the brief, then each correction round): a much lower number
// for the same work, so it is called runs (#509).
export function turnsUnit(driver: string): [one: string, many: string] {
  return driver === "claude" ? ["turn", "turns"] : ["run", "runs"];
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

// A scanner with nothing to check is idle; every other scanner either ran
// or was left out.
function scannerCoverage(scanners: ScannerRunSummary[]) {
  const ran = scanners.filter((s) => s.status === "ran").length;
  const idle = scanners.filter((s) => s.status === "no_matching_files").length;
  const out = scanners.filter((s) => s.status !== "ran" && s.status !== "no_matching_files");
  return { ran, idle, out };
}

// "7 scanners ran, 4 had nothing to check, 2 not included (brakeman: needs
// Ruby 2.7 or newer; semgrep: first run only, still installing)"
export function coverageLine(scanners: ScannerRunSummary[]): string {
  const { ran, idle, out } = scannerCoverage(scanners);
  const parts = [`${plural(ran, "scanner", "scanners")} ran`];
  if (idle > 0) parts.push(`${idle} had nothing to check`);
  if (out.length > 0) {
    const reasons = out.map((s) => display(`${s.scanner}: ${s.reason ?? s.status.replace(/_/g, " ")}`)).join("; ");
    parts.push(`${out.length} not included (${reasons})`);
  }
  return parts.join(", ");
}

// The severities of everything that counts toward the verdict: findings on
// changed lines and candidates the agent left unreviewed.
export function countedSeverities(report: Report): Severity[] {
  return [...report.findings.map((f) => f.severity), ...report.not_reviewed.map((c) => c.reviewSeverity)];
}

// "1 critical, 2 minor"
export function severityBreakdown(severities: Severity[]): string {
  return SEVERITIES_DESC.map((s) => [s, severities.filter((x) => x === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`)
    .join(", ");
}

// Why a scanner left out of a run did not run, in the verdict's words. A
// "disabled" entry here was not switched off in the config: the four network
// scanners record a reason that starts "offline, " when --offline skips them,
// and any other skip (folders held back) is "skipped".
function gapWord(s: ScannerRunSummary): string {
  if (s.status !== "disabled") return s.status.replace(/_/g, " ");
  return s.reason?.startsWith("offline, ") ? "skipped offline" : "skipped";
}

export function verdictLine(report: Report): string {
  const counted = countedSeverities(report);
  const threshold = report.block_on_severity;
  const what = (n: number) => plural(n, "finding", "findings");
  // A scanner switched off in the config is the developer's choice, not a
  // gap: it is in neither number. The coverage line still lists it.
  const { ran, out: left } = scannerCoverage(report.scanners);
  const out = left.filter((s) => !(s.status === "disabled" && s.reason === DISABLED_REASON));
  const ofSelected = plural(ran + out.length, "scanner", "scanners");
  const clause = out.length > 0 ? `; ${out.length} of ${ofSelected} did not run` : "";
  if (report.verdict === "incomplete") {
    return `Review incomplete: ${incompleteCause(report.completion).cause}`;
  }
  if (report.verdict === "blocked") {
    if (threshold) {
      const over = counted.filter((s) => atOrAbove(s, threshold));
      if (over.length > 0) return `Blocked: ${what(over.length)} at or above ${threshold} (${severityBreakdown(counted)})${clause}`;
    }
    return counted.length > 0 ? `Blocked: ${what(counted.length)} (${severityBreakdown(counted)})${clause}` : `Blocked${clause}`;
  }
  if (counted.length === 0) {
    if (out.length === 0) return "Passed: no findings";
    const reasons = ["not installed", "failed", "installing", "skipped offline", "skipped", "untrusted"]
      .map((word) => [word, out.filter((s) => gapWord(s) === word).length] as const)
      .filter(([, n]) => n > 0)
      .map(([word, n]) => `${n} ${word}`)
      .join(", ");
    return `No findings from ${ran} of ${ofSelected}; ${out.length} did not run (${reasons})`;
  }
  if (!threshold) return `Passed with warnings: ${what(counted.length)} (${severityBreakdown(counted)})${clause}`;
  return `Passed: nothing at or above ${threshold}, ${what(counted.length)} below it (${severityBreakdown(counted)})${clause}`;
}

// The coverage label for files the reviewer did not open. With every changed
// range given to the reviewer on a diff review (hunks > 0), their changed lines
// were in front of it without opening them, which "not read" would hide. Never
// claim changed lines were in the brief when hunks === 0 or for a whole-repo
// (--all) review.
export function notOpenedLabel(cov: { covered: number; hunks: number }, wholeRepo = false): string {
  return !wholeRepo && cov.hunks > 0 && cov.covered === cov.hunks
    ? "Files not opened (their changed lines were in the brief)"
    : "Files not opened";
}

const isFiniteTokenCount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

// Formats token usage without dollar cost:
// - both known, total >= 10,000: "0.43M tokens (412,000 in, 18,400 out)"
// - both known, total < 10,000: "3,300 tokens (3,000 in, 300 out)"
// - one known: "18,500 tokens in" or "2,400 tokens out"
// - neither known: null
export function formatTokenUsage(input: number | null | undefined, output: number | null | undefined): string | null {
  const inp = isFiniteTokenCount(input) ? input : null;
  const out = isFiniteTokenCount(output) ? output : null;
  if (inp !== null && out !== null) {
    const total = inp + out;
    const head = total >= 10_000
      ? `${(total / 1_000_000).toFixed(2)}M tokens`
      : `${total.toLocaleString("en-US")} tokens`;
    return `${head} (${inp.toLocaleString("en-US")} in, ${out.toLocaleString("en-US")} out)`;
  }
  if (inp !== null) return `${inp.toLocaleString("en-US")} tokens in`;
  if (out !== null) return `${out.toLocaleString("en-US")} tokens out`;
  return null;
}

export const MAX_WHOLE_REPO_UNOPENED_LISTED = 20;

export function formatWholeRepoUnopened(files: readonly string[], limit = MAX_WHOLE_REPO_UNOPENED_LISTED): string {
  if (files.length === 0) return "none";
  if (files.length <= limit) return files.join(", ");
  return `${files.slice(0, limit).join(", ")} and ${files.length - limit} more`;
}

export function wholeRepoCoverageSummary(record: AnyCompletionRecord): string {
  if (record.trace_complete === false) {
    return "Risk-prioritized repository review; file reads were not recorded by this reviewer";
  }
  const opened = record.coverage.files_read.length;
  const total = opened + record.coverage.files_not_read.length;
  return `Opened ${opened} of ${total} ${total === 1 ? "file" : "files"} (risk-prioritized repository review)`;
}

export function location(f: { file_path: string; line_number: number; line_end: number }): string {
  return f.line_end > f.line_number ? `${f.file_path}:${f.line_number}-${f.line_end}` : `${f.file_path}:${f.line_number}`;
}

// Whether a note names more places of the mistake its finding is about.
export const namesPlaces = (note: string): boolean => note.startsWith("Also at ");

// The notes that name them: lines of the finding's own file in one, then each
// path:line of another file.
export const repeatNotes = (lines: readonly number[], elsewhere: readonly string[]): string[] =>
  [...(lines.length > 0 ? [`${lines.length === 1 ? "line" : "lines"} ${[...lines].sort((a, b) => a - b).join(", ")}`] : []), ...elsewhere].map((place) => `Also at ${place}`);

// The places those notes name.
export function repeatPlaces(f: ReportFinding): { file_path: string; line_number: number }[] {
  return (f.notes ?? []).filter(namesPlaces).flatMap((note) => {
    const lines = /^Also at lines? (\d+(?:, \d+)*)$/.exec(note)?.[1];
    if (lines) return lines.split(", ").map((line) => ({ file_path: f.file_path, line_number: Number(line) }));
    const [, file_path, line] = /^Also at (.+):(\d+)$/.exec(note) ?? [];
    return file_path ? [{ file_path, line_number: Number(line) }] : [];
  });
}

// Those places, for an output that prints no notes: beside the finding's own,
// or behind its text when the output holds one place a finding.
const repeatedAt = (f: ReportFinding): string[] => (f.notes ?? []).filter(namesPlaces).map((note) => `a${note.slice(1)}`);

export function everyPlace(f: ReportFinding): string {
  return [location(f), ...repeatedAt(f)].join(", ");
}

export function otherPlaces(f: ReportFinding): string {
  const also = repeatedAt(f);
  return also.length > 0 ? ` (${also.join(", ")})` : "";
}

export function candidateLocation(c: Candidate): string {
  return c.lineEnd > c.lineStart ? `${c.filePath}:${c.lineStart}-${c.lineEnd}` : `${c.filePath}:${c.lineStart}`;
}

// The written rule a finding breaks: `AGENTS.md > Data access: "quote"`.
export function ruleLabel(rule: NonNullable<ReportFinding["rule"]>): string {
  return `${rule.file}${rule.heading ? ` > ${rule.heading}` : ""}: "${rule.quote.replace(/\s+/g, " ").trim()}"`;
}

export function sourceLabel(f: ReportFinding): string {
  return f.source ?? (f.origin === "agent" ? "agent" : "scanner");
}

export function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim().length > 0) ?? "";
  return line.trim();
}

// ---------- side by side: one line per reviewer ----------

const sentence = (text: string): string => {
  const t = text.trim().replace(/\.$/, "");
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}.`;
};

// "4m 10s", "12s".
export function seatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

// One reviewer of a side by side review, as the receipt prints it, by the
// name the brackets after each finding use, which --reviewer takes back:
// "claude:opus finished. 3 findings, 1 only it found."
export function seatLine(s: SeatRecord): string {
  return `${seatOutcome(s)}${keyedSeat(s)}`;
}

// A "by key to <hosts> and with no key to <hosts>" phrase shared between
// seats, unavailable runs, and single reviews that sent the change to a keyed provider.
export function sentToPhrase(sentTo: readonly string[], keyless?: readonly string[]): string {
  const keyed = sentTo.filter((h) => !keyless?.includes(h));
  const bare = sentTo.filter((h) => keyless?.includes(h));
  return [...(keyed.length > 0 ? [`by key to ${keyed.join(", ")}`] : []), ...(bare.length > 0 ? [`with no key to ${bare.join(", ")}`] : [])].join(" and ");
}

// Where the seat sent the change, by key or with none, and the entry its reviewer took
// over from. A keyed seat's line names its own address, as the receipt of
// one keyed review does. An agent's line names the addresses apart: the
// agent sent nothing. A seat no reviewer served took over from nobody.
function keyedSeat(s: SeatRecord): string {
  if (s.sent_to === undefined || s.sent_to.length === 0) return "";
  const served = s.status !== "unavailable" && s.status !== "failed";
  const took = served ? [...(s.passed ?? [])].reverse().find((p) => p.outcome === "failed") : undefined;
  const to = sentToPhrase(s.sent_to, s.keyless);
  const sent = s.kind === "keyed" ? `Sent ${to}.` : `The change was also sent ${to}.`;
  return ` ${sent}${took ? ` ${s.kind === "keyed" ? "It" : "This reviewer"} took over from ${entryLabel(took)}: ${took.reason.replace(/\.$/, "")}.` : ""}`;
}

function seatOutcome(s: SeatRecord): string {
  const why = s.reason ? ` ${sentence(s.reason)}` : "";
  const name = s.name;
  switch (s.status) {
    case "complete":
      return `${name} finished. ${s.findings === 0 ? "No findings." : `${plural(s.findings, "finding", "findings")}, ${s.alone} only it found.`}`;
    case "incomplete":
      return `${name} did not finish.${why} Its findings are kept.`;
    case "timed_out":
      return `${name} timed out.${why} ${s.merged ? "Its findings are kept." : "It gave no answer."}`;
    case "failed":
      return `${name} did not finish.${why} It gave no answer.`;
    case "unavailable":
      return `${name} could not start.${why}`;
    case "boundary":
      return `${name} left its boundary.${why} Its findings are not used.`;
  }
}

// The same line with the reviewer's time and token usage, for the text and HTML
// reports: "... 1 only it found. 4m 10s, 0.43M tokens (412,000 in, 18,400 out)",
// then a keyed reviewer's address.
export function seatDetailLine(s: SeatRecord): string {
  const tokens = formatTokenUsage(s.usage.input_tokens, s.usage.output_tokens);
  const line = `${seatOutcome(s)} ${seatDuration(s.duration_ms)}, ${tokens ?? "tokens not reported"}`;
  const keyed = keyedSeat(s);
  return keyed ? `${line}.${keyed}` : line;
}

// "Reviewers: 1 of 2 finished."
export function seatsHeading(seats: readonly SeatRecord[]): string {
  return `Reviewers: ${seats.filter((s) => s.status === "complete").length} of ${seats.length} finished.`;
}

// The candidates the reviewers disagreed on: a side by side review's, or a
// model review's second reviewer's (in its record).
export function disagreementsOf(report: Report): Disagreement[] {
  if (report.disagreements !== undefined) return report.disagreements;
  const c = report.completion;
  return c?.contract === "openqodex-model-review-1" ? (c.disagreements ?? []) : [];
}

export const disagreementLine = (d: Disagreement): string => `${d.candidate}: raised by ${d.raisedBy}, dropped by ${d.droppedBy}${d.reason ? ` (${d.reason})` : ""}`;

// ---------- shared expand rule, grouping, cause and repository history ----------

export type OpenFindingsResult = {
  ordered: ReportFinding[];
  open: ReportFinding[];
  rest: ReportFinding[];
  threshold: Severity | null;
};

// Every finding at or above the block level starts open. With no block level
// set, every critical and major finding starts open when any exist, else every
// finding at the highest severity found starts open. No cap.
export function openFindings(report: Report): OpenFindingsResult {
  const ordered = orderFindings(report.findings ?? []);
  const threshold = report.block_on_severity !== null && SEVERITIES_DESC.includes(report.block_on_severity) ? report.block_on_severity : null;
  if (ordered.length === 0) return { ordered, open: [], rest: [], threshold };
  if (threshold !== null) {
    return {
      ordered,
      open: ordered.filter((f) => atOrAbove(f.severity, threshold)),
      rest: ordered.filter((f) => !atOrAbove(f.severity, threshold)),
      threshold,
    };
  }
  const highest = ordered[0]!.severity;
  if (highest === "critical" || highest === "major") {
    return {
      ordered,
      open: ordered.filter((f) => f.severity === "critical" || f.severity === "major"),
      rest: ordered.filter((f) => f.severity !== "critical" && f.severity !== "major"),
      threshold: null,
    };
  }
  return {
    ordered,
    open: ordered.filter((f) => f.severity === highest),
    rest: ordered.filter((f) => f.severity !== highest),
    threshold: null,
  };
}

export type OutsideGroup = {
  key: string;
  count: number;
  titles: number;
  files: number;
  worst: Severity;
  isPackage: boolean;
};

// Groups outside-the-change results so hundreds of dependency advisories render
// as one compact table instead of hundreds of full cards.
export function outsideGroups(items: readonly ReportFinding[]): OutsideGroup[] {
  const map = new Map<string, { key: string; count: number; titles: Set<string>; files: Set<string>; severities: Set<Severity>; isPackage: boolean }>();
  for (const f of items) {
    const pkg = /^([^\s:]+@[^\s:]+):/.exec(f.description ?? "");
    const key = pkg ? pkg[1]! : (f.source ?? f.title);
    const isPackage = pkg !== null;
    let g = map.get(key);
    if (!g) {
      g = { key, count: 0, titles: new Set(), files: new Set(), severities: new Set(), isPackage };
      map.set(key, g);
    }
    g.count++;
    g.titles.add(f.title);
    g.files.add(f.file_path);
    g.severities.add(f.severity);
  }
  return [...map.values()]
    .map((g) => ({
      key: g.key,
      count: g.count,
      titles: g.titles.size,
      files: g.files.size,
      worst: SEVERITIES_DESC.find((s) => g.severities.has(s)) ?? "info",
      isPackage: g.isPackage,
    }))
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export type IncompleteCause = {
  cause: string;
  timeout: boolean;
};

// Short cause phrase for an incomplete review's first line and next step.
export function incompleteCause(record: AnyCompletionRecord | undefined | null): IncompleteCause {
  const missing = record?.missing ?? [];
  if (missing.length === 0) return { cause: "this is not a review of the change", timeout: false };
  const first = missing[0]!.trim();
  const cap = /timed out and was stopped at the ([^;]+)/i.exec(first);
  if (cap) return { cause: `the reviewer timed out at the ${cap[1]!.trim()}`, timeout: true };
  if (/timed out/i.test(first)) return { cause: first.split(";")[0]!.trim(), timeout: true };
  const cand = /^(\d+) scanner candidates? (?:has|have) no disposition$/.exec(first);
  if (cand) {
    const n = Number(cand[1]);
    return { cause: `${n} scanner ${n === 1 ? "candidate was" : "candidates were"} not checked`, timeout: false };
  }
  return { cause: first.split(";")[0]!.trim() || "this is not a review of the change", timeout: false };
}

export type DisplayUnreadRange = {
  path: string;
  start: number;
  end: number;
};

export type DisplayCoverage = {
  total: number;
  examined: number;
  unexamined: number;
  unexaminedRanges: DisplayUnreadRange[];
  unexaminedKeys: ReadonlySet<string>;
  unexaminedFiles: number;
};

const MISSING_HUNK = /^hunk \S+ of (.+):(\d+)-(\d+) was not examined\b/;

// Coverage counts for display across report.html, report.md and the receipt.
// When an older saved report lists more distinct unexamined ranges in `missing`
// than its stored `coverage.unread` recorded, display uses the larger distinct
// count so every view agrees without rewriting report.json.
export function displayCoverage(record: AnyCompletionRecord | undefined | null): DisplayCoverage {
  const cov = record?.coverage;
  if (!cov) {
    return { total: 0, examined: 0, unexamined: 0, unexaminedRanges: [], unexaminedKeys: new Set(), unexaminedFiles: 0 };
  }
  const total = cov.hunks;
  const storedUnread = unreadRangeCount(cov);
  const distinct = new Map<string, DisplayUnreadRange>();
  const add = (path: string, start: number, end: number) => {
    const key = `${path}:${start}-${end}`;
    if (!distinct.has(key)) distinct.set(key, { path, start, end });
  };
  for (const u of cov.unread ?? []) add(u.path, u.start, u.end);
  for (const line of record.missing ?? []) {
    const m = MISSING_HUNK.exec(line);
    if (m) add(m[1]!, Number(m[2]), Number(m[3]));
  }
  const listedCount = distinct.size;
  const unexamined = listedCount > storedUnread ? (total > 0 ? Math.min(total, listedCount) : listedCount) : storedUnread;
  const examined = listedCount > storedUnread ? Math.max(0, total - unexamined) : cov.covered;
  const unexaminedRanges = [...distinct.values()];
  const unexaminedFiles = new Set(unexaminedRanges.map((r) => r.path)).size;
  return {
    total,
    examined,
    unexamined,
    unexaminedRanges,
    unexaminedKeys: new Set(distinct.keys()),
    unexaminedFiles,
  };
}

// "1h 36m", "27m 11s", "45s".
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

// "4 scanners ran." or "4 of 6 scanners ran."
export function scannerShortSummary(scanners: readonly ScannerRunSummary[]): string {
  const ran = scanners.filter((s) => s.status === "ran").length;
  const out = scanners.filter((s) => s.status !== "ran" && s.status !== "no_matching_files" && !(s.status === "disabled" && s.reason === DISABLED_REASON)).length;
  if (ran === 0 && out === 0) return "";
  if (out === 0) return `${plural(ran, "scanner", "scanners")} ran.`;
  return `${ran} of ${ran + out} scanners ran.`;
}

export type RepoHistoryCounts = Record<Severity, number>;

export type RepoHistoryEntry = {
  at: string;
  branch: string | null;
  base: string | null;
  scope: "change" | "target" | "all";
  status: "complete" | "incomplete" | "failed";
  verdict: Verdict | null;
  counts: RepoHistoryCounts | null;
  ms: number;
};

export type RepoHistoryRecent = {
  date: string;
  branch: string | null;
  verdict: Verdict | "failed";
  counts: RepoHistoryCounts | null;
  total: number;
  ms: number;
};

export type RepoHistorySummary = {
  reviews: number;
  complete: number;
  branchesCleaned: string[];
  findingsFirst: RepoHistoryCounts;
  findingsLast: RepoHistoryCounts;
  findingsFirstTotal: number;
  findingsLastTotal: number;
  recent: RepoHistoryRecent[];
};

function totalHistoryCounts(counts: RepoHistoryCounts): number {
  return counts.critical + counts.major + counts.minor + counts.nitpick + counts.info;
}

// Counts local review history with the same branch-grouping and first/last
// complete review rules as `openqodex recap`. Never claims findings were fixed.
export function summarizeRepoHistory(entries: readonly RepoHistoryEntry[]): RepoHistorySummary | null {
  if (entries.length === 0) return null;
  const ordered = [...entries].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const findingsFirst: RepoHistoryCounts = { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 };
  const findingsLast: RepoHistoryCounts = { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 };
  let complete = 0;
  const groups = new Map<string, RepoHistoryEntry[]>();

  for (const r of ordered) {
    if (r.status === "complete") complete++;
    if (r.branch !== null) {
      const key = `${r.branch}\0${r.base ?? ""}\0${r.scope}`;
      const list = groups.get(key);
      if (list === undefined) groups.set(key, [r]);
      else list.push(r);
    }
  }

  const cleaned = new Set<string>();
  for (const list of groups.values()) {
    const completes = list.filter((r) => r.status === "complete" && r.counts !== null);
    const first = completes[0];
    const last = completes[completes.length - 1];
    if (first === undefined || last === undefined || first.counts === null || last.counts === null) continue;
    for (const s of SEVERITIES_DESC) {
      findingsFirst[s] += first.counts[s];
      findingsLast[s] += last.counts[s];
    }
    if (totalHistoryCounts(first.counts) > 0 && totalHistoryCounts(last.counts) === 0 && first.branch !== null) {
      cleaned.add(first.branch);
    }
  }

  const recent: RepoHistoryRecent[] = ordered.slice(-20).map((r) => ({
    date: r.at.slice(0, 10),
    branch: r.branch,
    verdict: r.verdict ?? (r.status === "failed" ? "failed" : "incomplete"),
    counts: r.counts,
    total: r.counts ? totalHistoryCounts(r.counts) : 0,
    ms: r.ms,
  }));

  return {
    reviews: ordered.length,
    complete,
    branchesCleaned: [...cleaned].sort(),
    findingsFirst,
    findingsLast,
    findingsFirstTotal: totalHistoryCounts(findingsFirst),
    findingsLastTotal: totalHistoryCounts(findingsLast),
    recent,
  };
}
