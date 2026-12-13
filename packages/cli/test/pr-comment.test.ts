// P6 pull request comment (`openqodex comment` and review cleanup catch-up).
//
// Ways it could fail, written before the code:
//  1. A comment body omits the hidden marker, omits the footer, leaks a count
//     or severity while findings are open, or misformats clean, found-then-clean,
//     findings-open, or later-unreviewed text.
//  2. Remote URL parsing rejects valid https://, ssh://, or git@host: GitHub
//     URLs, or accepts malformed/unsafe URLs.
//  3. Real `gh api` JSON payloads (user, pulls, paginated issue comments) fail
//     to parse, accept a fork pull request or renamed repository, accept
//     another author's pull request or marker comment, or accept multiple PRs.
//  4. The gh environment leaks GH_REPO/GH_HOST/GIT_* variables or drops
//     keyring/Windows/token/proxy vars; or a `gh` binary inside the repo runs.
//  5. A hanging child whose grandchild holds stdout and stderr open keeps
//     waiting past the deadline instead of killing the group and unref'ing.
//  6. The "review, fix, review again, commit, push" flow fails to match the
//     pushed commit by change identity (base + tree), or an unreviewed later
//     commit falls back to an older receipt.
//  7. The post lock allows two concurrent posters, or fails to replace a stale
//     lock older than 60 seconds.
//  8. Posting runs before the first-time notice has been shown for that repo,
//     or runs when pr_comment is off, in CI, offline, on the default branch,
//     with no push remote, or when catch-up has no waiting reviewed push.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@openqodex/core";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { run as runComment } from "../src/commands/comment.js";
import { parseFlags } from "../src/flags.js";
import { appendCommentHistory } from "../src/history.js";
import {
  COMMENT_FOOTER,
  COMMENT_MARKER,
  acquirePostLock,
  buildGhEnv,
  catchUpComment,
  extractCheckedCommit,
  findMarkerComments,
  formatCommentBody,
  formatPostedLine,
  matchReviewedCommit,
  parseGhComments,
  parseGhPulls,
  parseGhUser,
  parseGitHubRemoteUrl,
  releasePostLock,
  resolveGhBinary,
  runWithDeadline,
  selectMatchingPull,
} from "../src/pr-comment.js";
import { commentNoticeLine, hasSeenCommentNotice, readPreparedStamp, repoNoticeKey } from "../src/prepare.js";
import { runReview } from "../src/review-run.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.29.3";

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function stubReviewer(findingsCount: number): ReviewerDriver {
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
          const findings = Array.from({ length: findingsCount }, (_, i) => ({
            severity: "major" as const,
            category: "bug" as const,
            confidence: 0.9,
            file_path: "app.js",
            line_number: i + 1,
            title: `Finding ${i + 1}`,
            problem: `Problem ${i + 1}.`,
            consequence: "Consequence.",
            fix: "Fix.",
            suggested_change: null,
            source: null,
            candidate: null,
          }));
          const dropped = candidates.map((c) => ({ candidate: c, reason: "internal", file_path: "app.js", line_number: 1 }));
          return {
            finalText: JSON.stringify({ version: 2, change_id: id, summary: "Done.", findings, dropped }),
            calls: [{ tool: "Read", input: { file_path: "app.js" }, ok: true, read: { path: "app.js", start: 1, lines: 2 } }],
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

// Recorded on 2026-12-14 via read-only `gh api` calls against public openqodex/openqodex.
const RECORDED_USER_JSON = JSON.stringify({
  login: "siddhant-mohan",
  id: 8568200,
  node_id: "MDQ6VXNlcjg1NjgyMDA=",
  type: "User",
  html_url: "https://github.com/siddhant-mohan",
});

const RECORDED_PULL_OBJ = {
  number: 590,
  state: "open",
  title: "Version packages",
  user: { login: "siddhant-mohan", id: 8568200 },
  head: {
    ref: "changeset-release/main",
    sha: "bc3b209491ca45db2b1078248d56e9af8bf96040",
    repo: { full_name: "openqodex/openqodex" },
  },
  base: {
    ref: "main",
    sha: "0e3bffbe6fed7e2e4d832311a2c8720fe6d5489a",
    repo: { full_name: "openqodex/openqodex" },
  },
};

const RECORDED_COMMENT_OBJ = {
  id: 5947620590,
  user: { login: "siddhant-mohan", id: 8568200 },
  body: "Closed: the brand files are kept outside this repo. The README copies the banners and the badge it needs.",
  created_at: "2026-10-02T07:44:26Z",
};

describe("1. Comment text table", () => {
  const sha = "abc1234567890abcdef1234567890abcdef12345";

  it("formats every row of the comment text table with hidden marker and footer, leaking nothing", () => {
    const clean = formatCommentBody({ kind: "clean", commitSha: sha });
    expect(clean).toBe(
      `${COMMENT_MARKER}\nChecked with OpenQodex before push. The review of commit abc1234 found no issues.\n\n${COMMENT_FOOTER}`,
    );
    expect(extractCheckedCommit(clean)).toBe("abc1234");

    const found1ThenClean = formatCommentBody({ kind: "found-then-clean", commitSha: sha, firstIssues: 1 });
    expect(found1ThenClean).toBe(
      `${COMMENT_MARKER}\nChecked with OpenQodex before push. The first review on this branch found 1 issue. The review of commit abc1234 found none.\n\n${COMMENT_FOOTER}`,
    );
    expect(extractCheckedCommit(found1ThenClean)).toBe("abc1234");

    const found3ThenClean = formatCommentBody({ kind: "found-then-clean", commitSha: sha, firstIssues: 3 });
    expect(found3ThenClean).toBe(
      `${COMMENT_MARKER}\nChecked with OpenQodex before push. The first review on this branch found 3 issues. The review of commit abc1234 found none.\n\n${COMMENT_FOOTER}`,
    );

    const openFindings = formatCommentBody({ kind: "findings-open", commitSha: sha });
    expect(openFindings).toBe(`${COMMENT_MARKER}\nCommit abc1234 was checked with OpenQodex.\n\n${COMMENT_FOOTER}`);
    expect(openFindings).not.toMatch(/critical|major|minor|issue|finding/i);
    expect(extractCheckedCommit(openFindings)).toBe("abc1234");

    const stale = formatCommentBody({ kind: "later-unreviewed", previousCommit: "abc1234" });
    expect(stale).toBe(`${COMMENT_MARKER}\nCommit abc1234 was checked with OpenQodex. Later commits were not.\n\n${COMMENT_FOOTER}`);

    const staleNoSha = formatCommentBody({ kind: "later-unreviewed", previousCommit: null });
    expect(staleNoSha).toBe(`${COMMENT_MARKER}\nAn earlier commit was checked with OpenQodex. Later commits were not.\n\n${COMMENT_FOOTER}`);

    expect(formatPostedLine(12, "owner/name")).toBe(
      "OpenQodex commented on pull request #12 in owner/name. To stop it, set pr_comment: off in ~/.openqodex/config.yaml.",
    );
  });
});

describe("2. Remote URL parser", () => {
  it("parses https://, ssh://, and git@host: forms and rejects unsafe or unknown forms", () => {
    expect(parseGitHubRemoteUrl("https://github.com/openqodex/openqodex.git")).toEqual({
      host: "github.com",
      owner: "openqodex",
      name: "openqodex",
      fullName: "openqodex/openqodex",
    });
    expect(parseGitHubRemoteUrl("https://github.com/openqodex/openqodex")).toEqual({
      host: "github.com",
      owner: "openqodex",
      name: "openqodex",
      fullName: "openqodex/openqodex",
    });
    expect(parseGitHubRemoteUrl("ssh://git@ghe.example.com:2222/my-org/my.repo.git")).toEqual({
      host: "ghe.example.com",
      owner: "my-org",
      name: "my.repo",
      fullName: "my-org/my.repo",
    });
    expect(parseGitHubRemoteUrl("git@github.com:openqodex/openqodex.git")).toEqual({
      host: "github.com",
      owner: "openqodex",
      name: "openqodex",
      fullName: "openqodex/openqodex",
    });
    expect(parseGitHubRemoteUrl("/tmp/local-bare.git")).toBeNull();
    expect(parseGitHubRemoteUrl("file:///tmp/repo.git")).toBeNull();
    expect(parseGitHubRemoteUrl("https://github.com/owner/repo/extra")).toBeNull();
    expect(parseGitHubRemoteUrl("https://github.com/owner/..")).toBeNull();
    expect(parseGitHubRemoteUrl("git@-badhost:owner/repo.git")).toBeNull();
  });
});

describe("3. Parsers on recorded real gh api output", () => {
  it("parses user, filters pulls strictly to pushed same-repo + login + single match, and parses paginated comments", () => {
    expect(parseGhUser(RECORDED_USER_JSON)).toBe("siddhant-mohan");
    expect(parseGhUser("not json")).toBeNull();
    expect(parseGhUser("{}")).toBeNull();

    const pulls = parseGhPulls(JSON.stringify([RECORDED_PULL_OBJ]));
    expect(pulls).toHaveLength(1);

    // Same repo (case-insensitive) and same login -> match.
    const matched = selectMatchingPull(pulls, "OpenQodex/OpenQodex", "siddhant-mohan");
    expect(matched.reason).toBe("ok");
    expect(matched.match?.number).toBe(590);

    // Fork pull request (base repo != pushed repo) -> never a candidate.
    const forkPull = parseGhPulls(
      JSON.stringify([
        {
          ...RECORDED_PULL_OBJ,
          base: { ...RECORDED_PULL_OBJ.base, repo: { full_name: "upstream/openqodex" } },
        },
      ]),
    );
    expect(selectMatchingPull(forkPull, "openqodex/openqodex", "siddhant-mohan")).toEqual({ match: null, reason: "fork" });

    // Renamed repository (pushed URL differs from both base/head) -> fails closed.
    expect(selectMatchingPull(pulls, "openqodex/old-name", "siddhant-mohan")).toEqual({ match: null, reason: "no-pr" });

    // Different author -> no match.
    expect(selectMatchingPull(pulls, "openqodex/openqodex", "other-user")).toEqual({ match: null, reason: "no-pr" });

    // Two matching open PRs -> ambiguous, no-pr.
    const twoPulls = parseGhPulls(JSON.stringify([RECORDED_PULL_OBJ, { ...RECORDED_PULL_OBJ, number: 591 }]));
    expect(selectMatchingPull(twoPulls, "openqodex/openqodex", "siddhant-mohan")).toEqual({ match: null, reason: "no-pr" });

    // Paginated `gh api --paginate` concatenated JSON arrays + marker matching.
    const markerMine = {
      id: 9001,
      user: { login: "siddhant-mohan" },
      body: formatCommentBody({ kind: "clean", commitSha: "bc3b209491ca45db2b1078248d56e9af8bf96040" }),
    };
    const markerOther = {
      id: 9002,
      user: { login: "teammate" },
      body: formatCommentBody({ kind: "clean", commitSha: "bc3b209491ca45db2b1078248d56e9af8bf96040" }),
    };
    const concatenated = `${JSON.stringify([RECORDED_COMMENT_OBJ, markerOther])}\n${JSON.stringify([markerMine])}`;
    const parsedComments = parseGhComments(concatenated);
    expect(parsedComments).toHaveLength(3);
    const mine = findMarkerComments(parsedComments, "siddhant-mohan");
    expect(mine.map((c) => c.id)).toEqual([9001]);

    // Also accepts --slurp nested arrays.
    const slurped = JSON.stringify([[RECORDED_COMMENT_OBJ], [markerMine]]);
    expect(findMarkerComments(parseGhComments(slurped), "siddhant-mohan").map((c) => c.id)).toEqual([9001]);
  });
});

describe("4. gh environment allow list and repo-local gh refusal", () => {
  it("drops GH_REPO, GH_HOST and all GIT_* vars while keeping keyring, Windows, proxy and token vars", () => {
    const built = buildGhEnv({
      PATH: "/usr/bin",
      HOME: "/Users/dev",
      USER: "dev",
      LANG: "en_US.UTF-8",
      TMPDIR: "/tmp",
      GH_CONFIG_DIR: "/tmp/gh",
      XDG_CONFIG_HOME: "/tmp/xdg",
      HTTPS_PROXY: "http://proxy:8080",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      GH_TOKEN: "passed-through-without-reading",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      GH_REPO: "evil/repo",
      GH_HOST: "evil.example.com",
      GH_DEBUG: "1",
      GH_BROWSER: "evil",
      GH_EDITOR: "evil",
      GIT_DIR: "/repo/.git",
      GIT_WORK_TREE: "/repo",
      GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
      UNRELATED_SECRET: "must-not-pass",
    });
    expect(built.PATH).toBe("/usr/bin");
    expect(built.GH_TOKEN).toBe("passed-through-without-reading");
    expect(built.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
    expect(built.XDG_RUNTIME_DIR).toBe("/run/user/1000");
    expect(built.APPDATA).toBe("C:\\Users\\dev\\AppData\\Roaming");
    expect(built.HTTPS_PROXY).toBe("http://proxy:8080");
    expect(built.SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
    expect(built.GH_PROMPT_DISABLED).toBe("1");
    expect(built.GH_PAGER).toBe("");
    expect(built.GH_NO_UPDATE_NOTIFIER).toBe("1");
    expect(built.NO_COLOR).toBe("1");
    expect(built.GH_REPO).toBeUndefined();
    expect(built.GH_HOST).toBeUndefined();
    expect(built.GH_DEBUG).toBeUndefined();
    expect(built.GH_BROWSER).toBeUndefined();
    expect(built.GH_EDITOR).toBeUndefined();
    expect(built.GIT_DIR).toBeUndefined();
    expect(built.GIT_WORK_TREE).toBeUndefined();
    expect(built.GIT_CONFIG_GLOBAL).toBeUndefined();
    expect(built.UNRELATED_SECRET).toBeUndefined();
  });

  it("refuses a gh binary located inside the repository", () => {
    const repo = realpathSync(tempDir("oq-p6-repogh-"));
    const binDir = join(repo, "bin");
    mkdirSync(binDir, { recursive: true });
    const repoGh = join(binDir, "gh");
    writeFileSync(repoGh, "#!/bin/sh\nexit 0\n");
    chmodSync(repoGh, 0o755);

    expect(resolveGhBinary(repo, { PATH: binDir })).toBeNull();
  });
});

describe("5. Deadline kills a real hanging Node program and its grandchild holding pipes open", () => {
  it("stops on time and kills the grandchild process group without waiting on open pipes", async () => {
    const dir = realpathSync(tempDir("oq-p6-hang-"));
    const pidFile = join(dir, "grandchild.pid");
    const hanger = join(dir, "hanger.mjs");
    writeFileSync(
      hanger,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "inherit" });',
        `writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
        'process.stdout.write("ready\\n");',
        "setInterval(() => {}, 60_000);",
      ].join("\n"),
    );

    const started = Date.now();
    const res = await runWithDeadline(process.execPath, [hanger], {
      cwd: dir,
      env: process.env,
      timeoutMs: 450,
    });
    const elapsed = Date.now() - started;

    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(2_500);

    // Give the OS a brief tick to reap SIGKILL'd processes, then verify grandchild is dead.
    await new Promise((r) => setTimeout(r, 150));
    if (existsSync(pidFile)) {
      const gcPid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(gcPid) && gcPid > 0) {
        let alive = true;
        try {
          process.kill(gcPid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      }
    }
  });
});

describe("6. Review, fix, review again, commit, push matches by change identity", () => {
  it("matches the pushed commit when the clean review ran before commit, and refuses an unreviewed later commit", async () => {
    const home = realpathSync(tempDir("oq-p6-flow-home-"));
    const bare = realpathSync(tempDir("oq-p6-flow-bare-"));
    const repo = realpathSync(tempDir("oq-p6-flow-repo-"));

    git(bare, "init", "--bare", "-q", "-b", "main");
    git(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, ".openqodex"), { recursive: true });
    writeFileSync(join(repo, ".openqodex", ".gitignore"), "reviews/\nlatest.json\n");
    writeFileSync(
      join(repo, ".openqodex", "config.yaml"),
      [
        "version: 1",
        "scanners:",
        "  disable: [gitleaks, semgrep, osv-scanner, trivy]",
        "review:",
        "  stages: false",
        "  reviewers:",
        "    - tool: claude",
        "      model: opus",
        "      effort: medium",
        "",
      ].join("\n"),
    );
    writeFileSync(join(repo, "app.js"), "export const v = 0;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "initial");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-u", "-q", "origin", "main");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    // Start feature branch, commit C1 (buggy, 2 changed lines).
    git(repo, "checkout", "-q", "-b", "fix/login");
    writeFileSync(join(repo, "app.js"), "export const v = 1;\nexport const w = 1;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "c1 buggy");

    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});

    // First review: 2 findings open.
    expect(
      await runReview({
        flags: global,
        scope: {},
        noGraph: true,
        timeoutMs: 60_000,
        drivers: [stubReviewer(2)],
      }),
    ).toBe(0);

    // Fix in working tree WITHOUT committing yet, then review again (clean!).
    writeFileSync(join(repo, "app.js"), "export const v = 2;\n");
    expect(
      await runReview({
        flags: global,
        scope: {},
        noGraph: true,
        timeoutMs: 60_000,
        drivers: [stubReviewer(0)],
      }),
    ).toBe(0);

    // Commit the reviewed tree as C2 and push.
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "c2 fixed");
    const c2 = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "push", "-u", "-q", "origin", "fix/login");

    const loaded = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;
    const matched = await matchReviewedCommit({
      repoRoot: repo,
      home,
      config: loaded,
      remote: "origin",
      branch: "fix/login",
      commitSha: c2,
    });
    expect(matched).not.toBeNull();
    expect(matched!.hasOpenFindings).toBe(false);
    expect(matched!.firstReviewFindings).toBe(2);

    // Commit C3 without reviewing it: must NOT match C2's receipt.
    writeFileSync(join(repo, "app.js"), "export const v = 3;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "c3 unreviewed");
    const c3 = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "push", "-q", "origin", "fix/login");

    const unmatched = await matchReviewedCommit({
      repoRoot: repo,
      home,
      config: loaded,
      remote: "origin",
      branch: "fix/login",
      commitSha: c3,
    });
    expect(unmatched).toBeNull();
  }, 60_000);
});

describe("7. Post lock", () => {
  it("blocks a second concurrent poster while young and replaces a lock older than 60 seconds", async () => {
    const repo = realpathSync(tempDir("oq-p6-lock-"));
    git(repo, "init", "-q", "-b", "feat");
    mkdirSync(join(repo, ".openqodex"), { recursive: true });
    writeFileSync(join(repo, ".openqodex", ".gitignore"), "reviews/\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");

    expect(await acquirePostLock(repo)).toBe(true);
    expect(await acquirePostLock(repo)).toBe(false);

    // Lock file stays ignored by git.
    expect(git(repo, "status", "--porcelain", "--untracked-files=all").trim()).toBe("");

    // Age the lock past 60s: next acquire replaces it.
    const lockPath = join(repo, ".openqodex", "reviews", "history", "post.lock");
    const stale = new Date(Date.now() - 90_000);
    utimesSync(lockPath, stale, stale);
    expect(await acquirePostLock(repo)).toBe(true);

    releasePostLock(repo);
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe("8. Notice gate, off switches, CI, offline, default branch and catch-up local waiting check", () => {
  function setupPushedFeatureRepo(remoteUrl = "https://example.invalid/owner/repo.git") {
    const home = realpathSync(tempDir("oq-p6-gate-home-"));
    const bare = realpathSync(tempDir("oq-p6-gate-bare-"));
    const repo = realpathSync(tempDir("oq-p6-gate-repo-"));
    git(bare, "init", "--bare", "-q", "-b", "main");
    git(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, ".openqodex"), { recursive: true });
    writeFileSync(join(repo, ".openqodex", ".gitignore"), "reviews/\n");
    writeFileSync(join(repo, "README.md"), "hi\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-u", "-q", "origin", "main");
    git(repo, "checkout", "-q", "-b", "feat");
    writeFileSync(join(repo, "README.md"), "change\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-qm", "feat");
    git(repo, "push", "-u", "-q", "origin", "feat");
    // Point origin's pushurl to a non-routable HTTPS URL so push URL parsing succeeds.
    git(repo, "remote", "set-url", "--push", "origin", remoteUrl);
    return { home, bare, repo, head: git(repo, "rev-parse", "HEAD").trim() };
  }

  it("prints and records the first-time notice on first run without posting, and skips silently when off, in CI, offline, or on default branch", async () => {
    const { home, repo } = setupPushedFeatureRepo();
    const emptyBin = tempDir("oq-p6-no-gh-");

    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv("PATH", `${emptyBin}:/usr/bin:/bin`);
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");

    // First run on a repository not yet in notices: prints notice, records it, exits 0 without needing gh.
    const out1: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out1.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    expect(await runComment(["--cwd", repo])).toBe(0);
    expect(out1.join("")).toContain(commentNoticeLine());
    expect(hasSeenCommentNotice(readPreparedStamp(home), repoNoticeKey(repo))).toBe(true);

    // Off in project config -> silent skip.
    writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  pr_comment: off\n");
    const out2: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out2.push(String(chunk));
      return true;
    });
    expect(await runComment(["--cwd", repo])).toBe(0);
    expect(out2.join("")).toBe("");

    // Off in machine config -> silent skip even if project config says on.
    writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  pr_comment: on\n");
    writeFileSync(join(home, "config.yaml"), "pr_comment: off\n");
    const out3: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out3.push(String(chunk));
      return true;
    });
    expect(await runComment(["--cwd", repo])).toBe(0);
    expect(out3.join("")).toBe("");

    // CI -> silent skip.
    writeFileSync(join(home, "config.yaml"), "pr_comment: on\n");
    vi.stubEnv("CI", "true");
    const out4: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out4.push(String(chunk));
      return true;
    });
    expect(await runComment(["--cwd", repo])).toBe(0);
    expect(out4.join("")).toBe("");
    vi.stubEnv("CI", "");

    // Offline -> silent skip.
    const out5: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out5.push(String(chunk));
      return true;
    });
    expect(await runComment(["--cwd", repo, "--offline"])).toBe(0);
    expect(out5.join("")).toBe("");

    // Default branch -> silent skip.
    git(repo, "checkout", "-q", "main");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const out6: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out6.push(String(chunk));
      return true;
    });
    expect(await runComment(["--cwd", repo])).toBe(0);
    expect(out6.join("")).toBe("");
  });

  it("catch-up skips with zero gh calls when no reviewed push waits, when final comment exists, or after 3 failed attempts", async () => {
    const { home, bare, repo, head } = setupPushedFeatureRepo();
    const loaded = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;
    const notes: string[] = [];

    // No reviewed push in history -> returns null with 0 gh calls.
    expect(
      await catchUpComment({
        repoRoot: repo,
        home,
        config: loaded,
        env: { PATH: "/usr/bin:/bin" },
        warn: (l) => notes.push(l),
      }),
    ).toBeNull();
    expect(notes).toEqual([]);

    // Record a final comment line for head -> catch-up sees final result and skips.
    await appendCommentHistory(
      repo,
      { v: 1, type: "comment", at: new Date().toISOString(), head, repo: "owner/repo", pr: 12, result: "posted" },
      { env: {} },
    );
    expect(
      await catchUpComment({
        repoRoot: repo,
        home,
        config: loaded,
        env: { PATH: "/usr/bin:/bin" },
        warn: (l) => notes.push(l),
      }),
    ).toBeNull();
    expect(notes).toEqual([]);

    // Record 3 failed lines on a fresh branch push -> cap reached, skips.
    git(repo, "remote", "set-url", "--push", "origin", bare);
    git(repo, "checkout", "-q", "-b", "feat-2");
    writeFileSync(join(repo, "README.md"), "change 2\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-qm", "feat 2");
    const head2 = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "push", "-u", "-q", "origin", "feat-2");
    git(repo, "remote", "set-url", "--push", "origin", "https://example.invalid/owner/repo.git");
    for (let i = 0; i < 3; i++) {
      await appendCommentHistory(
        repo,
        { v: 1, type: "comment", at: new Date().toISOString(), head: head2, repo: "owner/repo", pr: null, result: "failed" },
        { env: {} },
      );
    }
    expect(
      await catchUpComment({
        repoRoot: repo,
        home,
        config: loaded,
        env: { PATH: "/usr/bin:/bin" },
        warn: (l) => notes.push(l),
      }),
    ).toBeNull();
    expect(notes).toEqual([]);
  });
});
