// Per-repository review and comment history in .openqodex/reviews/history/<yyyy-mm>.jsonl.
// Append-only, one JSON object per line, no code, paths or finding text.
// Every write first checks `git check-ignore -q` on the month file; tracked
// or unignorable files are never written. Never writes in CI or with --report-dir.
import { join } from "node:path";
import {
  RUN_FILE_MAX_BYTES,
  STATE_DIR,
  STATE_GITIGNORE,
  appendRepoLine,
  listRepoDir,
  readRepoFile,
  safeGit,
  summarizeRepoHistory,
  writeRepoFile,
  type RepoHistoryEntry,
  type RepoHistorySummary,
  type Report,
  type Severity,
  type Verdict,
} from "@openqodex/core";
import { CI_MARKERS } from "./telemetry/config.js";

export const HISTORY_REL_DIR = `${STATE_DIR}/reviews/history`;
export const HISTORY_IGNORE_ENTRY = "reviews/history/";
export const HISTORY_ADDED_LINE = "Added reviews/history/ to .openqodex/.gitignore so review history stays out of git.";
const HISTORY_MONTH_FILE = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/;

export type SeverityCounts = Record<Severity, number>;

export type ReviewHistoryLine =
  | {
      v: 1;
      type: "review";
      at: string;
      run: string;
      change: string;
      base: string | null;
      head: string | null;
      branch: string | null;
      scope: "change" | "target" | "all";
      status: "complete" | "incomplete";
      verdict: Verdict;
      counts: SeverityCounts;
      reviewer: string | null;
      mode: "staged" | "one-step" | null;
      ms: number;
    }
  | {
      v: 1;
      type: "review";
      at: string;
      run: string | null;
      change: string | null;
      base: string | null;
      head: string | null;
      branch: string | null;
      scope: "change" | "target" | "all";
      status: "failed";
      verdict: null;
      counts: null;
      reviewer: string | null;
      mode: "staged" | "one-step" | null;
      ms: number;
    };

export type ReviewHistoryDraft =
  | (Omit<Extract<ReviewHistoryLine, { status: "complete" | "incomplete" }>, "at" | "head" | "branch"> & { targetHead?: string | null })
  | (Omit<Extract<ReviewHistoryLine, { status: "failed" }>, "at" | "head" | "branch"> & { targetHead?: string | null });

export type CommentHistoryResult = "posted" | "edited" | "no-pr" | "fork" | "failed";

export type CommentHistoryLine = {
  v: 1;
  type: "comment";
  at: string;
  head: string;
  repo: string;
  pr: number | null;
  result: CommentHistoryResult;
};

export type HistoryLine = ReviewHistoryLine | CommentHistoryLine;

const COMMENT_RESULTS = new Set<string>(["posted", "edited", "no-pr", "fork", "failed"]);
const REVIEW_SCOPES = new Set<string>(["change", "target", "all"]);
const REVIEW_STATUSES = new Set<string>(["complete", "incomplete"]);
const REVIEW_VERDICTS = new Set<string>(["passed", "blocked", "incomplete"]);
const REVIEW_MODES = new Set<string>(["staged", "one-step"]);

export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return CI_MARKERS.some((marker) => {
    const value = env[marker];
    return value !== undefined && value !== "" && value !== "0" && value !== "false";
  });
}

export function emptyCounts(): SeverityCounts {
  return { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 };
}

export function severityCounts(report: Report): SeverityCounts {
  const counts = emptyCounts();
  for (const f of report.findings) counts[f.severity]++;
  for (const c of report.not_reviewed) counts[c.reviewSeverity]++;
  return counts;
}

// Repo-relative POSIX path of the month file for an ISO UTC timestamp.
export function historyMonthPath(atIso: string): string {
  const ms = Date.parse(atIso);
  const d = Number.isFinite(ms) ? new Date(ms) : new Date();
  const year = String(d.getUTCFullYear()).padStart(4, "0");
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${HISTORY_REL_DIR}/${year}-${month}.jsonl`;
}

// Adds `reviews/history/` to `.openqodex/.gitignore` when missing. Exported
// so prepare (P2) can own this call once it lands.
export function ensureHistoryIgnored(
  repoRoot: string,
  opts: { print?: (line: string) => void } = {},
): { added: boolean; reason?: string } {
  const ignorePath = join(STATE_DIR, ".gitignore");
  try {
    const current = readRepoFile(repoRoot, ignorePath);
    if (current === null) {
      writeRepoFile(repoRoot, ignorePath, STATE_GITIGNORE);
      opts.print?.(HISTORY_ADDED_LINE);
      return { added: true };
    }
    const lines = current.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(HISTORY_IGNORE_ENTRY)) {
      return { added: false, reason: "already listed" };
    }
    const sep = current.length === 0 || current.endsWith("\n") ? "" : "\n";
    writeRepoFile(repoRoot, ignorePath, `${current}${sep}${HISTORY_IGNORE_ENTRY}\n`);
    opts.print?.(HISTORY_ADDED_LINE);
    return { added: true };
  } catch (error) {
    return { added: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export type HistoryWriteOptions = {
  env?: NodeJS.ProcessEnv;
  reportDir?: string;
  warn?: (line: string) => void;
};

async function checkHistoryWritable(repoRoot: string, relPath: string, warn: (line: string) => void): Promise<boolean> {
  const ignored = await safeGit(repoRoot, ["check-ignore", "-q", "--", relPath]);
  if (ignored.code === 0) return true;

  const tracked = await safeGit(repoRoot, ["ls-files", "--error-unmatch", "--", relPath]);
  if (tracked.code === 0) {
    warn(`Skipped review history because git tracks ${relPath}.`);
    return false;
  }

  // Prepare will own this call once P2 lands.
  const added = ensureHistoryIgnored(repoRoot, { print: warn });
  if (added.added) {
    const rechecked = await safeGit(repoRoot, ["check-ignore", "-q", "--", relPath]);
    if (rechecked.code === 0) return true;
  }

  warn(`Skipped review history because git does not ignore ${relPath}.`);
  return false;
}

export async function appendHistoryLine(repoRoot: string, line: HistoryLine, opts: HistoryWriteOptions = {}): Promise<boolean> {
  if (opts.reportDir !== undefined) return false;
  if (isCiEnvironment(opts.env)) return false;
  const warn = opts.warn ?? ((msg: string) => process.stderr.write(`${msg}\n`));
  const relPath = historyMonthPath(line.at);
  if (!(await checkHistoryWritable(repoRoot, relPath, warn))) return false;
  appendRepoLine(repoRoot, relPath, JSON.stringify(line));
  return true;
}

export async function resolveReviewHistoryLine(
  repoRoot: string,
  draft: ReviewHistoryDraft | null,
  opts: { reportDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ReviewHistoryLine | null> {
  if (draft === null || opts.reportDir !== undefined || isCiEnvironment(opts.env)) return null;
  const { targetHead = null, ...rest } = draft;
  const [headRes, branchRes] = await Promise.all([
    targetHead !== null
      ? Promise.resolve<string | null>(targetHead)
      : safeGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"])
          .then((r) => (r.code === 0 ? r.stdout.toString("utf8").trim() || null : null))
          .catch(() => null),
    safeGit(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"])
      .then((r) => (r.code === 0 ? r.stdout.toString("utf8").trim() || null : null))
      .catch(() => null),
  ]);
  return { ...rest, at: new Date().toISOString(), head: headRes, branch: branchRes };
}

export function appendReviewHistory(repoRoot: string, line: ReviewHistoryLine, opts: HistoryWriteOptions = {}): Promise<boolean> {
  return appendHistoryLine(repoRoot, line, opts);
}

export function appendCommentHistory(repoRoot: string, line: CommentHistoryLine, opts: HistoryWriteOptions = {}): Promise<boolean> {
  return appendHistoryLine(repoRoot, line, opts);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parseCounts(value: unknown): SeverityCounts | null {
  if (!isRecord(value)) return null;
  if (!isCount(value.critical) || !isCount(value.major) || !isCount(value.minor) || !isCount(value.nitpick) || !isCount(value.info)) {
    return null;
  }
  return {
    critical: value.critical,
    major: value.major,
    minor: value.minor,
    nitpick: value.nitpick,
    info: value.info,
  };
}

// Parses one JSONL line from a history file, returning null on any corrupt
// or unrecognized shape.
export function parseHistoryLine(raw: string): HistoryLine | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.at !== "string" || !Number.isFinite(Date.parse(parsed.at))) {
    return null;
  }
  if (parsed.type === "review") {
    if (
      (parsed.base !== null && typeof parsed.base !== "string") ||
      (parsed.head !== null && typeof parsed.head !== "string") ||
      (parsed.branch !== null && typeof parsed.branch !== "string") ||
      typeof parsed.scope !== "string" || !REVIEW_SCOPES.has(parsed.scope) ||
      (parsed.reviewer !== null && typeof parsed.reviewer !== "string") ||
      (parsed.mode !== null && (typeof parsed.mode !== "string" || !REVIEW_MODES.has(parsed.mode))) ||
      typeof parsed.ms !== "number" || !Number.isFinite(parsed.ms) || parsed.ms < 0
    ) {
      return null;
    }
    if (parsed.status === "failed") {
      if (
        (parsed.run !== null && typeof parsed.run !== "string") ||
        (parsed.change !== null && typeof parsed.change !== "string") ||
        parsed.verdict !== null ||
        (parsed.counts !== null && parsed.counts !== undefined)
      ) {
        return null;
      }
      return {
        v: 1,
        type: "review",
        at: parsed.at,
        run: parsed.run,
        change: parsed.change,
        base: parsed.base,
        head: parsed.head,
        branch: parsed.branch,
        scope: parsed.scope as ReviewHistoryLine["scope"],
        status: "failed",
        verdict: null,
        counts: null,
        reviewer: parsed.reviewer,
        mode: parsed.mode as ReviewHistoryLine["mode"],
        ms: parsed.ms,
      };
    }
    const counts = parseCounts(parsed.counts);
    if (
      counts === null ||
      typeof parsed.run !== "string" ||
      typeof parsed.change !== "string" ||
      typeof parsed.status !== "string" || !REVIEW_STATUSES.has(parsed.status) ||
      typeof parsed.verdict !== "string" || !REVIEW_VERDICTS.has(parsed.verdict)
    ) {
      return null;
    }
    return {
      v: 1,
      type: "review",
      at: parsed.at,
      run: parsed.run,
      change: parsed.change,
      base: parsed.base,
      head: parsed.head,
      branch: parsed.branch,
      scope: parsed.scope as ReviewHistoryLine["scope"],
      status: parsed.status as "complete" | "incomplete",
      verdict: parsed.verdict as Verdict,
      counts,
      reviewer: parsed.reviewer,
      mode: parsed.mode as ReviewHistoryLine["mode"],
      ms: parsed.ms,
    };
  }
  if (parsed.type === "comment") {
    if (
      typeof parsed.head !== "string" ||
      typeof parsed.repo !== "string" ||
      (parsed.pr !== null && (typeof parsed.pr !== "number" || !Number.isInteger(parsed.pr) || parsed.pr <= 0)) ||
      typeof parsed.result !== "string" || !COMMENT_RESULTS.has(parsed.result)
    ) {
      return null;
    }
    return {
      v: 1,
      type: "comment",
      at: parsed.at,
      head: parsed.head,
      repo: parsed.repo,
      pr: parsed.pr,
      result: parsed.result as CommentHistoryResult,
    };
  }
  return null;
}

// Reads ignored per-repository review history files under
// .openqodex/reviews/history/<yyyy-mm>.jsonl. Skips tracked files and corrupt
// lines. Returns null when no history file exists or it holds no review lines.
export async function readRepoHistorySummary(
  repoRoot: string,
  opts: { reportDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RepoHistorySummary | null> {
  if (opts.reportDir !== undefined || isCiEnvironment(opts.env)) return null;
  let names: string[];
  try {
    names = listRepoDir(repoRoot, HISTORY_REL_DIR);
  } catch {
    return null;
  }
  const monthFiles = names.filter((n) => HISTORY_MONTH_FILE.test(n)).sort();
  if (monthFiles.length === 0) return null;
  const reviews: RepoHistoryEntry[] = [];
  for (const name of monthFiles) {
    const relPath = `${HISTORY_REL_DIR}/${name}`;
    const tracked = await safeGit(repoRoot, ["ls-files", "--error-unmatch", "--", relPath]).catch(() => ({ code: 1 }));
    if (tracked.code === 0) continue;
    let raw: string | null;
    try {
      raw = readRepoFile(repoRoot, relPath, RUN_FILE_MAX_BYTES);
    } catch {
      continue;
    }
    if (raw === null) continue;
    for (const line of raw.split(/\r?\n/)) {
      const parsed = parseHistoryLine(line);
      if (parsed !== null && parsed.type === "review") reviews.push(parsed);
    }
  }
  return summarizeRepoHistory(reviews);
}
