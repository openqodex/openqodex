// The standard report of a review run by `review` itself: one list of lines
// built from the report's fields, then dressed for the terminal (colour and
// indent) or for markdown (headings, bullets and bold labels). The words and
// their order are the same in both; only the markup differs.
import pc from "picocolors";
import { deletionLabel, unreadRangeCount, deletionLabels, shortenedMissing } from "../completion.js";
import { hunkFragmentLabel } from "../delivery.js";
import type { CompletionRecord, ModelCompletionRecord, Report, ReportFinding, ReviewerRecord } from "../types.js";
import { passedLines } from "../types.js";
import { entryLabel, reviewerLabel } from "../reviewers.js";
import type { ReviewerSpec } from "../reviewers.js";
import { candidateLocation, correctionRounds, coverageLine, disagreementLine, disagreementsOf, display, escapeMarkdown, findingTitle, firstLine, location, lowConfidenceReason, notOpenedLabel, observationsOmittedLine, orderFindings, orderObservations, orderPossible, reviewModeText, ruleLabel, seatDetailLine, seatDuration, seatLine, seatsHeading, sentToPhrase, severityBreakdown, verdictLine } from "./common.js";
import { impactLine } from "./terminal.js";

type Line =
  | { kind: "verdict"; text: string; bad: boolean }
  | { kind: "text"; text: string }
  | { kind: "closing"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "item"; text: string }
  | { kind: "label"; text: string }
  | { kind: "code"; text: string }
  | { kind: "field"; label: string; text: string }
  | { kind: "details-open"; summary: string }
  | { kind: "details-close" };

export const CLOSING = "Made by Qodex: review on every pull request at https://agents.qodex.ai/login/pr-review?utm_source=openqodex&utm_medium=local-report";
const INCOMPLETE = "Review incomplete: this is not a review of the change";
// The scanner candidates of an incomplete review that no reviewer checked.
const UNCHECKED = "Unchecked scanner candidates, not a review";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;


export function reviewerLine(r: ReviewerRecord | null): string {
  if (r === null) return "Reviewer: none started";
  const parts = [`${r.driver} ${r.version}`];
  if (r.model !== undefined) parts.push(`model ${r.model}`);
  if (r.effort !== undefined) parts.push(`effort ${r.effort}`);
  parts.push(`${Math.round(r.duration_ms / 1000)} s`, plural(r.usage.turns, "turn", "turns"));
  const corrections = correctionRounds(r);
  if (corrections > 0) parts.push(plural(corrections, "correction round", "correction rounds"));
  if (r.usage.input_tokens !== null) parts.push(`${r.usage.input_tokens.toLocaleString("en-US")} tokens in`);
  if (r.usage.output_tokens !== null) parts.push(`${r.usage.output_tokens.toLocaleString("en-US")} out`);
  if (r.usage.cost_usd !== null) parts.push(`$${r.usage.cost_usd.toFixed(2)}`);
  const passed = passedLines(r.passed);
  return `Reviewer: ${parts.join(", ")}${passed.length > 0 ? `; tried first: ${passed.join("; ")}` : ""}`;
}

// The reviewer line of a model review, from the brain's own record of every
// attempt: the requested model (and the models that answered, when another
// one did), the calls made, and the tokens and cost the responses reported.
// A value no response reported is "not reported", never a zero.
export function modelReviewerLine(record: ModelCompletionRecord): string {
  const r = record.reviewer;
  const answered = record.attempts.filter((a) => a.usage !== null);
  // A sum is known only when every response that came back reported its part.
  const sum = (values: (number | null | undefined)[]): number | null => (values.length > 0 && values.every((v) => typeof v === "number") ? (values as number[]).reduce((n, v) => n + v, 0) : null);
  const input = sum(answered.map((a) => a.usage?.inputTokens));
  const output = sum(answered.map((a) => a.usage?.outputTokens));
  const cost = sum(answered.map((a) => a.usage?.costUsd));
  const served = r.servedModels.length > 0 && (r.servedModels.length !== 1 || r.servedModels[0] !== r.model) ? ` (served by ${r.servedModels.join(", ")})` : "";
  const shown = (n: number | null) => (n === null ? "not reported" : n.toLocaleString("en-US"));
  const usage = `${plural(r.calls, "call", "calls")}, tokens in ${shown(input)}, out ${shown(output)}, cost ${cost === null ? "not reported" : `$${cost.toFixed(2)}`}`;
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

function findingLines(f: ReportFinding, n: number): Line[] {
  return [
    { kind: "item", text: findingLabel(f, n) },
    { kind: "field", label: "Where", text: location(f) },
    { kind: "field", label: "Problem", text: f.problem ?? f.description },
    { kind: "field", label: "Why it matters", text: f.consequence ?? "" },
    { kind: "field", label: "Fix", text: f.fix ?? "" },
    { kind: "field", label: "Source", text: f.source ?? "the reviewer" },
    ...(f.rule ? [{ kind: "field" as const, label: "Rule", text: ruleLabel(f.rule) }] : []),
    ...f.notes.map((text): Line => ({ kind: "field", label: "Note", text })),
    ...(f.found_by ? [{ kind: "field" as const, label: "Found by", text: f.found_by.join(", ") }] : []),
    ...(f.evidence?.length ? [{ kind: "field" as const, label: "Evidence in other files", text: f.evidence.map((e) => `${e.file_path}:${e.line_number}`).join(", ") }] : []),
  ];
}

const VISIBLE_OBSERVATIONS = 3;

function observationLines(report: Report): Line[] {
  const ordered = orderObservations(report);
  const omitted = observationsOmittedLine(report);
  if (ordered.length === 0 && omitted === null) return [];
  const out: Line[] = [{ kind: "heading", text: "Observations" }, { kind: "text", text: "These do not count toward the verdict." }];
  const shown = ordered.slice(0, VISIBLE_OBSERVATIONS);
  const folded = ordered.slice(VISIBLE_OBSERVATIONS);
  shown.forEach((f, i) => {
    out.push(...findingLines(f, report.findings.length + i + 1));
    if (f.suggested_change) {
      out.push({ kind: "label", text: "Suggested change" }, { kind: "code", text: f.suggested_change });
    }
  });
  if (folded.length > 0) {
    out.push({ kind: "details-open", summary: `${folded.length} more ${folded.length === 1 ? "observation" : "observations"}` });
    folded.forEach((f, i) => {
      out.push(...findingLines(f, report.findings.length + VISIBLE_OBSERVATIONS + i + 1));
      if (f.suggested_change) {
        out.push({ kind: "label", text: "Suggested change" }, { kind: "code", text: f.suggested_change });
      }
    });
    out.push({ kind: "details-close" });
  }
  if (omitted) out.push({ kind: "text", text: omitted });
  return out;
}

function possibleHeading(report: Report): string {
  // wording: session
  return `Possible issues (${report.possible?.length ?? 0}), not counted`;
}

function possibleLines(report: Report): Line[] {
  const ordered = orderPossible(report);
  if (ordered.length === 0) return [];
  const out: Line[] = [
    { kind: "heading", text: possibleHeading(report) },
    { kind: "details-open", summary: `${ordered.length} possible ${ordered.length === 1 ? "issue" : "issues"}` },
  ];
  const offset = report.findings.length + orderObservations(report).length;
  ordered.forEach((f, i) => {
    out.push(...findingLines(f, offset + i + 1));
    if (f.suggested_change) out.push({ kind: "label", text: "Suggested change" }, { kind: "code", text: f.suggested_change });
  });
  out.push({ kind: "details-close" });
  return out;
}

// A dropped candidate, as one item and its source.
function droppedLines(d: Report["dropped"][number]): Line[] {
  const cited = d.cited ? ` (see ${d.cited.file_path}:${d.cited.line_number})` : "";
  return [
    { kind: "item", text: `${d.candidate.id} at ${candidateLocation(d.candidate)}: ${d.reason}${cited}` },
    { kind: "field", label: "Source", text: d.candidate.token },
    ...(d.candidate.fixedIn?.length ? [{ kind: "field" as const, label: "Note", text: `Scanner: fixed in ${d.candidate.fixedIn.join(", ")}` }] : []),
  ];
}

// A scanner candidate no reviewer checked: where, the rule, the scanner,
// its severity and its message.
function uncheckedLines(c: Report["not_reviewed"][number]): Line[] {
  return [
    { kind: "item", text: `${c.id} at ${candidateLocation(c)}: ${c.ruleId}` },
    { kind: "field", label: "Scanner", text: c.source },
    { kind: "field", label: "Severity", text: c.reviewSeverity },
    { kind: "field", label: "Message", text: c.message },
  ];
}

function lines(report: Report, specs?: readonly ReviewerSpec[]): Line[] {
  const c = report.completion;
  const out: Line[] = [];
  const { files, additions, deletions } = report.stats;
  const changeLine = { kind: "text" as const, text: `Change ${report.change_id.slice(0, 12)} against ${report.base.ref}, ${plural(files, "file", "files")}, +${additions} -${deletions}` };
  const complete = c?.status === "complete";
  const ordered = orderFindings(report.findings);
  // Side by side: each reviewer, with its time and cost, after the summary.
  const reviewers: Line[] = report.seats ? [{ kind: "heading", text: "Reviewers" }, { kind: "text", text: seatsHeading(report.seats) }, ...report.seats.map((s): Line => ({ kind: "item", text: seatDetailLine(s) }))] : [];
  const summary: Line[] = [...(hasSummary(report) ? [{ kind: "text" as const, text: `Summary: ${report.summary}` }] : []), ...reviewers];
  if (!complete) {
    // What is missing comes first; the findings that passed every check
    // follow under a heading that says the change was not fully reviewed.
    out.push({ kind: "verdict", text: INCOMPLETE, bad: true }, changeLine, ...summary, { kind: "heading", text: "Missing" });
    for (const m of c?.missing ?? ["no completion record"]) out.push({ kind: "item", text: m });
    out.push({ kind: "heading", text: `Findings so far (the change was not fully reviewed) (${ordered.length})` });
    if (ordered.length === 0) out.push({ kind: "text", text: "None yet." });
  } else {
    out.push({ kind: "verdict", text: verdictLine(report), bad: report.verdict === "blocked" }, changeLine, ...summary);
    const risk = impactLine(report);
    if (risk) out.push({ kind: "text", text: risk });
    const counts = [report.findings.length > 0 ? `${plural(report.findings.length, "finding", "findings")} (${severityBreakdown(report.findings.map((f) => f.severity))})` : "no findings"];
    counts.push(`${plural(report.dropped.length, "scanner candidate", "scanner candidates")} dropped`);
    if (report.below_threshold > 0) counts.push(`${report.below_threshold} below the severity threshold`);
    out.push({ kind: "text", text: `Counts: ${counts.join(", ")}` });
    out.push({ kind: "heading", text: `Findings (${ordered.length})` });
    if (ordered.length === 0) out.push({ kind: "text", text: "No findings on the changed lines." });
  }
  ordered.forEach((f, i) => out.push(...findingLines(f, i + 1)));
  out.push(...observationLines(report), ...possibleLines(report));
  if (report.outside_change.length > 0) {
    // Numbered after findings, observations and possible issues.
    const shown = ordered.length + orderObservations(report).length + orderPossible(report).length;
    out.push({ kind: "heading", text: `Outside the changed lines (${report.outside_change.length}), never counted` });
    report.outside_change.forEach((f, i) => out.push(...findingLines(f, shown + i + 1)));
  }
  // Only an incomplete review has them: what the scanners found, unchecked.
  if (!complete && report.not_reviewed.length > 0) {
    out.push({ kind: "heading", text: `${UNCHECKED} (${report.not_reviewed.length})` });
    out.push({ kind: "text", text: "The scanners found these. No reviewer checked them, so each may be a real problem or a false alarm." });
    for (const cand of report.not_reviewed) out.push(...uncheckedLines(cand));
  }

  if (report.dropped.length > 0) {
    out.push({ kind: "heading", text: `Dropped scanner candidates (${report.dropped.length})` });
    for (const d of report.dropped) out.push(...droppedLines(d));
  }
  if (report.second_dropped && report.second_dropped.length > 0) {
    out.push({ kind: "heading", text: `Dropped by the second reviewer (${report.second_dropped.length})` });
    for (const d of report.second_dropped) out.push(...droppedLines(d));
  }
  const disagreements = disagreementsOf(report);
  if (disagreements.length > 0) {
    out.push({ kind: "heading", text: `Disagreements (${disagreements.length})` });
    for (const d of disagreements) out.push({ kind: "item", text: disagreementLine(d) });
  }
  if (report.notes && report.notes.length > 0) {
    out.push({ kind: "heading", text: "Notes" });
    for (const n of report.notes) out.push({ kind: "text", text: n });
  }
  if (report.low_confidence.length > 0) {
    out.push({ kind: "heading", text: "Below the confidence floor (not counted)" });
    for (const l of report.low_confidence) out.push({ kind: "item", text: `${l.file_path}: ${l.title} (confidence ${l.confidence}, floor ${l.floor})${lowConfidenceReason(l)}` });
  }
  if (c) {
    out.push({ kind: "heading", text: "Coverage" });
    if (c.refused?.length) out.push({ kind: "text", text: `These requests were refused and were not served: ${c.refused.join(", ")}` });
    if (c.trace_complete === false) {
      // Reads were not measured: say so, never "Files not read".
      const by = `not recorded by ${c.reviewer ? reviewerLabel(c.reviewer.driver, specs) : "the reviewer"}`;
      out.push({ kind: "field", label: "Files the reviewer opened", text: by });
      out.push({ kind: "field", label: "Reads outside the snapshot", text: by });
    } else {
      out.push({ kind: "field", label: "Files the reviewer opened", text: c.coverage.files_read.length > 0 ? c.coverage.files_read.join(", ") : "none" });
      out.push({ kind: "field", label: notOpenedLabel(c.coverage), text: c.coverage.files_not_read.length > 0 ? c.coverage.files_not_read.join(", ") : "none" });
    }
    out.push({ kind: "field", label: "Changed ranges given to the reviewer", text: `${c.coverage.covered} of ${c.coverage.hunks}` });
    const fileLines = fileCoverageLines(c.coverage);
    if (fileLines.length > 0) out.push({ kind: "text", text: "" });
    for (const text of fileLines) out.push({ kind: "text", text });
  }
  if (report.base.ref === "all" && report.not_reviewed_paths.length > 0) out.push({ kind: "field", label: `Not reviewed: ${report.not_reviewed_paths.length} ${report.not_reviewed_paths.length === 1 ? "file" : "files"}, over 5 MB, links or unreadable`, text: report.not_reviewed_paths.join(", ") });
  const mode = reviewModeText(report);
  if (mode !== null) out.push({ kind: "text", text: `Review mode: ${mode}` });
  out.push({ kind: "text", text: `Scanners: ${coverageLine(report.scanners)}` });
  const extraSent = !report.seats ? extraSentAddresses(report.sent_to, report.keyless, c?.contract === "openqodex-model-review-1" ? c.reviewer.host : undefined) : null;
  const revLine = c?.contract === "openqodex-model-review-1" ? modelReviewerLine(c) : reviewerLine(c?.reviewer ?? null);
  out.push({ kind: "text", text: extraSent ? `${revLine.replace(/\.+$/, "")}. ${extraSent}` : revLine });
  out.push({ kind: "closing", text: CLOSING });
  return out;
}

// Coverage labels come from the record even when no diff or tool read was
// saved for a file, as with a structural summary. Keep every file and range.
// The same shape the Missing list uses: one number for a single line or an
// empty range, so the two never disagree.
function span(start: number, end: number): string {
  return `${start}${end > start ? `-${end}` : ""}`;
}

export function fileCoverageLines(coverage: CompletionRecord["coverage"]): string[] {
  if (coverage.given === undefined) return [];
  // `named`: the label is a fragment label, which carries its own path.
  const files = new Map<string, { start: number; end: number; oldStart: number; label: string; named?: boolean }[]>();
  const ids = deletionLabels(coverage);
  // A removed fragment of a renamed file names the old path.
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
  // A line that opens with a fragment label takes its path from that label.
  return [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, ranges]) => {
    const sorted = ranges.sort((a, b) => a.start - b.start || a.end - b.end || a.oldStart - b.oldStart);
    return `${sorted[0]!.named ? "" : `${path}: `}${sorted.map((r) => r.label).join(", ")}`;
  });
}

// `mode`: the mode report.json records, if any. A one-step review has no
// coverage labels by design, and says so in its own words.
function receiptCoverage(record: Report["completion"], mode?: string): string {
  if (!record) return "Changed ranges: not recorded in this report";
  const coverage = record.coverage;
  if (coverage.given === undefined && mode === "one-step") return `Changed ranges: ${coverage.covered} examined, ${unreadRangeCount(coverage)} not examined, in one pass by the one-step reviewer`;
  if (coverage.given === undefined) return `Changed ranges: ${coverage.covered} examined, ${unreadRangeCount(coverage)} not examined; coverage labels not recorded`;
  const counts = { brief: 0, digest: 0, page: 0, read: 0 };
  if (coverage.inventory === undefined) return `Changed ranges: ${coverage.covered} examined, ${unreadRangeCount(coverage)} not examined; range source counts not recorded`;
  for (const range of coverage.inventory) if (range.by) counts[range.by]++;
  return `Changed ranges: ${counts.brief} in a finder's brief, ${counts.digest} structural summary, ${counts.page} by page, ${counts.read} read by the reviewer, ${unreadRangeCount(coverage)} not examined`;
}

const isFiniteNumber = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

const sumKnown = (values: (number | null | undefined)[]): number | null =>
  values.length > 0 && values.every((v) => isFiniteNumber(v)) ? (values as number[]).reduce((n, v) => n + v, 0) : null;

function formatUsageParts(args: {
  durationMs: number | null;
  count: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}): string[] {
  const parts: string[] = [];
  if (args.durationMs !== null && isFiniteNumber(args.durationMs) && args.durationMs >= 0) parts.push(seatDuration(args.durationMs));
  if (args.count !== null) parts.push(args.count);
  const input = isFiniteNumber(args.inputTokens) ? args.inputTokens : null;
  const output = isFiniteNumber(args.outputTokens) ? args.outputTokens : null;
  const cost = isFiniteNumber(args.costUsd) ? args.costUsd : null;
  if (input !== null) parts.push(`${input.toLocaleString("en-US")} tokens in`);
  if (output !== null) parts.push(`${output.toLocaleString("en-US")} ${input !== null ? "out" : "tokens out"}`);
  if (cost !== null) parts.push(`$${cost.toFixed(2)}`);
  return parts;
}

// One compact usage line for the terminal receipt: wall time, sessions (or
// turns/calls), tokens when reported, cost when reported, and who reviewed.
// Unknown values are omitted, never printed as null or $NaN.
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
      costUsd: sumKnown(active.map((s) => s.usage?.cost_usd)),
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
      costUsd: sumKnown(answered.map((a) => a.usage?.costUsd)),
    });
    if (parts.length === 0) return null;
    const who = r.provider ? `${r.provider} ${r.model}` : r.model;
    return `Usage: ${parts.join(", ")} (${who})`;
  }
  const r = record.reviewer;
  if (!r) return null;
  const count = r.sessions && r.sessions.length > 0
    ? plural(r.sessions.length, "session", "sessions")
    : isFiniteNumber(r.usage?.turns) ? plural(r.usage.turns, "turn", "turns") : null;
  const parts = formatUsageParts({
    durationMs: isFiniteNumber(r.duration_ms) && r.duration_ms >= 0 ? r.duration_ms : null,
    count,
    inputTokens: r.usage?.input_tokens ?? null,
    outputTokens: r.usage?.output_tokens ?? null,
    costUsd: r.usage?.cost_usd ?? null,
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

// What the screen shows after a review: the verdict, the change, the
// reviewer's summary, one line per finding (its number, severity, category,
// title and place), a Usage line when the reviewer reported usage, and the
// absolute paths of report.html and report.md.
// Each finding's problem, consequence and fix stay in those files, so the
// developer reads them and names what to fix. The numbers are the report's.
// A legacy review (no completion record) gets the same, with the line that
// names who reviewed.
export function renderReceipt(report: Report, opts: { html: string; md: string; color?: boolean }): string {
  const c = pc.createColors(opts.color === true);
  const record = report.completion;
  const complete = record === undefined || record.status === "complete";
  const ordered = orderFindings(report.findings);
  const { files, additions, deletions } = report.stats;
  const verdict = complete ? verdictLine(report) : INCOMPLETE;
  const out: string[] = [report.verdict === "blocked" || !complete ? c.red(c.bold(verdict)) : c.green(c.bold(verdict))];
  if (report.reviewed_by && record === undefined) out.push(display(report.reviewed_by));
  out.push(display(`Change ${report.change_id.slice(0, 12)} against ${report.base.ref}, ${plural(files, "file", "files")}, +${additions} -${deletions}`));
  // Side by side, each keyed reviewer's line below names its address; a single
  // review names any keyed providers that ran, whoever finished.
  if (!report.seats) for (const line of keyedReceiptLines(report)) out.push(display(line));
  // Side by side: how many reviewers finished, and why each other did not.
  // From the report's seats, never from its notes, which the receipt
  // filters.
  if (report.seats) {
    out.push(display(seatsHeading(report.seats)));
    for (const s of report.seats) out.push(display(`- ${seatLine(s)}`));
  }
  if (hasSummary(report)) out.push(display(`Summary: ${report.summary}`));
  if (!complete) {
    out.push(display(`Missing: ${shortenedMissing(record?.missing ?? ["no completion record"]).join("; ")}`));
    out.push(`Findings so far (the change was not fully reviewed): ${ordered.length === 0 ? "none" : ordered.length}`);
  } else if (ordered.length === 0) {
    out.push("No findings on the changed lines.");
  }
  // Side by side, each finding, observation and possible issue ends with
  // who found it.
  const by = (f: ReportFinding) => (report.seats && f.found_by?.length ? ` [${f.found_by.join(", ")}]` : "");
  ordered.forEach((f, i) => out.push(display(`${findingLabel(f, i + 1)} (${location(f)})${by(f)}`)));
  const observations = orderObservations(report);
  const omitted = observationsOmittedLine(report);
  if (observations.length > 0 || omitted) {
    out.push("Observations (do not count toward the verdict):");
    observations.forEach((f, i) => out.push(display(`${findingLabel(f, ordered.length + i + 1)} (${location(f)})${by(f)}`)));
    if (omitted) out.push(omitted);
  }
  const possible = orderPossible(report);
  if (possible.length > 0) {
    out.push(possibleHeading(report));
    possible.forEach((f, i) => out.push(display(`${findingLabel(f, ordered.length + observations.length + i + 1)} (${location(f)})${by(f)}`)));
  }
  if (!complete && report.not_reviewed.length > 0) {
    // One line each: the developer sees what the scanners found, unchecked.
    out.push(`${UNCHECKED} (${report.not_reviewed.length}):`);
    for (const cand of report.not_reviewed) out.push(display(`${cand.id} at ${candidateLocation(cand)}: ${cand.source} ${cand.ruleId} (${cand.reviewSeverity}): ${firstLine(cand.message)}`));
  } else if (report.not_reviewed.length > 0) {
    out.push(`${plural(report.not_reviewed.length, "scanner candidate was", "scanner candidates were")} not checked by the reviewer and count toward the verdict; the report lists them.`);
  }
  const mode = reviewModeText(report);
  if (mode !== null) out.push(`Review mode: ${mode}`);
  out.push(receiptCoverage(record, report.review_mode?.mode));
  const usageLine = receiptUsage(report);
  if (usageLine !== null) out.push(display(usageLine));
  if (record?.refused?.length) out.push(display(`These requests were refused and were not served: ${record.refused.join(", ")}`));
  for (const note of report.notes ?? []) if (/^(?:Convention(?:s supplied| omitted| transformed)|Reviewer list):/.test(note)) out.push(display(note));
  out.push(`Report: ${opts.html}`, `Markdown: ${opts.md}`);
  return `${out.join("\n")}\n`;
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
      out.push(possibleHeading(report));
      possible = true;
    }
    if (observation && !observations) {
      out.push("Observations (do not count toward the verdict):");
      observations = true;
    }
    out.push(display(findingLabel(f, n)));
    const fields = f.problem !== undefined || observation || possibleItem ? findingLines(f, n).slice(1) : [{ kind: "field" as const, label: "Where", text: location(f) }, { kind: "field" as const, label: "Description", text: f.description }, { kind: "field" as const, label: "Source", text: f.source ?? "the reviewer" }];
    for (const l of fields) if (l.kind === "field") out.push(`   ${l.label}: ${display(l.text)}`);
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

function renderLines(lines: Line[], opts: { format: "terminal" | "markdown"; color?: boolean }): string {
  const c = pc.createColors(opts.format === "terminal" && opts.color === true);
  const out: string[] = [];
  const md = opts.format === "markdown";
  for (const l of lines) {
    if (l.kind === "details-open") {
      if (md) out.push("", `<details><summary>${markdownText(l.summary)}</summary>`, "");
      continue;
    }
    if (l.kind === "details-close") {
      if (md) out.push("", "</details>", "");
      continue;
    }
    if (l.kind === "code") {
      const code = codeLines(l.text);
      const fence = "`".repeat((l.text.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length + 1), 3));
      if (md) out.push("", [fence, ...code, fence].join("\n"), "");
      else out.push(code.map((line) => `   ${line}`).join("\n"));
      continue;
    }
    if (l.kind === "closing") {
      if (md) out.push(l.text, "");
      else out.push(l.text);
      continue;
    }
    // Terminal: one line, no control character. Markdown: also escaped.
    const text = md ? markdownText(l.text) : display(l.text);
    if (l.kind === "label") {
      out.push(md ? `- **${text}:**` : `   ${c.dim(`${text}:`)}`);
      continue;
    }
    if (l.kind === "field") {
      out.push(md ? `- **${l.label}:** ${text}` : `   ${c.dim(`${l.label}:`)} ${text}`);
      continue;
    }
    if (md) {
      if (l.kind === "verdict") out.push(`# ${text}`, "");
      else if (l.kind === "heading") out.push("", `## ${text}`, "");
      else if (l.kind === "item") out.push("", `### ${text}`, "");
      else out.push(text, "");
      continue;
    }
    if (l.kind === "verdict") out.push(l.bad ? c.red(c.bold(text)) : c.green(c.bold(text)));
    else if (l.kind === "heading") out.push("", c.bold(text));
    else if (l.kind === "item") out.push(`${text}`);
    else out.push(text);
  }
  return `${out.filter((line, i) => line !== "" || out[i - 1] !== "").join("\n").trim()}\n`;
}

// The legacy markdown report uses an unnumbered table for findings.
export function renderObservations(report: Report): string {
  const lines = observationLines(report);
  if (lines.length === 0) return "";
  lines.splice(1, 0, { kind: "text", text: "The numbers continue the receipt's numbering." });
  return renderLines(lines, { format: "markdown" });
}

// `specs`: the reviewer table the labels come from; tests pass their own.
export function renderReview(report: Report, opts: { format: "terminal" | "markdown"; color?: boolean; specs?: readonly ReviewerSpec[] }): string {
  return renderLines(lines(report, opts.specs), opts);
}
