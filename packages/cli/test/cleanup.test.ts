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
//  3. The daily sweep drops version, attempts, or unknown fields from a newer
//     version in prepared.json, forces v back to 1, keeps notices older than
//     365 days, drops fresh notices, or writes prepared.json readable by other
//     users.
//  4. Trimming deletes a month younger than 365 days after its last day,
//     leaves a month past 365 days, deletes a git-tracked month file, follows
//     a symlink, lets one bad entry (symlinked month, folder, odd name) stop
//     other months from being trimmed, or prints the trim warning more than
//     once a day.
//  5. Cleanup with --report-dir touches .openqodex/ in the checkout.
//  6. A failure during cleanup throws, changes the review's exit code, or
//     prints more than one warning.
//  7. Cleanup does not run on every review outcome (nothing, unavailable,
//     reviewed, thrown error, or two-step review --agent / --finalize); or a
//     cleanup failure replaces the thrown error; or a failed review writes
//     findings counts instead of null.
//  8. The daily sweep leaves the code graph's record of a repository that was
//     deleted or replaced, so the home grows with every worktree and temporary
//     folder; or it removes the record of a repository that is there, of one it
//     could not look at, or of one gone for less than 30 days (an unplugged
//     drive); or it removes a file that is not such a record, follows a link,
//     or stops at the first bad entry.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lutimesSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { cleanup, preparedStampPath, readPreparedStamp, writePreparedStamp } from "../src/cleanup.js";
import { run as runGraphCommand } from "../src/commands/graph.js";
import { run as runReviewCommand } from "../src/commands/review.js";
import { parseFlags } from "../src/flags.js";
import { parseHistoryLine } from "../src/history.js";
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
  for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "JENKINS_URL", "TF_BUILD", "TEAMCITY_VERSION", "BUILDKITE", "CODEBUILD_BUILD_ID", "BUILDER_OUTPUT"]) {
    vi.stubEnv(k, "");
  }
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

  it("keeps unknown fields and future schema version in prepared.json across daily rewrites (failure 3)", async () => {
    const repoA = makeRepo("future-fields");
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const stampPath = preparedStampPath(home);
    writeFileSync(
      stampPath,
      JSON.stringify({
        v: 2,
        version: "0.35.0",
        attempts: 1,
        swept_at: new Date(now - 2 * DAY_MS).toISOString(),
        notices: [{ hash: "freshhash", seen_at: new Date(now - 5 * DAY_MS).toISOString(), extra_notice_field: "keep" }],
        future_flag: true,
        future_data: { nested: [1, 2, 3] },
      }) + "\n",
      { mode: 0o600 },
    );

    await cleanup({ repoRoot: repoA, home, now });

    const raw = JSON.parse(readFileSync(stampPath, "utf8")) as Record<string, unknown>;
    expect(raw.v).toBe(2);
    expect(raw.version).toBe("0.35.0");
    expect(raw.attempts).toBe(1);
    expect(raw.swept_at).toBe(new Date(now).toISOString());
    expect(raw.future_flag).toBe(true);
    expect(raw.future_data).toEqual({ nested: [1, 2, 3] });
    expect(raw.notices).toEqual([{ hash: "freshhash", seen_at: new Date(now - 5 * DAY_MS).toISOString(), extra_notice_field: "keep" }]);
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

  it("skips a symlinked month file, a folder, and an odd name, trims other old months, and warns at most once a day (failure 4)", async () => {
    const dir = makeRepo("trim-bad");
    const away = realpathSync(tempDir("oq-p1-trim-away-"));
    const outsideTarget = join(away, "keep.jsonl");
    writeFileSync(outsideTarget, "outside\n");

    const historyDir = join(dir, ".openqodex", "reviews", "history");
    mkdirSync(historyDir, { recursive: true });
    // Bad entries: symlinked old month, folder named like an old month, and odd filename.
    symlinkSync(outsideTarget, join(historyDir, "2023-01.jsonl"));
    mkdirSync(join(historyDir, "2023-02.jsonl"));
    writeFileSync(join(historyDir, "weird-entry.tmp"), "odd\n");
    // Valid old month past 365 days: must still be trimmed!
    writeFileSync(join(historyDir, "2025-11.jsonl"), '{"v":1}\n');

    const t1 = Date.UTC(2026, 11, 14, 12, 0, 0);
    const warnings1: string[] = [];
    await cleanup({ repoRoot: dir, home, now: t1, warn: (m) => warnings1.push(m) });

    expect(existsSync(join(historyDir, "2025-11.jsonl"))).toBe(false);
    expect(readFileSync(outsideTarget, "utf8")).toBe("outside\n");
    expect(existsSync(join(historyDir, "2023-02.jsonl"))).toBe(true);
    expect(existsSync(join(historyDir, "weird-entry.tmp"))).toBe(true);
    expect(warnings1).toHaveLength(1);

    // Same day (1 hour later): plant another old month; it is trimmed, and NO warning prints.
    writeFileSync(join(historyDir, "2025-10.jsonl"), '{"v":1}\n');
    const warnings2: string[] = [];
    await cleanup({ repoRoot: dir, home, now: t1 + 60 * 60 * 1000, warn: (m) => warnings2.push(m) });
    expect(existsSync(join(historyDir, "2025-10.jsonl"))).toBe(false);
    expect(warnings2).toEqual([]);

    // Next day (25 hours later): warning prints once again.
    const warnings3: string[] = [];
    await cleanup({ repoRoot: dir, home, now: t1 + 25 * 60 * 60 * 1000, warn: (m) => warnings3.push(m) });
    expect(warnings3).toHaveLength(1);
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

  it("runs cleanup, trims old months, prunes home records, and writes a failed history line without counts when a review throws (failure 7)", async () => {
    const dir = makeRepo("throw", true);
    const histDir = join(dir, ".openqodex", "reviews", "history");
    mkdirSync(histDir, { recursive: true });
    writeFileSync(join(histDir, "2020-01.jsonl"), '{"v":1}\n');
    const oldHome = plantOldRecords(home, dir, "7", Date.now());

    const throwingDriver: ReviewerDriver = {
      name: "claude",
      traced: true,
      detect: async () => {
        throw new Error("driver exploded");
      },
      start() {
        throw new Error("should not start");
      },
    };

    const { global } = parseFlags(["--cwd", dir, "--no-color", "--no-install", "--format", "json"], {});
    await expect(
      runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", stages: "one-step", timeoutMs: 60_000, drivers: [throwingDriver] }),
    ).rejects.toThrow("driver exploded");

    // Old month trimmed and old home records pruned despite the throw.
    expect(existsSync(join(histDir, "2020-01.jsonl"))).toBe(false);
    for (const p of oldHome) expect(existsSync(p), p).toBe(false);

    // One history line recorded with status failed and no findings counts.
    const files = readdirSync(histDir).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const lines = readFileSync(join(histDir, files[0]!), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = parseHistoryLine(lines[0]!);
    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe("review");
    if (parsed?.type === "review") {
      expect(parsed.status).toBe("failed");
      expect(parsed.verdict).toBeNull();
      expect(parsed.counts).toBeNull();
    }

    // A cleanup failure (symlinked history folder) never replaces the thrown error.
    const symDir = makeRepo("throw-sym", true);
    const away = realpathSync(tempDir("oq-p1-throw-away-"));
    mkdirSync(join(symDir, ".openqodex", "reviews"), { recursive: true });
    symlinkSync(away, join(symDir, ".openqodex", "reviews", "history"));
    const fSym = parseFlags(["--cwd", symDir, "--no-color", "--no-install", "--format", "json"], {});
    await expect(
      runReview({ flags: fSym.global, scope: {}, noGraph: true, only: "sqllint", stages: "one-step", timeoutMs: 60_000, drivers: [throwingDriver] }),
    ).rejects.toThrow("driver exploded");
  });

  it("writes one history line and runs cleanup once at finalize for the two-step --agent / --finalize review (failure 7)", async () => {
    const dir = makeRepo("two-step", true);
    const histDir = join(dir, ".openqodex", "reviews", "history");
    mkdirSync(histDir, { recursive: true });
    writeFileSync(join(histDir, "2020-01.jsonl"), '{"v":1}\n');
    const oldHome = plantOldRecords(home, dir, "8", Date.now());

    // Step 1: review --agent does not write history or run cleanup.
    expect(await runReviewCommand(["--agent", "--cwd", dir, "--no-color", "--no-install", "--no-graph", "--only", "sqllint"])).toBe(0);
    expect(existsSync(join(histDir, "2020-01.jsonl"))).toBe(true);
    for (const p of oldHome) expect(existsSync(p), p).toBe(true);
    expect(readdirSync(histDir).filter((f) => f.endsWith(".jsonl"))).toEqual(["2020-01.jsonl"]);

    // Step 2: write agent findings and finalize.
    const latest = JSON.parse(readFileSync(join(dir, ".openqodex", "latest.json"), "utf8")) as { dir: string; change_id: string };
    const candidates = JSON.parse(readFileSync(join(dir, latest.dir, "candidates.json"), "utf8")) as { id: string }[];
    writeFileSync(
      join(dir, latest.dir, "agent-findings.json"),
      JSON.stringify({
        version: 1,
        change_id: latest.change_id,
        reviewer: "same-agent",
        summary: "Clean.",
        findings: [],
        dropped: candidates.map((c) => ({ candidate: c.id, reason: "internal helper", file_path: "db/x.sql", line_number: 1 })),
      }),
    );

    expect(await runReviewCommand(["--finalize", "--cwd", dir, "--no-color"])).toBe(0);

    // Old month trimmed and old home records pruned at finalize.
    expect(existsSync(join(histDir, "2020-01.jsonl"))).toBe(false);
    expect(existsSync(oldHome[0]!)).toBe(false);
    expect(existsSync(oldHome[2]!)).toBe(false);

    // Exactly one history line written for the finalized review.
    const files = readdirSync(histDir).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const lines = readFileSync(join(histDir, files[0]!), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = parseHistoryLine(lines[0]!);
    expect(parsed).not.toBeNull();
    if (parsed?.type === "review") {
      expect(parsed.status).toBe("complete");
      expect(parsed.verdict).toBe("passed");
      expect(parsed.change).toBe(latest.change_id);
      expect(parsed.mode).toBe("one-step");
      expect(parsed.counts).toEqual({ critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 });
    }
  });
});

describe("8. the daily sweep and the code graph's records", () => {
  // The record `openqodex graph build` writes for the repository at `dir`.
  async function graphRecord(dir: string): Promise<string> {
    expect(await runGraphCommand(["build", "--cwd", dir])).toBe(0);
    // Named by the same repository id as the receipts folder.
    const file = join(home, "graph", `${basename(dirname(homeReceiptPath(home, dir, "latest")))}.json`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ repo: { path: dir, ino: statSync(dir, { bigint: true }).ino.toString() } });
    return file;
  }

  it("removes the records of deleted and replaced repositories and keeps every other file as it was (failure 8)", async () => {
    const now = Date.now();
    const old = new Date(now - 45 * DAY_MS);
    const graphDir = join(home, "graph");

    const live = await graphRecord(makeRepo("live"));

    const deletedRepo = makeRepo('deleted "é" ');
    const deleted = await graphRecord(deletedRepo);
    // As large as the records of real repositories: past what one short read holds.
    const big = JSON.parse(readFileSync(deleted, "utf8")) as { facts: Record<string, string> };
    for (let i = 0; i < 5_000; i++) big.facts[i.toString(16).padStart(64, "0")] = "a".repeat(64);
    writeFileSync(deleted, `${JSON.stringify(big)}\n`);
    rmSync(deletedRepo, { recursive: true });

    // Another folder now stands where the repository was.
    const replacedRepo = makeRepo("replaced");
    const replaced = await graphRecord(replacedRepo);
    renameSync(replacedRepo, join(tempDir("oq-p1-moved-"), "repo"));
    mkdirSync(replacedRepo);

    // Its folder is there, in a folder this user cannot look into.
    const closedParent = realpathSync(tempDir("oq-p1-closed-"));
    renameSync(makeRepo("closed"), join(closedParent, "repo"));
    const closed = await graphRecord(join(closedParent, "repo"));

    // Not there now, but its graph was built this month: a drive can come back.
    const awayRepo = makeRepo("away");
    const away = await graphRecord(awayRepo);
    rmSync(awayRepo, { recursive: true });

    // A record the sweep cannot read, and one that is a link to a file outside.
    const lockedRepo = makeRepo("locked");
    const locked = await graphRecord(lockedRepo);
    rmSync(lockedRepo, { recursive: true });
    const linkedRepo = makeRepo("linked");
    const linked = await graphRecord(linkedRepo);
    rmSync(linkedRepo, { recursive: true });
    const outside = join(realpathSync(tempDir("oq-p1-outside-")), "record.json");
    renameSync(linked, outside);
    symlinkSync(outside, linked);

    // Files that are not records: a folder and a text under a record's name,
    // a record under a name that is not its repository's, and an odd name.
    const folder = join(graphDir, `${"0".repeat(64)}.json`);
    mkdirSync(folder);
    const text = join(graphDir, `${"1".repeat(64)}.json`);
    writeFileSync(text, "not a record\n", { mode: 0o600 });
    const misnamed = join(graphDir, `${"2".repeat(64)}.json`);
    copyFileSync(deleted, misnamed);
    const odd = join(graphDir, "notes.json");
    copyFileSync(deleted, odd);

    for (const p of [live, deleted, replaced, closed, locked, outside, folder, text, misnamed, odd]) utimesSync(p, old, old);
    lutimesSync(linked, old, old);
    const kept = [live, closed, away, locked, outside, text, misnamed, odd];
    const before = kept.map((p) => readFileSync(p));

    const root = process.getuid?.() === 0;
    const warnings: string[] = [];
    chmodSync(locked, 0o000);
    chmodSync(closedParent, 0o000);
    try {
      await cleanup({ repoRoot: makeRepo("sweeper"), home, now, warn: (m) => warnings.push(m) });
    } finally {
      chmodSync(closedParent, 0o700);
      if (existsSync(locked)) chmodSync(locked, 0o600);
    }

    expect(warnings).toEqual([]);
    expect(existsSync(deleted), "the record of a deleted repository").toBe(false);
    expect(existsSync(replaced), "the record of a replaced repository").toBe(false);
    // Root reads a file whatever its mode says.
    const names = [live, closed, away, linked, folder, text, misnamed, odd, ...(root ? [] : [locked])].map((p) => basename(p));
    expect(readdirSync(graphDir).sort()).toEqual(names.sort());
    kept.forEach((p, i) => {
      if (!(root && p === locked)) expect(readFileSync(p).equals(before[i]!), p).toBe(true);
    });
  }, 120_000);

  it("graph/ as a link to a folder outside: the record of a deleted repository in there stays", async () => {
    const now = Date.now();
    const repo = makeRepo("outside-graph");
    const record = await graphRecord(repo);
    rmSync(repo, { recursive: true });
    utimesSync(record, new Date(now - 45 * DAY_MS), new Date(now - 45 * DAY_MS));
    const outside = join(realpathSync(tempDir("oq-p1-graph-away-")), "graph");
    renameSync(join(home, "graph"), outside);
    symlinkSync(outside, join(home, "graph"));

    await cleanup({ repoRoot: makeRepo("sweeper"), home, now });

    expect(readdirSync(outside)).toEqual([basename(record)]);
  });
});
