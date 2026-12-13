// Cleanup after every review: appends the review history line (when a review
// ran outside CI and without --report-dir), trims this checkout's history
// months past 365 days, and prunes home records past 30 days (this repository
// on every run, every repository once a day via ~/.openqodex/prepared.json).
// Order: history line, then trim, then catch-up (added in P6). A failure warns
// once and never changes the review's exit code.
import { join } from "node:path";
import { STATE_DIR, listRepoDir, removeRepoFile, safeGit } from "@openqodex/core";
import { homeGuard } from "./agents/guarded-fs.js";
import { appendReviewHistory, type ReviewHistoryLine } from "./history.js";
import { openqodexHomeDir } from "./launcher.js";
import { pruneHomeReceipts, pruneRepoHomeReceipts } from "./receipts.js";

const STAMP_FILE = "prepared.json";
const MAX_STAMP_BYTES = 256 * 1024;
const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
export const HISTORY_KEEP_MS = 365 * 24 * 60 * 60 * 1000;
const HISTORY_REL_DIR = join(STATE_DIR, "reviews", "history");
const MONTH_FILE = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/;

export type PreparedNotice = { hash: string; seen_at: string };

export type PreparedStamp = {
  v: 1;
  version: string | null;
  attempts: number;
  swept_at: string | null;
  notices: PreparedNotice[];
};

export function emptyPreparedStamp(): PreparedStamp {
  return { v: 1, version: null, attempts: 0, swept_at: null, notices: [] };
}

export function preparedStampPath(home: string): string {
  return join(home, STAMP_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPreparedStamp(home: string): PreparedStamp {
  try {
    const buf = homeGuard(home).read(preparedStampPath(home), MAX_STAMP_BYTES);
    if (buf === null) return emptyPreparedStamp();
    const parsed: unknown = JSON.parse(buf.toString("utf8"));
    if (!isRecord(parsed)) return emptyPreparedStamp();
    const notices: PreparedNotice[] = Array.isArray(parsed.notices)
      ? parsed.notices.filter(isRecord).flatMap((entry) =>
          typeof entry.hash === "string" && typeof entry.seen_at === "string"
            ? [{ hash: entry.hash, seen_at: entry.seen_at }]
            : [],
        )
      : [];
    const attempts =
      typeof parsed.attempts === "number" && Number.isInteger(parsed.attempts) && parsed.attempts >= 0
        ? parsed.attempts
        : 0;
    return {
      v: 1,
      version: typeof parsed.version === "string" ? parsed.version : null,
      attempts,
      swept_at: typeof parsed.swept_at === "string" ? parsed.swept_at : null,
      notices,
    };
  } catch {
    return emptyPreparedStamp();
  }
}

export function writePreparedStamp(home: string, stamp: PreparedStamp): void {
  const text = `${JSON.stringify(stamp, null, 2)}\n`;
  homeGuard(home).write(preparedStampPath(home), text, { mode: 0o600, folderMode: 0o700 });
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

// Deletes ignored history month files in this checkout that ended more than
// 365 days ago. Never removes a tracked file or follows a symbolic link.
export async function trimHistoryMonths(repoRoot: string, now = Date.now()): Promise<string[]> {
  const names = listRepoDir(repoRoot, HISTORY_REL_DIR);
  const removed: string[] = [];
  for (const name of names) {
    const match = MONTH_FILE.exec(name);
    if (match === null) continue;
    const year = Number(match[1]);
    const month = Number(match[2]);
    // UTC midnight on day 1 of the next month is the exact end of this month.
    const endOfMonthMs = Date.UTC(year, month, 1);
    if (now - endOfMonthMs <= HISTORY_KEEP_MS) continue;
    const relPath = join(HISTORY_REL_DIR, name);
    const ignored = await safeGit(repoRoot, ["check-ignore", "-q", relPath]);
    if (ignored.code !== 0) continue;
    removeRepoFile(repoRoot, relPath);
    removed.push(name);
  }
  return removed;
}

export type CleanupOptions = {
  repoRoot: string;
  home?: string;
  now?: number;
  reportDir?: string;
  env?: NodeJS.ProcessEnv;
  history?: ReviewHistoryLine | null;
  warn?: (line: string) => void;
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
  if (opts.reportDir === undefined) {
    try {
      await trimHistoryMonths(opts.repoRoot, now);
    } catch (error) {
      warnOnce(error);
    }
  }

  // 3. Prune old home records: every repository once a day, otherwise this one.
  try {
    const stamp = readPreparedStamp(home);
    if (sweepDue(stamp.swept_at, now)) {
      pruneHomeReceipts(home, now);
      const notices = stamp.notices.filter((entry) => {
        const at = Date.parse(entry.seen_at);
        return Number.isFinite(at) && now - at <= HISTORY_KEEP_MS;
      });
      writePreparedStamp(home, { ...stamp, swept_at: new Date(now).toISOString(), notices });
    } else {
      pruneRepoHomeReceipts(home, opts.repoRoot, now);
    }
  } catch (error) {
    warnOnce(error);
  }
}
