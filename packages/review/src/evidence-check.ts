import { z } from "zod";
import { lineFragments, FIELD_SENTENCE_LIMITS, FINDER_CONFIDENCE_FLOOR, HUNK_CONTEXT_ROWS, diffEntry, diffHunks, diffIndex, isActionableVerdict, isDeclaredDesign, isTestFile, lengthNotes, plainTextErrors, proseErrors, reconstructOldText, ruleProblem, scannerCategory, scannerTerms, sentences } from "@openqodex/core";
import type { Change, EvidenceCitation, FindAnswer, FindCandidate, FindPass, HunkRef, ImpactSummary, ImpactSymbol, InstructionFile, ReviewUnit, ScanResult, VerifyAnswer, VerifyBatch, VerifyCandidate, VerifyEffect, VerifyVerdict } from "@openqodex/core";

import type { FragmentRead as SnapshotText } from "./line-fragments.js";

// Oversized neighbours are gaps in the window, never evidence that the
// whole file is binary. A quote cannot bridge a row we could not check.
const quoteLines = (read: SnapshotText, path: string, from: number, to: number): { rows: (string | null)[]; error: string | null } => {
  try {
    if (read.readRows) {
      const rows = read.readRows(path, from, to, 200 * 1024);
      if (rows === null) return { rows: [], error: "the file is not a text file in the snapshot" };
      return { rows: [...rows].map((row) => row.text?.replace(/\n$/, "") ?? null), error: null };
    }
    const raw = read(path);
    if (raw === null) return { rows: [], error: "the file is not a text file in the snapshot" };
    const rows = raw.split("\n");
    if (rows.at(-1) === "") rows.pop();
    return { rows: rows.slice(from - 1, to).map((row) => Buffer.byteLength(row, "utf8") > 200 * 1024 ? null : row), error: null };
  } catch { return { rows: [], error: "the file could not be read in the snapshot" }; }
};
const citedLineError = (read: SnapshotText, path: string, line: number): string | null => {
  if (read.lineCount) {
    const count = read.lineCount(path);
    return count === null ? "the file is not a text file in the snapshot" : line > count ? "the cited line is past the end of the file" : null;
  }
  const window = quoteLines(read, path, line, line);
  return window.error ?? (window.rows.length === 0 ? "the cited line is past the end of the file" : null);
};
const normal = (text: string) => text.replace(/\s+/g, " ").trim();
const line = z.number().int().min(1);
const severity = z.enum(["critical", "major", "minor", "nitpick", "info"]);
const category = z.enum(["bug", "security", "performance", "maintainability", "style"]);
const citation = z.object({ file_path: z.string().min(1), line_number: line, quote: z.string().min(1), removed: z.literal(true).optional() });
const candidate = z.object({ severity, category, confidence: z.number().min(FINDER_CONFIDENCE_FLOOR).max(1), file_path: z.string().min(1), line_number: line, line_end: line.optional(), title: z.string().min(1), claim: z.string().min(1), evidence: z.array(citation).min(1).max(3), lens: z.string().nullable().optional() });
// A summary that is no text decides nothing, so it is left out, never sent back.
const findSchema = z.object({ version: z.literal("find-3"), change_id: z.string(), unit: z.string(), examined: z.array(z.string()), summary: z.string().optional().catch(undefined), candidates: z.array(candidate) });
// The fields a verifier may leave out, or give as null. A wrong label for the
// disproved step decides nothing, and a quote without its parts is no quote.
const said = <T extends z.ZodType>(schema: T) => schema.nullish().transform((value) => value ?? undefined);
const causeFields = {
  cause: said(z.enum(["this_change", "already_there", "cannot_tell"])),
  cause_evidence: z.object({ file_path: z.string().min(1), line_number: line, side: z.enum(["base", "head"]), quote: z.string() }).optional().catch(undefined),
  disproved_step: z.enum(["trigger", "path", "wrong_result"]).optional().catch(undefined),
  only_implementation: said(z.boolean()),
  same_fix: said(z.string()),
};
// A word that is none of these is asked for again with its candidate alone.
const effect = z.enum(["wrong_result", "written_rule", "weak_check", "reader_only", "none"]).optional().catch(undefined);
const verdict = z.object({ id: z.string().min(1), verdict: z.enum(["confirmed", "refuted", "unresolved"]), reason: z.string().min(1), duplicate_of: z.string().nullable().optional(), severity, category, confidence: z.number().min(0).max(1), file_path: z.string().min(1), line_number: line, line_end: line.optional(), title: z.string(), problem: z.string(), consequence: z.string(), fix: z.string(), suggested_change: z.string().nullable().optional(), tier: z.enum(["finding", "observation"]), effect, rule: z.object({ file: z.string().min(1), heading: z.string().min(1).nullable().default(null), quote: z.string().min(1) }).nullable().optional(), relied_on: z.array(z.object({ file_path: z.string().min(1), line_number: line })).nullable().optional(), ...causeFields });
const verifySchema = z.object({ version: z.literal("verify-2"), change_id: z.string(), verdicts: z.array(verdict) });
const sameChange = (id: string, change: Change) => id === change.id || id === change.shortId;
const shapeErrors = (error: z.ZodError) => error.issues.map((e) => `${e.path.join(".")}: ${e.message}`.replace(/\s*\n\s*/g, " "));

// The lines this change took out of a file within two of an old line, each with
// the number it had. Null when they are too long to check.
function removedNear(path: string, line: number, change: Change): { line: number; text: string }[] | null {
  const now = diffEntry(change, path)?.path ?? change.files.find((f) => f.oldPath === path)?.path;
  let oldLine = 0;
  const removed: { line: number; text: string }[] = [];
  let skipped = false;
  for (const hunk of now ? diffHunks(change, now, { start: Math.max(1, line - 2), end: line + 2, side: "old" }, 512 * 1024, { onLimit: () => { skipped = true; } }) : []) for (const row of hunk.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(row);
    if (header) { oldLine = Number(header[1]); continue; }
    if (oldLine === 0) continue;
    if (row.startsWith("-")) {
      if (Math.abs(oldLine - line) <= 2) removed.push({ line: oldLine, text: row.slice(1) });
      oldLine++;
    } else if (row.startsWith(" ")) oldLine++;
    else if (!row.startsWith("+") && !row.startsWith("\\")) oldLine = 0;
  }
  return skipped ? null : removed;
}
const holdsQuote = (rows: readonly { text: string }[], quote: string): boolean => normal(rows.map((row) => row.text).join(" ")).includes(quote);

export function checkEvidence(c: EvidenceCitation, snapshotText: SnapshotText, change: Change): string | null {
  const at = `${c.file_path}:${c.line_number}${c.removed ? " (removed)" : ""}`.replace(/[\r\n]/g, " ");
  const quote = normal(c.quote);
  if (quote === "") return `evidence ${at}: the quote is empty`;
  if (c.removed) {
    const removed = removedNear(c.file_path, c.line_number, change);
    if (removed === null) return `evidence ${at}: the removed lines cannot be checked within the 512 KB byte budget; cite evidence from another line`;
    return holdsQuote(removed, quote) ? null : `evidence ${at}: the quote is not in the removed lines of this file's diff`;
  }
  const from = Math.max(1, c.line_number - 2);
  const to = c.line_number + 2;
  // Beside lines over the row bound, the short rows are matched first, from
  // a bounded cache, so many citations there never read the long line.
  const long = snapshotText.longLines && snapshotText.byteLines ? snapshotText.longLines(c.file_path, from, to).filter((l) => l.bytes > 200 * 1024).map((l) => l.line) : [];
  if (long.length) {
    let count = 0;
    let next = from;
    const windows: ReturnType<typeof quoteLines>[] = [];
    for (const line of [...long, to + 1]) {
      if (line > next) {
        const window = shortLines(snapshotText, c.file_path, next, Math.min(to, line - 1));
        if (window.error) return `evidence ${at}: ${window.error}`;
        count += window.rows.length;
        windows.push(window);
      }
      if (line <= to) count++;
      next = line + 1;
    }
    // The end of the file is checked before any row can match.
    if (c.line_number - from >= count) return `evidence ${at}: the cited line is past the end of the file`;
    for (const window of windows) {
      const groups = [""];
      for (const row of window.rows) {
        if (row === null) groups.push("");
        else groups[groups.length - 1] += ` ${row}`;
      }
      if (groups.some((group) => normal(group).includes(quote))) return null;
    }
    const found = streamMatch(snapshotText, c.file_path, from, to, quote);
    if (found === "error") return `evidence ${at}: the file could not be read in the snapshot`;
    return found === "match" ? null : `evidence ${at}: the quote is not within two lines of the cited line`;
  }
  const window = quoteLines(snapshotText, c.file_path, from, to);
  if (window.error) return `evidence ${at}: ${window.error}`;
  if (c.line_number - from >= window.rows.length) return `evidence ${at}: the cited line is past the end of the file`;
  if (window.rows.some((row) => row === null)) {
    // Keep only enough normalised text to match this quote across fragment
    // boundaries. Checking evidence never grants whole-line read coverage.
    if (snapshotText.byteLines) {
      const found = streamMatch(snapshotText, c.file_path, from, to, quote);
      if (found === "error") return `evidence ${at}: the file could not be read in the snapshot`;
      if (found === "match") return null;
    } else {
      const raw = snapshotText(c.file_path);
      if (raw !== null && normal(raw.split("\n").slice(from - 1, to).join(" ")).includes(quote)) return null;
    }
  }
  const groups = [""];
  for (const row of window.rows) {
    if (row === null) groups.push("");
    else groups[groups.length - 1] += ` ${row}`;
  }
  const matches = groups.some((group) => normal(group).includes(quote));
  return matches ? null : `evidence ${at}: the quote is not within two lines of the cited line`;
}

// Matches `quote` against rows `from` to `to`, fragment by fragment, keeping
// only a tail as long as the quote. No line is ever held whole. One stream
// answers every expected citation that shares a long line with this one, and
// the answers are kept, so many citations of one long line read it once.
function streamMatch(read: SnapshotText, path: string, from: number, to: number, quote: string): StreamResult {
  const known = streamed(read);
  const key = streamKey(path, from, to, quote);
  const kept = known.results.get(key);
  if (kept) return kept;
  const long = new Set((read.longLines?.(path, from, to) ?? []).map((l) => l.line));
  const shares = (w: Window) => w.path === path && (read.longLines?.(path, w.from, w.to) ?? []).some((l) => long.has(l.line));
  const wanted = [{ path, from, to, quote }, ...known.expected.filter((w) => shares(w) && !known.results.has(streamKey(w.path, w.from, w.to, w.quote)))];
  const results = streamWindows(read, path, wanted);
  wanted.forEach((w, i) => remember(known, streamKey(w.path, w.from, w.to, w.quote), results[i]!));
  return results[0]!;
}

type StreamResult = "match" | "none" | "error";
type Window = { path: string; from: number; to: number; quote: string };
const streamKey = (path: string, from: number, to: number, quote: string) => `${path}\0${from}\0${to}\0${quote}`;

// Streams the union of the windows once. Each window keeps its own tail,
// fed only by its own rows, so each answer equals a stream of its rows alone.
function streamWindows(read: SnapshotText, path: string, windows: Window[]): StreamResult[] {
  const state = windows.map((w) => ({ w, tail: "", result: "none" as StreamResult }));
  const first = Math.min(...windows.map((w) => w.from));
  const last = Math.max(...windows.map((w) => w.to));
  let at = first;
  try {
    for (const { line, source } of read.byteLines!(path, first, last)) {
      at = line;
      const open = state.filter((s) => s.result === "none" && line >= s.w.from && line <= s.w.to);
      if (!open.length) continue;
      for (const fragment of lineFragments(source)) {
        for (const s of open) if (s.result === "none") {
          s.tail = (s.tail + fragment.text).replace(/\s+/g, " ");
          if (s.tail.includes(s.w.quote)) s.result = "match";
          else s.tail = s.tail.slice(-s.w.quote.length);
        }
        if (open.every((s) => s.result !== "none")) break;
      }
      for (const s of open) s.tail = (s.tail + " ").replace(/\s+/g, " ").slice(-s.w.quote.length);
    }
  } catch { return state.map((s) => s.result === "match" || s.w.to < at ? s.result : "error"); }
  return state.map((s) => s.result);
}

// Per reader: the citations an answer is about to check, and the streamed
// answers, kept up to about this many bytes of keys; the oldest go first.
const STREAMED_BYTES = 16 * 1024 * 1024;
const streams = new WeakMap<object, { expected: Window[]; results: Map<string, StreamResult>; bytes: number }>();
function streamed(read: SnapshotText) {
  let known = streams.get(read);
  if (!known) { known = { expected: [], results: new Map(), bytes: 0 }; streams.set(read, known); }
  return known;
}
function remember(known: ReturnType<typeof streamed>, key: string, result: StreamResult): void {
  if (known.results.has(key)) return;
  known.results.set(key, result);
  known.bytes += key.length * 2;
  for (const [old] of known.results) {
    if (known.bytes <= STREAMED_BYTES || old === key) break;
    known.results.delete(old);
    known.bytes -= old.length * 2;
  }
}

// Names the citations an answer holds, so the first long-line stream for
// one of them answers the others that share its long line.
function expectCitations(read: SnapshotText, citations: EvidenceCitation[]): void {
  streamed(read).expected = citations.filter((c) => !c.removed && normal(c.quote) !== "").map((c) => ({ path: c.file_path, from: Math.max(1, c.line_number - 2), to: c.line_number + 2, quote: normal(c.quote) }));
}

// The short rows beside a long line, kept per reader up to about this many
// bytes; the oldest windows go first.
const SHORT_ROWS_BYTES = 16 * 1024 * 1024;
const shortRows = new WeakMap<object, { windows: Map<string, ReturnType<typeof quoteLines>>; bytes: number }>();
const windowBytes = (window: ReturnType<typeof quoteLines>) => window.rows.reduce((n, row) => n + (row?.length ?? 0) * 2 + 16, 64);
function shortLines(read: SnapshotText, path: string, from: number, to: number): ReturnType<typeof quoteLines> {
  let known = shortRows.get(read);
  if (!known) { known = { windows: new Map(), bytes: 0 }; shortRows.set(read, known); }
  const key = `${path}\0${from}\0${to}`;
  let window = known.windows.get(key);
  if (!window) {
    window = quoteLines(read, path, from, to);
    known.windows.set(key, window);
    known.bytes += windowBytes(window);
    for (const [old, kept] of known.windows) {
      if (known.bytes <= SHORT_ROWS_BYTES || old === key) break;
      known.windows.delete(old);
      known.bytes -= windowBytes(kept);
    }
  }
  return window;
}

// The bytes the short-row cache holds for one reader, for tests.
export function evidenceCacheBytes(read: SnapshotText): number {
  return shortRows.get(read)?.bytes ?? 0;
}

// Whether a candidate sits in or beside a hunk (on a context row the brief
// shows), or cites one: a removed line inside a deletion's old range, or any
// file of a digest unit.
function namesHunk(c: FindCandidate, id: string, unit: ReviewUnit, change: Change): boolean {
  if (unit.digest?.id === id) return unit.files.includes(c.file_path) || c.evidence.some((e) => unit.files.includes(e.file_path));
  const h: HunkRef | undefined = unit.hunks.find((h) => h.id === id);
  if (!h) return false;
  const oldPath = change.files.find((f) => f.path === h.path)?.oldPath;
  const near = (from: number, to: number) => from <= h.end + HUNK_CONTEXT_ROWS && to >= h.start - HUNK_CONTEXT_ROWS;
  const old = h.old ?? (typeof h.deletion === "object" ? [h.deletion.oldStart, h.deletion.oldEnd] : null);
  if (c.file_path === h.path && near(c.line_number, c.line_end ?? c.line_number)) return true;
  return c.evidence.some((e) => e.removed
    // A deletion with no old range accepts any removed line of its file.
    ? (e.file_path === h.path || e.file_path === oldPath) && (old ? e.line_number >= old[0] && e.line_number <= old[1] : Boolean(h.deletion))
    : e.file_path === h.path && near(e.line_number, e.line_number));
}

export type RejectedEvidence = { candidate: FindCandidate; errors: string[]; reasons: string[] };
// The finder gets all errors for correction. Only `answerErrors` reject the whole answer.
// `unsupported`: the hunks where every candidate failed its checks, or null.
// The finder saw something there that nobody can judge, so they do not count as
// read: callers ask for a correction and can keep valid findings as a fallback.
// `notes`: the claims' length notes (lengthNotes), never a reason to reject.
export function checkFindAnswer(value: unknown, unit: ReviewUnit, change: Change, snapshotText: SnapshotText, lenses: readonly string[] = [], opts?: { pass?: FindPass }): { answer: FindAnswer; errors: string[]; notes: string[]; answerErrors: string[]; unsupported: { hunks: string[]; error: string } | null; rejected: RejectedEvidence[]; parsed: boolean } {
  const parsed = findSchema.safeParse(value);
  if (!parsed.success) return { answer: { version: "find-3", change_id: change.id, unit: unit.id, examined: [], candidates: [] }, errors: shapeErrors(parsed.error), notes: [], answerErrors: shapeErrors(parsed.error), unsupported: null, rejected: [], parsed: false };
  const answer = parsed.data;
  const deep = opts?.pass === "deep";
  const errors: string[] = [];
  const notes: string[] = [];
  if (!sameChange(answer.change_id, change)) errors.push(`change_id: use ${change.shortId}`);
  if (answer.unit !== unit.id) errors.push(`unit: use ${unit.id}`);
  const all = unit.digest
    ? [{ id: unit.digest.id, path: unit.files[0], start: 0, end: 0, exempt: unit.hunks.length > 0 && unit.hunks.every((h) => h.exempt) }]
    : unit.hunks;
  const required = all.filter((h) => !h.exempt);
  // `examined` is the finder's account of every required hunk; the delivery check
  // proves each one reached it. Membership checks run against all unit hunks so
  // a diligent finder that lists an exempt hunk passes with zero errors.
  // The optional deep pass skips the full-coverage examined check because Pass 1
  // already proved complete hunk coverage for this unit.
  if (!deep) {
    for (const h of required) if (!answer.examined.includes(h.id)) errors.push(`hunk ${h.id} of ${h.path}:${h.start}-${h.end} was not examined`);
  }
  for (const id of new Set(answer.examined.filter((id, i) => answer.examined.indexOf(id) !== i))) errors.push(`examined: hunk ${id} is listed more than once`);
  for (const id of answer.examined) if (!all.some((h) => h.id === id)) errors.push(`hunk ${id} is not in unit ${unit.id}`);
  const validCandidates: FindCandidate[] = [];
  const rejected: RejectedEvidence[] = [];
  expectCitations(snapshotText, answer.candidates.flatMap((c) => c.evidence));
  answer.candidates.forEach((c, i) => {
    if (c.lens && !lenses.includes(c.lens)) c.lens = null;
    // The verifier's brief pastes the title and the claim on one line each.
    const titleErrors = plainTextErrors(`candidates[${i}].title`, c.title);
    const claimErrors = plainTextErrors(`candidates[${i}].claim`, c.claim);
    const candidateErrors = [...titleErrors, ...claimErrors];
    const reasons: string[] = [];
    if (titleErrors.length) reasons.push("invalid title");
    if (claimErrors.length) reasons.push("invalid claim");
    notes.push(...lengthNotes(`candidates[${i}].claim`, c.claim, FIELD_SENTENCE_LIMITS.problem));
    if (!change.files.some((f) => f.path === c.file_path && f.status === "deleted")) {
      const error = citedLineError(snapshotText, c.file_path, c.line_number);
      if (error) {
        candidateErrors.push(`candidates[${i}].file_path: ${c.file_path}: ${error}`);
        reasons.push("invalid location");
      }
    }
    if (c.line_end !== undefined && c.line_end < c.line_number) {
      candidateErrors.push(`candidates[${i}].line_end: it is before line_number`);
      reasons.push("reversed line range");
    }
    let badEvidence = false;
    for (const e of c.evidence) {
      const error = checkEvidence(e, snapshotText, change);
      if (error) {
        candidateErrors.push(`candidates[${i}]: ${error}`);
        badEvidence = true;
      }
    }
    if (badEvidence) reasons.push("evidence not found");
    if (candidateErrors.length) rejected.push({ candidate: c, errors: candidateErrors, reasons });
    else validCandidates.push(c);
  });
  // A rejected candidate never reaches the verifier, so its hunks need another.
  const names = (c: FindCandidate, id: string) => namesHunk(c, id, unit, change);
  const open = required.map((h) => h.id).filter((id) => rejected.some((r) => names(r.candidate, id)) && !validCandidates.some((c) => names(c, id)));
  const unsupported = open.length > 0 ? { hunks: open, error: `every candidate raised on ${open.join(", ")} failed a check` } : null;
  return { answer, errors: [...errors, ...(unsupported ? [unsupported.error] : []), ...rejected.flatMap((r) => r.errors)], notes, answerErrors: errors, unsupported, rejected, parsed: true };
}

// Prose files and comment syntax by file kind, matching neighbourhood.ts.
const PROSE = /\.(?:md|markdown|mdx|txt|text|rst|adoc|asciidoc|org)$|(?:^|\/)(?:LICEN[CS]E|COPYING|NOTICE|AUTHORS|CHANGELOG|README)(?:\.[^/]*)?$/i;
const SLASH_COMMENTS = /\.(?:[cm]?[jt]sx?|java|kts?|scala|groovy|go|rs|swift|c|cc|cpp|cxx|h|hh|hpp|cs|php|dart|mm|proto|zig|sol)$/i;
const HASH_COMMENTS = /\.(?:py|pyi|rb|sh|bash|zsh|fish|pl|pm|r|ex|exs|nim|cr|jl|ps1|tcl|mk|cmake|ya?ml|toml|ini|cfg|conf|properties|env)$|(?:^|\/)(?:Makefile|Dockerfile|Rakefile|Gemfile|\.env(?:\.[^/]*)?)$/i;
const UNQUOTED_VALUE_CONFIG = /\.(?:ya?ml|ini|cfg|conf|properties|env)$|(?:^|\/)\.env(?:\.[^/]*)?$/i;
const DASH_COMMENTS = /\.(?:sql|lua|hs|elm)$/i;
const HTML_COMMENTS = /\.(?:html?|xml|svg|vue|svelte)$/i;
const PYTHON_FILE = /\.pyi?$/i;
const JS_TS_FILE = /\.[cm]?[jt]sx?$/i;
const GO_FILE = /\.go$/i;
const TRIPLE_DOUBLE = /\.(?:py|pyi|java|kts?|scala|groovy|swift|cs|dart)$/i;
const TRIPLE_SINGLE = /\.(?:py|pyi|groovy|dart)$/i;
const PY_DOCSTRING_OPEN = /^\s*(?:[rRuUfFbB]{0,2})("""|''')/;
const PY_CONT_END = /(?:[=([{,+\\]|\b(?:return|yield|raise|assert))\s*$/;
const REASON_REF = /(?<![A-Za-z0-9_./\\-])([A-Za-z0-9_./\\-]*[A-Za-z0-9_][A-Za-z0-9_./\\-]*):(\d+)\b/g;
const REASON_QUOTES = /"([^"\r\n]+)"|`([^`\r\n]+)`|(?<![A-Za-z0-9_])'([^'\r\n]+)'(?![A-Za-z0-9_])/g;
const COMMENT_LOOKBACK = 50;

function findTripleClose(row: string, start: number, delim: '"""' | "'''"): number {
  let i = start;
  while (i < row.length) {
    if (row[i] === "\\") { i += 2; continue; }
    if (row.startsWith(delim, i)) return i;
    i++;
  }
  return -1;
}

// Extracts only the comment portions of lines in `rows`. Tracks multi-line
// block comments, multi-line strings (template literals and triple-quoted
// strings) and standalone Python docstrings from `rows[0]` so a line inside a
// comment is recognized and a line inside a multi-line string is not.
function commentRowsOf(path: string, rows: (string | null)[], scanFrom: number): (string | null)[] {
  const slash = SLASH_COMMENTS.test(path);
  const hash = HASH_COMMENTS.test(path);
  const dash = DASH_COMMENTS.test(path);
  const html = HTML_COMMENTS.test(path);
  if (!slash && !hash && !dash && !html) return [];
  const python = PYTHON_FILE.test(path);
  const jsTs = JS_TS_FILE.test(path);
  const go = GO_FILE.test(path);
  const tripleDouble = TRIPLE_DOUBLE.test(path);
  const tripleSingle = TRIPLE_SINGLE.test(path);
  // A Rust apostrophe opens a lifetime more often than a character.
  const apostrophe = !/\.rs$/i.test(path);
  const unquotedConfig = UNQUOTED_VALUE_CONFIG.test(path);
  let inBlock = false;
  let inHtml = false;
  let inDocstring: '"""' | "'''" | null = null;
  let inTripleQuote: '"""' | "'''" | null = null;
  let inTemplate = false;
  const templateDepths: number[] = [];
  let inLineString: '"' | "'" | null = null;
  let pyPrevCont = false;
  let leadingStars = slash && scanFrom > 1;
  const out: (string | null)[] = [];

  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    if (row === null) {
      inBlock = false;
      inHtml = false;
      inDocstring = null;
      inTripleQuote = null;
      inTemplate = false;
      templateDepths.length = 0;
      inLineString = null;
      pyPrevCont = false;
      leadingStars = false;
      out.push(null);
      continue;
    }
    const parts: string[] = [];
    let codeOnRow = "";
    let lineStringEscapedEol = false;
    let i = 0;
    if (python && inTripleQuote === null && inLineString === null) {
      if (inDocstring !== null) {
        const end = findTripleClose(row, 0, inDocstring);
        if (end < 0) {
          parts.push(row);
          i = row.length;
        } else {
          parts.push(row.slice(0, end + 3));
          inDocstring = null;
          i = end + 3;
        }
      } else if (!pyPrevCont) {
        const open = PY_DOCSTRING_OPEN.exec(row);
        if (open) {
          const delim = open[1] as '"""' | "'''";
          const close = findTripleClose(row, open[0].length, delim);
          if (close < 0) {
            parts.push(row);
            inDocstring = delim;
            i = row.length;
          } else {
            const after = row.slice(close + 3).trim();
            if (after === "" || after.startsWith("#") || after.startsWith(";")) {
              parts.push(row.slice(0, close + 3));
              i = close + 3;
            }
          }
        }
      }
    }
    if (leadingStars) {
      if (/^\s*\*(?:\s|\/|$)/.test(row)) {
        const end = row.indexOf("*/");
        if (end < 0) {
          parts.push(row);
          i = row.length;
        } else {
          parts.push(row.slice(0, end + 2));
          leadingStars = false;
          i = end + 2;
        }
      } else {
        leadingStars = false;
      }
    }
    while (i < row.length) {
      if (inBlock) {
        const end = row.indexOf("*/", i);
        if (end < 0) { parts.push(row.slice(i)); break; }
        parts.push(row.slice(i, end + 2));
        inBlock = false;
        i = end + 2;
        continue;
      }
      if (inHtml) {
        const end = row.indexOf("-->", i);
        if (end < 0) { parts.push(row.slice(i)); break; }
        parts.push(row.slice(i, end + 3));
        inHtml = false;
        i = end + 3;
        continue;
      }
      if (inTripleQuote !== null) {
        const end = findTripleClose(row, i, inTripleQuote);
        if (end < 0) break;
        inTripleQuote = null;
        codeOnRow += "_";
        i = end + 3;
        continue;
      }
      if (inTemplate) {
        const ch = row[i]!;
        if (jsTs && ch === "\\") { i += 2; continue; }
        if (jsTs && ch === "$" && row[i + 1] === "{") {
          templateDepths.push(1);
          inTemplate = false;
          i += 2;
          continue;
        }
        if (ch === "`") { inTemplate = false; codeOnRow += "_"; i++; continue; }
        i++;
        continue;
      }
      if (inLineString !== null) {
        const ch = row[i]!;
        if (ch === "\\") {
          if (i + 1 >= row.length) { lineStringEscapedEol = true; i++; break; }
          i += 2;
          continue;
        }
        if (ch === inLineString) { inLineString = null; codeOnRow += "_"; i++; continue; }
        i++;
        continue;
      }
      const ch = row[i]!;
      if (slash && ch === "/" && row[i + 1] === "/") { parts.push(row.slice(i)); break; }
      if (slash && ch === "/" && row[i + 1] === "*") {
        const end = row.indexOf("*/", i + 2);
        if (end < 0) { parts.push(row.slice(i)); inBlock = true; break; }
        parts.push(row.slice(i, end + 2));
        i = end + 2;
        continue;
      }
      if (hash && ch === "#" && (i === 0 || /\s/.test(row[i - 1]!))) { parts.push(row.slice(i)); break; }
      if (dash && ch === "-" && row[i + 1] === "-") { parts.push(row.slice(i)); break; }
      if (html && row.startsWith("<!--", i)) {
        const end = row.indexOf("-->", i + 4);
        if (end < 0) { parts.push(row.slice(i)); inHtml = true; break; }
        parts.push(row.slice(i, end + 3));
        i = end + 3;
        continue;
      }
      if (templateDepths.length > 0) {
        if (ch === "{") { templateDepths[templateDepths.length - 1]!++; codeOnRow += ch; i++; continue; }
        if (ch === "}") {
          templateDepths[templateDepths.length - 1]!--;
          if (templateDepths[templateDepths.length - 1] === 0) {
            templateDepths.pop();
            inTemplate = true;
          }
          codeOnRow += ch;
          i++;
          continue;
        }
      }
      if (tripleDouble && ch === '"' && row.startsWith('"""', i)) {
        inTripleQuote = '"""';
        codeOnRow += "_";
        i += 3;
        continue;
      }
      if (tripleSingle && ch === "'" && row.startsWith("'''", i)) {
        inTripleQuote = "'''";
        codeOnRow += "_";
        i += 3;
        continue;
      }
      if ((jsTs || go) && ch === "`") {
        inTemplate = true;
        codeOnRow += "_";
        i++;
        continue;
      }
      const opensSingleQuote = ch === "'" && apostrophe && !(unquotedConfig && i > 0 && /[\p{L}\p{N}_]/u.test(row[i - 1]!));
      if (!html && (ch === '"' || (slash && ch === "`") || opensSingleQuote)) {
        let j = i + 1;
        let closed = false;
        let escapedEol = false;
        while (j < row.length) {
          if (row[j] === "\\") {
            if (j + 1 >= row.length) { escapedEol = true; j++; break; }
            j += 2;
            continue;
          }
          if (unquotedConfig && ch === "'" && row[j] === "'" && row[j + 1] === "'") {
            j += 2;
            continue;
          }
          if (row[j] === ch) { closed = true; j++; break; }
          j++;
        }
        if (!closed && escapedEol && (ch === '"' || ch === "'")) {
          inLineString = ch;
          lineStringEscapedEol = true;
        }
        codeOnRow += "_";
        i = j;
        continue;
      }
      codeOnRow += ch;
      i++;
    }
    if (inLineString !== null && !lineStringEscapedEol) inLineString = null;
    if (python && inTripleQuote === null && inDocstring === null) {
      const trimmedCode = codeOnRow.trim();
      if (trimmedCode !== "") pyPrevCont = PY_CONT_END.test(trimmedCode);
    }
    out.push(parts.join(" "));
  }
  return out;
}

const stripCommentMarker = (text: string): string =>
  text.replace(/^\s*(?:\/\/\/?|\/\*+|\*+\/?|#|--|<!--|(?:[rRuUfFbB]{0,2})(?:"""|'''))\s*/, "").replace(/\s*(?:\*\/|-->|"""|''')\s*$/, "");

const nonWsLen = (text: string): number => text.replace(/\s+/g, "").length;
const wordCount = (text: string): number => (text.match(/[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*/gu) ?? []).length;
const isSubstantiveQuote = (text: string): boolean => wordCount(text) >= 1 && (wordCount(text) >= 3 || nonWsLen(text) >= 16);

// True when `c.quote` lies in a prose file or inside comment text on the
// snapshot lines around `c.line_number`, or matches a snapshot line carrying an
// inline comment. Callers verify `checkEvidence` first.
function isProseOrCommentQuote(c: EvidenceCitation, snapshotText: SnapshotText): boolean {
  const quote = normal(c.quote);
  if (quote === "" || wordCount(quote) === 0) return false;
  const from = Math.max(1, c.line_number - 2);
  const to = c.line_number + 2;
  if (PROSE.test(c.file_path)) {
    if (isSubstantiveQuote(quote)) return true;
    const window = quoteLines(snapshotText, c.file_path, from, to);
    if (window.error) return false;
    return window.rows.some((row) => row !== null && normal(row) === quote);
  }
  const scanFrom = Math.max(1, from - COMMENT_LOOKBACK);
  const window = quoteLines(snapshotText, c.file_path, scanFrom, to);
  if (window.error || c.line_number - scanFrom >= window.rows.length) return false;
  const targetStart = from - scanFrom;
  const allComments = commentRowsOf(c.file_path, window.rows, scanFrom);
  if (allComments.length === 0) return false;
  const targetRows = window.rows.slice(targetStart);
  const comments = allComments.slice(targetStart);

  // Accept a whole-line quote (or code plus full inline comment) when the line carries an inline comment.
  for (let k = 0; k < targetRows.length; k++) {
    const line = targetRows[k];
    const comment = comments[k];
    if (line === null || comment === null || comment.trim() === "") continue;
    const normLine = normal(line);
    const normComment = normal(comment);
    const strippedComment = normal(stripCommentMarker(comment));
    if (wordCount(strippedComment) === 0) continue;
    if (normLine !== normComment) {
      if (quote === normLine || (normLine.includes(quote) && quote.includes(normComment))) return true;
    }
  }

  const rawGroups = [""];
  const strippedGroups = [""];
  for (const row of comments) {
    if (row === null) { rawGroups.push(""); strippedGroups.push(""); }
    else {
      rawGroups[rawGroups.length - 1] += ` ${row}`;
      strippedGroups[strippedGroups.length - 1] += ` ${stripCommentMarker(row)}`;
    }
  }
  const matchesComment = rawGroups.some((g) => normal(g).includes(quote)) || strippedGroups.some((g) => normal(g).includes(quote));
  if (!matchesComment) return false;

  const meaningful = normal(stripCommentMarker(quote));
  if (isSubstantiveQuote(meaningful)) return true;

  // Shorter quotes are accepted only when they match the full text of a short comment (< 3 words).
  const fullComments: string[] = [];
  let blockStripped = "";
  let blockOverlapsTarget = false;
  const flushBlock = () => {
    if (blockOverlapsTarget && blockStripped !== "") fullComments.push(normal(blockStripped));
    blockStripped = "";
    blockOverlapsTarget = false;
  };
  for (let idx = 0; idx < allComments.length; idx++) {
    const row = window.rows[idx];
    const comment = allComments[idx];
    if (row === null || comment === null || comment.trim() === "") {
      flushBlock();
      continue;
    }
    const normRow = normal(row);
    const normComment = normal(comment);
    if (normRow !== normComment) {
      flushBlock();
      if (idx >= targetStart) fullComments.push(normal(stripCommentMarker(comment)));
    } else {
      blockStripped += ` ${stripCommentMarker(comment)}`;
      if (idx >= targetStart) blockOverlapsTarget = true;
    }
  }
  flushBlock();

  return fullComments.some((fc) => wordCount(fc) > 0 && wordCount(fc) < 3 && meaningful === fc);
}

function hasDeclaredDesignQuote(v: VerifyVerdict, c: VerifyCandidate | undefined, snapshotText: SnapshotText, change: Change): boolean {
  const quotes: string[] = [];
  for (const match of v.reason.matchAll(REASON_QUOTES)) {
    const q = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (normal(q).length >= 3 && /[\p{L}\p{N}]/u.test(q)) quotes.push(q);
  }
  if (quotes.length === 0) return false;
  const refs: { file_path: string; line_number: number }[] = [];
  for (const match of v.reason.matchAll(REASON_REF)) {
    const filePath = match[1]!.replace(/^\.\//, "");
    const lineNum = Number(match[2]);
    if (lineNum >= 1) refs.push({ file_path: filePath, line_number: lineNum });
  }
  // The verdict's own line and the candidate's evidence lines are always tried
  // too: a quote holding text like "retries:3" must not hide them. Only the
  // location is taken from them; the quote still comes from the reason.
  refs.push({ file_path: v.file_path, line_number: v.line_number });
  if (c?.kind === "finder") {
    for (const e of c.candidate.evidence) {
      if (!e.removed) refs.push({ file_path: e.file_path, line_number: e.line_number });
    }
  }
  for (const ref of refs) {
    for (const q of quotes) {
      const cite: EvidenceCitation = { file_path: ref.file_path, line_number: ref.line_number, quote: q };
      if (checkEvidence(cite, snapshotText, change) === null && isProseOrCommentQuote(cite, snapshotText)) return true;
    }
  }
  return false;
}

export type VerifyInstructionContext = {
  instructions?: string;
  instructionFiles?: readonly InstructionFile[];
};

const REPO_INSTRUCTIONS_REF = /^repo instructions:/i;
const WORD_CHAR = /[\p{L}\p{N}]/u;

const normalizeInstructionText = (text: string): string =>
  text
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

function hasInstructionWords(text: string, quote: string): boolean {
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    const opens = !(WORD_CHAR.test(text[at - 1] ?? "") && WORD_CHAR.test(quote[0]!));
    const closes = !(WORD_CHAR.test(text[at + quote.length] ?? "") && WORD_CHAR.test(quote[quote.length - 1]!));
    if (opens && closes) return true;
  }
  return false;
}

function matchesInstructionSource(quote: string, sourceText: string): boolean {
  const normQuote = normalizeInstructionText(quote);
  if (normQuote === "" || wordCount(normQuote) === 0) return false;
  // Require a longer phrase than code quotes (5+ words or 24+ non-space chars)
  // so generic 3-word fragments like "do not use" cannot pass against a large
  // AGENTS/CLAUDE file; shorter citations must match a whole instruction line.
  const nonSpaceLen = normQuote.replace(/\s+/g, "").length;
  if (wordCount(normQuote) >= 5 || nonSpaceLen >= 24) {
    return hasInstructionWords(normalizeInstructionText(sourceText), normQuote);
  }
  return sourceText.split(/\r?\n/).some((row) => normalizeInstructionText(row) === normQuote);
}

function hasCheckedRepoInstructionsCitation(v: VerifyVerdict, ctx?: VerifyInstructionContext): boolean {
  if (!REPO_INSTRUCTIONS_REF.test(v.reason.trim())) return false;
  const ownerText = ctx?.instructions?.trim() ?? "";
  const files = (ctx?.instructionFiles ?? []).filter((f) => f.text.trim() !== "");
  if (ownerText === "" && files.length === 0) return false;

  if (v.rule && v.rule.quote.trim() !== "") {
    const ruleFile = v.rule.file.replace(/^\.\//, "");
    const matchFile = files.find((f) => f.path.replace(/^\.\//, "") === ruleFile);
    if (matchFile && matchesInstructionSource(v.rule.quote, matchFile.text)) return true;
  }

  const quotes: string[] = [];
  for (const match of v.reason.matchAll(REASON_QUOTES)) {
    const q = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (normal(q).length >= 3 && /[\p{L}\p{N}]/u.test(q)) quotes.push(q);
  }
  if (quotes.length === 0) return false;

  const sources = [
    ...(ownerText !== "" ? [ownerText] : []),
    ...files.map((f) => f.text),
  ];
  return quotes.some((q) => sources.some((src) => matchesInstructionSource(q, src)));
}

function isValidDeletedFileLine(path: string, lineNum: number, change: Change): boolean {
  if (lineNum < 1) return false;
  const index = diffIndex(change, path);
  if (index) {
    return index.wholeHunks.some((h) => lineNum >= h.old && lineNum < h.oldEnd);
  }
  const points = change.deletionPoints.get(path);
  if (points && points.length > 0) {
    const total = points.reduce((n, p) => n + p.lines, 0);
    return total > 0 && lineNum <= total;
  }
  return false;
}

function isValidSnapshotLine(path: string, lineNum: number, snapshotText: SnapshotText, change: Change): boolean {
  if (lineNum < 1) return false;
  if (change.files.some((f) => f.path === path && f.status === "deleted")) {
    return isValidDeletedFileLine(path, lineNum, change);
  }
  return citedLineError(snapshotText, path, lineNum) === null;
}

function hasRedactedDisproof(v: VerifyVerdict, snapshotText: SnapshotText): boolean {
  if (!v.reason.includes("[redacted]")) return false;
  const from = Math.max(1, v.line_number - 2);
  const to = v.line_number + 2;
  const window = quoteLines(snapshotText, v.file_path, from, to);
  if (window.error) return false;
  return window.rows.some((row) => row !== null && row.includes("[redacted]"));
}

// To refute a finder candidate, the verifier must cite at least one checked
// snapshot line distinct from the candidate's own line that disproves it (an
// explicit path:line in `reason` that exists in the snapshot or in a deleted
// file's old-side diff range, a valid `v.file_path:v.line_number` distinct
// from the candidate's own line, a valid `relied_on` entry distinct from the
// candidate's own line, a verified `[redacted]` line, or a checked quote from
// supplied repo instructions / convention files under `repo instructions:`).
export function hasCheckedRefutationCitation(
  v: VerifyVerdict,
  c: Extract<VerifyCandidate, { kind: "finder" }>,
  snapshotText: SnapshotText,
  change: Change,
  instructionContext?: VerifyInstructionContext,
): boolean {
  if (hasCheckedRepoInstructionsCitation(v, instructionContext)) return true;
  if (hasRedactedDisproof(v, snapshotText)) return true;
  const candidatePath = c.candidate.file_path.replace(/^\.\//, "");
  // Match only the candidate's primary line_number (not its full line_end
  // span) so a verifier can still cite a real guard inside a multi-line body.
  const isSameAsCandidate = (filePath: string, lineNum: number) =>
    filePath.replace(/^\.\//, "") === candidatePath && lineNum === c.candidate.line_number;
  for (const match of v.reason.matchAll(REASON_REF)) {
    const filePath = match[1]!.replace(/^\.\//, "");
    const lineNum = Number(match[2]);
    if (!isSameAsCandidate(filePath, lineNum) && isValidSnapshotLine(filePath, lineNum, snapshotText, change)) return true;
  }
  for (const ref of v.relied_on ?? []) {
    const filePath = ref.file_path.replace(/^\.\//, "");
    if (!isSameAsCandidate(filePath, ref.line_number) && isValidSnapshotLine(filePath, ref.line_number, snapshotText, change)) return true;
  }
  if (!isSameAsCandidate(v.file_path, v.line_number) && isValidSnapshotLine(v.file_path, v.line_number, snapshotText, change)) return true;
  return false;
}

const withoutDot = (path: string): string => path.replace(/^\.\//, "");
type CodePlace = { file: string; start: number; end: number };
const placeOf = (c: VerifyCandidate): CodePlace => c.kind === "scanner" ? { file: c.candidate.filePath, start: c.candidate.lineStart, end: c.candidate.lineEnd } : { file: withoutDot(c.candidate.file_path), start: c.candidate.line_number, end: c.candidate.line_end ?? c.candidate.line_number };

// The largest file whose old text is rebuilt to check a quote.
const OLD_TEXT_BYTES = 5 * 1024 * 1024;

// Why the line quoted for a cause is not there, or null when it is: "head" in
// the snapshot, "base" in the version this change started from, at the number
// it had then.
function causeEvidenceError(e: NonNullable<VerifyVerdict["cause_evidence"]>, snapshotText: SnapshotText, change: Change): string | null {
  const cite = { file_path: withoutDot(e.file_path), line_number: e.line_number, quote: e.quote };
  const at = `evidence ${cite.file_path}:${cite.line_number}`.replace(/[\r\n]/g, " ");
  if (normal(e.quote).length < 3 || !/[\p{L}\p{N}]/u.test(e.quote)) return `${at}: the quote names no code`;
  const file = change.files.find((f) => f.path === cite.file_path) ?? change.files.find((f) => f.oldPath === cite.file_path);
  // A file this change leaves alone is the same in the snapshot.
  if (e.side === "head" || !file) return checkEvidence(cite, snapshotText, change);
  if (file.status === "added") return `${at}: this change adds the file, so it has no old version`;
  if (checkEvidence({ ...cite, removed: true }, snapshotText, change) === null) return null;
  const now = file.status === "deleted" ? "" : snapshotText(file.path);
  const entry = diffEntry(change, file.path);
  // A file that was only moved has no hunk, and its old text is the new one.
  const before = now === null || !entry ? null : diffIndex(change, file.path)?.hunks.length === 0 ? now : reconstructOldText(entry, now, OLD_TEXT_BYTES);
  if (before === null) return `${at}: the old version of this file cannot be rebuilt here; quote a removed line`;
  const error = checkEvidence(cite, () => before, change);
  return error === null ? null : `${error}, in the old version`;
}

// Whether a quoted old line is the old version of the code at a place, and not
// just any line that was there: this change took it out, and the code at the
// place replaced it or is that line, moved. A line that is still where it was
// proves nothing, for the code may be a copy of it, or may fail because of what
// changed around it.
function isOldVersionOf({ file, start, end }: CodePlace, e: NonNullable<VerifyVerdict["cause_evidence"]>, snapshotText: SnapshotText, change: Change): boolean {
  const cite = { file_path: withoutDot(e.file_path), line_number: e.line_number, quote: e.quote };
  if (checkEvidence({ ...cite, removed: true }, snapshotText, change) !== null) return false;
  const names = [file, change.files.find((f) => f.path === file)?.oldPath];
  if (names.includes(cite.file_path)) {
    // A quote may be two lines off its number, and another edit may be as near.
    // So its words say which removed line it is, a whole line before a part of
    // one, and that line has to be of an edit at the place.
    const quote = normal(e.quote);
    const near = removedNear(cite.file_path, cite.line_number, change) ?? [];
    const whole = near.filter((row) => normal(row.text) === quote);
    const edits = diffIndex(change, file)?.replacements.filter((r) => r.start <= end && start <= r.end) ?? [];
    if (holdsQuote((whole.length > 0 ? whole : near).filter((row) => edits.some((r) => r.oldStart <= row.line && row.line <= r.oldEnd)), quote)) return true;
  }
  // A line that any file can have, as `return null;`, does not show a move. No
  // finding spans more than 200 lines.
  return isSubstantiveQuote(e.quote) && quoteLines(snapshotText, file, start, Math.min(end, start + 199)).rows.some((row) => row !== null && normal(row) === normal(e.quote));
}

// Whether a file holds only new code: this change adds it, and removes no line
// that could have been moved there.
const isAllNew = (file: string, change: Change): boolean => change.stats.deletions === 0 && change.files.some((f) => f.path === file && f.status === "added");

// How a refutation says that it rests on who calls the code. The brief asks
// for the first form; the others are what a verifier writes on its own.
const CALLER = "(?:callers?|call[ _-]?sites?|usages?|invocations?)";
// "every known call site", "none of its two callers"
const WHICH = "(?:(?:of|the|its|these|those|known|real|actual|other|direct|existing|current|remaining|in-repo|production|single|one|two|three|four|five|\\d+)\\s+)*";
const NOT_READER = "(?!\\s+(?:sees?|gets?|receives?)\\b)";
const CALLER_CLAIM = new RegExp([
  "^\\W*callers checked\\b",
  "\\ball[ _]sites[ _](?:are[ _])?safe\\b",
  `\\b(?:no|none|neither|every|each|all|both|only|sole|single|lone|one|two|three|four|five|\\d+)\\s+${WHICH}${CALLER}\\b${NOT_READER}`,
  // "cannot be reached from any caller"
  `(?:\\bnot|n't|\\bnever|\\bcannot|\\bunreachable)\\b[^.;]{0,60}\\b(?:any|by|from)\\s+${WHICH}${CALLER}\\b${NOT_READER}`,
  // "its callers always pass a literal"
  `\\b${CALLER}\\s+(?:(?:always|never|only|all|both|each|cannot|can't|do not|don't|does not|doesn't)\\s+)?(?:pass|provid|suppl|send|giv|hand|check|validat|guard|handl|catch)`,
  "\\b(?:never|only)\\s+(?:ever\\s+)?(?:called|invoked)\\b",
  "\\b(?:nothing|nobody|no one|no code)\\b[^.;]{0,40}\\b(?:calls|invokes|passes)\\b",
  // "the caller at src/a.ts:4", "called from src/a.ts:4"
  `\\b(?:${CALLER}|called (?:from|by)|invoked (?:from|by))\\W+(?:(?:at|in|is)\\s+)?${REASON_REF.source}`,
].join("|"), "i");

// The function a finder's candidate is about, as the graph knows it: the
// innermost changed one around its line, or a removed one it names.
function symbolOf(c: FindCandidate, impact: ImpactSummary): ImpactSymbol | undefined {
  const seeds = new Set(impact.unknown.seeds.map((s) => s.seed));
  const known = impact.symbols.filter((s) => seeds.has(s.id) && s.kind !== "file" && s.file === withoutDot(c.file_path));
  const around = known.filter((s) => s.snapshot === "current" && s.startLine <= c.line_number && s.endLine >= c.line_number);
  const words = new Set(`${c.title} ${c.claim}`.split(/[^\p{L}\p{N}_$]+/u));
  return around.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0] ?? known.find((s) => s.snapshot === "base" && words.has(s.name));
}

// The calls to a function that the verdict does not account for, each by itself:
// it names neither the call nor a line of the caller that makes no such call, as
// a guard before it. Only a call the graph bound counts, never a place that
// mentions the name, and a test's call only when the code is a test.
function callsNotNamed(v: VerifyVerdict, symbol: ImpactSymbol, impact: ImpactSummary): string[] {
  const inSymbol = (n: { file_path: string; line_number: number }) =>
    withoutDot(n.file_path) === symbol.file && symbol.startLine <= n.line_number && n.line_number <= symbol.endLine;
  const named = [
    ...[...v.reason.matchAll(REASON_REF)].map((m) => ({ file_path: m[1]!, line_number: Number(m[2]) })),
    ...(v.relied_on ?? []),
    ...(inSymbol(v) ? [] : [v]),
  ];
  const callers = new Map(impact.symbols.map((s) => [s.id, s]));
  const calls = impact.callers.flatMap(({ seed, edges: [edge, further] }) => (seed === symbol.id && !further && edge.kind === "calls" ? [edge] : []));
  // Of any caller: a call in a function inside another lies in both.
  const isCall = (n: (typeof named)[number]) => calls.some(({ sites }) => sites.some((site) => site.file === withoutDot(n.file_path) && site.line === n.line_number));
  return [...new Set(calls.flatMap(({ from, sites }) => {
    const caller = callers.get(from);
    const covers = (site: (typeof sites)[number], n: (typeof named)[number]) =>
      site.file === withoutDot(n.file_path) &&
      (site.line === n.line_number ||
        (caller !== undefined &&
          caller.kind !== "file" &&
          !inSymbol(n) &&
          !isCall(n) &&
          caller.startLine <= n.line_number &&
          caller.endLine >= n.line_number));
    return sites.filter((site) => !named.some((n) => covers(site, n)) && (!isTestFile(site.file) || isTestFile(symbol.file))).map((site) => `${site.file}:${site.line}`);
  }))];
}

// The question a refutation leaves open, or null when it leaves none: it rests
// on one implementation, or on callers that the graph cannot all list or that
// the verifier did not all name.
function openRefutation(v: VerifyVerdict, c: FindCandidate, impact: ImpactSummary | undefined): string | null {
  if (v.only_implementation) return "Does another implementation or a caller outside this repository still trigger it? The verifier opened one";
  const symbol = impact && CALLER_CLAIM.test(v.reason) ? symbolOf(c, impact) : undefined;
  if (!impact || !symbol) return null;
  const { floor, reasons, general = [] } = impact.unknown.seeds.find((s) => s.seed === symbol.id)!;
  if (floor) {
    const why = [...reasons, ...general.map((i) => impact.unknown.general?.[i] ?? "")].find(Boolean) ?? "the graph did not see every call";
    return `Can a caller of \`${symbol.name}\` that the code graph does not list trigger it? The caller list is incomplete: ${why.replace(/[.\s]+$/, "")}. The verifier wrote`;
  }
  const calls = callsNotNamed(v, symbol, impact);
  if (calls.length === 0) return null;
  const listed = `${calls.slice(0, 3).join(", ")}${calls.length > 3 ? ` and ${calls.length - 3} more` : ""}`;
  return `Can the ${calls.length === 1 ? "call" : "calls"} to \`${symbol.name}\` at ${listed} trigger it? The verifier did not name ${calls.length === 1 ? "it" : "them"}`;
}

// Two candidates this many lines apart may be one problem on their own word.
const NEAR_LINES = 5;
// Words that say two candidates share a repair without saying what it is.
const FILLER = new Set("a an and are as at be both by can candidate candidates cause causes change changes code come comes defect defects do does each edit edits either file files fix fixed fixes for from handle handled handles has have here in is issue issues it its k line lines n na no none not of on one ones or place places problem problems repair repaired repairs resolve resolved resolves root same share shared shares single so solve solved solves that the their them there these they thing this those to together too true two way will with would yes".split(" "));
const namesAnEdit = (text: string): boolean => (text.toLowerCase().match(/[\p{L}\p{N}_$]+/gu) ?? []).filter((word) => !FILLER.has(word) && !/^[ck]?\d+$/.test(word)).length >= 2;

function areFarApart(a: VerifyCandidate, b: VerifyCandidate): boolean {
  const [one, other] = [placeOf(a), placeOf(b)];
  return one.file !== other.file || Math.max(one.start - other.end, other.start - one.end) > NEAR_LINES;
}

// Where the effect of a finder's confirmed defect contradicts the rest of its
// verdict. One that asks nothing of the developer is hidden, so a severe or a
// security defect, or a broken written rule, may not be called that.
function effectErrors(v: VerifyVerdict, isSecurity: boolean, instructionFiles: readonly InstructionFile[], hasInstructions: boolean): string[] {
  if (v.effect === undefined) return ["say what happens when the developer ignores it: `wrong_result`, `written_rule`, `weak_check`, `reader_only` or `none`"];
  if (v.effect === "wrong_result") {
    // What the owners ask a reviewer to flag may break nothing, so it may be a
    // note, which never blocks. A severe defect breaks something.
    const mayBeNote = hasInstructions && v.severity !== "critical" && v.severity !== "major";
    return v.tier === "finding" || mayBeNote ? [] : ["a wrong result has `tier` `finding`, not `observation`. Set `tier` to `finding`, or choose another effect"];
  }
  const wrongRule = v.rule ? ruleProblem(v.rule, instructionFiles) : "none is cited";
  if (v.effect === "written_rule") {
    return [
      ...(wrongRule !== null ? [`\`written_rule\` needs a rule that holds in \`rule\`: ${wrongRule}. Quote the broken rule word for word, or choose another effect`] : []),
      ...(v.tier !== "finding" ? ["a broken written rule has `tier` `finding`, not `observation`. Set `tier` to `finding`, or choose another effect"] : []),
    ];
  }
  return [
    ...(isSecurity ? [`a security defect cannot have effect ${v.effect}; explain the concrete wrong_result`] : []),
    ...((v.severity === "critical" || v.severity === "major") && !isDeclaredDesign(v) ? [`a ${v.severity} defect cannot have effect ${v.effect}; either lower the severity or explain the concrete wrong_result`] : []),
    ...(wrongRule === null ? [`it cites a rule that holds, so its effect is \`written_rule\`, or \`wrong_result\` when something breaks too; otherwise leave \`rule\` out`] : []),
  ];
}

// This repeats finalize.ts's private citesChange rule, including its
// 200-line bound. Finalize remains the judge of the assembled submission.
function citesChange(path: string, start: number, end: number, change: Change, lineCount: (path: string) => number | null): string | null {
  if (!change.files.some((f) => f.path === path)) return "the file is not in this change; cite a changed line, or a line next to a deletion";
  if (!change.coverage.get(path)?.has(start) && !(change.deletionPoints.get(path) ?? []).some((p) => p.anchors.includes(start))) return `line ${start} of ${path} is not a line this change added or modified; start the range on a changed line, or a line next to a deletion`;
  const count = lineCount(path);
  if (count !== null && end > count) return `line ${end} of ${path} does not exist; it has ${count} lines`;
  const span = end - start + 1;
  if (span > 200) return `the range spans ${span} lines; the limit is 200, so cite the lines that show the problem`;
  return null;
}

// `notes`: the length notes (lengthNotes), never a reason to reject.
// `lengthErrors`: sentence-count violations on confirmed problem/consequence/fix
// fields (FIELD_SENTENCE_LIMITS), used by stages.ts to trigger at most 1 active
// tightening round on the verifier's first answer.
// `impact`: the code graph's view of the change, which knows the real callers.
export function checkVerifyAnswer(value: unknown, batch: VerifyBatch, change: Change, snapshotText: SnapshotText, lineCount: (path: string) => number | null, scan?: ScanResult, instructionContext?: VerifyInstructionContext, impact?: ImpactSummary): { answer: VerifyAnswer; errors: string[]; notes: string[]; lengthErrors: string[] } {
  const parsed = verifySchema.safeParse(value);
  if (!parsed.success) return { answer: { version: "verify-2", change_id: change.id, verdicts: [] }, errors: shapeErrors(parsed.error), notes: [], lengthErrors: [] };
  const answer: VerifyAnswer = parsed.data;
  const instructionFiles = instructionContext?.instructionFiles ?? [];
  const errors: string[] = [];
  const notes: string[] = [];
  const lengthErrors: string[] = [];
  if (!sameChange(answer.change_id, change)) errors.push(`change_id: use ${change.shortId}`);
  const ids = new Set(batch.candidates.map((c) => c.id));
  const banned = scannerTerms(scan ?? { candidates: batch.candidates.flatMap((c) => c.kind === "scanner" ? [c.candidate] : []), scanners: [] } as unknown as ScanResult);
  for (const c of batch.candidates) {
    const n = answer.verdicts.filter((v) => v.id === c.id).length;
    if (n !== 1) errors.push(`candidate ${c.id}: needs exactly one verdict, got ${n}`);
  }
  expectCitations(snapshotText, batch.candidates.flatMap((c) => c.kind === "finder" ? c.candidate.evidence : []));
  // Two bugs in two places stay two, unless the verifier names the one edit
  // that repairs both. This comes first: the rest reads the links that are left.
  for (const v of answer.verdicts) {
    const [own, target] = [v.id, v.duplicate_of].map((id) => batch.candidates.find((c) => c.id === id));
    if (own && target && areFarApart(own, target) && !namesAnEdit(v.same_fix ?? "")) v.duplicate_of = null;
  }
  // A duplicate names no effect of its own, so it has that of the one it names.
  // A scanner's problem is always for the developer.
  const effectOf = (v: VerifyVerdict | undefined, from: readonly string[] = []): VerifyEffect | undefined => {
    if (!v || from.includes(v.id)) return undefined;
    if (batch.candidates.find((c) => c.id === v.id)?.kind === "scanner") return "wrong_result";
    if (v.effect || !v.duplicate_of) return v.effect;
    return effectOf(answer.verdicts.find((other) => other.id === v.duplicate_of), [...from, v.id]);
  };
  for (const v of answer.verdicts) if (v.verdict === "confirmed" && batch.candidates.find((c) => c.id === v.id)?.kind === "finder") v.effect = effectOf(v);
  for (const v of answer.verdicts) {
    const at = `candidate ${v.id}`;
    if (!ids.has(v.id)) errors.push(`${at}: is not in this batch`);
    if (v.duplicate_of && (!ids.has(v.duplicate_of) || v.duplicate_of === v.id)) errors.push(`${at}.duplicate_of: name another id in this batch`);
    const c = batch.candidates.find((c) => c.id === v.id);
    if (c?.kind === "scanner" && v.verdict === "unresolved") errors.push(`${at}: a scanner candidate is confirmed or refuted`);
    if (c?.kind === "scanner" && v.verdict === "refuted") {
      errors.push(...proseErrors(`${at}.reason`, v.reason, null));
      notes.push(...lengthNotes(`${at}.reason`, v.reason, 2));
      // A finder's becomes an open question below. This one cannot, so it goes
      // back instead of being dropped.
      if (v.only_implementation && !hasCheckedRepoInstructionsCitation(v, instructionContext)) errors.push(`${at}.only_implementation: the one implementation or caller you opened does not refute a scanner candidate. Confirm it if the defect holds, or check the other implementations and callers and leave \`only_implementation\` out`);
    }
    if (v.line_end !== undefined && v.line_end < v.line_number) errors.push(`${at}.line_end: it is before line_number`);
    if (v.duplicate_of) {
      const target = answer.verdicts.find((item) => item.id === v.duplicate_of);
      if (v.verdict !== "confirmed" || target?.verdict !== "confirmed") errors.push(`${at}.duplicate_of: both candidates must be confirmed`);
      if (c?.kind === "scanner" && batch.candidates.find((item) => item.id === v.duplicate_of)?.kind === "finder") errors.push(`${at}.duplicate_of: a scanner candidate survives; mark the finder candidate as the duplicate`);
    }
    const candidateCategory = c?.kind === "finder" ? c.candidate.category : c?.kind === "scanner" ? scannerCategory(c.candidate.source) : null;
    const isSecurity = v.category === "security" || candidateCategory === "security";
    const declared = isDeclaredDesign(v);
    if (v.verdict === "confirmed" && v.tier === "observation" && isSecurity && !declared) {
      errors.push(`${at}.tier: category security cannot be downgraded to observation`);
    }
    if (c?.kind === "finder" && v.verdict === "confirmed" && !v.duplicate_of) errors.push(...effectErrors(v, isSecurity, instructionFiles, Boolean(instructionContext?.instructions?.trim())).map((error) => `${at}.effect: ${error}`));
    if (declared) {
      if (v.verdict !== "confirmed") errors.push(`${at}.reason: declared design must be confirmed with tier observation, not ${v.verdict}`);
      else if (v.tier !== "observation") errors.push(`${at}.tier: declared design must have tier observation`);
      if (isSecurity) errors.push(`${at}.reason: declared design never applies to category security`);
      if (!hasDeclaredDesignQuote(v, c, snapshotText, change)) errors.push(`${at}.reason: declared design must cite a verified quote from a doc file or comment line in the snapshot`);
    }
    // A defect counts as older only on the old version of its own code, which is
    // where it was raised, wherever the verdict puts it. A confirmed one would
    // be hidden on that word, so it goes back. Any other cause hides nothing:
    // what is false of its quote is left out. In a file of only new code, a
    // defect can neither be older nor have an open cause.
    const quote = v.cause_evidence;
    const quoteError = quote ? causeEvidenceError(quote, snapshotText, change) : null;
    const code = c && placeOf(c);
    if (code && v.cause && v.cause !== "this_change" && isAllNew(code.file, change)) {
      if (v.verdict === "confirmed" && v.tier === "finding") errors.push(`${at}.cause: this change adds ${code.file} and removes no line, so no older code can have the defect. Set \`cause\` to \`this_change\``);
      v.cause = undefined;
      v.cause_evidence = undefined;
    } else if (code && v.cause === "already_there") {
      const wrong = quote?.side !== "base" ? "`already_there` needs the old line that already had the defect" : quoteError ?? (isOldVersionOf(code, quote, snapshotText, change) ? null : `evidence ${withoutDot(quote.file_path)}:${quote.line_number}: this is not the old version of ${code.file}:${code.start}`);
      if (wrong !== null) {
        if (v.verdict === "confirmed") errors.push(`${at}.cause_evidence: ${wrong}. Quote the line this code was before the change, word for word, at its number in the old file, with side "base". If there is none, set \`cause\` to \`this_change\`, or to \`cannot_tell\` when that is still open`);
        v.cause = undefined;
        v.cause_evidence = undefined;
      }
    } else if (quoteError !== null) v.cause_evidence = undefined;
    // A refutation of a finder's candidate stands on a rule the owners wrote, or
    // on a checked line of the snapshot that leaves no question open. That the
    // old code had the defect too disproves nothing. Any other refutation becomes
    // unresolved instead of silently deleting the candidate.
    if (c?.kind === "finder" && v.verdict === "refuted" && !declared && !v.duplicate_of && !hasCheckedRepoInstructionsCitation(v, instructionContext)) {
      const open = openRefutation(v, c.candidate, impact);
      if (open !== null) v.reason = `${open}: ${v.reason}`;
      if (open !== null || !hasCheckedRefutationCitation(v, c, snapshotText, change, instructionContext)) v.verdict = "unresolved";
    }
    // Only a real defect can be an older one, and nobody has settled this one.
    if (v.verdict === "unresolved" && v.cause === "already_there") {
      v.cause = undefined;
      v.cause_evidence = undefined;
    }
    if (v.verdict === "confirmed") {
      // One that asks nothing of the developer is never printed, so it needs no
      // consequence and no fix. An older one is printed whatever its effect.
      const printed = !c || v.cause === "already_there" || isActionableVerdict(c, v, instructionFiles);
      for (const field of ["title", "problem", "consequence", "fix"] as const) {
        if (v[field].trim() === "" && (printed || field === "title" || field === "problem")) errors.push(`${at}.${field}: must not be empty`);
        errors.push(...proseErrors(`${at}.${field}`, v[field], banned));
        notes.push(...lengthNotes(`${at}.${field}`, v[field], field === "title" ? null : FIELD_SENTENCE_LIMITS[field]));
      }
      if (!v.duplicate_of && printed) {
        for (const field of ["problem", "consequence", "fix"] as const) {
          const limit = FIELD_SENTENCE_LIMITS[field];
          const count = sentences(v[field]).length;
          if (count > limit) {
            lengthErrors.push(`${at}.${field}: has ${count} sentences; the limit is ${limit}. Tighten to at most ${limit} concise ${limit === 1 ? "sentence" : "sentences"} while keeping the exact same verdict and evidence.`);
          }
        }
      }
      if (!change.files.some((f) => f.path === v.file_path && f.status === "deleted")) {
        const error = citedLineError(snapshotText, v.file_path, v.line_number);
        if (error) errors.push(`${at}: ${v.file_path}: ${error}`);
      }
      const wrong = citesChange(v.file_path, v.line_number, v.line_end ?? v.line_number, change, lineCount);
      if (wrong) errors.push(`${at}: ${wrong}`);
      if (c?.kind === "finder") for (const e of c.candidate.evidence) {
        const error = checkEvidence(e, snapshotText, change);
        if (error) errors.push(`${at}: ${error}`);
      }
    }
  }
  // A duplicate cycle has no target that can carry the combined provenance.
  const links = new Map(answer.verdicts.filter((v) => v.duplicate_of).map((v) => [v.id, v.duplicate_of!]));
  for (const id of links.keys()) {
    const seen = new Set<string>();
    let next: string | undefined = id;
    while (next && links.has(next)) {
      if (seen.has(next)) { errors.push(`candidate ${id}.duplicate_of: duplicate links form a cycle`); break; }
      seen.add(next);
      next = links.get(next);
    }
  }
  return { answer, errors, notes, lengthErrors };
}
