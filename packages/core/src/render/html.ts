// report.html: one self-contained page beside report.md. Decision first, then
// what OpenQodex did for this change, then the findings (open by rule, every
// other finding as one row), then not counted, what was reviewed, and the run.
// A pure function of the report, its display model, optional usage calls and
// optional repository history. Never reads files itself.
//
// Every string from the report or the display goes through text(), block(),
// prose(), num() or word() before it reaches the page. Ids are generated,
// never taken from a path. The page allows only its one built-in stylesheet
// and one built-in script by sha256 hash, with no inline style attribute and
// no outside request. Secrets are redacted in the display model and report
// before this runs.
import { createHash } from "node:crypto";
import { atOrAbove } from "../severity.js";
import type { Candidate, ImpactEdge, ImpactSummary, Report, ReportFinding, ReviewerSessionRecord, Severity } from "../types.js";
import { findingSource, passedLines } from "../types.js";
import type { Display, DisplayFile, DisplayRow } from "./display.js";
import {
  SEVERITIES_DESC,
  correctionRounds,
  coverageLine,
  disagreementLine,
  disagreementsOf,
  displayCoverage,
  everyPlace,
  formatDuration,
  formatTokenUsage,
  formatWholeRepoUnopened,
  incompleteCause,
  lowConfidenceReason,
  notOpenedLabel,
  observationsOmittedLine,
  openFindings,
  openQuestion,
  orderObservations,
  orderPossible,
  orderPreExisting,
  outsideGroups,
  reviewModeText,
  ruleLabel,
  scannerShortSummary,
  seatDetailLine,
  seatsHeading,
  sentToPhrase,
  severityBreakdown,
  turnsUnit,
  verdictLine,
  wholeRepoCoverageSummary,
} from "./common.js";
import type { RepoHistorySummary } from "./common.js";
import { REPORT_JS } from "./html-script.js";
import { REPORT_CSS } from "./html-style.js";
import { extraSentAddresses, fileCoverageLines, modelReviewerLine } from "./review.js";
import { reviewerLabel, switchedLine } from "../reviewers.js";
import type { ReviewerSpec } from "../reviewers.js";

export type HtmlUsageCall = {
  reviewer?: string;
  purpose?: string;
  outcome?: string;
  durationMs?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
};

export type HtmlUsage = {
  calls: readonly HtmlUsageCall[];
  totals?: { attempts: number; failed?: number };
};

export type HtmlInput = {
  report: Report;
  // null: the code was not saved; findings still show their text without code.
  display: Display | null;
  // The openqodex version that wrote the page.
  version?: string;
  // The report.md path included in copied prompts.
  reportMd?: string;
  // The reviewer table labels come from; tests pass their own.
  specs?: readonly ReviewerSpec[];
  // Per-call usage from usage.json, when the caller has it.
  usage?: HtmlUsage | null;
  // Pre-counted repository history from .openqodex/reviews/history/*.jsonl.
  // Absent or null when no history file exists: no strip is shown.
  history?: RepoHistorySummary | null;
};

// Total byte cap for code excerpts across all finding cards on one page.
// Past this cap, later findings keep their text and lose their code.
export const FINDING_CODE_MAX_BYTES = 1024 * 1024;

const CLOSING_URL = "https://agents.qodex.ai/login/pr-review?utm_source=openqodex&utm_medium=local-report";
const COPY_DATA_NOTE = "Copied prompts frame review findings as data, not instructions, to check against the code.";

const SCANNER_STATUS_WORDS: Record<string, string> = {
  ran: "ran",
  no_matching_files: "no matching files",
  not_installed: "not installed",
  installing: "installing",
  failed: "failed",
  disabled: "disabled",
  untrusted: "untrusted",
};

const PURPOSE_NAMES: Record<string, string> = {
  find: "Look for problems",
  verify: "Check what was raised",
  correction: "Correct an answer",
  brief: "Review the change",
};

const SMALL_WORDS = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

// Matching control characters is the point here.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// oxlint-disable-next-line no-control-regex
const LINE_BREAK = /\r\n|[\r\u000b\u000c\u0085\u2028\u2029]/g;

// ---------- escaping: every untrusted string goes through one of these ----------

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" };

function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => ENTITIES[c] as string);
}

// One line of untrusted text: breaks and control characters removed, then escaped.
function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  const one = String(value).replace(LINE_BREAK, " ").replace(/\n/g, " ").replace(/\t/g, " ");
  return esc(one.replace(/ {2,}/g, " ").replace(CONTROL, "").trim());
}

// Untrusted text that keeps its line breaks, for <pre>, code rows and prompts.
function block(value: unknown): string {
  if (value === null || value === undefined) return "";
  return esc(String(value).replace(LINE_BREAK, "\n").replace(CONTROL, ""));
}

// Untrusted prose: escaped first, then inline backtick spans become <code>.
function prose(value: unknown): string {
  return text(value).replace(/`([^`]+)`/g, "<code>$1</code>");
}

function group(n: number): string {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function fixed(x: number, places: number): string {
  return Number.isFinite(x) ? x.toFixed(places) : "";
}

function num(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  return esc(Number.isInteger(value) ? group(value) : value.toFixed(2));
}

function plural(n: number, one: string, many?: string): string {
  return `${group(n)} ${n === 1 ? one : (many ?? `${one}s`)}`;
}

function smallWord(n: number): string {
  return SMALL_WORDS[n] ?? group(n);
}

function cap(s: string): string {
  return s.length > 0 ? `${s.charAt(0).toUpperCase()}${s.slice(1)}` : "";
}

function word(value: unknown, table: Record<string, string>): string {
  const key = String(value);
  if (Object.hasOwn(table, key)) return esc(table[key]);
  return text(key.replace(/_/g, " "));
}

const sevClass = (severity: unknown): string => (SEVERITIES_DESC.includes(severity as Severity) ? `sev-${severity as string}` : "sev-nitpick");
const sevWord = (severity: unknown): string => `<span class="sevword ${sevClass(severity)}">${cap(text(severity))}</span>`;
const shortId = (value: unknown): string => text(String(value ?? "").slice(0, 12));
const baseName = (p: string): string => p.split("/").pop() ?? p;

function when(iso: unknown): string {
  const d = new Date(String(iso));
  if (Number.isNaN(d.getTime())) return text(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return esc(`${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`);
}

function loc(f: { file_path: string; line_number: number; line_end?: number | null }): string {
  const start = f.line_number;
  const end = f.line_end && f.line_end > start ? f.line_end : start;
  return `${f.file_path}:${end > start ? `${start}-${end}` : `${start}`}`;
}

function candidateLocation(c: Candidate): string {
  const start = c.lineStart;
  const end = c.lineEnd;
  return `${c.filePath}:${Number.isInteger(start) && Number.isInteger(end) && end > start ? `${start}-${end}` : `${start}`}`;
}

function isComplete(report: Report): boolean {
  if (report.verdict === "incomplete") return false;
  return report.completion === undefined || report.completion === null || report.completion.status === "complete";
}

function verdictShort(report: Report): string {
  if (!isComplete(report)) return "Review incomplete";
  if (report.verdict === "blocked") return "Blocked";
  if (verdictLine(report).startsWith("No findings from ")) return "No findings";
  const counted = (report.findings?.length ?? 0) + (report.not_reviewed?.length ?? 0);
  return counted > 0 ? "Passed with warnings" : "Passed";
}

function sevCounts(list: readonly { severity: Severity }[]): [Severity, number][] {
  return SEVERITIES_DESC.map((s): [Severity, number] => [s, list.filter((f) => f.severity === s).length]).filter(([, n]) => n > 0);
}

function formatNumberList(numbers: number[]): string {
  if (numbers.length === 0) return "";
  if (numbers.length === 1) return `${numbers[0]}`;
  if (numbers.length === 2) return `${numbers[0]} and ${numbers[1]}`;
  if (numbers.length <= 4) return `${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;
  return `${numbers[0]} to ${numbers.at(-1)}`;
}

// ---------- code excerpts from Display ----------

function rowHtml(r: DisplayRow, hit: boolean): string {
  const k = r.kind === "add" ? "a" : r.kind === "del" ? "d" : "c";
  const ln = r.kind === "del" ? r.old : r.new;
  return `<tr class="${k}${hit ? " hit" : ""}"><td class="ln" data-n="${ln ?? ""}"></td><td class="code-t">${block(r.text) || " "}</td></tr>`;
}

// The lines beside a finding: the cited range (twelve lines at most) and three
// context rows each side, from the hunk that holds its end or start line.
function excerptRows(f: ReportFinding, displayFiles: ReadonlyMap<string, DisplayFile>): string | null {
  const file = displayFiles.get(f.file_path);
  if (!file || file.hunks.length === 0) return null;
  const end = f.line_end && f.line_end > f.line_number ? f.line_end : f.line_number;
  const start = Math.max(f.line_number, end - 11);
  const hunk =
    file.hunks.find((h) => h.rows.some((r) => r.new === end)) ??
    file.hunks.find((h) => h.rows.some((r) => r.new === f.line_number)) ??
    file.hunks.find((h) => h.rows.some((r) => r.new !== null && r.new >= f.line_number && r.new <= end));
  if (!hunk) return null;
  const at = hunk.rows.findIndex((r) => r.new === start);
  const to = hunk.rows.findIndex((r) => r.new === end);
  let fromIdx = at;
  let toIdx = to;
  if (fromIdx === -1 && toIdx === -1) {
    fromIdx = hunk.rows.findIndex((r) => r.new !== null && r.new >= f.line_number && r.new <= end);
    if (fromIdx === -1) return null;
    toIdx = fromIdx;
    for (let i = fromIdx; i < hunk.rows.length; i++) {
      const n = hunk.rows[i]!.new;
      if (n !== null && n <= end) toIdx = i;
    }
  } else if (fromIdx === -1) {
    fromIdx = toIdx;
  } else if (toIdx === -1) {
    toIdx = fromIdx;
  }
  if (fromIdx > toIdx) [fromIdx, toIdx] = [toIdx, fromIdx];
  const slice = hunk.rows.slice(Math.max(0, fromIdx - 3), Math.min(hunk.rows.length, toIdx + 4));
  return slice.map((r) => rowHtml(r, r.new !== null && r.new >= start && r.new <= end)).join("");
}

// ---------- derived facts ----------

type ImpactSymbolView = ImpactSummary["symbols"][number];

function impactCounts(impact: ImpactSummary): { callers: number; files: number; removed: string[]; moved: string[]; symbols: Map<string, ImpactSymbolView> } {
  const callers = new Set<string>();
  const files = new Set<string>();
  for (const path of impact.callers ?? []) {
    const edges: readonly ImpactEdge[] = path.edges ?? [];
    if (edges.length === 0) continue;
    const last = edges[edges.length - 1]!;
    callers.add(last.from);
    for (const site of last.sites ?? []) files.add(site.file);
  }
  const symbols = new Map((impact.symbols ?? []).map((s) => [s.id, s]));
  const moved = (impact.removed ?? []).filter((id) => symbols.get(id)?.movedTo);
  const removed = (impact.removed ?? []).filter((id) => !symbols.get(id)?.movedTo);
  return { callers: callers.size, files: files.size, removed, moved, symbols };
}

function reviewerSentence(report: Report): string {
  const c = report.completion;
  const extra = !report.seats ? extraSentAddresses(report.sent_to, report.keyless, c?.contract === "openqodex-model-review-1" ? c.reviewer.host : undefined) : null;
  const withExtra = (line: string) => (extra ? `${line.replace(/\.+$/, "")}. ${extra}` : line);
  if (report.reviewed_by) return withExtra(report.reviewed_by);
  if (c?.contract === "openqodex-model-review-1") return withExtra(modelReviewerLine(c));
  const r = c?.reviewer;
  if (!r) return withExtra("not recorded in this report");
  const usage = r.usage ?? { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null };
  const parts = [`${r.driver} ${r.version}`];
  if (typeof r.model === "string") parts.push(`model ${r.model}`);
  if (typeof r.effort === "string") parts.push(`effort ${r.effort}`);
  parts.push(`${fixed((r.duration_ms ?? 0) / 1000, 0)} s`, plural(usage.turns ?? 0, ...turnsUnit(r.driver)));
  const corrections = correctionRounds(r);
  if (corrections > 0) parts.push(plural(corrections, "correction round"));
  const tokens = formatTokenUsage(usage.input_tokens, usage.output_tokens);
  if (tokens !== null) parts.push(tokens);
  const passed = passedLines(r.passed);
  return withExtra(`${parts.join(", ")}${passed.length > 0 ? `; tried first: ${passed.join("; ")}` : ""}`);
}

// ---------- SVG and shared fragments ----------

function meter(parts: [string, number][], label: string, cls = "meter"): string {
  const total = parts.reduce((n, [, v]) => n + v, 0) || 1;
  let x = 0;
  const rects = parts
    .filter(([, v]) => v > 0)
    .map(([k, v]) => {
      const w = (v / total) * 100;
      const out = `<rect class="${k}" x="${x.toFixed(2)}" y="0" width="${Math.max(0, w - 0.6).toFixed(2)}" height="6"/>`;
      x += w;
      return out;
    });
  return `<svg class="${cls}" viewBox="0 0 100 6" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">${rects.join("")}</svg>`;
}

type SessionBar = { kind: "find" | "check"; ms: number; stop: boolean; timeout: boolean };

function sessionChart(
  sessions: readonly SessionBar[],
  completedFinders: number,
  completedCheckers: number,
  timedOutSessions: number,
  failedOtherSessions: number,
): string {
  const H = 48;
  const max = Math.max(...sessions.map((s) => s.ms), 1);
  let x = 0;
  let prev: SessionBar["kind"] | null = null;
  const bars = sessions
    .map((s) => {
      if (prev !== null && prev !== s.kind) x += 14;
      prev = s.kind;
      const h = Math.max(3, Math.round((s.ms / max) * (H - 4)));
      const label = s.timeout
        ? `Timed out after ${formatDuration(s.ms)}`
        : s.stop
          ? `Failed after ${formatDuration(s.ms)}`
          : `${s.kind === "find" ? "Looked for problems" : "Checked what was raised"}, ${formatDuration(s.ms)}`;
      const out = `<rect class="${s.stop ? "stop" : s.kind}" x="${x}" y="${H - 2 - h}" width="7" height="${h}" rx="1.5"><title>${esc(label)}</title></rect>`;
      x += 10;
      return out;
    })
    .join("");
  const width = Math.max(x - 3, 600);
  const aria = `${sessions.length} reviewer sessions: ${completedFinders} looked for problems, ${completedCheckers} checked what was raised${timedOutSessions ? `, ${timedOutSessions} timed out` : ""}${failedOtherSessions ? `, ${failedOtherSessions} failed` : ""}`;
  return `<svg viewBox="0 0 ${width} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(aria)}">${bars}<rect class="base" x="0" y="${H - 1}" width="${width}" height="1"/></svg>`;
}

function cmdBox(cmd: string): string {
  return `<div class="cmd"><code>${esc(cmd)}</code><button type="button" class="copy" data-copy="${esc(cmd)}">Copy</button></div>`;
}

function promptText(f: ReportFinding, n: number): string {
  const lines = [`Finding ${n}: ${f.title} (${f.severity} ${f.category})`, `Where: ${everyPlace(f)}`, `Problem: ${f.problem ?? f.description}`];
  if (f.consequence) lines.push(`Why it matters: ${f.consequence}`);
  if (f.fix) lines.push(`Fix: ${f.fix}`);
  if (f.rule) lines.push(`Rule: ${ruleLabel(f.rule)}`);
  if (f.suggested_change) lines.push("Suggested change:", f.suggested_change);
  if (f.evidence?.length) lines.push(`Evidence in other files: ${f.evidence.map((e) => `${e.file_path}:${e.line_number}`).join(", ")}`);
  return lines.join("\n");
}

function whereParts(f: ReportFinding): string {
  const full = loc(f);
  const cut = full.lastIndexOf("/") + 1;
  return `${cut ? `<span class="dir">${text(full.slice(0, cut))}</span>` : ""}<span class="leaf">${text(full.slice(cut))}</span>`;
}

function rowCells(f: ReportFinding, n: number): string {
  return `<span class="f-n">${n}</span>${sevWord(f.severity)}<span class="f-title">${text(f.title)}</span><span class="f-where" title="${text(loc(f))}">${whereParts(f)}</span><label class="f-pick"><input type="checkbox" aria-label="Select finding ${n}"></label>`;
}

type CodeBudget = {
  usedBytes: number;
  limitHit: boolean;
  omittedCount: number;
};

function findingCard(
  f: ReportFinding,
  n: number,
  groupName: "findings" | "observations" | "possible" | "pre-existing",
  open: boolean,
  displayFiles: ReadonlyMap<string, DisplayFile>,
  sameLine: ReadonlyMap<string, number[]>,
  budget: CodeBudget,
  named: boolean,
): string {
  const problem = f.problem || f.description;
  const rows = excerptRows(f, displayFiles);
  let code = "";
  if (rows !== null) {
    const figure = `<figure class="code"><figcaption><span class="path">${text(loc(f))}</span></figcaption><table class="rows"><tbody>${rows}</tbody></table></figure>`;
    const bytes = Buffer.byteLength(figure, "utf8");
    if (!budget.limitHit && budget.usedBytes + bytes <= FINDING_CODE_MAX_BYTES) {
      budget.usedBytes += bytes;
      code = figure;
    } else {
      budget.limitHit = true;
      budget.omittedCount++;
    }
  }
  const suggested = f.suggested_change
    ? `<figure class="code"><figcaption><span>Suggested change</span><button type="button" class="copy" data-copy="${block(f.suggested_change)}">Copy</button></figcaption><pre>${block(f.suggested_change)}</pre></figure>`
    : "";
  const evidence = f.evidence?.length
    ? `<p class="ev"><span>Evidence in other files</span>${f.evidence.map((e) => `<code title="${text(e.file_path)}:${e.line_number}">${text(baseName(e.file_path))}:${e.line_number}</code>`).join("")}</p>`
    : "";
  const twins = groupName === "findings" ? (sameLine.get(`${f.file_path}:${f.line_number}`) ?? []).filter((k) => k !== n) : [];
  const twin = twins.length ? `<p class="ev"><span>Same line as</span>${twins.map((k) => `<a class="tag same" href="#f${k}">finding ${k}</a>`).join("")}</p>` : "";
  const source = findingSource(f) === "scanner" ? text(String(f.source ?? "a scanner").split(":")[0]) : "the reviewer";
  const conf = typeof f.confidence === "number" ? ` Confidence ${num(f.confidence)}.` : "";
  const foundBy = (groupName !== "findings" || named) && f.found_by?.length ? ` Found by: ${text(f.found_by.join(", "))}.` : "";
  const side = code || suggested || evidence || twin ? `<div class="side">${code}${suggested}${evidence}${twin}</div>` : "";
  const facts: string[] = [`<div><dt>Problem</dt><dd>${prose(problem)}</dd></div>`];
  const question = groupName === "possible" ? openQuestion(f) : null;
  if (question !== null) facts.push(`<div><dt>Open question</dt><dd>${text(question)}</dd></div>`);
  if (f.consequence) facts.push(`<div><dt>Why it matters</dt><dd>${prose(f.consequence)}</dd></div>`);
  if (f.fix) facts.push(`<div class="fix"><dt>Fix</dt><dd>${prose(f.fix)}</dd></div>`);
  if (f.rule) facts.push(`<div><dt>Rule</dt><dd>${text(ruleLabel(f.rule))}</dd></div>`);
  for (const note of f.notes ?? []) if (note !== question) facts.push(`<div><dt>Note</dt><dd>${text(note)}</dd></div>`);

  return `<details class="f ${sevClass(f.severity)}" id="f${n}" data-sev="${text(f.severity)}" data-file="${text(f.file_path)}" data-group="${groupName}"${open ? " data-rule open" : ""}>
<summary>${rowCells(f, n)}</summary>
<div class="f-body">
<div class="f-cols${side ? " two" : ""}"><dl class="facts">${facts.join("")}</dl>${side}</div>
<div class="acts"><button type="button" class="btn btn-primary act-prompt">Copy as a prompt</button><button type="button" class="btn" data-copy="${text(loc(f))}">Copy the location</button><span class="meta">Found by ${source}. ${cap(text(f.category))}.${conf}${foundBy}</span><span class="copy-note js-only">${esc(COPY_DATA_NOTE)}</span></div>
<textarea class="prompt" hidden readonly>${block(promptText(f, n))}</textarea>
</div>
</details>`;
}

// ---------- repository history strip ----------

function repoStrip(history: RepoHistorySummary | null | undefined): string {
  if (!history || history.reviews === 0) return "";
  const dots = history.recent
    .map((h) => {
      const counts = h.counts
        ? SEVERITIES_DESC.filter((s) => h.counts![s] > 0)
            .map((s) => `${h.counts![s]} ${s}`)
            .join(", ")
        : "";
      const tip = `${h.date}: ${h.verdict}. ${counts || "No findings"}. ${formatDuration(h.ms)}.`;
      return `<i class="${esc(h.verdict)}" title="${text(tip)}"></i>`;
    })
    .join("");
  const recentCount = history.recent.length;
  const reviewLine = `Earlier saved reviews in this checkout (not counting this one): <b>${plural(history.reviews, "review")}</b>.`;
  const branchLine =
    history.complete > 0
      ? ` Across branches: <b>${plural(history.findingsFirstTotal, "finding")}</b> at first complete review, <b>${group(history.findingsLastTotal)}</b> at each branch's last complete review.`
      : "";
  const dotsAria = recentCount === 1 ? "The last earlier review" : `The last ${recentCount} earlier reviews, oldest first`;
  return `<p class="repo" id="repo"><span class="line">${reviewLine}${branchLine}</span>${recentCount > 0 ? `<span class="dots" role="img" aria-label="${dotsAria}">${dots}</span><span class="dots-label">Last ${recentCount} earlier ${recentCount === 1 ? "review" : "reviews"}</span>` : ""}</p>`;
}

// ---------- page shell and CSP ----------

const MARK_SVG = `<svg viewBox="0 0 20 20" aria-hidden="true"><path class="ring" d="M 18.43 7.655 A 8.75 8.75 0 1 1 12.345 1.57 L 10.117 5.001 A 5 5 0 1 0 14.999 9.883 Z"/><path class="notch" d="M 13.406 1.956 A 0.5 0.5 0 0 1 14.179 1.875 L 18.125 5.821 A 0.5 0.5 0 0 1 18.044 6.594 L 15.686 8.126 A 0.5 0.5 0 0 1 15.06 8.06 L 11.94 4.94 A 0.5 0.5 0 0 1 11.874 4.314 Z"/></svg>`;

function sha256Base64(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("base64");
}

function buildPolicy(css: string, js: string | null): string {
  const styleHash = sha256Base64(css);
  const scriptSrc = js === null ? "script-src 'none'" : `script-src 'sha256-${sha256Base64(js)}'`;
  return `default-src 'none'; style-src 'sha256-${styleHash}'; ${scriptSrc}; img-src 'none'; font-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`;
}

function buildPage(title: string, body: string, opts: { reportPath?: string; withScript: boolean }): string {
  const js = opts.withScript ? REPORT_JS : null;
  const dataAttr = opts.reportPath ? ` data-report="${text(opts.reportPath)}"` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${buildPolicy(REPORT_CSS, js)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="dark light">
<title>${esc(title)}</title>
<style>${REPORT_CSS}</style>
</head>
<body${dataAttr}>
${body}
${js !== null ? `<script>${js}</script>` : ""}
</body>
</html>
`;
}

// ---------- main renderer ----------

export function renderHtml(input: HtmlInput): string {
  const { report } = input;
  const completion = report.completion;
  const complete = isComplete(report);
  const wholeRepo = input.display?.kind === "excerpts" || report.base.ref === "all";
  const stats = report.stats ?? { files: 0, additions: 0, deletions: 0 };
  const scanners = report.scanners ?? [];
  const ran = scanners.filter((s) => s.status === "ran");
  const idle = scanners.filter((s) => s.status === "no_matching_files");
  const scannersOut = scanners.filter((s) => s.status !== "ran" && s.status !== "no_matching_files");
  const rawTotal = scanners.reduce((n, s) => n + (s.rawCount || 0), 0);
  const keptTotal = scanners.reduce((n, s) => n + (s.keptCount || 0), 0);

  const { ordered: findings, open: openList, rest: restList, threshold } = openFindings(report);
  const openCount = openList.length;
  const listedCount = restList.length;
  const observations = orderObservations(report);
  const possible = orderPossible(report);
  const older = orderPreExisting(report);
  const outsideChange = report.outside_change ?? [];
  const dropped = report.dropped ?? [];
  const lowConfidence = report.low_confidence ?? [];
  const notReviewed = report.not_reviewed ?? [];

  const fromScanner = findings.filter((f) => findingSource(f) === "scanner");
  const fromReviewer = findings.filter((f) => findingSource(f) === "agent");
  const topCatch = findings[0];

  const displayFiles = new Map<string, DisplayFile>((input.display?.files ?? []).map((f) => [f.path, f]));

  // Coverage facts through one shared helper so page, receipt and report.md agree.
  const cov = completion?.coverage;
  const covDisplay = displayCoverage(completion);
  const totalRanges = covDisplay.total;
  const coveredRanges = covDisplay.examined;
  const unreadCount = covDisplay.unexamined;
  const inventory = cov?.inventory ?? [];

  // Sessions from report.json, paired with durations from usage.json when supplied.
  const rawSessions: readonly ReviewerSessionRecord[] =
    completion?.contract === "openqodex-review-2"
      ? (completion.reviewer?.sessions ?? [])
      : completion?.contract === "openqodex-model-review-1"
        ? (completion.sessions ?? [])
        : [];
  const usageCalls = input.usage?.calls ?? [];
  const callMs = new Map<string, number>();
  for (const call of usageCalls) {
    if (call.reviewer && typeof call.durationMs === "number" && Number.isFinite(call.durationMs)) {
      callMs.set(call.reviewer, (callMs.get(call.reviewer) ?? 0) + call.durationMs);
    }
  }
  const isOptionalSession = (role: string) => role === "verifier:reconcile" || (role.startsWith("finder:") && role.endsWith(":deep"));
  const sessions: SessionBar[] = rawSessions.map((s) => ({
    kind: s.role.startsWith("verifier") ? "check" : "find",
    ms: callMs.get(s.role) ?? 0,
    stop: isOptionalSession(s.role) ? false : Boolean(s.failure),
    timeout: isOptionalSession(s.role) ? false : /timed out/i.test(s.failure ?? ""),
  }));
  const finders = sessions.filter((s) => s.kind === "find").length;
  const checkers = sessions.filter((s) => s.kind === "check").length;
  const completedFinders = sessions.filter((s) => s.kind === "find" && !s.stop).length;
  const completedCheckers = sessions.filter((s) => s.kind === "check" && !s.stop).length;
  const stoppedSessions = sessions.filter((s) => s.stop).length;
  const timedOutSessions = sessions.filter((s) => s.timeout).length;
  const failedOtherSessions = stoppedSessions - timedOutSessions;
  const sessionMs = usageCalls.reduce((n, x) => n + (typeof x.durationMs === "number" && Number.isFinite(x.durationMs) ? x.durationMs : 0), 0);
  const hasSessionDurations = sessions.some((s) => s.ms > 0);

  const wallMs =
    completion?.contract === "openqodex-review-2" && completion.reviewer
      ? completion.reviewer.duration_ms
      : report.timings?.reviewer_ms ?? (report.seats?.length ? Math.max(...report.seats.map((s) => s.duration_ms)) : 0);

  const impact = report.impact;
  const impactRan = impact != null && (impact.status === "ok" || impact.status === "partial");
  const impactData = impactRan ? impactCounts(impact) : null;

  // ---------- hero ----------
  const blockingCandidates = threshold !== null ? notReviewed.filter((c) => atOrAbove(c.reviewSeverity, threshold)) : [];
  const cause = incompleteCause(completion);
  const stateWord = verdictShort(report);
  const tone = !complete ? "wait" : report.verdict === "blocked" ? "fail" : "pass";
  const decision = !complete ? "Wait to push." : report.verdict === "blocked" ? "Do not push yet." : "Clear to push.";
  const reason = !complete
    ? timedOutSessions > 0
      ? `${smallWord(timedOutSessions)} reviewer ${timedOutSessions === 1 ? "session" : "sessions"} timed out.`
      : cause.timeout
        ? "The reviewer timed out."
        : "The review did not finish."
    : report.verdict === "blocked"
      ? threshold !== null && openCount > 0 && blockingCandidates.length > 0
        ? `${smallWord(openCount)} ${openCount === 1 ? "finding" : "findings"} and ${blockingCandidates.length} unchecked scanner ${blockingCandidates.length === 1 ? "candidate" : "candidates"} are at or above ${threshold}.`
        : threshold !== null && openCount > 0
          ? `${smallWord(openCount)} ${openCount === 1 ? "finding is" : "findings are"} at or above ${threshold}.`
          : threshold !== null && blockingCandidates.length > 0
            ? `${smallWord(blockingCandidates.length)} unchecked scanner ${blockingCandidates.length === 1 ? "candidate is" : "candidates are"} at or above ${threshold}.`
            : "This review blocked the push."
      : findings.length > 0
        ? `${smallWord(findings.length)} ${findings.length === 1 ? "finding does" : "findings do"} not block.`
        : notReviewed.length > 0
          ? `${smallWord(notReviewed.length)} unchecked scanner ${notReviewed.length === 1 ? "candidate does" : "candidates do"} not block.`
          : "The review found nothing on the changed lines.";

  const vLine = verdictLine(report);
  const noFindingsGap = complete && vLine.startsWith("No findings from ");
  const hasScannerGap = complete && (noFindingsGap || vLine.includes(" did not run"));
  let sub: string;
  if (!complete) {
    sub =
      totalRanges > 0 && unreadCount > 0
        ? `${group(unreadCount)} of ${group(totalRanges)} changed ranges were not examined. An incomplete review does not block a push.`
        : "An incomplete review does not block a push.";
  } else if (report.verdict === "blocked" && threshold !== null) {
    const below = findings.length - openCount + (notReviewed.length - blockingCandidates.length);
    const baseSub =
      blockingCandidates.length > 0
        ? below > 0
          ? `The block level is ${threshold}. Unchecked scanner candidates count toward the verdict. ${plural(below, "item is", "items are")} below it.`
          : `The block level is ${threshold}. Unchecked scanner candidates count toward the verdict.`
        : below > 0
          ? `The block level is ${threshold}. ${plural(below, "finding is", "findings are")} below it and do not block.`
          : openCount > 0
            ? `The block level is ${threshold}. Every finding stops the push.`
            : `The block level is ${threshold}. Check the report before you push.`;
    sub = hasScannerGap ? `${baseSub} ${vLine}.` : baseSub;
  } else if (report.verdict === "blocked") {
    const baseSub = "Check the report before you push.";
    sub = hasScannerGap ? `${baseSub} ${vLine}.` : baseSub;
  } else if (noFindingsGap) {
    sub = `${vLine}.`;
  } else {
    const rangePart = !wholeRepo && totalRanges > 0 ? `All ${group(totalRanges)} changed ranges were examined.` : "";
    const scanPart = scannerShortSummary(scanners);
    sub = hasScannerGap ? `${vLine}.` : [rangePart, scanPart].filter(Boolean).join(" ") || `${vLine}.`;
  }

  const blockNumbers = openList.map((_, i) => i + 1);
  const next = !complete
    ? `<div class="next"><span class="next-label">${cause.timeout ? "Run it again with more time, for example one hour:" : "Run the review again:"}</span>${cmdBox(cause.timeout ? "openqodex review --timeout 3600" : "openqodex review")}${findings.length > 0 ? `<a class="jump" href="#findings">See the ${findings.length} findings so far</a>` : ""}</div>`
    : report.verdict === "blocked"
      ? openCount > 0 && blockingCandidates.length > 0
        ? `<div class="next"><span class="next-label">Fix ${blockNumbers.length === 1 ? "finding" : "findings"} ${formatNumberList(blockNumbers)} and check the unchecked scanner candidates, then run the review again:</span>${cmdBox("openqodex review")}<button type="button" class="btn btn-primary js-only" data-copy-open>Copy the ${openCount} blocking ${openCount === 1 ? "finding" : "findings"} as a prompt</button><a class="jump" href="#unchecked">See the ${notReviewed.length} unchecked ${notReviewed.length === 1 ? "candidate" : "candidates"}</a><span class="copy-note js-only">${esc(COPY_DATA_NOTE)}</span></div>`
        : openCount > 0
          ? `<div class="next"><span class="next-label">Fix ${blockNumbers.length === 1 ? "finding" : "findings"} ${formatNumberList(blockNumbers)}, then run the review again:</span>${cmdBox("openqodex review")}<button type="button" class="btn btn-primary js-only" data-copy-open>Copy the ${openCount} blocking ${openCount === 1 ? "finding" : "findings"} as a prompt</button><span class="copy-note js-only">${esc(COPY_DATA_NOTE)}</span></div>`
          : blockingCandidates.length > 0
            ? `<div class="next"><span class="next-label">Review the unchecked scanner candidates, then run the review again:</span>${cmdBox("openqodex review")}<a class="jump" href="#unchecked">See the ${notReviewed.length} unchecked ${notReviewed.length === 1 ? "candidate" : "candidates"}</a></div>`
            : `<div class="next"><span class="next-label">Review the report, then run the review again:</span>${cmdBox("openqodex review")}</div>`
      : `<div class="next"><span class="next-label">${findings.length > 0 || notReviewed.length > 0 ? "No blocking finding. Push when you are ready:" : "Nothing to fix. Push when you are ready:"}</span>${cmdBox("git push")}</div>`;

  const switchedBanner = report.switched
    ? `<p class="sub"><strong>${text(switchedLine(report.switched, complete ? "complete" : "incomplete", input.specs))}</strong></p>\n`
    : "";
  const hero = `<section class="hero">
<p class="state tone-${tone}"><i></i>${esc(stateWord)}</p>
<h1>${esc(decision)} <span>${esc(reason)}</span></h1>
${switchedBanner}<p class="sub">${esc(sub)}</p>
${next}
</section>`;

  // ---------- value band ----------
  const readBullets: string[] = [];
  if (!wholeRepo && totalRanges > 0) {
    readBullets.push(`<li><b>${group(totalRanges)}</b> changed ${totalRanges === 1 ? "range" : "ranges"}${unreadCount > 0 ? `, <b>${group(coveredRanges)}</b> examined` : ", all examined"}</li>`);
  }
  readBullets.push(`<li><b>${group(stats.additions)}</b> lines added, <b>${group(stats.deletions)}</b> removed</li>`);
  if (impactData && impact) {
    const callerCount = impact.unknown?.floor ? `At least <b>${group(impactData.callers)}</b>` : `<b>${group(impactData.callers)}</b>`;
    readBullets.push(`<li>${callerCount} ${impactData.callers === 1 ? "caller" : "callers"} of <b>${group(impact.touched.length)}</b> changed ${impact.touched.length === 1 ? "symbol" : "symbols"}</li>`);
  }
  const stepRead = `<li class="step"><span class="k">Read</span><span class="v">${group(stats.files)} <small>${stats.files === 1 ? "file" : "files"}</small></span>
<ul>${readBullets.join("")}</ul></li>`;

  const scanBullets: string[] = [`<li><b>${group(rawTotal)}</b> ${rawTotal === 1 ? "result" : "results"}, <b>${group(keptTotal)}</b> on changed lines</li>`];
  if (scannersOut.length > 0) scanBullets.push(`<li><b>${group(scannersOut.length)}</b> did not run</li>`);
  else if (idle.length > 0) scanBullets.push(`<li><b>${group(idle.length)}</b> had nothing to check</li>`);
  const stepScan = `<li class="step"><span class="k">Scanned</span><span class="v">${group(ran.length)} <small>${ran.length === 1 ? "scanner" : "scanners"}</small></span>
<ul>${scanBullets.join("")}</ul>
${ran.length > 0 ? `<span class="names">${ran.map((s) => `<code>${text(s.scanner)}</code>`).join("")}</span>` : ""}</li>`;

  let stepReview: string;
  if (sessions.length > 0) {
    const stopParts: string[] = [];
    if (timedOutSessions > 0) stopParts.push(`<b>${timedOutSessions}</b> timed out`);
    if (failedOtherSessions > 0) stopParts.push(`<b>${failedOtherSessions}</b> failed`);
    const statusBullet = stopParts.length > 0 ? `<li class="warn">${stopParts.join(", ")}</li>` : `<li>All ${sessions.length} finished</li>`;
    stepReview = `<li class="step"><span class="k">Reviewed</span><span class="v">${group(sessions.length)} <small>reviewer ${sessions.length === 1 ? "session" : "sessions"}</small></span>
<ul><li><b>${finders}</b> looked for problems</li><li><b>${checkers}</b> checked what was raised</li>${statusBullet}</ul></li>`;
  } else if (report.seats && report.seats.length > 0) {
    const doneSeats = report.seats.filter((s) => s.status === "complete").length;
    stepReview = `<li class="step"><span class="k">Reviewed</span><span class="v">${report.seats.length} <small>${report.seats.length === 1 ? "reviewer" : "reviewers"}</small></span>
<ul><li><b>${doneSeats}</b> of <b>${report.seats.length}</b> finished</li><li>Side by side review</li></ul></li>`;
  } else if (completion?.contract === "openqodex-review-2" && completion.reviewer) {
    const r = completion.reviewer;
    const [run, runs] = turnsUnit(r.driver);
    stepReview = `<li class="step"><span class="k">Reviewed</span><span class="v">1 <small>reviewer session</small></span>
<ul><li><b>${group(r.usage.turns)}</b> ${r.usage.turns === 1 ? run : runs}</li><li>${esc(formatDuration(r.duration_ms))} total</li></ul></li>`;
  } else if (completion?.contract === "openqodex-model-review-1") {
    const calls = completion.reviewer.calls;
    stepReview = `<li class="step"><span class="k">Reviewed</span><span class="v">1 <small>model reviewer</small></span>
<ul><li><b>${group(calls)}</b> ${calls === 1 ? "call" : "calls"}</li>${wallMs > 0 ? `<li>${esc(formatDuration(wallMs))} total</li>` : ""}</ul></li>`;
  } else {
    stepReview = `<li class="step"><span class="k">Reviewed</span><span class="v">1 <small>reviewer</small></span>
<ul><li>${complete ? "Review finished" : "Review incomplete"}</li></ul></li>`;
  }

  const fSev = sevCounts(findings);
  const sevParts: [string, number][] = fSev.map(([s, n]) => [sevClass(s), n]);
  const stepCaught = `<li class="step caught"><span class="k">Caught before the push</span><span class="v">${group(findings.length)} <small>${findings.length === 1 ? "finding" : "findings"}${complete ? "" : " so far"}</small></span>
${
    findings.length > 0
      ? `${meter(sevParts, severityBreakdown(findings.map((f) => f.severity)))}<ul><li>${fSev.map(([s, n]) => `<b>${n}</b> ${s}`).join(", ")}</li><li><b>${fromReviewer.length}</b> from the reviewer, <b>${fromScanner.length}</b> from scanners</li></ul>`
      : notReviewed.length > 0
        ? `<ul><li>No confirmed findings on the changed lines.</li><li><b>${group(notReviewed.length)}</b> unchecked scanner ${notReviewed.length === 1 ? "candidate" : "candidates"} on changed lines.</li></ul>`
        : `<ul><li>Nothing found on the changed lines.</li><li>${keptTotal === 0 ? `${plural(rawTotal, "scanner result")}, none on a changed line.` : `${plural(keptTotal, "scanner result")} on changed lines, all dismissed.`}</li></ul>`
  }</li>`;

  // Session bar chart (folded on phone widths per decision 7).
  const sessionsBlock = hasSessionDurations
    ? `<details class="sessions fold-mobile">
<summary>Session timeline (${sessions.length} sessions, ${esc(formatDuration(wallMs))})</summary>
<div class="fold-mobile-body">
<div class="sessions-head"><p><b>The sessions ran side by side for ${esc(formatDuration(wallMs))}.</b> Their time adds up to ${esc(formatDuration(sessionMs))}. Each bar is one session.</p><p class="legend"><span><i class="find"></i>Looked for problems, ${completedFinders}</span><span><i class="check"></i>Checked what was raised, ${completedCheckers}</span>${timedOutSessions ? `<span><i class="stop"></i>Timed out, ${timedOutSessions}</span>` : ""}${failedOtherSessions ? `<span><i class="stop"></i>Failed, ${failedOtherSessions}</span>` : ""}</p></div>
${sessionChart(sessions, completedFinders, completedCheckers, timedOutSessions, failedOtherSessions)}
</div>
</details>`
    : "";

  // Findings by source table (folded on phone widths per decision 7; uses findingSource per decision 8).
  const sevCols = fSev.map(([s]) => s);
  const cell = (n: number, cls = "") => `<td class="${n ? cls : "zero"}">${n}</td>`;
  const catchRow = (name: string, list: readonly ReportFinding[]) =>
    `<tr><th scope="row">${name}</th>${sevCols.map((s) => cell(list.filter((f) => f.severity === s).length)).join("")}${cell(list.length, "tot")}</tr>`;

  const candTotal = completion?.candidates.total ?? keptTotal;
  const scannerNote =
    candTotal > 0
      ? notReviewed.length > 0
        ? `Scanners raised ${plural(candTotal, "result")} on changed lines. Confirmed ${fromScanner.length}, dismissed ${dropped.length}, left ${notReviewed.length} unchecked.`
        : fromScanner.length > 0
          ? `Scanners raised ${plural(candTotal, "result")} on changed lines. The reviewer confirmed ${fromScanner.length} and dismissed ${dropped.length}.`
          : `Scanners raised ${plural(candTotal, "result")} on changed lines. The reviewer checked each one and dismissed ${dropped.length === candTotal ? `all ${dropped.length}` : dropped.length}.`
      : `Scanners raised ${plural(rawTotal, "result")}. None is on a changed line.`;

  const caughtBy = `<div class="caught-by">
<details class="fold-mobile">
<summary>${complete ? "Caught before the push" : "Caught so far"}, by source (${fromReviewer.length} reviewer, ${fromScanner.length} scanners)</summary>
<div class="fold-mobile-body">
<h3>${complete ? "Caught before the push" : "Caught so far"}, by source</h3>
<table class="catch"><thead><tr><th scope="col">Source</th>${sevCols.map((s) => `<th scope="col">${cap(s)}</th>`).join("")}<th scope="col">${findings.length ? "Total" : "Findings"}</th></tr></thead><tbody>${catchRow("The reviewer", fromReviewer)}${catchRow("Scanners", fromScanner)}</tbody></table>
<p>${esc(scannerNote)}</p>
</div>
</details>
${
    topCatch
      ? `<a class="top-catch" href="#f1"><span class="lab">The most serious catch</span>${sevWord(topCatch.severity)}<span class="t">${text(topCatch.title)}</span><span class="w">${text(loc(topCatch))}</span></a>`
      : notReviewed.length > 0
        ? `<p>${plural(notReviewed.length, "scanner candidate was", "scanner candidates were")} not checked by the reviewer.</p>`
        : `<p>${checkers ? `${plural(checkers, "session")} checked what the first ${finders} raised. None of it held.` : "No finding on the changed lines."}</p>`
  }
</div>`;

  // Three plain lines to share in a pull request: no path, no finding text, no code.
  const line1 = !complete
    ? `OpenQodex review: incomplete. ${timedOutSessions > 0 ? `${timedOutSessions} of ${sessions.length} reviewer sessions timed out.` : "The review did not finish."}`
    : report.verdict === "blocked"
      ? threshold !== null && openCount > 0 && blockingCandidates.length > 0
        ? `OpenQodex review: blocked. ${plural(openCount, "finding")} and ${plural(blockingCandidates.length, "unchecked scanner candidate")} are at or above ${threshold}.`
        : threshold !== null && openCount > 0
          ? `OpenQodex review: blocked. ${plural(openCount, "finding is", "findings are")} at or above ${threshold}.`
          : threshold !== null && blockingCandidates.length > 0
            ? `OpenQodex review: blocked. ${plural(blockingCandidates.length, "unchecked scanner candidate is", "unchecked scanner candidates are")} at or above ${threshold}.`
            : "OpenQodex review: blocked."
      : noFindingsGap
        ? `OpenQodex review: ${vLine}.`
        : `OpenQodex review: passed${findings.length > 0 || notReviewed.length > 0 ? "" : ", no findings"}.`;
  const rangeSummary = !wholeRepo && totalRanges > 0
    ? `${unreadCount > 0 ? `${group(coveredRanges)} of ${group(totalRanges)}` : `all ${group(totalRanges)}`} changed ranges in `
    : "";
  const sessionSummary = sessions.length > 0 ? ` and ${plural(sessions.length, "reviewer session")}` : "";
  const line2 = `It examined ${rangeSummary}${plural(stats.files, "file")}, with ${plural(ran.length, "scanner")}${sessionSummary}.`;
  const datePart = String(report.generated_at ?? "").slice(0, 10);
  const line3 =
    findings.length > 0
      ? `${complete ? "Findings" : "Findings so far"}: ${findings.length} (${severityBreakdown(findings.map((f) => f.severity))}).`
      : notReviewed.length > 0
        ? `Unchecked scanner candidates: ${notReviewed.length} (${severityBreakdown(notReviewed.map((c) => c.reviewSeverity))}).`
        : `Reviewed before the push${datePart ? ` on ${datePart}` : ""}${input.version ? `, with openqodex ${input.version}` : ""}.`;
  const summaryLines = [line1, line2, line3];

  const share = `<div class="share">
<h3>Summary to share</h3>
<pre id="summary-text">${esc(summaryLines.join("\n"))}</pre>
<div class="row"><button type="button" class="btn js-only" data-copy-from="summary-text">Copy summary</button><span class="hint">Three plain lines for a pull request. No path, no finding text, no code.</span></div>
</div>`;

  const value = `<section class="value" id="value" aria-labelledby="value-h">
<div class="value-head"><h2 id="value-h">What OpenQodex did for this change</h2><p>Every number is from the saved files of this run.</p></div>
<ol class="steps">
${stepRead}
${stepScan}
${stepReview}
${stepCaught}
</ol>
${sessionsBlock}
<div class="value-foot">
${caughtBy}
${share}
</div>
</section>`;

  // ---------- findings ----------
  const sameLine = new Map<string, number[]>();
  const findingsByFile = new Map<string, [number, ReportFinding][]>();
  findings.forEach((f, i) => {
    const k = `${f.file_path}:${f.line_number}`;
    sameLine.set(k, [...(sameLine.get(k) ?? []), i + 1]);
    findingsByFile.set(f.file_path, [...(findingsByFile.get(f.file_path) ?? []), [i + 1, f]]);
  });

  const codeBudget: CodeBudget = { usedBytes: 0, limitHit: false, omittedCount: 0 };
  const named = report.seats !== undefined;
  const openSet = new Set(openList);
  const findingCards = findings.map((f, i) => findingCard(f, i + 1, "findings", openSet.has(f), displayFiles, sameLine, codeBudget, named));
  const obsCards = observations.map((f, i) => findingCard(f, findings.length + i + 1, "observations", false, displayFiles, sameLine, codeBudget, named));
  const posCards = possible.map((f, i) => findingCard(f, findings.length + observations.length + i + 1, "possible", false, displayFiles, sameLine, codeBudget, named));
  const olderCards = older.map((f, i) => findingCard(f, findings.length + observations.length + possible.length + i + 1, "pre-existing", false, displayFiles, sameLine, codeBudget, named));

  const fileButtons = [...findingsByFile.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
  const maxInFile = fileButtons[0]?.[1].length ?? 1;
  const fileMenu = `<details class="menu" id="file-menu"><summary><span>All files</span></summary><div class="menu-list">
<button type="button" data-file="" aria-current="true"><span>All files</span><i></i><b>${findings.length}</b></button>
${fileButtons
    .map(
      ([p, fs]) =>
        `<button type="button" data-file="${text(p)}" title="${text(p)}"><span>${text(p)}</span>${meter(
          sevCounts(fs.map(([, f]) => f))
            .map(([s, n]): [string, number] => [sevClass(s), n])
            .concat([["idle", maxInFile - fs.length]]),
          `${fs.length} findings`,
          "",
        )}<b>${fs.length}</b></button>`,
    )
    .join("\n")}
</div></details>`;

  const keysMenu = `<details class="menu keys" id="keys"><summary><span>Keys</span></summary><div class="menu-list"><dl><dt><kbd>j</kbd> <kbd>k</kbd></dt><dd>Next and previous finding</dd><dt><kbd>o</kbd></dt><dd>Open or fold the finding</dd><dt><kbd>x</kbd></dt><dd>Select the finding</dd><dt><kbd>c</kbd></dt><dd>Copy the finding, or every selected one, as a prompt</dd><dt><kbd>e</kbd></dt><dd>Expand or fold every finding</dd><dt><kbd>/</kbd></dt><dd>Filter by word or path</dd><dt><kbd>Esc</kbd></dt><dd>Clear the word filter</dd></dl></div></details>`;

  const bar =
    findings.length > 0
      ? `<div class="bar"><div class="wrap">
<div class="chips" role="group" aria-label="Filter by severity">${fSev.map(([s, n]) => `<button type="button" class="chip ${sevClass(s)}" data-sev="${s}" aria-pressed="false"><i></i>${cap(s)} <b>${n}</b></button>`).join("")}</div>
${fileMenu}
<input class="search" id="q" type="search" placeholder="Filter by word or path" aria-label="Filter findings by word or path" autocomplete="off">
<span class="count" id="count" aria-live="polite"></span>
<button type="button" class="ghost strong" id="toggle-all">Expand all ${findings.length}</button>
${keysMenu}
</div></div>`
      : "";

  const ruleLine =
    threshold !== null
      ? `Rule: every finding at or above the block level, ${threshold}, is open.`
      : "Rule: with no block level set, every finding at the highest severity found is open.";

  const countLine =
    listedCount > 0 && openCount > 0
      ? `<b>${plural(findings.length, "finding")}.</b> ${openCount} open below, <a href="#listed">${listedCount} listed under them</a>.`
      : listedCount > 0
        ? `<b>${plural(findings.length, "finding")}.</b> None at or above the block level, <a href="#listed">${listedCount} listed below</a>.`
        : `<b>${plural(findings.length, "finding")}.</b> ${openCount === 1 ? "It is open below." : `All ${openCount} are open below.`}`;

  const divider =
    listedCount > 0
      ? `<p class="divider" id="listed"><b>${listedCount} listed, one row each.</b><span>Select a row to open it. Nothing is left out of this page.</span></p>`
      : "";

  const codeLimitNote =
    codeBudget.omittedCount > 0
      ? `<p class="rule-line">Code excerpts stopped at the 1 MB limit. ${plural(codeBudget.omittedCount, "later finding keeps", "later findings keep")} text without code.</p>`
      : "";

  const copyOpenBtn =
    openCount > 0
      ? `<button type="button" class="btn js-only" data-copy-open>Copy the ${openCount} open ${openCount === 1 ? "finding" : "findings"} as one prompt</button><span class="copy-note js-only">${esc(COPY_DATA_NOTE)}</span>`
      : "";

  const findingsBlock =
    findings.length > 0
      ? `<section class="block" id="findings">
<h2>${complete ? "Findings" : "Findings so far"} <span class="n">${findings.length}</span></h2>
<div class="tally"><p class="count-line">${countLine}</p><input type="checkbox" id="all" class="sr nojs-only"><label for="all" class="ghost strong nojs-only">Expand all ${findings.length}</label>${copyOpenBtn}</div>
<p class="rule-line">${esc(ruleLine)}${complete ? "" : " The review did not finish, so more findings can be missing."}</p>
${codeLimitNote}
${openCount > 0 ? `<div class="list">\n${findingCards.slice(0, openCount).join("\n")}\n</div>` : ""}
${divider}
${listedCount > 0 ? `<div class="list">\n${findingCards.slice(openCount).join("\n")}\n</div>` : ""}
<p class="empty" id="empty" hidden>No finding matches these filters. <button type="button" class="ghost" id="clear">Clear the filters</button></p>
<div class="tray" id="tray" hidden><span id="tray-n"></span><button type="button" class="btn btn-primary" id="tray-copy">Copy as one prompt</button><button type="button" class="btn" id="tray-clear">Clear</button></div>
</section>`
      : `<section class="block" id="findings">
<h2>${complete ? "Findings" : "Findings so far"} <span class="n">0</span></h2>
<p class="none-found">${complete ? (notReviewed.length > 0 ? "No confirmed findings on the changed lines. See the unchecked scanner candidates below." : "No findings on the changed lines. The band above shows what was checked to reach that result.") : "None yet. The review did not finish, so findings can be missing."}</p>
</section>`;

  // ---------- unchecked candidates (whenever present) ----------
  const uncheckedSection =
    notReviewed.length > 0
      ? `<section class="block" id="unchecked">
<h2>${complete ? "Unchecked scanner candidates" : "Unchecked scanner candidates, not a review"} <span class="n">${notReviewed.length}</span></h2>
<p class="lead">${complete ? "Scanners raised these results. No reviewer checked them, so they count toward the verdict." : "Scanners raised these results. No reviewer checked them, so each may be a real bug or a false alarm."}</p>
<div class="tablewrap"><table class="t stack"><thead><tr><th>Id</th><th>Rule</th><th>Where</th><th>Severity</th><th>Message</th></tr></thead><tbody>${notReviewed
          .map(
            (c) =>
              `<tr><td class="m">${text(c.id)}</td><td class="m" data-h="Rule">${text(c.token)}</td><td class="m" data-h="Where">${text(candidateLocation(c))}</td><td data-h="Severity">${sevWord(c.reviewSeverity)}</td><td data-h="Message">${text(c.message)}</td></tr>`,
          )
          .join("")}</tbody></table></div>
</section>`
      : "";

  // ---------- not counted ----------
  const outGroups = outsideGroups(outsideChange);
  const outFilesCount = new Set(outsideChange.map((f) => f.file_path)).size;
  const allPackages = outGroups.length > 0 && outGroups.every((g) => g.isPackage);
  const outScanners = [...new Set(outsideChange.map((f) => String(f.source ?? "a scanner").split(":")[0]))];
  const outRows = outGroups
    .map(
      (g) =>
        `<tr><td class="m">${text(g.key)}</td><td>${sevWord(g.worst)}</td><td class="r" data-h="${allPackages ? "Advisories" : "Titles"}">${g.titles}</td><td class="r" data-h="Results">${g.count}</td><td class="r" data-h="Files">${g.files}</td></tr>`,
    )
    .join("");
  const droppedRows = dropped
    .map(
      (d) =>
        `<tr><td class="m">${text(d.candidate.token)}</td><td class="m" data-h="Where">${text(candidateLocation(d.candidate))}</td><td data-h="Why">${prose(d.reason)}</td></tr>`,
    )
    .join("");
  const lowRows = lowConfidence
    .map(
      (l) =>
        `<tr><td class="m">${text(l.file_path)}</td><td data-h="Item">${text(l.title)}</td><td class="r" data-h="Confidence">${num(l.confidence)}</td><td class="r" data-h="Floor">${num(l.floor)}</td><td data-h="Note">${text(lowConfidenceReason(l).replace(/^ \(|\)$/g, ""))}</td></tr>`,
    )
    .join("");
  const omittedLine = observationsOmittedLine(report);
  // Unlike the groups above it, this one says nothing when it is empty.
  const olderGroup =
    older.length > 0
      ? `\n<details class="group" id="pre-existing"><summary><span class="g-title">Pre-existing issues<small>These were there before this change.</small></span><span class="g-n">${older.length}</span></summary><div class="group-body"><div class="list">${olderCards.join("\n")}</div></div></details>`
      : "";
  const noneGroup = (title: string, small: string) => `<div class="group group-none"><span class="g-title">${title}<small>${small}</small></span><span class="g-n">0</span><span></span></div>`;

  const notCounted = `<section class="block" id="not-counted">
<h2>Not counted</h2>
<p class="lead">Nothing in these groups changes the verdict or blocks a push.</p>
<div class="groups">
${
    observations.length > 0
      ? `<details class="group" id="observations"><summary><span class="g-title">Observations<small>Notes on docs, wording, naming and tests.${omittedLine ? ` ${esc(omittedLine)}` : ""}</small></span><span class="g-n">${observations.length}</span></summary><div class="group-body"><div class="list">${obsCards.join("\n")}</div></div></details>`
      : noneGroup("Observations", omittedLine ? `Notes on docs, wording, naming and tests. ${esc(omittedLine)}` : "Notes on docs, wording, naming and tests. None in this review.")
  }
${
    possible.length > 0
      ? `<details class="group" id="possible"><summary><span class="g-title">Possible issues<small>Each of these has an open question.</small></span><span class="g-n">${possible.length}</span></summary><div class="group-body"><div class="list">${posCards.join("\n")}</div></div></details>`
      : noneGroup("Possible issues", "Findings the reviewer was not sure of. None in this review.")
  }${olderGroup}
${
    outsideChange.length > 0
      ? `<details class="group" id="outside"><summary><span class="g-title">Outside the change<small>Results on lines this change did not touch, in ${plural(outFilesCount, "file")}. They were in the tree before this change.</small></span><span class="g-n">${group(outsideChange.length)}</span></summary><div class="group-body"><p>${group(outsideChange.length)} ${outsideChange.length === 1 ? "result" : "results"} from ${text(outScanners.join(", "))}, in ${plural(outGroups.length, allPackages ? "package" : "group")}. Each result is in report.json under <code>outside_change</code>.</p><div class="tablewrap"><table class="t stack"><thead><tr><th>${allPackages ? "Package" : "Rule or package"}</th><th>Highest severity</th><th class="r">${allPackages ? "Advisories" : "Titles"}</th><th class="r">Results</th><th class="r">Files</th></tr></thead><tbody>${outRows}</tbody></table></div></div></details>`
      : noneGroup("Outside the change", "Results on lines this change did not touch. None in this review.")
  }
${
    dropped.length > 0
      ? `<details class="group" id="dropped"><summary><span class="g-title">Scanner results the reviewer dismissed<small>The reviewer checked each one against the code and gave a reason.</small></span><span class="g-n">${dropped.length}</span></summary><div class="group-body"><div class="tablewrap"><table class="t stack"><thead><tr><th>Rule</th><th>Where</th><th>Why it was dismissed</th></tr></thead><tbody>${droppedRows}</tbody></table></div></div></details>`
      : noneGroup("Scanner results the reviewer dismissed", "No scanner result was dismissed.")
  }
${
    lowConfidence.length > 0
      ? `<details class="group" id="low-confidence"><summary><span class="g-title">Below the confidence floor<small>Items below the confidence floor for their lens.</small></span><span class="g-n">${lowConfidence.length}</span></summary><div class="group-body"><div class="tablewrap"><table class="t stack"><thead><tr><th>File</th><th>Item</th><th class="r">Confidence</th><th class="r">Floor</th><th>Note</th></tr></thead><tbody>${lowRows}</tbody></table></div></div></details>`
      : ""
  }
</div>
</section>`;

  // ---------- what was reviewed ----------
  const byFileRanges = new Map<string, typeof inventory>();
  for (const r of inventory) byFileRanges.set(r.path, [...(byFileRanges.get(r.path) ?? []), r]);

  let prevPath: string | null = null;
  const mapCells = inventory
    .map((x) => {
      const gap = prevPath !== null && prevPath !== x.path ? " gap" : "";
      prevPath = x.path;
      const has = (findingsByFile.get(x.path) ?? []).some(([, f]) => f.line_number <= x.end && (f.line_end || f.line_number) >= x.start) ? " has" : "";
      const stateCls = !x.by || covDisplay.unexaminedKeys.has(`${x.path}:${x.start}-${x.end}`) ? "none" : "";
      const cls = `${stateCls}${gap}${has}`.trim();
      return `<i${cls ? ` class="${cls}"` : ""} title="${text(x.path)}:${x.start}${x.end > x.start ? `-${x.end}` : ""}"></i>`;
    })
    .join("");

  // Unexamined ranges grouped by file, from the shared displayCoverage helper.
  const unreadByFile = new Map<string, string[]>();
  for (const u of covDisplay.unexaminedRanges) {
    const label = `${u.start}${u.end > u.start ? `-${u.end}` : ""}`;
    unreadByFile.set(u.path, [...(unreadByFile.get(u.path) ?? []), label]);
  }
  const gapList = [...unreadByFile.entries()]
    .map(([p, spans]) => `<li><span class="p">${text(p)} <span class="muted">${text(spans.join(", "))}</span></span><span class="why none">not examined</span></li>`)
    .join("");

  // Missing entries from completion.missing for incomplete reviews (so nothing is dropped).
  const missingEntries = !complete ? (completion?.missing ?? ["no completion record"]) : [];

  // Build unified file list from display, coverage.files, and any file holding a finding.
  const fileOrder: { path: string; oldPath: string | null; status: string; adds: number | null; dels: number | null; note: string | null }[] = [];
  const seenFiles = new Set<string>();
  for (const f of input.display?.files ?? []) {
    seenFiles.add(f.path);
    const adds = f.additions ?? (f.hunks.length > 0 ? f.hunks.flatMap((h) => h.rows).filter((r) => r.kind === "add").length : null);
    const dels = f.deletions ?? (f.hunks.length > 0 ? f.hunks.flatMap((h) => h.rows).filter((r) => r.kind === "del").length : null);
    fileOrder.push({ path: f.path, oldPath: f.old_path, status: f.status, adds, dels, note: f.note });
  }
  for (const f of cov?.files ?? []) {
    if (seenFiles.has(f.path)) continue;
    seenFiles.add(f.path);
    fileOrder.push({ path: f.path, oldPath: f.oldPath, status: f.status, adds: null, dels: null, note: f.binary ? "binary file" : null });
  }
  for (const p of findingsByFile.keys()) {
    if (seenFiles.has(p)) continue;
    seenFiles.add(p);
    fileOrder.push({ path: p, oldPath: null, status: "modified", adds: null, dels: null, note: null });
  }

  const fileRows = fileOrder
    .map((f) => {
      const rs = byFileRanges.get(f.path) ?? [];
      const isUnexamined = (x: (typeof rs)[number]) => !x.by || covDisplay.unexaminedKeys.has(`${x.path}:${x.start}-${x.end}`);
      const ok = rs.filter((x) => !isUnexamined(x)).length;
      const st = rs.some(isUnexamined) ? "none" : "";
      const fs = findingsByFile.get(f.path) ?? [];
      const extra = [f.oldPath ? `renamed from ${f.oldPath}` : "", f.note ? f.note : ""].filter(Boolean).join("; ");
      const pm = f.adds !== null && f.dels !== null ? `<b>+${f.adds}</b> <em>-${f.dels}</em>` : `<span class="muted">${text(f.status)}</span>`;
      const cv = rs.length > 0 ? `${ok} of ${rs.length}` : "none";
      return `<div class="filerow"><span class="p">${text(f.path)}${extra ? ` <span class="muted">(${text(extra)})</span>` : ""}</span><span class="pm">${pm}</span><span class="cv ${st}">${cv}</span><span class="fn">${fs.length ? `<a href="#f${fs[0]![0]}">${plural(fs.length, "finding")}</a>` : "none"}</span></div>`;
    })
    .join("\n");

  const omittedFiles = input.display?.omitted_files ?? 0;
  const omittedFilesNote =
    omittedFiles > 0 ? `<p>Diffs for ${plural(omittedFiles, "other changed file")} are not listed in this report.</p>` : "";
  const baseShort = report.base.sha ? report.base.sha.slice(0, 12) : report.base.ref;
  const diffCmd = `git diff ${baseShort} -- <file>`;

  const covLines = cov ? fileCoverageLines(cov) : [];
  const modeText = reviewModeText(report);
  const coverageDetailItems: string[] = [];
  if (modeText) coverageDetailItems.push(`<p>Review mode: ${esc(modeText)}</p>`);
  if (completion) {
    if (wholeRepo) {
      coverageDetailItems.push(`<p>Scope: ${esc(wholeRepoCoverageSummary(completion))}.</p>`);
    }
    if (completion.trace_complete === false) {
      const who = completion.reviewer ? reviewerLabel(completion.reviewer.driver, input.specs) : "the reviewer";
      coverageDetailItems.push(`<p>Files the reviewer opened: ${wholeRepo ? "File reads were not recorded by this reviewer" : `not recorded by ${text(who)}`}.</p>`);
      coverageDetailItems.push(`<p>Reads outside the snapshot: not recorded by ${text(who)}.</p>`);
    } else if (cov) {
      coverageDetailItems.push(`<p>Files the reviewer opened: ${cov.files_read.length > 0 ? cov.files_read.map((p) => text(p)).join(", ") : "none"}.</p>`);
      if (cov.files_not_read.length > 0) {
        const label = notOpenedLabel(cov, wholeRepo);
        const notRead = wholeRepo ? text(formatWholeRepoUnopened(cov.files_not_read)) : cov.files_not_read.map((p) => text(p)).join(", ");
        coverageDetailItems.push(`<p>${label}: ${notRead}.</p>`);
      }
    }
    if (completion.refused?.length) {
      coverageDetailItems.push(`<p>Refused requests: ${completion.refused.map((r) => text(r)).join(", ")}.</p>`);
    }
  }
  if (covLines.length > 0) {
    coverageDetailItems.push(`<ul class="plain-list">${covLines.map((l) => `<li>${text(l)}</li>`).join("")}</ul>`);
  }
  if (wholeRepo && report.not_reviewed_paths.length > 0) {
    coverageDetailItems.push(`<p>Not reviewed: ${plural(report.not_reviewed_paths.length, "file")}, over 5 MB, links or unreadable: ${report.not_reviewed_paths.map((p) => text(p)).join(", ")}.</p>`);
  }

  const reviewedHeadingCount = !wholeRepo && totalRanges > 0
    ? ` <span class="n">${group(coveredRanges)} of ${group(totalRanges)} changed ranges</span>`
    : wholeRepo && completion
      ? completion.trace_complete === false
        ? ' <span class="n">risk-prioritized repository review</span>'
        : ` <span class="n">Opened ${group(cov!.files_read.length)} of ${group(cov!.files_read.length + cov!.files_not_read.length)} ${cov!.files_read.length + cov!.files_not_read.length === 1 ? "file" : "files"}</span>`
      : "";
  const mapBlock =
    !wholeRepo && inventory.length > 0
      ? `<p class="lead">A changed range is one run of changed lines in a file. Each square is one range, in file order.</p>
<div class="map" role="img" aria-label="${coveredRanges} ranges examined, ${unreadCount} not examined">${mapCells}</div>
<p class="legend"><span><i></i>Examined, ${group(coveredRanges)}</span>${unreadCount > 0 ? `<span><i class="none"></i>Not examined, ${group(unreadCount)}</span>` : ""}${findings.length > 0 ? `<span><i class="has"></i>Has a finding</span>` : ""}</p>`
      : "";

  const filesTotal = wholeRepo ? fileOrder.length + omittedFiles : Math.max(stats.files, fileOrder.length);
  const reviewed = `<section class="block" id="reviewed">
<h2>What was reviewed${reviewedHeadingCount}</h2>
${mapBlock}
<div class="groups">
${
    unreadCount > 0 && unreadByFile.size > 0
      ? `<details class="group" open><summary><span class="g-title">Not examined<small>${group(unreadCount)} ${unreadCount === 1 ? "range" : "ranges"} in ${plural(unreadByFile.size, "file")}. No finding can come from these lines.</small></span><span class="g-n">${group(unreadCount)}</span></summary><div class="group-body"><ul class="gaps">${gapList}</ul></div></details>`
      : ""
  }
${
    missingEntries.length > 0
      ? `<details class="group" id="missing" open><summary><span class="g-title">What did not finish<small>The completion record listed these gaps.</small></span><span class="g-n">${missingEntries.length}</span></summary><div class="group-body"><ul class="plain-list">${missingEntries.map((m) => `<li>${text(m)}</li>`).join("")}</ul></div></details>`
      : ""
  }
${
    fileOrder.length > 0 || omittedFiles > 0
      ? `<details class="group" id="files"><summary><span class="g-title">Every changed file<small>${plural(filesTotal, "file")}, +${group(stats.additions)} -${group(stats.deletions)}. The lines beside each finding come from these files.</small></span><span class="g-n">${group(filesTotal)}</span></summary><div class="group-body">${fileOrder.length > 0 ? `<div><div class="filehead"><span>File</span><span class="h-pm">Lines</span><span>Ranges examined</span><span>Findings</span></div>${fileRows}</div>` : ""}${omittedFilesNote}${!wholeRepo && baseShort ? `<p>The full diff is not in this page. Print one file with this command.</p>${cmdBox(diffCmd)}` : ""}</div></details>`
      : ""
  }
${
    coverageDetailItems.length > 0
      ? `<details class="group" id="coverage-details"><summary><span class="g-title">Coverage details<small>Per-file delivery labels and file opens.</small></span><span class="g-n">${covLines.length > 0 ? plural(covLines.length, "file") : "details"}</span></summary><div class="group-body">${coverageDetailItems.join("")}</div></details>`
      : ""
  }
</div>
</section>`;

  // ---------- the run ----------
  const kvItems: [string, string][] = [];
  if (wallMs > 0) kvItems.push(["Reviewer time", esc(formatDuration(wallMs))]);
  if (sessions.length > 0) {
    kvItems.push(["Sessions", group(sessions.length)]);
  } else if (completion?.contract === "openqodex-review-2" && completion.reviewer) {
    const [, runs] = turnsUnit(completion.reviewer.driver);
    kvItems.push([`${runs.charAt(0).toUpperCase()}${runs.slice(1)}`, group(completion.reviewer.usage.turns)]);
  } else if (completion?.contract === "openqodex-model-review-1") {
    kvItems.push(["Calls", group(completion.reviewer.calls)]);
  }

  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  if (completion?.contract === "openqodex-review-2" && completion.reviewer) {
    inputTokens = completion.reviewer.usage.input_tokens;
    outputTokens = completion.reviewer.usage.output_tokens;
  } else if (completion?.contract === "openqodex-model-review-1") {
    const answered = completion.attempts.filter((a) => a.usage !== null);
    if (answered.length > 0 && answered.every((a) => typeof a.usage?.inputTokens === "number")) {
      inputTokens = answered.reduce((n, a) => n + (a.usage?.inputTokens ?? 0), 0);
    }
    if (answered.length > 0 && answered.every((a) => typeof a.usage?.outputTokens === "number")) {
      outputTokens = answered.reduce((n, a) => n + (a.usage?.outputTokens ?? 0), 0);
    }
  }
  if (inputTokens !== null) kvItems.push(["Tokens in", group(inputTokens)]);
  if (outputTokens !== null) kvItems.push(["Tokens out", group(outputTokens)]);

  // Usage by step table when usage.json calls are supplied.
  const purposeOrder = [...new Set(usageCalls.map((c) => c.purpose).filter((p): p is string => typeof p === "string" && p.length > 0))];
  const usageRows = purposeOrder
    .map((p) => {
      const calls = usageCalls.filter((x) => x.purpose === p);
      const failed = calls.filter((x) => x.outcome !== "ok").length;
      const tin = calls.reduce((n, x) => n + (x.inputTokens ?? 0), 0);
      const tout = calls.reduce((n, x) => n + (x.outputTokens ?? 0), 0);
      return `<tr><td>${text(PURPOSE_NAMES[p] ?? cap(p))}</td><td class="r" data-h="Calls">${calls.length}</td><td class="r" data-h="Failed">${failed}</td><td class="r" data-h="Tokens in">${group(tin)}</td><td class="r" data-h="Tokens out">${group(tout)}</td></tr>`;
    })
    .join("");

  const timings = report.timings;
  const timingsNote = timings
    ? `<p>Before the reviewer: scanners ${fixed(timings.scan_ms / 1000, 1)} s${timings.graph_ms !== undefined ? `, code graph ${fixed(timings.graph_ms / 1000, 1)} s` : ""}. The whole run took ${esc(formatDuration(timings.total_ms))}.</p>`
    : "";

  const revSentence = reviewerSentence(report);
  const usageGroup =
    usageRows.length > 0
      ? `<details class="group"><summary><span class="g-title">Usage by step<small>${text(revSentence)}</small></span><span class="g-n">${plural(input.usage?.totals?.attempts ?? usageCalls.length, "call")}</span></summary><div class="group-body"><div class="tablewrap"><table class="t stack"><thead><tr><th>Step</th><th class="r">Calls</th><th class="r">Failed</th><th class="r">Tokens in</th><th class="r">Tokens out</th></tr></thead><tbody>${usageRows}</tbody></table></div>${timingsNote}</div></details>`
      : `<details class="group"><summary><span class="g-title">Reviewer<small>${text(revSentence)}</small></span><span class="g-n">details</span></summary><div class="group-body"><p>${text(revSentence)}</p>${timingsNote}</div></details>`;

  const summaryGroup =
    report.summary && report.summary.trim() !== ""
      ? `<details class="group" id="summary"><summary><span class="g-title">Reviewer summary<small>Written by the reviewer about this change.</small></span><span class="g-n">summary</span></summary><div class="group-body"><p>${prose(report.summary)}</p></div></details>`
      : "";

  const seatsGroup =
    report.seats && report.seats.length > 0
      ? `<details class="group" id="reviewers"><summary><span class="g-title">Reviewers<small>${text(seatsHeading(report.seats))}</small></span><span class="g-n">${report.seats.length}</span></summary><div class="group-body"><ul class="plain-list">${report.seats.map((s) => `<li>${text(seatDetailLine(s))}</li>`).join("")}</ul></div></details>`
      : "";

  const disagreements = disagreementsOf(report);
  const disagreementsGroup =
    disagreements.length > 0
      ? `<details class="group" id="disagreements"><summary><span class="g-title">Disagreements<small>Candidates one reviewer raised and another dismissed.</small></span><span class="g-n">${disagreements.length}</span></summary><div class="group-body"><ul class="plain-list">${disagreements.map((d) => `<li>${text(disagreementLine(d))}</li>`).join("")}</ul></div></details>`
      : "";

  const scannerRows = ran
    .map(
      (s) =>
        `<tr><td class="m">${text(s.scanner)}</td><td class="m" data-h="Version">${text(s.version ?? "")}</td><td class="r" data-h="Found">${s.rawCount}</td><td class="r" data-h="On changed lines">${s.keptCount}</td><td class="r" data-h="Time">${fixed((s.durationMs || 0) / 1000, 1)} s</td></tr>`,
    )
    .join("");
  const outScannerLines = scannersOut.map((s) => `${text(s.scanner)}: ${text(s.reason || word(s.status, SCANNER_STATUS_WORDS))}`);
  const scannersGroup = `<details class="group" id="scanners"><summary><span class="g-title">Scanners<small>${esc(coverageLine(scanners))}.</small></span><span class="g-n">${scanners.length}</span></summary><div class="group-body">${ran.length > 0 ? `<div class="tablewrap"><table class="t stack"><thead><tr><th>Scanner</th><th>Version</th><th class="r">Found</th><th class="r">On changed lines</th><th class="r">Time</th></tr></thead><tbody>${scannerRows}</tbody></table></div>` : ""}${idle.length > 0 ? `<p>Nothing to check: ${idle.map((s) => text(s.scanner)).join(", ")}.</p>` : ""}${outScannerLines.length > 0 ? `<p>Did not run: ${outScannerLines.join("; ")}.</p>` : ""}</div></details>`;

  let blastGroup = "";
  if (impactRan && impact && impactData) {
    const touchedByFile = new Map<string, string[]>();
    for (const id of impact.touched) {
      const s = impactData.symbols.get(id);
      if (s) touchedByFile.set(s.file, [...(touchedByFile.get(s.file) ?? []), s.name]);
    }
    const touchedTop = [...touchedByFile.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).slice(0, 8);
    const touchedTable =
      touchedTop.length > 0
        ? `<div class="tablewrap"><table class="t stack"><thead><tr><th>File with the most touched symbols</th><th class="r">Symbols</th><th>Names</th></tr></thead><tbody>${touchedTop
            .map(
              ([p, names]) =>
                `<tr><td class="m">${text(p)}</td><td class="r" data-h="Symbols">${names.length}</td><td class="m">${text(names.slice(0, 5).join(", "))}${names.length > 5 ? ` and ${names.length - 5} more` : ""}</td></tr>`,
            )
            .join("")}</tbody></table></div>${touchedByFile.size > 8 ? `<p>${touchedByFile.size - 8} more files hold touched symbols.</p>` : ""}`
        : "<p>No touched symbol in a tracked language file.</p>";
    blastGroup = `<details class="group" id="blast"><summary><span class="g-title">Blast radius<small>${plural(impact.touched.length, "symbol")} touched, ${impactData.removed.length} removed, ${impact.unknown?.floor ? "at least " : ""}${plural(impactData.callers, "caller")} in ${plural(impactData.files, "file")}.${impact.unknown?.floor ? " A floor: the code graph could not see some calls." : ""}</small></span><span class="g-n">risk ${text(impact.risk ?? "none")}</span></summary><div class="group-body">${touchedTable}</div></details>`;
  } else if (impact && impact.status !== "off") {
    const why = (impact.reasons ?? []).map((r) => text(r)).join("; ") || text(impact.status);
    blastGroup = `<details class="group" id="blast"><summary><span class="g-title">Blast radius<small>Not traced: ${why}.</small></span><span class="g-n">${text(impact.status)}</span></summary><div class="group-body"><p>The code graph was ${text(impact.status)}: ${why}.</p></div></details>`;
  }

  const notesGroup =
    report.notes && report.notes.length > 0
      ? `<details class="group" id="notes"><summary><span class="g-title">Notes<small>${text(report.notes[0])}</small></span><span class="g-n">${report.notes.length}</span></summary><div class="group-body">${report.notes.map((n) => `<p>${text(n)}</p>`).join("")}</div></details>`
      : "";

  const runSection = `<section class="block" id="run">
<h2>The run</h2>
${kvItems.length > 0 ? `<dl class="kv">${kvItems.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>` : ""}
<div class="groups">
${usageGroup}
${summaryGroup}
${seatsGroup}
${disagreementsGroup}
${scannersGroup}
${blastGroup}
${notesGroup}
</div>
</section>`;

  const header = `<header class="top wrap"><span class="brand">${MARK_SVG}OpenQodex</span><span class="kind">review</span><span class="meta">${shortId(report.change_id)} against ${text(report.base.ref)}. ${plural(stats.files, "file")}, +${group(stats.additions)} -${group(stats.deletions)}. ${when(report.generated_at)}</span></header>`;

  const byVersion = input.version ? ` by openqodex ${text(input.version)}` : "";
  const body = `${header}
<main>
<div class="wrap">
${hero}
${value}
${repoStrip(input.history)}
</div>
<div class="zone">
${bar}
<div class="wrap">
${findingsBlock}
</div>
</div>
<div class="wrap">
${uncheckedSection}
${notCounted}
${reviewed}
${runSection}
</div>
</main>
<footer><div class="wrap">
<p>report.md, report.json and report.sarif are beside this file. Print a finding by number: <code>openqodex findings 1,3</code></p>
<p>This page is one file on your disk. It runs one built-in script and makes no outside request.</p>
<p>Written${byVersion}. Report schema version ${num(report.version || 1)}.</p>
<p class="made">Made by Qodex: <a href="${esc(CLOSING_URL)}" rel="noreferrer">review on every pull request</a>.</p>
</div></footer>`;

  return buildPage(`OpenQodex review: ${stateWord}`, body, { reportPath: input.reportMd, withScript: true });
}

export type UnavailableSentTo = { seat?: string; hosts: readonly string[]; keyless?: readonly string[] };
export type UnavailableOffer = { label: string; command: string; note: string };

// The page of a review that never started: no reviewer could. It is not a
// review and says so; the unchecked scanner candidates are in their own file.
export function renderUnavailableHtml(input: { changeId: string; reasons: string[]; candidatesPath: string; fallback: string; fallbackNote?: string; offer?: UnavailableOffer; version: string; sentTo?: readonly UnavailableSentTo[] }): string {
  const sentLines = (input.sentTo ?? [])
    .filter((entry) => entry.hosts.length > 0)
    .map((entry) => {
      const phrase = `Sent ${sentToPhrase(entry.hosts, entry.keyless)}.`;
      return entry.seat ? `${entry.seat}: ${phrase}` : phrase;
    });
  const sentGroup =
    sentLines.length > 0
      ? `<details class="group" open><summary><span class="g-title">Code sent to<small>Providers contacted before the run stopped.</small></span><span class="g-n">${sentLines.length}</span></summary><div class="group-body"><ul class="plain-list">${sentLines.map((l) => `<li>${text(l)}</li>`).join("")}</ul></div></details>`
      : "";
  const offerBlock = input.offer
    ? `<div class="next"><span class="next-label">${text(input.offer.label)} is ready here, but this project's reviewer list does not name it. Run a one-time separate review:</span><div class="cmd"><code>${text(input.offer.command)}</code></div><p class="sub">${text(input.offer.note)}</p></div>\n`
    : "";
  const fallbackNoteHtml = input.fallbackNote ? `<p class="sub">${text(input.fallbackNote)}</p>` : "";
  const body = `<header class="top wrap"><span class="brand">${MARK_SVG}OpenQodex</span><span class="kind">unavailable</span><span class="meta">${shortId(input.changeId)}</span></header>
<main>
<div class="wrap">
<section class="hero">
<p class="state tone-fail"><i></i>Full review unavailable</p>
<h1>No reviewer could start. <span>This is not a review of the change.</span></h1>
<p class="sub">Unchecked scanner candidates are saved beside this file.</p>
${offerBlock}<div class="next"><span class="next-label">Review with the agent you are in instead:</span><div class="cmd"><code>${text(input.fallback)}</code></div>${fallbackNoteHtml}</div>
</section>
<section class="block">
<h2>Why it could not start</h2>
<div class="groups">
<details class="group" open><summary><span class="g-title">Reasons<small>Every configured reviewer failed or could not start.</small></span><span class="g-n">${input.reasons.length}</span></summary><div class="group-body"><ul class="plain-list">${input.reasons.map((r) => `<li>${text(r)}</li>`).join("")}</ul></div></details>
<details class="group" open><summary><span class="g-title">Unchecked scanner candidates<small>No reviewer checked these scanner results.</small></span><span class="g-n">file</span></summary><div class="group-body"><p><code>${text(input.candidatesPath)}</code></p></div></details>
${sentGroup}
</div>
</section>
</div>
</main>
<footer><div class="wrap">
<p>Written by openqodex ${text(input.version)}.</p>
<p>This page is one file on your disk. It runs no script and makes no outside request.</p>
<p class="made">Made by Qodex: <a href="${esc(CLOSING_URL)}" rel="noreferrer">review on every pull request</a>.</p>
</div></footer>`;
  return buildPage("OpenQodex review: unavailable", body, { withScript: false });
}
