// History writer and git-ignore guard (P3): every review appends one JSONL
// line to .openqodex/reviews/history/<yyyy-mm>.jsonl only when git ignores
// that month file. Never writes in CI, with --report-dir, or from findings.
//
// Ways it could fail, written before the code:
//  1. Two concurrent reviews lose a line or corrupt each other's JSON line.
//  2. A torn last line (no trailing newline) corrupts the next review line.
//  3. A team-edited .openqodex/.gitignore without reviews/ does not gain
//     reviews/history/, or leaves the history file showing in git status.
//  4. A tracked month file gets a history line appended, or edits
//     .openqodex/.gitignore, or fails silently without one warning.
//  5. When the path cannot be ignored (for example negated by the root
//     .gitignore), history is still written or no warning is printed.
//  6. History is written in CI or with --report-dir, or openqodex findings
//     writes a history line.
//  7. A review history line leaks code, file paths, or finding text.
//  8. The comment history writer fails to write a valid comment line or
//     bypasses the ignore rule.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { run as runFindings } from "../src/commands/findings.js";
import { parseFlags } from "../src/flags.js";
import {
  appendCommentHistory,
  appendReviewHistory,
  ensureHistoryIgnored,
  historyMonthPath,
  parseHistoryLine,
  readRepoHistorySummary,
  type ReviewHistoryLine,
} from "../src/history.js";
import { prepare } from "../src/prepare.js";
import { runReview } from "../src/review-run.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function makeRepo(name: string, gitignore = "reviews/\nlatest.json\n"): string {
  const dir = realpathSync(tempDir(`oq-p3-${name}-`));
  git(dir, "init", "-q", "-b", "fix/login");
  writeFileSync(join(dir, "README.md"), "hello\n");
  mkdirSync(join(dir, ".openqodex"), { recursive: true });
  writeFileSync(join(dir, ".openqodex", ".gitignore"), gitignore);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  mkdirSync(join(dir, "db"), { recursive: true });
  writeFileSync(join(dir, "db/secret-path.sql"), "CREATE OR REPLACE FUNCTION public.admin_get_hygiene()\nRETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT 1 $$;\n");
  return dir;
}

function reviewerWithFinding(withFinding: boolean): ReviewerDriver {
  return {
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
          const candidates = [...new Set([...brief.matchAll(/^- (c\d+) \[/gm)].map((m) => m[1]))];
          const findings = withFinding
            ? [
                {
                  severity: "major",
                  category: "bug",
                  confidence: 0.9,
                  file_path: "db/secret-path.sql",
                  line_number: 1,
                  title: "SENSITIVE_FINDING_TITLE",
                  problem: "SENSITIVE_CODE_SNIPPET_PROBLEM",
                  consequence: "Consequence.",
                  fix: "Fix.",
                  suggested_change: null,
                  source: null,
                  candidate: null,
                },
              ]
            : [];
          const dropped = candidates.map((c) => ({
            candidate: c,
            reason: "internal",
            file_path: "db/secret-path.sql",
            line_number: 1,
          }));
          const finalText = JSON.stringify({ version: 2, change_id: id, summary: "Done.", findings, dropped });
          return {
            finalText,
            calls: [{ tool: "Read", input: { file_path: "db/secret-path.sql" }, ok: true, read: { path: "db/secret-path.sql", start: 1, lines: 2 } }],
            usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null },
            sessionId: "s",
            failure: null,
          };
        },
        async close() {},
      };
    },
  };
}

function sampleReviewLine(at = "2026-12-14T10:15:00.000Z"): ReviewHistoryLine {
  return {
    v: 1,
    type: "review",
    at,
    run: "20261214-101500-ab12cd34ef56",
    change: "a".repeat(64),
    base: "b".repeat(40),
    head: "c".repeat(40),
    branch: "fix/login",
    scope: "change",
    status: "complete",
    verdict: "passed",
    counts: { critical: 0, major: 1, minor: 0, nitpick: 0, info: 0 },
    reviewer: "claude",
    mode: "one-step",
    ms: 1200,
  };
}

let home = "";
beforeEach(() => {
  home = realpathSync(tempDir("oq-p3-home-"));
  vi.stubEnv("OPENQODEX_HOME", home);
  vi.stubEnv(DEPTH_ENV, "");
  for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "JENKINS_URL", "TF_BUILD", "TEAMCITY_VERSION", "BUILDKITE", "CODEBUILD_BUILD_ID", "BUILDER_OUTPUT"]) {
    vi.stubEnv(k, "");
  }
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("1 and 7. concurrent reviews and no leaked content", () => {
  it("two concurrent reviews leave two valid review lines with no code, paths or finding text", async () => {
    const dir = makeRepo("concurrent");
    const runOne = () => {
      const { global } = parseFlags(["--cwd", dir, "--no-color", "--no-install", "--format", "json"], {});
      return runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", stages: "one-step", timeoutMs: 60_000, drivers: [reviewerWithFinding(true)] });
    };
    const codes = await Promise.all([runOne(), runOne()]);
    expect(codes).toEqual([0, 0]);

    const histDir = join(dir, ".openqodex", "reviews", "history");
    const files = readdirSync(histDir).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const raw = readFileSync(join(histDir, files[0]!), "utf8");
    expect(raw).not.toContain("secret-path.sql");
    expect(raw).not.toContain("SENSITIVE_FINDING_TITLE");
    expect(raw).not.toContain("SENSITIVE_CODE_SNIPPET_PROBLEM");
    expect(raw).not.toContain("admin_get_hygiene");

    const lines = raw.trim().split("\n").map((l) => parseHistoryLine(l));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toBeNull();
      expect(line?.type).toBe("review");
      if (line?.type === "review") {
        expect(line.v).toBe(1);
        expect(line.branch).toBe("fix/login");
        expect(line.scope).toBe("change");
        expect(line.status).toBe("complete");
        expect(line.counts.major).toBe(1);
        expect(line.reviewer).toBe("claude");
        expect(line.mode).toBe("one-step");
        expect(line.change).toMatch(/^[0-9a-f]{64}$/);
        expect(line.base).toMatch(/^[0-9a-f]{40}$/);
        expect(line.head).toMatch(/^[0-9a-f]{40}$/);
      }
    }
  });
});

describe("2. torn last line", () => {
  it("repairs a torn last line without trailing newline so the next review line stays whole", async () => {
    const dir = makeRepo("torn");
    const rel = historyMonthPath("2026-12-14T10:15:00.000Z");
    const full = join(dir, rel);
    mkdirSync(join(dir, ".openqodex", "reviews", "history"), { recursive: true });
    writeFileSync(full, '{"v":1,"type":"review","torn');

    const wrote = await appendReviewHistory(dir, sampleReviewLine("2026-12-14T10:15:00.000Z"), { env: {} });
    expect(wrote).toBe(true);

    const lines = readFileSync(full, "utf8").split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(2);
    expect(parseHistoryLine(lines[0]!)).toBeNull();
    expect(parseHistoryLine(lines[1]!)).toEqual(sampleReviewLine("2026-12-14T10:15:00.000Z"));
  });
});

describe("3. team-edited .openqodex/.gitignore", () => {
  it("adds reviews/history/ to a team-edited ignore file during prepare, prints one line, and keeps history out of git status", async () => {
    const dir = makeRepo("edited-ignore", "latest.json\ncustom-note/\n");
    const notes: string[] = [];
    await prepare({ home, repoRoot: dir, env: {}, warn: (m) => notes.push(m) });
    expect(readFileSync(join(dir, ".openqodex", ".gitignore"), "utf8")).toBe("latest.json\ncustom-note/\nreviews/history/\n");
    expect(notes).toContain("Added reviews/history/ to .openqodex/.gitignore so review history stays out of git.");

    const wrote = await appendReviewHistory(dir, sampleReviewLine(), { env: {}, warn: (m) => notes.push(m) });
    expect(wrote).toBe(true);

    const status = git(dir, "status", "--porcelain", "--untracked-files=all");
    expect(status).not.toContain("reviews/history/");
    expect(status).toContain(".openqodex/.gitignore");

    // Calling ensureHistoryIgnored again is a no-op (no duplicate line).
    const second = ensureHistoryIgnored(dir);
    expect(second.added).toBe(false);
    expect(readFileSync(join(dir, ".openqodex", ".gitignore"), "utf8")).toBe("latest.json\ncustom-note/\nreviews/history/\n");
  });
});

describe("4 and 5. tracked or unignorable month file", () => {
  it("writes nothing and warns once when the month file is tracked by git", async () => {
    const dir = makeRepo("tracked", "latest.json\n");
    const rel = historyMonthPath("2026-12-14T10:15:00.000Z");
    mkdirSync(join(dir, ".openqodex", "reviews", "history"), { recursive: true });
    writeFileSync(join(dir, rel), '{"forged":1}\n');
    git(dir, "add", "-f", rel);
    git(dir, "commit", "-qm", "Track month file");

    const warnings: string[] = [];
    const wrote = await appendReviewHistory(dir, sampleReviewLine("2026-12-14T10:15:00.000Z"), { env: {}, warn: (m) => warnings.push(m) });
    expect(wrote).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(readFileSync(join(dir, rel), "utf8")).toBe('{"forged":1}\n');
    expect(readFileSync(join(dir, ".openqodex", ".gitignore"), "utf8")).toBe("latest.json\n");
  });

  it("writes nothing and warns once when the path stays unignored even after adding reviews/history/", async () => {
    const dir = makeRepo("negated", "reviews/history/\n!reviews/history/\n");
    const warnings: string[] = [];
    const wrote = await appendReviewHistory(dir, sampleReviewLine("2026-12-14T10:15:00.000Z"), { env: {}, warn: (m) => warnings.push(m) });
    expect(wrote).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(existsSync(join(dir, historyMonthPath("2026-12-14T10:15:00.000Z")))).toBe(false);
  });
});

describe("6. skipped in CI, with --report-dir, and never written by findings", () => {
  it("writes no history in CI or with --report-dir", async () => {
    const dir = makeRepo("ci-skip");
    expect(await appendReviewHistory(dir, sampleReviewLine(), { env: { CI: "true" } })).toBe(false);
    expect(await appendReviewHistory(dir, sampleReviewLine(), { env: { GITHUB_ACTIONS: "true" } })).toBe(false);
    expect(await appendReviewHistory(dir, sampleReviewLine(), { env: {}, reportDir: join(home, "rep") })).toBe(false);
    expect(existsSync(join(dir, ".openqodex", "reviews", "history"))).toBe(false);
  });

  it("openqodex findings writes nothing to history", async () => {
    const dir = makeRepo("findings-readonly");
    const { global } = parseFlags(["--cwd", dir, "--no-color", "--no-install", "--format", "json"], {});
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", stages: "one-step", timeoutMs: 60_000, drivers: [reviewerWithFinding(true)] })).toBe(0);
    const histDir = join(dir, ".openqodex", "reviews", "history");
    const file = join(histDir, readdirSync(histDir)[0]!);
    const before = readFileSync(file, "utf8");

    expect(await runFindings(["--cwd", dir, "1"])).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("8. comment history writer", () => {
  it("writes a valid comment line through the same ignore guard", async () => {
    const dir = makeRepo("comment-line");
    const line = {
      v: 1 as const,
      type: "comment" as const,
      at: "2026-12-14T11:00:00.000Z",
      head: "d".repeat(40),
      repo: "owner/name",
      pr: 12,
      result: "posted" as const,
    };
    expect(await appendCommentHistory(dir, line, { env: {} })).toBe(true);
    const text = readFileSync(join(dir, historyMonthPath(line.at)), "utf8").trim();
    expect(parseHistoryLine(text)).toEqual(line);
  });
});

describe("9. readRepoHistorySummary guards", () => {
  it("skips reading in CI and with --report-dir even when valid history exists", async () => {
    const dir = makeRepo("read-ci");
    expect(await appendReviewHistory(dir, sampleReviewLine("2026-12-10T10:00:00.000Z"), { env: {} })).toBe(true);
    expect(await readRepoHistorySummary(dir, { env: { CI: "true" } })).toBeNull();
    expect(await readRepoHistorySummary(dir, { env: { GITHUB_ACTIONS: "true" } })).toBeNull();
    expect(await readRepoHistorySummary(dir, { env: {}, reportDir: join(home, "rep") })).toBeNull();
    const ok = await readRepoHistorySummary(dir, { env: {} });
    expect(ok?.reviews).toBe(1);
  });

  it("skips a git-tracked history file so committed data never enters the page", async () => {
    const dir = makeRepo("read-tracked");
    const rel = historyMonthPath("2026-11-10T10:00:00.000Z");
    mkdirSync(join(dir, ".openqodex", "reviews", "history"), { recursive: true });
    writeFileSync(join(dir, rel), `${JSON.stringify(sampleReviewLine("2026-11-10T10:00:00.000Z"))}\n`);
    git(dir, "add", "-f", rel);
    git(dir, "commit", "-qm", "Track history file");

    expect(await readRepoHistorySummary(dir, { env: {} })).toBeNull();

    // An ignored month file beside the tracked one is still read.
    expect(await appendReviewHistory(dir, sampleReviewLine("2026-12-10T10:00:00.000Z"), { env: {} })).toBe(true);
    const summary = await readRepoHistorySummary(dir, { env: {} });
    expect(summary?.reviews).toBe(1);
  });

  it("skips corrupt JSONL lines while keeping valid review lines in the same file", async () => {
    const dir = makeRepo("read-corrupt");
    const rel = historyMonthPath("2026-12-12T10:00:00.000Z");
    mkdirSync(join(dir, ".openqodex", "reviews", "history"), { recursive: true });
    const valid1 = JSON.stringify(sampleReviewLine("2026-12-12T10:00:00.000Z"));
    const valid2 = JSON.stringify(sampleReviewLine("2026-12-12T11:00:00.000Z"));
    writeFileSync(join(dir, rel), `${valid1}\n{not valid json\n{"v":1,"type":"review","bad":true}\n\n${valid2}\n`);

    const summary = await readRepoHistorySummary(dir, { env: {} });
    expect(summary?.reviews).toBe(2);
    expect(summary?.complete).toBe(2);
  });
});
