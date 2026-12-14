// `openqodex recap`: reads local review history across every work tree,
// skips git-tracked files and corrupt lines, reports branches that went from
// findings to clean (same base and scope) plus review and severity counts,
// and deletes history folders on --forget.
//
// Ways it could fail, written before the code:
//  1. Recap misses a linked work tree's history, or double-counts one work tree.
//  2. A git-tracked history file is read as local history instead of skipped
//     with the exact warning line.
//  3. A corrupt or truncated JSONL line crashes recap instead of being skipped.
//  4. The headline counts a branch whose last complete review still had
//     findings, whose base or scope differed, or whose last review was
//     incomplete; or hides a cleaned branch whose first review was incomplete;
//     or recap sums findings across repeated reviews instead of first/last
//     complete review per branch; or uses the word "fixed" or drops its
//     closing lines.
//  5. --days does not filter out older reviews, or accepts invalid values.
//  6. --json does not emit valid JSON with accurate counts and branches.
//  7. --forget fails to remove history folders across all work trees, fails
//     to name each removed folder, or deletes a git-tracked file.
//  8. Outside a git repository, recap exits other than 2 or prints a stack.
//  9. A rejected two-step `review --finalize` (malformed findings file) writes
//     a failed review line so recap counts one review twice after retry.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import type { ReviewHistoryLine } from "../src/history.js";
import { CI_MARKERS } from "../src/telemetry/config.js";

afterAll(removeTempDirs);

const cliRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(cliRoot, "dist", "bin.js");

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function cli(args: string[], cwd: string, home: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, OPENQODEX_HOME: home, NO_COLOR: "1", OPENQODEX_AUTO_UPDATE: "0", OPENQODEX_OFFLINE: "1" };
  delete env.FORCE_COLOR;
  // In CI (CI=true on GitHub's runners) review writes no history to count.
  for (const key of CI_MARKERS) delete env[key];
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env, timeout: 30_000 });
}

function reviewLine(overrides: Partial<ReviewHistoryLine> = {}): ReviewHistoryLine {
  return {
    v: 1,
    type: "review",
    at: new Date().toISOString(),
    run: "20261214-100000-ab12cd34ef56",
    change: "a".repeat(64),
    base: "1".repeat(40),
    head: "2".repeat(40),
    branch: "fix/login",
    scope: "change",
    status: "complete",
    verdict: "passed",
    counts: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 },
    reviewer: "claude",
    mode: "staged",
    ms: 5000,
    ...overrides,
  };
}

function monthName(at: string): string {
  const d = new Date(Date.parse(at));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}.jsonl`;
}

function setupTwoWorktrees(): { main: string; linked: string; home: string; now: number } {
  const root = realpathSync(tempDir("oq-p4-"));
  const main = join(root, "main");
  const linked = join(root, "linked");
  const home = join(root, "home");
  mkdirSync(main);
  mkdirSync(home);

  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, "README.md"), "hello\n");
  mkdirSync(join(main, ".openqodex"), { recursive: true });
  writeFileSync(join(main, ".openqodex", ".gitignore"), "reviews/\nlatest.json\n");
  git(main, "add", "-A");
  git(main, "commit", "-qm", "Base");

  git(main, "worktree", "add", "-q", "-b", "feat/linked", linked);
  return { main, linked, home, now: Date.now() };
}

describe("openqodex recap across work trees", () => {
  it("reads two work trees, skips a tracked file and corrupt lines, computes headline and counts, and never says fixed (failures 1 to 6)", () => {
    const { main, linked, home, now } = setupTwoWorktrees();
    const t1 = new Date(now - 3 * 3600_000).toISOString();
    const t2 = new Date(now - 2 * 3600_000).toISOString();
    const t3 = new Date(now - 1 * 3600_000).toISOString();
    const oldAt = new Date(now - 20 * 24 * 3600_000).toISOString();

    const mainHist = join(main, ".openqodex", "reviews", "history");
    const linkedHist = join(linked, ".openqodex", "reviews", "history");
    mkdirSync(mainHist, { recursive: true });
    mkdirSync(linkedHist, { recursive: true });

    // Main worktree:
    // - fix/login: first review had 1 major + 2 minor; second complete review (same base/scope) had 0 -> qualifies!
    // - feat/rebase: first had 1 critical (base A), second had 0 (base B) -> different base, does NOT qualify.
    // - old review (20 days ago) -> filtered out by default --days 7, included by --days 30.
    // - one corrupt line -> skipped silently.
    const mainMonth = monthName(t1);
    writeFileSync(
      join(mainHist, mainMonth),
      [
        JSON.stringify(reviewLine({ at: t1, branch: "fix/login", base: "a".repeat(40), counts: { critical: 0, major: 1, minor: 2, nitpick: 0, info: 0 }, verdict: "blocked" })),
        '{"v":1,"type":"review","corrupt',
        JSON.stringify(reviewLine({ at: t2, branch: "fix/login", base: "a".repeat(40), counts: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 } })),
        JSON.stringify(reviewLine({ at: t1, branch: "feat/rebase", base: "a".repeat(40), counts: { critical: 1, major: 0, minor: 0, nitpick: 0, info: 0 } })),
        JSON.stringify(reviewLine({ at: t2, branch: "feat/rebase", base: "b".repeat(40), counts: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 } })),
      ].join("\n") + "\n",
    );
    const oldMonth = monthName(oldAt);
    if (oldMonth === mainMonth) {
      writeFileSync(
        join(mainHist, mainMonth),
        JSON.stringify(reviewLine({ at: oldAt, branch: "old/branch", base: "c".repeat(40), counts: { critical: 0, major: 5, minor: 0, nitpick: 0, info: 0 } })) +
          "\n" +
          [
            JSON.stringify(reviewLine({ at: t1, branch: "fix/login", base: "a".repeat(40), counts: { critical: 0, major: 1, minor: 2, nitpick: 0, info: 0 }, verdict: "blocked" })),
            '{"v":1,"type":"review","corrupt',
            JSON.stringify(reviewLine({ at: t2, branch: "fix/login", base: "a".repeat(40), counts: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 } })),
            JSON.stringify(reviewLine({ at: t1, branch: "feat/rebase", base: "a".repeat(40), counts: { critical: 1, major: 0, minor: 0, nitpick: 0, info: 0 } })),
            JSON.stringify(reviewLine({ at: t2, branch: "feat/rebase", base: "b".repeat(40), counts: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 } })),
          ].join("\n") +
          "\n",
      );
    } else {
      writeFileSync(
        join(mainHist, oldMonth),
        JSON.stringify(reviewLine({ at: oldAt, branch: "old/branch", base: "c".repeat(40), counts: { critical: 0, major: 5, minor: 0, nitpick: 0, info: 0 } })) + "\n",
      );
    }

    // Linked worktree:
    // - feat/linked: first had 1 minor, second was incomplete (0), third complete still had 1 minor -> does NOT qualify.
    // - Plus one TRACKED month file (2025-01.jsonl) with forged counts that MUST be skipped.
    writeFileSync(
      join(linkedHist, monthName(t1)),
      [
        JSON.stringify(reviewLine({ at: t1, branch: "feat/linked", base: "d".repeat(40), counts: { critical: 0, major: 0, minor: 1, nitpick: 0, info: 0 } })),
        JSON.stringify(reviewLine({ at: t2, branch: "feat/linked", base: "d".repeat(40), status: "incomplete", verdict: "incomplete", counts: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 } })),
        JSON.stringify(reviewLine({ at: t3, branch: "feat/linked", base: "d".repeat(40), counts: { critical: 0, major: 0, minor: 1, nitpick: 0, info: 0 } })),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(linkedHist, "2025-01.jsonl"),
      JSON.stringify(reviewLine({ at: t1, branch: "forged", counts: { critical: 99, major: 0, minor: 0, nitpick: 0, info: 0 } })) + "\n",
    );
    git(linked, "add", "-f", ".openqodex/reviews/history/2025-01.jsonl");
    git(linked, "commit", "-qm", "Track forged history");

    // Plain text output (default 7 days).
    const r = cli(["recap"], main, home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Skipped .openqodex/reviews/history/2025-01.jsonl: git tracks it, so it is not this machine's history.");
    expect(r.stdout).toContain("Last 7 days: 1 branch had findings at the first complete review and none at the last.");
    expect(r.stdout).toContain("fix/login");
    expect(r.stdout).not.toContain("feat/rebase");
    expect(r.stdout).not.toContain("feat/linked");
    expect(r.stdout).toContain("Reviews: 7 (6 complete).");
    expect(r.stdout).toContain("Findings at first complete review across branches: 5 (1 critical, 1 major, 3 minor).");
    expect(r.stdout).toContain("Findings still open at last complete review across branches: 2 (1 critical, 1 minor).");
    expect(r.stdout.toLowerCase()).not.toContain("fixed");
    expect(r.stdout).toContain("Read from files on this machine.");
    expect(r.stdout).toContain("History of deleted work trees, or of a month a branch checkout replaced, is gone.");

    // JSON output (default 7 days).
    const j = cli(["recap", "--json"], linked, home);
    expect(j.status, j.stderr).toBe(0);
    const parsed = JSON.parse(j.stdout) as {
      days: number;
      worktrees: number;
      reviews: number;
      complete: number;
      branches_cleaned: string[];
      findings_first_complete: Record<string, number>;
      findings_last_complete: Record<string, number>;
      skipped: string[];
    };
    expect(parsed).toEqual({
      days: 7,
      worktrees: 2,
      reviews: 7,
      complete: 6,
      branches_cleaned: ["fix/login"],
      findings_first_complete: { critical: 1, major: 1, minor: 3, nitpick: 0, info: 0 },
      findings_last_complete: { critical: 1, major: 0, minor: 1, nitpick: 0, info: 0 },
      skipped: [".openqodex/reviews/history/2025-01.jsonl"],
    });

    // --days 30 includes the 20-day-old review (5 major).
    const j30 = cli(["recap", "--days", "30", "--json"], main, home);
    expect(j30.status, j30.stderr).toBe(0);
    const parsed30 = JSON.parse(j30.stdout);
    expect(parsed30.reviews).toBe(8);
    expect(parsed30.findings_first_complete.major).toBe(6);
    expect(parsed30.findings_last_complete.major).toBe(5);

    // Invalid --days exits 2.
    expect(cli(["recap", "--days", "0"], main, home).status).toBe(2);
    expect(cli(["recap", "--days", "abc"], main, home).status).toBe(2);
  });

  it("does not multiply findings across repeated reviews and starts from the first complete review when the first is incomplete (failure 4)", () => {
    const { main, linked, home, now } = setupTwoWorktrees();
    const mainHist = join(main, ".openqodex", "reviews", "history");
    const linkedHist = join(linked, ".openqodex", "reviews", "history");
    mkdirSync(mainHist, { recursive: true });
    mkdirSync(linkedHist, { recursive: true });

    const at = (minsAgo: number) => new Date(now - minsAgo * 60_000).toISOString();
    const month = monthName(at(60));

    // Main work tree: one branch reviewed 5 times with 3 findings then 0.
    // Must show 3 at first complete review (not 12 or 15) and 0 still open.
    writeFileSync(
      join(mainHist, month),
      [
        JSON.stringify(reviewLine({ at: at(50), branch: "feat/repeat", base: "1".repeat(40), counts: { critical: 0, major: 3, minor: 0, nitpick: 0, info: 0 }, verdict: "blocked" })),
        JSON.stringify(reviewLine({ at: at(40), branch: "feat/repeat", base: "1".repeat(40), counts: { critical: 0, major: 3, minor: 0, nitpick: 0, info: 0 }, verdict: "blocked" })),
        JSON.stringify(reviewLine({ at: at(30), branch: "feat/repeat", base: "1".repeat(40), counts: { critical: 0, major: 3, minor: 0, nitpick: 0, info: 0 }, verdict: "blocked" })),
        JSON.stringify(reviewLine({ at: at(20), branch: "feat/repeat", base: "1".repeat(40), counts: { critical: 0, major: 3, minor: 0, nitpick: 0, info: 0 }, verdict: "blocked" })),
        JSON.stringify(reviewLine({ at: at(10), branch: "feat/repeat", base: "1".repeat(40), counts: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 }, verdict: "passed" })),
      ].join("\n") + "\n",
    );

    // Linked work tree: one branch whose first review is incomplete (0 counts),
    // second (first complete) has 2 findings, third (last complete) has 0.
    // Must appear in branches_cleaned and contribute 2 to findings_first_complete.
    writeFileSync(
      join(linkedHist, month),
      [
        JSON.stringify(reviewLine({ at: at(45), branch: "feat/incomplete-first", base: "2".repeat(40), status: "incomplete", verdict: "incomplete", counts: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 } })),
        JSON.stringify(reviewLine({ at: at(25), branch: "feat/incomplete-first", base: "2".repeat(40), status: "complete", verdict: "blocked", counts: { critical: 1, major: 0, minor: 1, nitpick: 0, info: 0 } })),
        JSON.stringify(reviewLine({ at: at(5), branch: "feat/incomplete-first", base: "2".repeat(40), status: "complete", verdict: "passed", counts: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 } })),
      ].join("\n") + "\n",
    );

    const textRes = cli(["recap"], main, home);
    expect(textRes.status, textRes.stderr).toBe(0);
    expect(textRes.stdout).toContain("Last 7 days: 2 branches had findings at the first complete review and none at the last.");
    expect(textRes.stdout).toContain("Branches: feat/incomplete-first, feat/repeat.");
    expect(textRes.stdout).toContain("Reviews: 8 (7 complete).");
    expect(textRes.stdout).toContain("Findings at first complete review across branches: 5 (1 critical, 3 major, 1 minor).");
    expect(textRes.stdout).toContain("Findings still open at last complete review across branches: 0.");
    expect(textRes.stdout.toLowerCase()).not.toContain("fixed");

    const jsonRes = cli(["recap", "--json"], linked, home);
    expect(jsonRes.status, jsonRes.stderr).toBe(0);
    expect(JSON.parse(jsonRes.stdout)).toEqual({
      days: 7,
      worktrees: 2,
      reviews: 8,
      complete: 7,
      branches_cleaned: ["feat/incomplete-first", "feat/repeat"],
      findings_first_complete: { critical: 1, major: 3, minor: 1, nitpick: 0, info: 0 },
      findings_last_complete: { critical: 0, major: 0, minor: 0, nitpick: 0, info: 0 },
      skipped: [],
    });
  });

  it("--forget deletes every untracked history folder across work trees, names each, and leaves tracked files alone (failure 7)", () => {
    const { main, linked, home, now } = setupTwoWorktrees();
    const at = new Date(now).toISOString();
    const mainHist = join(main, ".openqodex", "reviews", "history");
    const linkedHist = join(linked, ".openqodex", "reviews", "history");
    mkdirSync(mainHist, { recursive: true });
    mkdirSync(linkedHist, { recursive: true });
    writeFileSync(join(mainHist, monthName(at)), JSON.stringify(reviewLine({ at })) + "\n");
    writeFileSync(join(linkedHist, monthName(at)), JSON.stringify(reviewLine({ at })) + "\n");

    const r = cli(["recap", "--forget"], main, home);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(mainHist)).toBe(false);
    expect(existsSync(linkedHist)).toBe(false);
    expect(r.stdout).toContain(mainHist);
    expect(r.stdout).toContain(linkedHist);

    // Recap now sees zero reviews.
    const after = cli(["recap", "--json"], main, home);
    expect(after.status, after.stderr).toBe(0);
    expect(JSON.parse(after.stdout).reviews).toBe(0);

    // A git-tracked file in history/ is left alone while untracked files are deleted.
    mkdirSync(mainHist, { recursive: true });
    writeFileSync(join(mainHist, "2025-01.jsonl"), '{"forged":1}\n');
    git(main, "add", "-f", ".openqodex/reviews/history/2025-01.jsonl");
    git(main, "commit", "-qm", "Track history file");
    writeFileSync(join(mainHist, monthName(at)), JSON.stringify(reviewLine({ at })) + "\n");

    const r2 = cli(["recap", "--forget"], main, home);
    expect(r2.status, r2.stderr).toBe(0);
    expect(existsSync(join(mainHist, "2025-01.jsonl"))).toBe(true);
    expect(existsSync(join(mainHist, monthName(at)))).toBe(false);
    expect(r2.stdout).toContain("Skipped .openqodex/reviews/history/2025-01.jsonl: git tracks it, so it was not removed.");
  });

  it("exits 2 with a clean error outside a git repository (failure 8)", () => {
    const plain = realpathSync(tempDir("oq-p4-nogit-"));
    const home = realpathSync(tempDir("oq-p4-nogit-home-"));
    const r = cli(["recap"], plain, home);
    expect(r.status).toBe(2);
    expect(r.stderr).not.toContain("at ");
  });

  it("counts a two-step review once when an earlier finalize rejects a malformed findings file (failure 9)", () => {
    const { main, home } = setupTwoWorktrees();
    writeFileSync(join(main, "note.txt"), "hello world\n");

    const agent = cli(["review", "--agent", "--no-graph", "--no-install", "--only", "sqllint"], main, home);
    expect(agent.status, agent.stderr).toBe(0);
    const runMatch = /\/\.openqodex\/reviews\/([^/\s]+)\/agent-findings\.json/.exec(agent.stdout);
    expect(runMatch, agent.stdout).not.toBeNull();
    const runDir = join(main, ".openqodex", "reviews", runMatch![1]!);
    const findingsPath = join(runDir, "agent-findings.json");
    const manifest = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8")) as { change_id: string };

    // First finalize rejects a malformed findings file (valid JSON missing required fields).
    writeFileSync(findingsPath, JSON.stringify({ version: 1, change_id: manifest.change_id }));
    const rejected = cli(["review", "--finalize", findingsPath], main, home);
    expect(rejected.status).toBe(2);

    // Second finalize succeeds with valid findings.
    writeFileSync(
      findingsPath,
      JSON.stringify({ version: 1, change_id: manifest.change_id, summary: "Clean.", findings: [], dropped: [], reviewer: "same-agent" }),
    );
    const finalized = cli(["review", "--finalize", findingsPath], main, home);
    expect(finalized.status, finalized.stderr).toBe(0);

    const text = cli(["recap"], main, home);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain("Reviews: 1 (1 complete).");

    const jsonRes = cli(["recap", "--json"], main, home);
    expect(jsonRes.status, jsonRes.stderr).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { reviews: number; complete: number };
    expect(parsed.reviews).toBe(1);
    expect(parsed.complete).toBe(1);
  }, 60_000);
});
