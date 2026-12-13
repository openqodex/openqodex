// Cleanup after every review: removes old home records for this repository,
// sweeps every repository once a day (and expires stale notice entries in
// ~/.openqodex/prepared.json), and trims history months older than 365 days
// in this checkout.
//
// Ways it could fail, written before the code:
//  1. Two repositories have records past 30 days and two reviews run in the
//     first: both reviews sweep both repositories instead of only the first,
//     or neither sweeps the second repository.
//  2. A future swept_at in prepared.json (clock moved back) skips the daily
//     sweep instead of counting as due.
//  3. The daily sweep drops version or attempts from prepared.json, keeps
//     notices older than 365 days, drops fresh notices, or writes prepared.json
//     readable by other users.
//  4. Trimming deletes a month younger than 365 days after its last day,
//     leaves a month past 365 days, deletes a git-tracked month file, or
//     follows a symlink.
//  5. Cleanup with --report-dir touches .openqodex/ in the checkout.
//  6. A failure during cleanup throws, changes the review's exit code, or
//     prints more than one warning.
//  7. Cleanup does not run on every review outcome (nothing, unavailable,
//     reviewed).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { cleanup, preparedStampPath, readPreparedStamp, writePreparedStamp } from "../src/cleanup.js";
import { parseFlags } from "../src/flags.js";
import { homeReceiptPath, writeHomeLastReview, writeHomeReceipt, writeHomeRun } from "../src/receipts.js";
import { runReview } from "../src/review-run.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

const DAY_MS = 24 * 60 * 60 * 1000;

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function makeRepo(name: string, uncommitted = false): string {
  const dir = realpathSync(tempDir(`oq-p1-${name}-`));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "hello\n");
  mkdirSync(join(dir, ".openqodex"), { recursive: true });
  writeFileSync(join(dir, ".openqodex", ".gitignore"), "reviews/\nlatest.json\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  if (uncommitted) {
    mkdirSync(join(dir, "db"), { recursive: true });
    writeFileSync(join(dir, "db/x.sql"), "CREATE OR REPLACE FUNCTION public.admin_get_hygiene()\nRETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT 1 $$;\n");
  }
  return dir;
}

function plantOldRecords(home: string, repoRoot: string, idChar: string, now: number): string[] {
  const changeId = idChar.repeat(64);
  const runId = `20250101-000000-${idChar.repeat(12)}`;
  writeHomeReceipt(home, repoRoot, {
    version: 1,
    change_id: changeId,
    kind: "complete",
    verdict: "passed",
    block_on_severity: null,
    base: { ref: "main", sha: "0".repeat(40) },
    report: ".openqodex/reviews/r/report.md",
    counts: null,
    missing: null,
    written_at: new Date(now - 45 * DAY_MS).toISOString(),
  });
  writeHomeRun(home, repoRoot, runId, {
    version: 1,
    change_id: changeId,
    config_hash: "h",
    instructions_hash: null,
    manifest_sha256: "a",
    scan_sha256: "b",
    candidates_sha256: "c",
    run_sha256: "d",
    written_at: new Date(now - 45 * DAY_MS).toISOString(),
  });
  writeHomeLastReview(home, repoRoot, { dir: join(repoRoot, ".openqodex/reviews/r"), shown: ".openqodex/reviews/r", changeId, reportSha256: idChar.repeat(64) });
  const receiptFile = homeReceiptPath(home, repoRoot, changeId);
  const receiptDir = join(receiptFile, "..");
  const latestFile = join(receiptDir, "latest.json");
  const repoHash = readdirSync(join(home, "runs")).find((d) => existsSync(join(home, "runs", d, `${runId}.json`)))!;
  const runFile = join(home, "runs", repoHash, `${runId}.json`);
  const lastFile = join(home, "last-review", repoHash, "last-review.json");
  const old = new Date(now - 45 * DAY_MS);
  for (const p of [receiptFile, latestFile, runFile, lastFile]) utimesSync(p, old, old);
  return [receiptFile, latestFile, runFile, lastFile];
}

const cleanReviewer: ReviewerDriver = {
  name: "claude",
  traced: true,
  detect: async () => ({ ok: true, version: "9.9.9", bin: "/fake/claude" }),
  start(): ReviewerSession {
    let brief: string | null = null;
    return {
      pid: 1,
      async send(text: string): Promise<Turn> {
        brief ??= text;
        const id = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "missing";
        const dropped = [...new Set([...brief.matchAll(/^- (c\d+) \[/gm)].map((m) => m[1]))].map((c) => ({
          candidate: c,
          reason: "internal helper",
          file_path: "db/x.sql",
          line_number: 1,
        }));
        const finalText = JSON.stringify({ version: 2, change_id: id, summary: "Clean.", findings: [], dropped });
        return {
          finalText,
          calls: [{ tool: "Read", input: { file_path: "db/x.sql" }, ok: true, read: { path: "db/x.sql", start: 1, lines: 2 } }],
          usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null },
          sessionId: "s",
          failure: null,
        };
      },
      async close() {},
    };
  },
};

const unavailableReviewer: ReviewerDriver = {
  name: "claude",
  traced: true,
  detect: async () => ({ ok: false, missing: "not installed", fix: "install claude" }),
  start() {
    throw new Error("should not start");
  },
};

let home = "";
let out = "";
let err = "";
beforeEach(() => {
  home = realpathSync(tempDir("oq-p1-home-"));
  out = "";
  err = "";
  vi.stubEnv("OPENQODEX_HOME", home);
  vi.stubEnv(DEPTH_ENV, "");
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("1. daily sweep across repositories versus per-repo prune", () => {
  it("old records for two repos, two reviews in repo A: only the first sweeps both", async () => {
    const repoA = makeRepo("a");
    const repoB = makeRepo("b");
    const t1 = Date.UTC(2026, 11, 14, 12, 0, 0);

    const oldA1 = plantOldRecords(home, repoA, "a", t1);
    const oldB1 = plantOldRecords(home, repoB, "b", t1);

    await cleanup({ repoRoot: repoA, home, now: t1 });
    for (const p of [...oldA1, ...oldB1]) expect(existsSync(p), p).toBe(false);

    const stamp = readPreparedStamp(home);
    expect(stamp.swept_at).toBe(new Date(t1).toISOString());
    expect(statSync(preparedStampPath(home)).mode & 0o777).toBe(0o600);

    // One hour later: plant new old records for both repos and clean up repo A again.
    const t2 = t1 + 60 * 60 * 1000;
    const oldA2 = plantOldRecords(home, repoA, "c", t2);
    const oldB2 = plantOldRecords(home, repoB, "d", t2);

    await cleanup({ repoRoot: repoA, home, now: t2 });
    // Repo A's old records are pruned, while repo B's wait for the next daily sweep.
    for (const p of oldA2) expect(existsSync(p), p).toBe(false);
    for (const p of oldB2) expect(existsSync(p), p).toBe(true);
    expect(readPreparedStamp(home).swept_at).toBe(new Date(t1).toISOString());
  });
});

describe("2 and 3. swept_at in the future and prepared.json notices retention", () => {
  it("treats a future swept_at as due, preserves version/attempts, and drops notices older than 365 days", async () => {
    const repoA = makeRepo("future-a");
    const repoB = makeRepo("future-b");
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);

    writePreparedStamp(home, {
      v: 1,
      version: "0.30.0",
      attempts: 2,
      swept_at: new Date(now + 2 * DAY_MS).toISOString(),
      notices: [
        { hash: "oldhash", seen_at: new Date(now - 366 * DAY_MS).toISOString() },
        { hash: "freshhash", seen_at: new Date(now - 10 * DAY_MS).toISOString() },
      ],
    });
    const oldB = plantOldRecords(home, repoB, "e", now);

    await cleanup({ repoRoot: repoA, home, now });

    for (const p of oldB) expect(existsSync(p), p).toBe(false);
    const updated = readPreparedStamp(home);
    expect(updated.version).toBe("0.30.0");
    expect(updated.attempts).toBe(2);
    expect(updated.swept_at).toBe(new Date(now).toISOString());
    expect(updated.notices).toEqual([{ hash: "freshhash", seen_at: new Date(now - 10 * DAY_MS).toISOString() }]);
  });
});

describe("4. history month trimming past 365 days", () => {
  it("deletes ignored months past 365 days after their last day, keeps younger months, and never deletes tracked months", async () => {
    const dir = makeRepo("trim");
    const historyDir = join(dir, ".openqodex", "reviews", "history");
    mkdirSync(historyDir, { recursive: true });
    // Now: 2026-12-14 UTC.
    // 2025-11 ended 2025-12-01 (378 days ago -> delete).
    // 2025-12 ended 2026-01-01 (347 days ago -> keep).
    // 2024-06 ended 2024-07-01 (tracked by git -> must stay untouched).
    writeFileSync(join(historyDir, "2025-11.jsonl"), '{"v":1}\n');
    writeFileSync(join(historyDir, "2025-12.jsonl"), '{"v":1}\n');
    writeFileSync(join(historyDir, "2024-06.jsonl"), '{"v":1}\n');
    git(dir, "add", "-f", ".openqodex/reviews/history/2024-06.jsonl");
    git(dir, "commit", "-qm", "Track old history file");

    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    await cleanup({ repoRoot: dir, home, now });

    expect(existsSync(join(historyDir, "2025-11.jsonl"))).toBe(false);
    expect(existsSync(join(historyDir, "2025-12.jsonl"))).toBe(true);
    expect(existsSync(join(historyDir, "2024-06.jsonl"))).toBe(true);
  });
});

describe("5. --report-dir leaves .openqodex in the checkout untouched", () => {
  it("does not read or fail on a symlinked .openqodex/reviews when reportDir is set", async () => {
    const dir = makeRepo("reportdir");
    const away = realpathSync(tempDir("oq-p1-away-"));
    mkdirSync(join(away, "history"), { recursive: true });
    writeFileSync(join(away, "history", "2020-01.jsonl"), '{"v":1}\n');
    symlinkSync(away, join(dir, ".openqodex", "reviews"));

    const warnings: string[] = [];
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const oldHome = plantOldRecords(home, dir, "f", now);

    await cleanup({ repoRoot: dir, home, now, reportDir: join(away, "out"), warn: (m) => warnings.push(m) });

    expect(warnings).toEqual([]);
    expect(existsSync(join(away, "history", "2020-01.jsonl"))).toBe(true);
    for (const p of oldHome) expect(existsSync(p), p).toBe(false);
  });
});

describe("6 and 7. cleanup runs on every review outcome and failures warn once without changing exit code", () => {
  it("runs after a clean review, an empty change (nothing), and an unavailable reviewer", async () => {
    // 1) nothing outcome
    const emptyRepo = makeRepo("nothing", false);
    const oldEmpty = plantOldRecords(home, emptyRepo, "1", Date.now());
    const f1 = parseFlags(["--cwd", emptyRepo, "--no-color", "--no-install", "--format", "json"], {});
    expect(await runReview({ flags: f1.global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [cleanReviewer] })).toBe(0);
    for (const p of oldEmpty) expect(existsSync(p), p).toBe(false);

    // 2) unavailable outcome
    const unavailRepo = makeRepo("unavail", true);
    const oldUnavail = plantOldRecords(home, unavailRepo, "2", Date.now());
    const f2 = parseFlags(["--cwd", unavailRepo, "--no-color", "--no-install", "--format", "json"], {});
    expect(await runReview({ flags: f2.global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [unavailableReviewer] })).toBe(2);
    for (const p of oldUnavail) expect(existsSync(p), p).toBe(false);

    // 3) reviewed outcome
    const okRepo = makeRepo("reviewed", true);
    const oldOk = plantOldRecords(home, okRepo, "3", Date.now());
    const f3 = parseFlags(["--cwd", okRepo, "--no-color", "--no-install", "--format", "json"], {});
    expect(await runReview({ flags: f3.global, scope: {}, noGraph: true, only: "sqllint", stages: "one-step", timeoutMs: 60_000, drivers: [cleanReviewer] })).toBe(0);
    // Old receipt and run record are pruned; last-review.json was refreshed by this review.
    expect(existsSync(oldOk[0]!)).toBe(false);
    expect(existsSync(oldOk[2]!)).toBe(false);
    expect(JSON.parse(readFileSync(oldOk[3]!, "utf8")).change_id).not.toBe("3".repeat(64));
    expect(JSON.parse(out)).toMatchObject({ kind: "review" });
  });

  it("warns once and preserves exit code 0 when .openqodex/reviews/history is a symlink", async () => {
    const dir = makeRepo("symlink-fail", true);
    const away = realpathSync(tempDir("oq-p1-sym-away-"));
    mkdirSync(join(dir, ".openqodex", "reviews"), { recursive: true });
    symlinkSync(away, join(dir, ".openqodex", "reviews", "history"));

    const { global } = parseFlags(["--cwd", dir, "--no-color", "--no-install", "--format", "json"], {});
    const code = await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", stages: "one-step", timeoutMs: 60_000, drivers: [cleanReviewer] });
    expect(code).toBe(0);
    const cleanupWarnings = err.split("\n").filter((l) => l.includes("openqodex: review cleanup"));
    expect(cleanupWarnings).toHaveLength(1);
    expect(readFileSync(join(dir, ".openqodex", "latest.json"), "utf8")).toContain('"kind": "review"');
  });
});
