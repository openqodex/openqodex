// The standard report and receipt of a review run by `review` itself:
// - renderReceipt: concise four-block terminal output (verdict, deciding
//   findings with remaining counts, what was reviewed and usage, next paths).
// - renderReview: report.md (and full terminal text) with the same finding
//   order and numbering, compact tables for folded items and outside results,
//   and clean tool-written headings.
// - renderFindingDetails: full text of named findings for `openqodex findings`.
import pc from "picocolors";
import { deletionLabel, deletionLabels } from "../completion.js";
import { hunkFragmentLabel } from "../delivery.js";
import type { CompletionRecord, ModelCompletionRecord, Report, ReportFinding, ReviewerRecord, Severity } from "../types.js";
import { passedLines } from "../types.js";
import { entryLabel, reviewerLabel } from "../reviewers.js";
import type { ReviewerSpec } from "../reviewers.js";
import {
  candidateLocation,
  correctionRounds,
  coverageLine,
  disagreementLine,
  disagreementsOf,
  display,
  displayCoverage,
  escapeMarkdown,
  findingTitle,
  firstLine,
  formatDuration,
  formatTokenUsage,
  formatWholeRepoUnopened,
  incompleteCause,
  location,
  lowConfidenceReason,
  notOpenedLabel,
  observationsOmittedLine,
  openFindings,
  orderFindings,
  orderObservations,
  orderPossible,
  outsideGroups,
  reviewModeText,
  ruleLabel,
  scannerShortSummary,
  seatDetailLine,
  seatDuration,
  seatLine,
  seatsHeading,
  sentToPhrase,
  severityBreakdown,
  turnsUnit,
  verdictLine,
  wholeRepoCoverageSummary,
} from "./common.js";
import { impactLine } from "./terminal.js";

export const CLOSING_URL = "https://agents.qodex.ai/login/pr-review?utm_source=openqodex&utm_medium=local-report";
export const CLOSING = `Made by Qodex: review on every pull request at ${CLOSING_URL}`;
// The scanner candidates of an incomplete review that no reviewer checked.
const UNCHECKED = "Unchecked scanner candidates, not a review";
const MAX_RECEIPT_UNCHECKED = 10;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function reviewerLine(r: ReviewerRecord | null): string {
  if (r === null) return "Reviewer: none started";
  const parts = [`${r.driver} ${r.version}`];
  if (r.model !== undefined) parts.push(`model ${r.model}`);
  if (r.effort !== undefined) parts.push(`effort ${r.effort}`);
  parts.push(`${Math.round(r.duration_ms / 1000)} s`, plural(r.usage.turns, ...turnsUnit(r.driver)));
  const corrections = correctionRounds(r);
  if (corrections > 0) parts.push(plural(corrections, "correction round", "correction rounds"));
  const tokens = formatTokenUsage(r.usage.input_tokens, r.usage.output_tokens);
  if (tokens !== null) parts.push(tokens);
  const passed = passedLines(r.passed);
  return `Reviewer: ${parts.join(", ")}${passed.length > 0 ? `; tried first: ${passed.join("; ")}` : ""}`;
}

// The reviewer line of a model review, from the brain's own record of every
// attempt: the requested model (and the models that answered, when another
// one did), the calls made, and the tokens the responses reported.
// A value no response reported is "not reported", never a zero.
export function modelReviewerLine(record: ModelCompletionRecord): string {
  const r = record.reviewer;
  const answered = record.attempts.filter((a) => a.usage !== null);
  // A sum is known only when every response that came back reported its part.
  const sum = (values: (number | null | undefined)[]): number | null => (values.length > 0 && values.every((v) => typeof v === "number") ? (values as number[]).reduce((n, v) => n + v, 0) : null);
  const input = sum(answered.map((a) => a.usage?.inputTokens));
  const output = sum(answered.map((a) => a.usage?.outputTokens));
  const served = r.servedModels.length > 0 && (r.servedModels.length !== 1 || r.servedModels[0] !== r.model) ? ` (served by ${r.servedModels.join(", ")})` : "";
  const tokens = formatTokenUsage(input, output);
  const usage = `${plural(r.calls, "call", "calls")}, ${tokens ?? "tokens not reported"}`;
  if (r.provider !== undefined) {
    const passed = passedLines(record.passed);
    return `Reviewer: ${r.model}${served} through ${r.provider} (${r.host}),${r.keyless ? "" : " by key,"} ${usage}${passed.length > 0 ? `; tried first: ${passed.join("; ")}` : ""}`;
  }
  return `Reviewed by a model reviewer, ${r.model}${served}, ${usage}`;
}

export function extraSentAddresses(sentTo: readonly string[] | undefined, keyless: readonly string[] | undefined, skipHost?: string): string | null {
  const extra = (sentTo ?? []).filter((h) => h !== skipHost);
  if (extra.length === 0) return null;
  const phrase = sentToPhrase(extra, keyless);
  return phrase ? `The change was also sent ${phrase}.` : null;
}

// The receipt's lines when keyed providers participated: whoever finished,
// any addresses the change went to, and the failed entry it took over from.
// Untouched for a pure agent or library model review.
function keyedReceiptLines(report: Report): string[] {
  const record = report.completion;
  if (record?.contract === "openqodex-model-review-1" && record.reviewer.provider !== undefined) {
    const took = [...(record.passed ?? [])].reverse().find((p) => p.outcome === "failed");
    const extra = extraSentAddresses(report.sent_to, report.keyless, record.reviewer.host);
    return [modelReviewerLine(record), ...(extra ? [extra] : []), ...(took ? [`It took over from ${entryLabel(took)}: ${took.reason.replace(/\.$/, "")}.`] : [])];
  }
  const extra = extraSentAddresses(report.sent_to, report.keyless);
  if (!extra) return [];
  const passed = record?.contract === "openqodex-review-2" ? record.reviewer?.passed : record?.passed;
  const took = [...(passed ?? [])].reverse().find((p) => p.outcome === "failed");
  if (record?.contract === "openqodex-review-2" && record.reviewer) {
    return [reviewerLine(record.reviewer), extra, ...(took ? [`It took over from ${entryLabel(took)}: ${took.reason.replace(/\.$/, "")}.`] : [])];
  }
  return [
    ...(record?.contract === "openqodex-model-review-1" ? [modelReviewerLine(record)] : []),
    extra,
    ...(took ? [`It took over from ${entryLabel(took)}: ${took.reason.replace(/\.$/, "")}.`] : []),
  ];
}

// "1. Critical security: Search query built from request input"
const findingLabel = (f: ReportFinding, n: number) => `${n}. ${findingTitle(f)}`;

// Coverage labels come from the record even when no diff or tool read was
// saved for a file, as with a structural summary. Keep every file and range.
function span(start: number, end: number): string {
  return `${start}${end > start ? `-${end}` : ""}`;
}

export function fileCoverageLines(coverage: CompletionRecord["coverage"]): string[] {
  if (coverage.given === undefined) return [];
  const files = new Map<string, { start: number; end: number; oldStart: number; label: string; named?: boolean }[]>();
  const ids = deletionLabels(coverage);
  const oldPath = (path: string) => coverage.files?.find((f) => f.path === path)?.oldPath ?? path;
  for (const g of coverage.given) {
    const deletion = g.deletion ? ` (deletion ${g.deletion}${g.old && !g.lineBytes ? `, old lines ${g.old[0]}-${g.old[1]}` : ""})` : "";
    const part = g.part ? ` (part ${g.part.n} of ${g.part.of})` : "";
    const named = Boolean(g.lineBytes && g.fragment);
    const bytes = named ? hunkFragmentLabel({ ...g, fragment: g.fragment! }, oldPath(g.path)) : span(g.start, g.end);
    const label = `${bytes}${deletion}${part} ${g.by === "digest" ? "structural summary" : g.by}`;
    const ranges = files.get(g.path) ?? [];
    ranges.push({ start: g.start, end: g.end, oldStart: g.old?.[0] ?? 0, label, named });
    files.set(g.path, ranges);
  }
  for (const h of coverage.unread) {
    const deletion = deletionLabel(h, ids);
    const part = h.part ? ` (part ${h.part.n} of ${h.part.of})` : "";
    const ranges = files.get(h.path) ?? [];
    ranges.push({ start: h.start, end: h.end, oldStart: typeof h.deletion === "object" ? h.deletion.oldStart : 0, label: `${h.fragment ? hunkFragmentLabel({ ...h, fragment: h.fragment }, oldPath(h.path)) : span(h.start, h.end)}${deletion}${part} not examined`, named: Boolean(h.fragment) });
    files.set(h.path, ranges);
  }
  for (const file of coverage.files ?? []) {
    if (files.has(file.path)) continue;
    const label = file.binary ? "binary, not reviewed by line" : file.status === "renamed" ? "renamed, no changed lines" : file.status === "modified" ? "mode change only" : `${file.status}, no changed lines`;
    files.set(file.path, [{ start: 0, end: 0, oldStart: 0, label }]);
  }
  return [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, ranges]) => {
    const sorted = ranges.sort((a, b) => a.start - b.start || a.end - b.end || a.oldStart - b.oldStart);
    return `${sorted[0]!.named ? "" : `${path}: `}${sorted.map((r) => r.label).join(", ")}`;
  });
}

const isFiniteNumber = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

const sumKnown = (values: (number | null | undefined)[]): number | null =>
  values.length > 0 && values.every((v) => isFiniteNumber(v)) ? (values as number[]).reduce((n, v) => n + v, 0) : null;

function formatUsageParts(args: {
  durationMs: number | null;
  count: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
}): string[] {
  const parts: string[] = [];
  if (args.durationMs !== null && isFiniteNumber(args.durationMs) && args.durationMs >= 0) parts.push(seatDuration(args.durationMs));
  if (args.count !== null) parts.push(args.count);
  const tokens = formatTokenUsage(args.inputTokens, args.outputTokens);
  if (tokens !== null) parts.push(tokens);
  return parts;
}

// One compact usage line for the terminal receipt: wall time, sessions (or
// turns/calls), tokens when reported, and who reviewed.
// Unknown values are omitted, never printed as null or dollar cost.
export function receiptUsage(report: Report): string | null {
  if (report.seats && report.seats.length > 0) {
    const active = report.seats.filter((s) => s.status !== "unavailable");
    if (active.length === 0) return null;
    const durations = active.map((s) => s.duration_ms).filter((d) => isFiniteNumber(d) && d >= 0);
    const durationMs = durations.length > 0 ? Math.max(...durations) : null;
    const calls = sumKnown(active.map((s) => s.usage?.calls));
    const parts = formatUsageParts({
      durationMs,
      count: calls !== null ? plural(calls, "call", "calls") : null,
      inputTokens: sumKnown(active.map((s) => s.usage?.input_tokens)),
      outputTokens: sumKnown(active.map((s) => s.usage?.output_tokens)),
    });
    if (parts.length === 0) return null;
    return `Usage: ${parts.join(", ")} (${active.map((s) => s.name).join(", ")})`;
  }
  const record = report.completion;
  if (!record) return null;
  if (record.contract === "openqodex-model-review-1") {
    const r = record.reviewer;
    const answered = record.attempts.filter((a) => a.usage !== null);
    const ran = record.attempts.filter((a) => a.outcome !== "refused" && isFiniteNumber(a.durationMs) && a.durationMs >= 0);
    const staged = Boolean(record.sessions && record.sessions.length > 0);
    const durationMs =
      isFiniteNumber(report.timings?.reviewer_ms) && report.timings.reviewer_ms >= 0
        ? report.timings.reviewer_ms
        : !staged && ran.length > 0
          ? ran.reduce((n, a) => n + a.durationMs, 0)
          : null;
    if (durationMs === null && answered.length === 0 && r.calls === 0 && !staged) return null;
    const count = staged
      ? plural(record.sessions!.length, "session", "sessions")
      : isFiniteNumber(r.calls) ? plural(r.calls, "call", "calls") : null;
    const parts = formatUsageParts({
      durationMs,
      count,
      inputTokens: sumKnown(answered.map((a) => a.usage?.inputTokens)),
      outputTokens: sumKnown(answered.map((a) => a.usage?.outputTokens)),
    });
    if (parts.length === 0) return null;
    const who = r.provider ? `${r.provider} ${r.model}` : r.model;
    return `Usage: ${parts.join(", ")} (${who})`;
  }
  const r = record.reviewer;
  if (!r) return null;
  const count = r.sessions && r.sessions.length > 0
    ? plural(r.sessions.length, "session", "sessions")
    : isFiniteNumber(r.usage?.turns) ? plural(r.usage.turns, ...turnsUnit(r.driver)) : null;
  const parts = formatUsageParts({
    durationMs: isFiniteNumber(r.duration_ms) && r.duration_ms >= 0 ? r.duration_ms : null,
    count,
    inputTokens: r.usage?.input_tokens ?? null,
    outputTokens: r.usage?.output_tokens ?? null,
  });
  if (parts.length === 0) return null;
  const who = [
    r.model ? `${r.driver} ${r.model}` : r.driver,
    ...(r.effort ? [`effort ${r.effort}`] : []),
  ].join(", ");
  return `Usage: ${parts.join(", ")} (${who})`;
}

const hasSummary = (report: Report): boolean => report.summary !== null && report.summary.trim() !== "";

// Text kept as lines (a suggested change): every control character but the
// tab dropped from each line.
function codeLines(text: string): string[] {
  // Matching control characters is the point here.
  // oxlint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
}

function numberRangeText(first: number, last: number): string {
  return first === last ? `number ${first}` : `numbers ${first} to ${last}`;
}

function colorSeverity(c: ReturnType<typeof pc.createColors>, sev: Severity, text: string): string {
  if (sev === "critical" || sev === "major") return c.red(text);
  if (sev === "minor") return c.yellow(text);
  return text;
}

// What the screen shows after a review: four blocks separated by blank lines.
// 1. Verdict and change (plus seats / keyed lines when present, and incomplete
//    coverage + next command when the review did not finish).
// 2. Deciding findings (three lines each: title, location, why it matters) by
//    the openFindings rule (no cap), followed by one-line counts for remaining
//    findings, observations, possible issues, outside results, and unchecked
//    scanner candidates.
// 3. Reviewed line and Usage line (plus refused requests and convention notes).
// 4. Report paths, findings command when a complete review has findings (or
//    re-run hint when blocked solely by unchecked candidates), and the hosted
//    PR review URL.
export type FindingDiffSummary = {
  newCount: number;
  recurringCount: number;
  absentCount: number;
};

function normalizedFindingTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

function findingRangesNear(a: ReportFinding, b: ReportFinding, margin = 5): boolean {
  const aStart = a.line_number;
  const aEnd = a.line_end ?? a.line_number;
  const bStart = b.line_number;
  const bEnd = b.line_end ?? b.line_number;
  return aStart <= bEnd + margin && bStart <= aEnd + margin;
}

function findingsMatch(prev: ReportFinding, curr: ReportFinding): boolean {
  if (prev.file_path !== curr.file_path) return false;
  if (
    prev.category === curr.category &&
    normalizedFindingTitle(prev.title) !== "" &&
    normalizedFindingTitle(prev.title) === normalizedFindingTitle(curr.title)
  ) {
    return true;
  }
  if (
    prev.source !== null &&
    prev.source !== undefined &&
    prev.source === curr.source &&
    findingRangesNear(prev, curr, 5)
  ) {
    return true;
  }
  return false;
}

// 1-to-1 greedy comparison of findings between the previous verified review
// and the current review. Each finding in `previous` matches at most one in `current`.
export function diffReportFindings(
  previous: readonly ReportFinding[],
  current: readonly ReportFinding[],
): FindingDiffSummary {
  const used = new Set<number>();
  let recurringCount = 0;
  for (const curr of current) {
    const idx = previous.findIndex((prev, i) => !used.has(i) && findingsMatch(prev, curr));
    if (idx !== -1) {
      used.add(idx);
      recurringCount++;
    }
  }
  return {
    newCount: current.length - recurringCount,
    recurringCount,
    absentCount: previous.length - recurringCount,
  };
}

export function renderReceipt(report: Report, opts: { html: string; md: string; color?: boolean; runner?: string; findingDiff?: FindingDiffSummary | null }): string {
  const c = pc.createColors(opts.color === true);
  const runner = opts.runner ?? "openqodex";
  const record = report.completion;
  const complete = report.verdict !== "incomplete" && (record === undefined || record.status === "complete");
  const { ordered, open, rest, threshold } = openFindings(report);
  const { files, additions, deletions } = report.stats;
  const cause = incompleteCause(record);
  const cov = displayCoverage(record);

  // Block 1: verdict and change.
  const verdict = complete ? verdictLine(report) : `Review incomplete: ${cause.cause}`;
  const coloredVerdict = !complete
    ? c.yellow(c.bold(verdict))
    : report.verdict === "blocked"
      ? c.red(c.bold(verdict))
      : c.green(c.bold(verdict));
  const block1: string[] = [coloredVerdict];
  if (report.reviewed_by && record === undefined) block1.push(display(report.reviewed_by));
  block1.push(display(`Change ${report.change_id.slice(0, 12)} against ${report.base.ref}, ${plural(files, "file", "files")}, +${additions} -${deletions}`));
  if (!report.seats) for (const line of keyedReceiptLines(report)) block1.push(display(line));
  if (report.seats) {
    block1.push(display(seatsHeading(report.seats)));
    for (const s of report.seats) block1.push(display(`- ${seatLine(s)}`));
  }

  // Block 1b (incomplete only): unread ranges and next command.
  const blockIncomplete: string[] = [];
  if (!complete) {
    if (record && cov.unexamined > 0 && cov.total > 0) {
      blockIncomplete.push(
        `Not examined: ${cov.unexamined} of ${cov.total} changed ${cov.total === 1 ? "range" : "ranges"}${cov.unexaminedFiles > 0 ? `, in ${plural(cov.unexaminedFiles, "file", "files")}` : ""}.`,
      );
    }
    blockIncomplete.push(
      cause.timeout
        ? `Run again with more time: ${c.bold(`${runner} review --timeout 3600`)}`
        : `Run again: ${c.bold(`${runner} review`)}`,
    );
    blockIncomplete.push("An incomplete review does not block a push.");
  }

  // Block 2: findings, folded groups, unchecked candidates.
  const blockFindings: string[] = [];
  const by = (f: ReportFinding) => (report.seats && f.found_by?.length ? ` [${f.found_by.join(", ")}]` : "");
  if (ordered.length > 0) {
    if (!complete) {
      blockFindings.push(`Findings so far: ${ordered.length}. More can be missing.`);
    } else if (report.verdict === "blocked" && threshold !== null && open.length > 0) {
      blockFindings.push("Fix these before you push:");
    } else if (open.length > 0) {
      blockFindings.push("Look at these first:");
    }

    if (open.length > 0) {
      const numWidth = Math.max(2, String(open.length).length);
      const tagWidth = Math.max(...open.map((f) => `${f.severity} ${f.category}`.length));
      const indent = " ".repeat(numWidth + 2 + tagWidth + 2);
      open.forEach((f, i) => {
        const nStr = String(i + 1).padStart(numWidth, " ");
        const rawTag = `${f.severity} ${f.category}`;
        const padTag = rawTag.padEnd(tagWidth, " ");
        const coloredTag = colorSeverity(c, f.severity, padTag);
        blockFindings.push(`${nStr}  ${coloredTag}  ${display(f.title)}${display(by(f))}`);
        blockFindings.push(`${indent}${c.dim(display(location(f)))}`);
        const why = f.consequence && f.consequence.trim() !== "" ? f.consequence : firstLine(f.problem ?? f.description);
        if (why.trim() !== "") blockFindings.push(`${indent}${display(why)}`);
      });
    }

    if (rest.length > 0) {
      const firstRest = open.length + 1;
      const lastRest = ordered.length;
      const prefix = threshold !== null ? "Below the block level" : "Other findings";
      blockFindings.push(`${prefix}, ${numberRangeText(firstRest, lastRest)}: ${severityBreakdown(rest.map((f) => f.severity))}.`);
      // Never hide major or critical findings behind a higher block threshold.
      const restImportant = rest
        .map((f, idx) => ({ f, n: firstRest + idx }))
        .filter(({ f }) => f.severity === "critical" || f.severity === "major");
      if (restImportant.length > 0) {
        const numWidth = Math.max(2, String(ordered.length).length);
        const tagWidth = Math.max(...restImportant.map(({ f }) => `${f.severity} ${f.category}`.length));
        const indent = " ".repeat(numWidth + 2 + tagWidth + 2);
        for (const { f, n } of restImportant) {
          const nStr = String(n).padStart(numWidth, " ");
          const rawTag = `${f.severity} ${f.category}`;
          const padTag = rawTag.padEnd(tagWidth, " ");
          const coloredTag = colorSeverity(c, f.severity, padTag);
          blockFindings.push(`${nStr}  ${coloredTag}  ${display(f.title)}${display(by(f))}`);
          blockFindings.push(`${indent}${c.dim(display(location(f)))}`);
        }
      }
    }
  }

  const observations = orderObservations(report);
  const omitted = observationsOmittedLine(report);
  if (observations.length > 0) {
    const start = ordered.length + 1;
    const end = ordered.length + observations.length;
    blockFindings.push(`Not counted, ${numberRangeText(start, end)}: ${plural(observations.length, "observation", "observations")}.${omitted ? ` ${omitted}` : ""}`);
  } else if (omitted) {
    blockFindings.push(`Not counted: ${omitted}`);
  }

  const possible = orderPossible(report);
  if (possible.length > 0) {
    const start = ordered.length + observations.length + 1;
    const end = start + possible.length - 1;
    blockFindings.push(`Not counted, ${numberRangeText(start, end)}: ${plural(possible.length, "possible issue", "possible issues")}.`);
  }

  const outsideChange = report.outside_change ?? [];
  if (outsideChange.length > 0) {
    blockFindings.push(`Not counted: ${plural(outsideChange.length, "scanner result", "scanner results")} outside the change.`);
  }

  const notReviewed = report.not_reviewed ?? [];
  if (notReviewed.length > 0) {
    if (!complete || report.verdict === "blocked") {
      blockFindings.push(
        !complete
          ? `${UNCHECKED} (${notReviewed.length}):`
          : `Unchecked scanner candidates (${notReviewed.length}, count toward the verdict):`,
      );
      for (const cand of notReviewed.slice(0, MAX_RECEIPT_UNCHECKED)) {
        blockFindings.push(display(`${cand.id} at ${candidateLocation(cand)}: ${cand.source} ${cand.ruleId} (${cand.reviewSeverity}): ${firstLine(cand.message)}`));
      }
      if (notReviewed.length > MAX_RECEIPT_UNCHECKED) {
        blockFindings.push(`  and ${notReviewed.length - MAX_RECEIPT_UNCHECKED} more; the report names each one`);
      }
    } else {
      blockFindings.push(`${plural(notReviewed.length, "scanner candidate was", "scanner candidates were")} not checked by the reviewer and ${notReviewed.length === 1 ? "counts" : "count"} toward the verdict; the report lists them.`);
    }
  }

  if (opts.findingDiff && opts.findingDiff.newCount + opts.findingDiff.recurringCount + opts.findingDiff.absentCount > 0) {
    blockFindings.push(
      `Compared to previous review: ${opts.findingDiff.newCount} new, ${opts.findingDiff.recurringCount} recurring, ${opts.findingDiff.absentCount} not seen again.`,
    );
  }

  // Block 3: what was examined, usage, refused requests, convention notes.
  const blockRun: string[] = [];
  const scanSummary = scannerShortSummary(report.scanners ?? []);
  const wholeRepo = report.base.ref === "all";
  if (complete || cov.unexamined === 0) {
    if (wholeRepo && record) {
      blockRun.push(`Examined: ${wholeRepoCoverageSummary(record)}.${scanSummary ? ` ${scanSummary}` : ""}`);
    } else if (record && cov.total > 0) {
      const rangeText = cov.unexamined === 0
        ? `all ${cov.total} changed ${cov.total === 1 ? "range" : "ranges"}.`
        : `${cov.examined} of ${cov.total} changed ranges.`;
      blockRun.push(`Examined: ${rangeText}${scanSummary ? ` ${scanSummary}` : ""}`);
    } else if (scanSummary) {
      blockRun.push(`Examined: ${scanSummary}`);
    }
  }
  const usageLine = receiptUsage(report);
  if (usageLine !== null) blockRun.push(c.dim(display(usageLine)));
  if (record?.refused?.length) blockRun.push(display(`These requests were refused and were not served: ${record.refused.join(", ")}`));
  for (const note of report.notes ?? []) {
    if (/^(?:Convention(?:s supplied| omitted| transformed)|Reviewer list):/.test(note)) blockRun.push(display(note));
  }

  // Block 4: report paths and next commands.
  const blockNext: string[] = [`Report: ${opts.html}`, `Markdown: ${opts.md}`];
  if (complete && ordered.length > 0) {
    const shown = open.length > 0 ? open : ordered;
    const target = shown.length <= 10 ? shown.map((_, i) => i + 1).join(",") : "all";
    blockNext.push(`Print findings in full: ${c.bold(`${runner} findings ${target}`)}`);
  }
  if (complete && report.verdict === "blocked" && open.length === 0 && notReviewed.length > 0) {
    blockNext.push(`Review the unchecked scanner candidates, then run again: ${c.bold(`${runner} review`)}`);
  }
  blockNext.push(`Review on every pull request: ${CLOSING_URL}`);

  const blocks = [block1, blockIncomplete, blockFindings, blockRun, blockNext].filter((b) => b.length > 0);
  return `${blocks.map((b) => b.join("\n")).join("\n\n")}\n`;
}

// The named findings in full, for the agent to fix: each one's number,
// severity, category and title, then where, the problem, why it matters,
// the fix, any suggested change and the source. `numbers` are the receipt's
// and must exist; they are printed in the order given.
export function renderFindingDetails(report: Report, numbers: number[]): string {
  const ordered = [...orderFindings(report.findings), ...orderObservations(report), ...orderPossible(report)];
  const out: string[] = [];
  let observations = false;
  let possible = false;
  for (const n of numbers) {
    const f = ordered[n - 1];
    if (f === undefined) continue;
    const possibleItem = n > report.findings.length + (report.observations?.length ?? 0);
    const observation = n > report.findings.length && !possibleItem;
    if (possibleItem && !possible) {
      out.push(`Possible issues (${report.possible?.length ?? 0}), not counted`);
      possible = true;
    }
    if (observation && !observations) {
      out.push("Observations (do not count toward the verdict):");
      observations = true;
    }
    out.push(display(findingLabel(f, n)));
    const fields: [string, string][] =
      f.problem !== undefined || observation || possibleItem
        ? [
            ["Where", location(f)],
            ["Problem", f.problem ?? f.description],
            ...(f.consequence ? [["Why it matters", f.consequence] as [string, string]] : []),
            ...(f.fix ? [["Fix", f.fix] as [string, string]] : []),
            ["Source", f.source ?? "the reviewer"],
            ...(f.rule ? [["Rule", ruleLabel(f.rule)] as [string, string]] : []),
            ...f.notes.map((text): [string, string] => ["Note", text]),
            ...(f.found_by ? [["Found by", f.found_by.join(", ")] as [string, string]] : []),
            ...(f.evidence?.length ? [["Evidence in other files", f.evidence.map((e) => `${e.file_path}:${e.line_number}`).join(", ")] as [string, string]] : []),
          ]
        : [
            ["Where", location(f)],
            ["Description", f.description],
            ["Source", f.source ?? "the reviewer"],
          ];
    for (const [label, value] of fields) out.push(`   ${label}: ${display(value)}`);
    if (f.suggested_change !== null && f.suggested_change.trim() !== "") {
      out.push("   Suggested change:");
      for (const l of codeLines(f.suggested_change)) out.push(`      ${l}`);
    }
    out.push("");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

// Text for markdown that cannot make structure. The reviewer read a change
// that may be hostile, and paths come from the repository, so every string
// first becomes one line with no control character (`display`), then every
// character markdown or HTML gives meaning to is escaped (`escapeMarkdown`).
export function markdownText(text: string): string {
  return escapeMarkdown(display(text));
}

// Inline code span in markdown: safe for paths and tokens containing backticks.
function mdCode(text: string): string {
  const clean = display(text);
  const ticks = "`".repeat((clean.match(/`+/g) ?? []).reduce((n, r) => Math.max(n, r.length + 1), 1));
  const padded = clean.startsWith("`") || clean.endsWith("`") ? ` ${clean} ` : clean;
  return `${ticks}${padded}${ticks}`;
}

// Inline code span safe inside a GFM table cell (pipes must be escaped even inside code spans).
function mdTableCode(text: string): string {
  return mdCode(display(text).replace(/\|/g, "\\|"));
}

function mdFindingBlock(f: ReportFinding, n: number): string[] {
  const out: string[] = [
    `### ${n}. ${f.severity[0]?.toUpperCase()}${f.severity.slice(1)} ${f.category}: ${markdownText(f.title)}`,
    "",
    `- **Where:** ${mdCode(location(f))}`,
    `- **Problem:** ${markdownText(f.problem ?? f.description)}`,
  ];
  if (f.consequence && f.consequence.trim() !== "") out.push(`- **Why it matters:** ${markdownText(f.consequence)}`);
  if (f.fix && f.fix.trim() !== "") out.push(`- **Fix:** ${markdownText(f.fix)}`);
  if (f.source) out.push(`- **Source:** ${markdownText(f.source)}`);
  if (f.rule) out.push(`- **Rule:** ${markdownText(ruleLabel(f.rule))}`);
  for (const note of f.notes ?? []) out.push(`- **Note:** ${markdownText(note)}`);
  if (f.found_by?.length) out.push(`- **Found by:** ${markdownText(f.found_by.join(", "))}`);
  if (f.evidence?.length) out.push(`- **Evidence in other files:** ${f.evidence.map((e) => mdCode(`${e.file_path}:${e.line_number}`)).join(", ")}`);
  if (f.suggested_change !== null && f.suggested_change.trim() !== "") {
    const code = codeLines(f.suggested_change);
    const fence = "`".repeat((f.suggested_change.match(/`+/g) ?? []).reduce((m, run) => Math.max(m, run.length + 1), 3));
    out.push("- **Suggested change:**", "", [fence, ...code, fence].join("\n"));
  }
  out.push("");
  return out;
}

function renderMarkdownReview(report: Report, specs?: readonly ReviewerSpec[]): string {
  const c = report.completion;
  const complete = report.verdict !== "incomplete" && c?.status === "complete";
  const { ordered, open, rest, threshold } = openFindings(report);
  const cause = incompleteCause(c);
  const { files, additions, deletions } = report.stats;
  const usageLine = receiptUsage(report);
  const out: string[] = [];

  const title = complete ? verdictLine(report) : `Review incomplete: ${cause.cause}`;
  out.push(`# ${title}`, "");
  out.push(`Change ${mdCode(report.change_id.slice(0, 12))} against ${mdCode(report.base.ref)}, ${plural(files, "file", "files")}, +${additions} -${deletions}`, "");

  if (hasSummary(report)) {
    out.push(`Summary: ${markdownText(report.summary!)}`, "");
  }

  // Overview table.
  const wholeRepo = report.base.ref === "all";
  const cov = displayCoverage(c);
  const examinedCell = c
    ? wholeRepo
      ? wholeRepoCoverageSummary(c)
      : cov.total > 0
        ? cov.unexamined === 0
          ? `all ${cov.total} changed ${cov.total === 1 ? "range" : "ranges"}`
          : `${cov.examined} of ${cov.total} changed ranges`
        : "0 changed ranges"
    : "not recorded";
  const notReviewed = report.not_reviewed ?? [];
  const lowConfidence = report.low_confidence ?? [];
  const outsideChange = report.outside_change ?? [];
  const dropped = report.dropped ?? [];
  const scanners = report.scanners ?? [];
  const overview: [string, string][] = [
    ["Blocks at", threshold ? `${threshold} and above` : "none set, warnings only"],
    ["Examined", examinedCell],
    ["Scanners", markdownText(coverageLine(scanners))],
  ];
  if (usageLine) overview.push(["Usage", markdownText(usageLine.replace(/^Usage:\s*/, ""))]);
  out.push("| | |", "|---|---|", ...overview.map(([k, v]) => `| ${k} | ${v} |`), "");

  if (report.seats) {
    out.push("## Reviewers", "", seatsHeading(report.seats), "");
    for (const s of report.seats) out.push(`- ${markdownText(seatDetailLine(s))}`);
    out.push("");
  }

  if (!complete) {
    const missing = c?.missing ?? ["no completion record"];
    const summarySentence =
      c && cov.unexamined > 0 && cov.total > 0
        ? `${cov.unexamined} of ${cov.total} changed ranges were not examined. An incomplete review does not block a push.`
        : "The review did not finish. An incomplete review does not block a push.";
    out.push("## Missing", "", summarySentence, "");
    out.push(`<details><summary>Missing details (${missing.length})</summary>`, "");
    for (const m of missing) out.push(`- ${markdownText(m)}`);
    out.push("", "</details>", "");
  }

  // Findings.
  if (ordered.length === 0) {
    out.push(complete ? "## Findings (0)" : "## Findings so far (0)", "");
    out.push(
      complete
        ? notReviewed.length > 0
          ? "No confirmed findings on the changed lines. See the unchecked scanner candidates below."
          : "No findings on the changed lines."
        : "None yet. The change was not fully reviewed.",
      "",
    );
  } else {
    if (open.length > 0) {
      const heading = !complete
        ? `Findings so far (${open.length} open of ${ordered.length})`
        : report.verdict === "blocked" && threshold !== null
          ? `Fix before you push (${open.length})`
          : rest.length > 0
            ? `Highest severity findings (${open.length})`
            : `Findings (${open.length})`;
      out.push(`## ${heading}`, "");
      if (!complete) out.push("The change was not fully reviewed, so more findings can be missing.", "");
      open.forEach((f, i) => out.push(...mdFindingBlock(f, i + 1)));
    }
    if (rest.length > 0) {
      const firstRest = open.length + 1;
      const lastRest = ordered.length;
      const restHeading = threshold !== null ? `Below the block level (${rest.length})` : `Other findings (${rest.length})`;
      out.push(`## ${restHeading}`, "");
      out.push("| # | Severity | Finding | Where |", "|---|---|---|---|");
      rest.forEach((f, i) => {
        out.push(`| ${firstRest + i} | ${f.severity} | ${markdownText(f.title)} | ${mdTableCode(location(f))} |`);
      });
      out.push("", `<details><summary>Findings ${firstRest} to ${lastRest} in full</summary>`, "");
      rest.forEach((f, i) => out.push(...mdFindingBlock(f, firstRest + i)));
      out.push("</details>", "");
    }
  }

  // Unchecked scanner candidates (kept visible whenever present).
  if (notReviewed.length > 0) {
    out.push(`## ${complete ? "Unchecked scanner candidates" : UNCHECKED} (${notReviewed.length})`, "");
    out.push(
      complete
        ? "The scanners found these. No reviewer checked them, so they count toward the verdict."
        : "The scanners found these. No reviewer checked them, so each may be a real problem or a false alarm.",
      "",
    );
    for (const cand of notReviewed) {
      out.push(
        `### ${markdownText(cand.id)} at ${markdownText(candidateLocation(cand))}: ${markdownText(cand.ruleId)}`,
        "",
        `- **Scanner:** ${markdownText(cand.source)}`,
        `- **Severity:** ${cand.reviewSeverity}`,
        `- **Message:** ${markdownText(cand.message)}`,
        "",
      );
    }
  }

  // Not counted section.
  const observations = orderObservations(report);
  const omitted = observationsOmittedLine(report);
  const possible = orderPossible(report);
  const disagreements = disagreementsOf(report);
  const hasNotCounted =
    observations.length > 0 ||
    omitted !== null ||
    possible.length > 0 ||
    lowConfidence.length > 0 ||
    outsideChange.length > 0 ||
    dropped.length > 0 ||
    (report.second_dropped?.length ?? 0) > 0 ||
    disagreements.length > 0;

  if (hasNotCounted) {
    out.push("## Not counted", "", "Nothing in this section changes the verdict or blocks a push.", "");
    if (observations.length > 0 || omitted !== null) {
      out.push(`<details><summary>Observations (${observations.length})</summary>`, "");
      observations.forEach((f, i) => out.push(...mdFindingBlock(f, ordered.length + i + 1)));
      if (omitted) out.push(omitted, "");
      out.push("</details>", "");
    }
    if (possible.length > 0) {
      const offset = ordered.length + observations.length;
      out.push(`<details><summary>Possible issues (${possible.length})</summary>`, "");
      possible.forEach((f, i) => out.push(...mdFindingBlock(f, offset + i + 1)));
      out.push("</details>", "");
    }
    if (lowConfidence.length > 0) {
      out.push(`<details><summary>Below the confidence floor (${lowConfidence.length})</summary>`, "");
      out.push("| File | Item | Confidence | Floor | Note |", "|---|---|---|---|---|");
      for (const l of lowConfidence) {
        const note = lowConfidenceReason(l).replace(/^ \(|\)$/g, "");
        out.push(`| ${mdTableCode(l.file_path)} | ${markdownText(l.title)} | ${l.confidence} | ${l.floor} | ${note ? markdownText(note) : ""} |`);
      }
      out.push("", "</details>", "");
    }
    if (outsideChange.length > 0) {
      const groups = outsideGroups(outsideChange);
      const outFiles = new Set(outsideChange.map((f) => f.file_path)).size;
      const allPackages = groups.every((g) => g.isPackage);
      out.push(`<details><summary>Outside the change: ${plural(outsideChange.length, "scanner result", "scanner results")} in ${plural(outFiles, "file", "files")}</summary>`, "");
      out.push("These results are on lines this change did not touch. They were in the tree before this change. Each one is in `report.json` under `outside_change`.", "");
      out.push(`| ${allPackages ? "Package" : "Rule or package"} | Highest severity | ${allPackages ? "Advisories" : "Titles"} | Results | Files |`, "|---|---|---|---|---|");
      for (const g of groups) {
        out.push(`| ${mdTableCode(g.key)} | ${g.worst} | ${g.titles} | ${g.count} | ${g.files} |`);
      }
      out.push("", "</details>", "");
    }
    if (dropped.length > 0) {
      out.push(`<details><summary>Dropped scanner candidates (${dropped.length})</summary>`, "");
      for (const d of dropped) {
        const cited = d.cited ? ` (see ${mdCode(`${d.cited.file_path}:${d.cited.line_number}`)})` : "";
        out.push(`- ${mdCode(d.candidate.id)} at ${mdCode(candidateLocation(d.candidate))}: ${markdownText(d.reason)}${cited} (${markdownText(d.candidate.token)})`);
      }
      out.push("", "</details>", "");
    }
    if (report.second_dropped && report.second_dropped.length > 0) {
      out.push(`<details><summary>Dropped by the second reviewer (${report.second_dropped.length})</summary>`, "");
      for (const d of report.second_dropped) {
        out.push(`- ${mdCode(d.candidate.id)} at ${mdCode(candidateLocation(d.candidate))}: ${markdownText(d.reason)} (${markdownText(d.candidate.token)})`);
      }
      out.push("", "</details>", "");
    }
    if (disagreements.length > 0) {
      out.push(`<details><summary>Disagreements (${disagreements.length})</summary>`, "");
      for (const d of disagreements) out.push(`- ${markdownText(disagreementLine(d))}`);
      out.push("", "</details>", "");
    }
  }

  // What was reviewed.
  out.push("## What was reviewed", "");
  if (c) {
    if (wholeRepo) {
      out.push(`- **Scope:** ${wholeRepoCoverageSummary(c)}.`);
    } else {
      out.push(`- **Changed ranges:** ${cov.examined} of ${cov.total} examined.`);
    }
    if (c.refused?.length) out.push(`- **These requests were refused and were not served:** ${markdownText(c.refused.join(", "))}`);
    if (c.trace_complete === false) {
      const by = `not recorded by ${c.reviewer ? reviewerLabel(c.reviewer.driver, specs) : "the reviewer"}`;
      out.push(`- **Files the reviewer opened:** ${wholeRepo ? "File reads were not recorded by this reviewer" : markdownText(by)}`);
      out.push(`- **Reads outside the snapshot:** ${markdownText(by)}`);
    } else {
      out.push(`- **Files the reviewer opened:** ${c.coverage.files_read.length > 0 ? markdownText(c.coverage.files_read.join(", ")) : "none"}`);
      const notRead = wholeRepo ? formatWholeRepoUnopened(c.coverage.files_not_read) : (c.coverage.files_not_read.length > 0 ? c.coverage.files_not_read.join(", ") : "none");
      out.push(`- **${notOpenedLabel(c.coverage, wholeRepo)}:** ${markdownText(notRead)}`);
    }
  }
  const mode = reviewModeText(report);
  if (mode !== null) out.push(`- **Review mode:** ${markdownText(mode)}`);
  out.push(`- **Scanners:** ${markdownText(coverageLine(scanners))}`);
  const risk = impactLine(report);
  if (risk) out.push(`- **Blast radius:** ${markdownText(risk.replace(/^Blast radius:\s*/, ""))}`);
  if (report.base.ref === "all" && report.not_reviewed_paths.length > 0) {
    out.push(`- **Not reviewed: ${plural(report.not_reviewed_paths.length, "file", "files")}, over 5 MB, links or unreadable:** ${markdownText(report.not_reviewed_paths.join(", "))}`);
  }
  for (const n of report.notes ?? []) out.push(`- **Note:** ${markdownText(n)}`);
  out.push("");

  const fileLines = c ? fileCoverageLines(c.coverage) : [];
  if (fileLines.length > 0) {
    out.push(`<details><summary>Changed ranges by file (${plural(fileLines.length, "file", "files")})</summary>`, "");
    for (const line of fileLines) out.push(`${markdownText(line)}`, "");
    out.push("</details>", "");
  }

  // Usage.
  out.push("## Usage", "");
  if (usageLine) out.push(markdownText(usageLine.replace(/^Usage:\s*/, "")), "");
  const extraSent = !report.seats ? extraSentAddresses(report.sent_to, report.keyless, c?.contract === "openqodex-model-review-1" ? c.reviewer.host : undefined) : null;
  const revLine = c?.contract === "openqodex-model-review-1" ? modelReviewerLine(c) : reviewerLine(c?.reviewer ?? null);
  out.push(markdownText(extraSent ? `${revLine.replace(/\.+$/, "")}. ${extraSent}` : revLine), "");
  out.push("---", "", CLOSING, "");

  return `${out.filter((line, i) => line !== "" || out[i - 1] !== "").join("\n").trim()}\n`;
}

function renderTerminalReview(report: Report, opts: { color?: boolean; specs?: readonly ReviewerSpec[] }): string {
  const c = pc.createColors(opts.color === true);
  const record = report.completion;
  const complete = report.verdict !== "incomplete" && record?.status === "complete";
  const { ordered } = openFindings(report);
  const cause = incompleteCause(record);
  const { files, additions, deletions } = report.stats;
  const out: string[] = [];

  const title = complete ? verdictLine(report) : `Review incomplete: ${cause.cause}`;
  out.push(!complete ? c.yellow(c.bold(title)) : report.verdict === "blocked" ? c.red(c.bold(title)) : c.green(c.bold(title)));
  out.push(display(`Change ${report.change_id.slice(0, 12)} against ${report.base.ref}, ${plural(files, "file", "files")}, +${additions} -${deletions}`));
  if (hasSummary(report)) out.push(display(`Summary: ${report.summary}`));
  if (report.seats) {
    out.push("", c.bold("Reviewers"), display(seatsHeading(report.seats)));
    for (const s of report.seats) out.push(display(seatDetailLine(s)));
  }
  if (!complete) {
    out.push("", c.bold("Missing"));
    for (const m of record?.missing ?? ["no completion record"]) out.push(display(m));
    out.push("", c.bold(`Findings so far (${ordered.length})`));
    if (ordered.length === 0) out.push("None yet.");
  } else {
    const risk = impactLine(report);
    if (risk) out.push(display(risk));
    out.push("", c.bold(`Findings (${ordered.length})`));
    if (ordered.length === 0) out.push(report.not_reviewed.length > 0 ? "No confirmed findings on the changed lines." : "No findings on the changed lines.");
  }

  const pushFinding = (f: ReportFinding, n: number) => {
    out.push(display(findingLabel(f, n)));
    out.push(`   ${c.dim("Where:")} ${display(location(f))}`);
    out.push(`   ${c.dim("Problem:")} ${display(f.problem ?? f.description)}`);
    if (f.consequence && f.consequence.trim() !== "") out.push(`   ${c.dim("Why it matters:")} ${display(f.consequence)}`);
    if (f.fix && f.fix.trim() !== "") out.push(`   ${c.dim("Fix:")} ${display(f.fix)}`);
    out.push(`   ${c.dim("Source:")} ${display(f.source ?? "the reviewer")}`);
    if (f.rule) out.push(`   ${c.dim("Rule:")} ${display(ruleLabel(f.rule))}`);
    for (const note of f.notes ?? []) out.push(`   ${c.dim("Note:")} ${display(note)}`);
    if (f.found_by?.length) out.push(`   ${c.dim("Found by:")} ${display(f.found_by.join(", "))}`);
    if (f.evidence?.length) out.push(`   ${c.dim("Evidence in other files:")} ${display(f.evidence.map((e) => `${e.file_path}:${e.line_number}`).join(", "))}`);
    if (f.suggested_change !== null && f.suggested_change.trim() !== "") {
      out.push(`   ${c.dim("Suggested change:")}`);
      for (const l of codeLines(f.suggested_change)) out.push(`      ${l}`);
    }
  };

  ordered.forEach((f, i) => pushFinding(f, i + 1));

  const observations = orderObservations(report);
  const omitted = observationsOmittedLine(report);
  if (observations.length > 0 || omitted) {
    out.push("", c.bold("Observations"), "These do not count toward the verdict.");
    observations.forEach((f, i) => pushFinding(f, ordered.length + i + 1));
    if (omitted) out.push(omitted);
  }

  const possible = orderPossible(report);
  if (possible.length > 0) {
    out.push("", c.bold(`Possible issues (${possible.length}), not counted`));
    possible.forEach((f, i) => pushFinding(f, ordered.length + observations.length + i + 1));
  }

  if (report.outside_change.length > 0) {
    const groups = outsideGroups(report.outside_change);
    out.push("", c.bold(`Outside the changed lines (${report.outside_change.length}), never counted`));
    for (const g of groups) out.push(display(`  ${g.key} (${g.worst}): ${plural(g.count, "result", "results")} in ${plural(g.files, "file", "files")}`));
  }

  if (report.not_reviewed.length > 0) {
    out.push("", c.bold(`${complete ? "Unchecked scanner candidates" : UNCHECKED} (${report.not_reviewed.length})`));
    for (const cand of report.not_reviewed) {
      out.push(display(`${cand.id} at ${candidateLocation(cand)}: ${cand.source} ${cand.ruleId} (${cand.reviewSeverity}): ${firstLine(cand.message)}`));
    }
  }

  if (report.dropped.length > 0) {
    out.push("", c.bold(`Dropped scanner candidates (${report.dropped.length})`));
    for (const d of report.dropped) out.push(display(`${d.candidate.id} at ${candidateLocation(d.candidate)}: ${d.reason} (${d.candidate.token})`));
  }

  const disagreements = disagreementsOf(report);
  if (disagreements.length > 0) {
    out.push("", c.bold(`Disagreements (${disagreements.length})`));
    for (const d of disagreements) out.push(display(disagreementLine(d)));
  }

  if (report.notes && report.notes.length > 0) {
    out.push("", c.bold("Notes"));
    for (const n of report.notes) out.push(display(n));
  }

  if (report.low_confidence.length > 0) {
    out.push("", c.bold("Below the confidence floor (not counted)"));
    for (const l of report.low_confidence) out.push(display(`${l.file_path}: ${l.title} (confidence ${l.confidence}, floor ${l.floor})${lowConfidenceReason(l)}`));
  }

  if (record) {
    const wholeRepo = report.base.ref === "all";
    out.push("", c.bold("Coverage"));
    if (record.refused?.length) out.push(display(`These requests were refused and were not served: ${record.refused.join(", ")}`));
    if (wholeRepo) {
      out.push(`   ${c.dim("Scope:")} ${display(wholeRepoCoverageSummary(record))}`);
    }
    if (record.trace_complete === false) {
      const by = `not recorded by ${record.reviewer ? reviewerLabel(record.reviewer.driver, opts.specs) : "the reviewer"}`;
      out.push(`   ${c.dim("Files the reviewer opened:")} ${display(wholeRepo ? "File reads were not recorded by this reviewer" : by)}`);
      out.push(`   ${c.dim("Reads outside the snapshot:")} ${display(by)}`);
    } else {
      out.push(`   ${c.dim("Files the reviewer opened:")} ${display(record.coverage.files_read.length > 0 ? record.coverage.files_read.join(", ") : "none")}`);
      const notRead = wholeRepo ? formatWholeRepoUnopened(record.coverage.files_not_read) : (record.coverage.files_not_read.length > 0 ? record.coverage.files_not_read.join(", ") : "none");
      out.push(`   ${c.dim(`${notOpenedLabel(record.coverage, wholeRepo)}:`)} ${display(notRead)}`);
    }
    if (!wholeRepo) {
      out.push(`   ${c.dim("Changed ranges given to the reviewer:")} ${record.coverage.covered} of ${record.coverage.hunks}`);
    }
    const fileLines = fileCoverageLines(record.coverage);
    if (fileLines.length > 0) out.push("", ...fileLines.map(display));
  }

  const mode = reviewModeText(report);
  if (mode !== null) out.push(`Review mode: ${display(mode)}`);
  out.push(`Scanners: ${display(coverageLine(report.scanners))}`);
  const extraSent = !report.seats ? extraSentAddresses(report.sent_to, report.keyless, record?.contract === "openqodex-model-review-1" ? record.reviewer.host : undefined) : null;
  const revLine = record?.contract === "openqodex-model-review-1" ? modelReviewerLine(record) : reviewerLine(record?.reviewer ?? null);
  out.push(display(extraSent ? `${revLine.replace(/\.+$/, "")}. ${extraSent}` : revLine));
  if (report.timings) out.push(c.dim(`Duration: ${formatDuration(report.timings.total_ms)}`));
  out.push(CLOSING);
  return `${out.join("\n").trim()}\n`;
}

const LEGACY_VISIBLE_OBSERVATIONS = 3;

// The legacy markdown report uses an unnumbered table for findings.
export function renderObservations(report: Report): string {
  const ordered = orderObservations(report);
  const omitted = observationsOmittedLine(report);
  if (ordered.length === 0 && omitted === null) return "";
  const out = ["## Observations", "", "The numbers continue the receipt's numbering.", "", "These do not count toward the verdict.", ""];
  const shown = ordered.slice(0, LEGACY_VISIBLE_OBSERVATIONS);
  const folded = ordered.slice(LEGACY_VISIBLE_OBSERVATIONS);
  shown.forEach((f, i) => out.push(...mdFindingBlock(f, report.findings.length + i + 1)));
  if (folded.length > 0) {
    out.push(`<details><summary>${folded.length} more ${folded.length === 1 ? "observation" : "observations"}</summary>`, "");
    folded.forEach((f, i) => out.push(...mdFindingBlock(f, report.findings.length + LEGACY_VISIBLE_OBSERVATIONS + i + 1)));
    out.push("</details>", "");
  }
  if (omitted) out.push(omitted, "");
  return `${out.filter((line, i) => line !== "" || out[i - 1] !== "").join("\n").trim()}\n`;
}

// `specs`: the reviewer table the labels come from; tests pass their own.
export function renderReview(report: Report, opts: { format: "terminal" | "markdown"; color?: boolean; specs?: readonly ReviewerSpec[] }): string {
  return opts.format === "markdown" ? renderMarkdownReview(report, opts.specs) : renderTerminalReview(report, opts);
}
