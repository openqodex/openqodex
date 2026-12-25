// Cleanup after every review: appends the review history line (when a review
// ran outside CI and without --report-dir), trims this checkout's history
// months past 365 days, and prunes home records past 30 days (this repository
// on every run, every repository once a day via ~/.openqodex/prepared.json).
// The daily run also removes the code graph's records of repositories that are
// gone (packages/graph/src/store/trust.ts).
// Order: history line, then trim, then catch-up (added in P6). A failure warns
// once and never changes the review's exit code.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR, listRepoDir, removeRepoFile, repoStat, safeGit, type Config } from "@openqodex/core";
import { pruneGraphRecords } from "@openqodex/graph";
import { appendReviewHistory, type ReviewHistoryLine } from "./history.js";
import { openqodexHomeDir } from "./launcher.js";
import { catchUpComment } from "./pr-comment.js";
import {
  emptyPreparedStamp,
  preparedStampPath,
  readPreparedStamp,
  writePreparedStamp,
  type PreparedNotice,
  type PreparedStamp,
} from "./prepare.js";
import { pruneHomeReceipts, pruneRepoHomeReceipts } from "./receipts.js";

export { emptyPreparedStamp, preparedStampPath, readPreparedStamp, writePreparedStamp, type PreparedNotice, type PreparedStamp };

const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
export const HISTORY_KEEP_MS = 365 * 24 * 60 * 60 * 1000;
const HISTORY_REL_DIR = join(STATE_DIR, "reviews", "history");
const MONTH_FILE = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// True when the daily cross-repository sweep is due. A missing, invalid or
// future timestamp (clock moved back) counts as due.
export function sweepDue(sweptAt: string | null, now: number): boolean {
  if (sweptAt === null) return true;
  const at = Date.parse(sweptAt);
  if (!Number.isFinite(at)) return true;
  const age = now - at;
  return age < 0 || age >= SWEEP_EVERY_MS;
}

export type TrimSkipped = { path: string; reason: "symlink" | "not-file" | "error" };
export type TrimResult = { removed: string[]; skipped: TrimSkipped[] };

function repoStampKey(repoRoot: string): string {
  let real = repoRoot;
  try {
    real = realpathSync(repoRoot);
  } catch {
    // Use the given path when realpath is unavailable.
  }
  return createHash("sha256").update(real).digest("hex");
}

function readTrimWarnedAt(stamp: PreparedStamp): Record<string, string> {
  const raw = stamp.trim_warned_at;
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function trimWarningLine(skipped: readonly TrimSkipped[]): string {
  if (skipped.length === 1) {
    const one = skipped[0]!;
    if (one.reason === "symlink") return `openqodex: skipped ${one.path} during history trim because it is a symbolic link.`;
    if (one.reason === "not-file") return `openqodex: skipped ${one.path} during history trim because it is not a regular file.`;
    return `openqodex: skipped ${one.path} during history trim.`;
  }
  return `openqodex: skipped ${skipped.length} invalid entries in .openqodex/reviews/history during trim.`;
}

// Deletes ignored history month files in this checkout that ended more than
// 365 days ago. Never removes a tracked file, folder, or symbolic link; one
// bad entry is skipped so other months are still trimmed.
export async function trimHistoryMonths(repoRoot: string, now = Date.now()): Promise<TrimResult> {
  const names = listRepoDir(repoRoot, HISTORY_REL_DIR);
  const removed: string[] = [];
  const skipped: TrimSkipped[] = [];
  for (const name of names) {
    const match = MONTH_FILE.exec(name);
    if (match === null) continue;
    const year = Number(match[1]);
    const month = Number(match[2]);
    // UTC midnight on day 1 of the next month is the exact end of this month.
    const endOfMonthMs = Date.UTC(year, month, 1);
    if (now - endOfMonthMs <= HISTORY_KEEP_MS) continue;
    const relPath = join(HISTORY_REL_DIR, name);
    try {
      const ignored = await safeGit(repoRoot, ["check-ignore", "-q", "--", relPath]);
      if (ignored.code !== 0) continue;
      const st = repoStat(repoRoot, relPath);
      if (st === null) continue;
      if (!st.isFile()) {
        skipped.push({ path: relPath, reason: "not-file" });
        continue;
      }
      removeRepoFile(repoRoot, relPath);
      removed.push(name);
    } catch (error) {
      const msg = firstLine(error);
      skipped.push({ path: relPath, reason: /symbolic link/i.test(msg) ? "symlink" : "error" });
    }
  }
  return { removed, skipped };
}

export type CleanupOptions = {
  repoRoot: string;
  home?: string;
  now?: number;
  reportDir?: string;
  config?: Config;
  offline?: boolean;
  noticeJustShown?: boolean;
  env?: NodeJS.ProcessEnv;
  history?: ReviewHistoryLine | null;
  warn?: (line: string) => void;
  onComment?: (line: string) => void;
};

function firstLine(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.split("\n")[0] ?? "unknown error";
}

export async function cleanup(opts: CleanupOptions): Promise<void> {
  const home = opts.home ?? openqodexHomeDir();
  const now = opts.now ?? Date.now();
  const emitWarning = opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  let warned = false;
  const warnOnce = (error: unknown): void => {
    if (warned) return;
    warned = true;
    emitWarning(`openqodex: review cleanup failed: ${firstLine(error)}.`);
  };

  // 1. Append the review history line first, so a kill during later steps keeps it.
  if (opts.history !== undefined && opts.history !== null) {
    try {
      await appendReviewHistory(opts.repoRoot, opts.history, {
        env: opts.env,
        reportDir: opts.reportDir,
        warn: emitWarning,
      });
    } catch (error) {
      warnOnce(error);
    }
  }

  // 2. Trim this checkout's old history months (skipped with --report-dir).
  let trimSkipped: TrimSkipped[] = [];
  if (opts.reportDir === undefined) {
    try {
      const res = await trimHistoryMonths(opts.repoRoot, now);
      trimSkipped = res.skipped;
    } catch (error) {
      warnOnce(error);
    }
  }

  // 3. Prune old home records: every repository once a day, otherwise this one.
  // Also rate-limit trim bad-entry warnings to at most once a day per repo.
  try {
    const stamp = readPreparedStamp(home);
    const due = sweepDue(stamp.swept_at, now);
    const repoKey = repoStampKey(opts.repoRoot);
    const prevTrimWarned = readTrimWarnedAt(stamp);
    let nextTrimWarned: Record<string, string> | undefined;
    let stampDirty = false;

    if (trimSkipped.length > 0 && sweepDue(prevTrimWarned[repoKey] ?? null, now)) {
      emitWarning(trimWarningLine(trimSkipped));
      nextTrimWarned = { ...prevTrimWarned, [repoKey]: new Date(now).toISOString() };
      stampDirty = true;
    }

    if (due) {
      pruneHomeReceipts(home, now);
      pruneGraphRecords(home, now);
      const notices = stamp.notices.filter((entry) => {
        const at = Date.parse(entry.seen_at);
        return Number.isFinite(at) && now - at <= HISTORY_KEEP_MS;
      });
      const highEffortNotices = stamp.high_effort_notices?.filter((entry) => {
        const at = Date.parse(entry.seen_at);
        return Number.isFinite(at) && now - at <= HISTORY_KEEP_MS;
      });
      const sourceWarned = nextTrimWarned ?? prevTrimWarned;
      const keptWarned: Record<string, string> = {};
      for (const [k, v] of Object.entries(sourceWarned)) {
        const at = Date.parse(v);
        if (Number.isFinite(at) && now - at <= HISTORY_KEEP_MS) keptWarned[k] = v;
      }
      const next: PreparedStamp = { ...stamp, swept_at: new Date(now).toISOString(), notices };
      if (highEffortNotices !== undefined && highEffortNotices.length > 0) next.high_effort_notices = highEffortNotices;
      else delete next.high_effort_notices;
      if (Object.keys(keptWarned).length > 0) next.trim_warned_at = keptWarned;
      else delete next.trim_warned_at;
      writePreparedStamp(home, next);
    } else {
      pruneRepoHomeReceipts(home, opts.repoRoot, now);
      if (stampDirty && nextTrimWarned !== undefined) {
        writePreparedStamp(home, { ...stamp, trim_warned_at: nextTrimWarned });
      }
    }
  } catch (error) {
    warnOnce(error);
  }

  // 4. Catch up a waiting pull request comment (3s deadline, local waiting
  // check first so a push with no waiting record costs no gh call).
  if (opts.reportDir === undefined && opts.config !== undefined) {
    try {
      const postedLine = await catchUpComment({
        repoRoot: opts.repoRoot,
        home,
        config: opts.config,
        offline: opts.offline,
        noticeJustShown: opts.noticeJustShown,
        env: opts.env,
        warn: emitWarning,
      });
      if (postedLine !== null) {
        (opts.onComment ?? emitWarning)(postedLine);
      }
    } catch (error) {
      warnOnce(error);
    }
  }
}
