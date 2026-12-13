// `openqodex recap [--days <n>] [--json] [--forget]`: offline summary of local
// review history across every work tree of this repository. Skips tracked files
// and unparseable lines. Never claims findings were "fixed".
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  OpenQodexError,
  RUN_FILE_MAX_BYTES,
  findRepoRoot,
  listRepoDir,
  readRepoFile,
  removeRepoFile,
  repoStat,
  safeGit,
  type Severity,
} from "@openqodex/core";
import { EXIT_OK } from "../exit-codes.js";
import { parseFlags } from "../flags.js";
import { HISTORY_REL_DIR, emptyCounts, parseHistoryLine, type ReviewHistoryLine, type SeverityCounts } from "../history.js";
import { noteSub } from "../telemetry/dispatch.js";

const DEFAULT_DAYS = 7;
const MAX_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_FILE = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/;
const SEVERITY_ORDER: readonly Severity[] = ["critical", "major", "minor", "nitpick", "info"];

export type RecapSummary = {
  days: number;
  worktrees: number;
  reviews: number;
  complete: number;
  branches_cleaned: string[];
  findings_first_complete: SeverityCounts;
  findings_last_complete: SeverityCounts;
  skipped: string[];
};

function parseDays(value: string | undefined): number {
  if (value === undefined) return DEFAULT_DAYS;
  if (!/^[1-9]\d*$/.test(value)) throw new OpenQodexError(`--days takes a whole number of days from 1 to ${MAX_DAYS}.`);
  const n = Number(value);
  if (n < 1 || n > MAX_DAYS) throw new OpenQodexError(`--days takes a whole number of days from 1 to ${MAX_DAYS}.`);
  return n;
}

function realOrGiven(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// Lists every non-bare existing work tree of this repository from
// `git worktree list --porcelain`.
export async function listWorktrees(repoRoot: string): Promise<string[]> {
  const res = await safeGit(repoRoot, ["worktree", "list", "--porcelain"]);
  if (res.code !== 0) return [realOrGiven(repoRoot)];
  const blocks = res.stdout.toString("utf8").split(/\r?\n\r?\n/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).filter((l) => l !== "");
    if (lines.length === 0 || lines.includes("bare")) continue;
    const wt = lines.find((l) => l.startsWith("worktree "));
    if (wt === undefined) continue;
    const dir = realOrGiven(wt.slice("worktree ".length));
    if (seen.has(dir) || !existsSync(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  if (out.length === 0) out.push(realOrGiven(repoRoot));
  return out;
}

function totalFindings(counts: SeverityCounts): number {
  return counts.critical + counts.major + counts.minor + counts.nitpick + counts.info;
}

function breakdownText(counts: SeverityCounts): string {
  return SEVERITY_ORDER.filter((s) => counts[s] > 0)
    .map((s) => `${counts[s]} ${s}`)
    .join(", ");
}

function addCounts(into: SeverityCounts, add: SeverityCounts): void {
  for (const s of SEVERITY_ORDER) into[s] += add[s];
}

function summarize(reviews: ReviewHistoryLine[], days: number, worktrees: number, skipped: string[]): RecapSummary {
  const ordered = [...reviews].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const firstCounts = emptyCounts();
  const lastCounts = emptyCounts();
  let complete = 0;
  const groups = new Map<string, ReviewHistoryLine[]>();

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
    addCounts(firstCounts, first.counts);
    addCounts(lastCounts, last.counts);
    if (totalFindings(first.counts) > 0 && totalFindings(last.counts) === 0 && first.branch !== null) {
      cleaned.add(first.branch);
    }
  }

  return {
    days,
    worktrees,
    reviews: ordered.length,
    complete,
    branches_cleaned: [...cleaned].sort(),
    findings_first_complete: firstCounts,
    findings_last_complete: lastCounts,
    skipped,
  };
}

function formatText(summary: RecapSummary, skippedLines: string[]): string {
  const lines: string[] = [...skippedLines];
  const dayWord = summary.days === 1 ? "day" : "days";
  if (summary.reviews === 0) {
    lines.push(`No reviews in the last ${summary.days} ${dayWord}.`);
  } else {
    const n = summary.branches_cleaned.length;
    lines.push(`Last ${summary.days} ${dayWord}: ${n} ${n === 1 ? "branch" : "branches"} had findings at the first complete review and none at the last.`);
    if (n > 0) lines.push(`Branches: ${summary.branches_cleaned.join(", ")}.`);
    lines.push(`Reviews: ${summary.reviews} (${summary.complete} complete).`);
    const firstTotal = totalFindings(summary.findings_first_complete);
    const lastTotal = totalFindings(summary.findings_last_complete);
    lines.push(
      firstTotal > 0
        ? `Findings at first complete review across branches: ${firstTotal} (${breakdownText(summary.findings_first_complete)}).`
        : "Findings at first complete review across branches: 0.",
    );
    lines.push(
      lastTotal > 0
        ? `Findings still open at last complete review across branches: ${lastTotal} (${breakdownText(summary.findings_last_complete)}).`
        : "Findings still open at last complete review across branches: 0.",
    );
  }
  lines.push("Read from files on this machine.");
  lines.push("History of deleted work trees, or of a month a branch checkout replaced, is gone.");
  return `${lines.join("\n")}\n`;
}

async function forgetHistory(worktrees: string[], json: boolean): Promise<number> {
  const removed: string[] = [];
  const skipped: string[] = [];
  const skippedLines: string[] = [];

  for (const wt of worktrees) {
    let st;
    try {
      st = repoStat(wt, HISTORY_REL_DIR);
    } catch {
      continue;
    }
    if (!st?.isDirectory()) continue;
    const entries = listRepoDir(wt, HISTORY_REL_DIR);
    for (const name of entries) {
      const relPath = `${HISTORY_REL_DIR}/${name}`;
      const tracked = await safeGit(wt, ["ls-files", "--error-unmatch", "--", relPath]);
      if (tracked.code === 0) {
        skipped.push(relPath);
        skippedLines.push(`Skipped ${relPath}: git tracks it, so it was not removed.`);
        continue;
      }
      try {
        removeRepoFile(wt, relPath);
      } catch {
        // Leave non-removable entries in place.
      }
    }
    if (listRepoDir(wt, HISTORY_REL_DIR).length === 0) {
      try {
        removeRepoFile(wt, HISTORY_REL_DIR);
        removed.push(join(wt, HISTORY_REL_DIR));
      } catch {
        // Leave folder if it could not be removed.
      }
    }
  }

  if (json) {
    for (const line of skippedLines) process.stderr.write(`${line}\n`);
    process.stdout.write(`${JSON.stringify({ removed, skipped }, null, 2)}\n`);
    return EXIT_OK;
  }

  const out: string[] = [...skippedLines, ...removed.map((dir) => `Removed ${dir}.`)];
  if (out.length === 0) out.push("No review history found.");
  process.stdout.write(`${out.join("\n")}\n`);
  return EXIT_OK;
}

export async function run(args: string[]): Promise<number> {
  const { global, bools, values } = parseFlags(args, {
    bools: ["--json", "--forget"],
    values: ["--days"],
    globals: ["--cwd", "--no-color", "--quiet", "--verbose"],
  });
  const days = parseDays(values.get("--days"));
  const json = bools.has("--json");
  const repoRoot = await findRepoRoot(global.cwd);
  const worktrees = await listWorktrees(repoRoot);

  if (bools.has("--forget")) {
    noteSub("forget");
    return forgetHistory(worktrees, json);
  }

  const cutoffMs = Date.now() - days * DAY_MS;
  const reviews: ReviewHistoryLine[] = [];
  const skipped: string[] = [];
  const skippedLines: string[] = [];

  for (const wt of worktrees) {
    let names: string[];
    try {
      names = listRepoDir(wt, HISTORY_REL_DIR);
    } catch {
      continue;
    }
    const monthFiles = names.filter((n) => MONTH_FILE.test(n)).sort();
    for (const name of monthFiles) {
      const relPath = `${HISTORY_REL_DIR}/${name}`;
      const tracked = await safeGit(wt, ["ls-files", "--error-unmatch", "--", relPath]);
      if (tracked.code === 0) {
        skipped.push(relPath);
        skippedLines.push(`Skipped ${relPath}: git tracks it, so it is not this machine's history.`);
        continue;
      }
      let text: string | null;
      try {
        text = readRepoFile(wt, relPath, RUN_FILE_MAX_BYTES);
      } catch {
        continue;
      }
      if (text === null) continue;
      for (const raw of text.split(/\r?\n/)) {
        const entry = parseHistoryLine(raw);
        if (entry === null || entry.type !== "review") continue;
        if (Date.parse(entry.at) >= cutoffMs) reviews.push(entry);
      }
    }
  }

  const summary = summarize(reviews, days, worktrees.length, skipped);
  if (json) {
    for (const line of skippedLines) process.stderr.write(`${line}\n`);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(formatText(summary, skippedLines));
  }
  return EXIT_OK;
}
