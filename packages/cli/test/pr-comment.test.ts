// P6 pull request comment (`openqodex comment` and review cleanup catch-up).
//
// Ways it could fail, written before the code:
//  1. A comment body omits the hidden marker, omits the footer, claims "fixed",
//     leaks a count or severity while findings are open, or claims "found no
//     issues" / "found N, now none" for a delta review that did not cover the
//     whole pull request (probe S2).
//  2. Remote URL parsing accepts a non-github.com host (GitLab, GHE, SSH alias
//     like github-work), or catch-up prints a line on a non-github.com host,
//     or `openqodex comment` fails to print the one unsupported-host line
//     (probe S4).
//  3. Real `gh api` JSON payloads (repo, user, pulls, paginated issue comments)
//     fail to parse, accept a fork pull request or renamed repository, accept
//     another author's pull request or marker comment, accept multiple PRs, or
//     fail to skip the default branch when refs/remotes/<remote>/HEAD is
//     missing or when the pushed branch is the PR's base branch (probe S6).
//  4. The write planner chooses POST instead of PATCH when the signed-in
//     account already has a marker comment, PATCHes another user's marker
//     comment, builds the wrong method/path/body/hostname, or fails to edit
//     every marker comment of the signed-in account.
//  5. The gh environment leaks GH_REPO, GH_HOST, enterprise tokens
//     (GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN), or GIT_* variables, or
//     runs a `gh` binary inside the repository.
//  6. A hanging child whose grandchild holds stdout and stderr open keeps
//     waiting past the deadline instead of killing the group and unref'ing
//     (probe S5).
//  7. The "review, fix, review again, commit, push" flow fails to match by
//     change identity, or an unreviewed later commit falls back to an older
//     receipt, or a delta review after a push is misclassified as covering the
//     whole pull request (probe S2).
//  8. The post lock allows two concurrent posters, or fails to replace a stale
//     lock older than 60 seconds.
//  9. Consent fails: a review that printed the first-time notice (or any
//     `comment` or catch-up before the next review starts) posts a comment
//     instead of waiting for a review started after the notice (probe S1).
// 10. Catch-up ignores the 3-failure cap (including on PR head mismatch,
//     probe S3), or skips are broken for pr_comment off, CI, offline, default
//     branch, or dry-run / unpushed commits.
// 11. A different repository cloned into the same folder inherits the old
//     repository's notice stamp instead of showing the notice again with zero
//     gh calls (probe E / N1).
// 12. After a rebase onto a newer base commit, the comment falsely claims
//     "The first review on this branch found N issues" instead of an accurate
//     earlier-review line, or leaks findings from an older base (N3).
// 13. A run with no completed reviewer session (missing reviewer, failed or
//     timed-out session, scanners only, or zero-session exempt staged run) is
//     recorded so the comment claims "found no issues" (Q).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@openqodex/core";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { run as runComment } from "../src/commands/comment.js";
import { runScan } from "../src/commands/scan.js";
import { parseFlags } from "../src/flags.js";
import { appendCommentHistory } from "../src/history.js";
import {
  COMMENT_FOOTER,
  COMMENT_MARKER,
  COMMENT_WAITS_FOR_NEXT_REVIEW_LINE,
  GITHUB_HOST,
  acquirePostLock,
  buildGhEnv,
  catchUpComment,
  decideCommentText,
  evaluatePullRequestHead,
  extractCheckedCommit,
  findMarkerComments,
  formatCommentBody,
  formatPostedLine,
  formatUnsupportedHostLine,
  matchReviewedCommit,
  parseGhComments,
  parseGhPulls,
  parseGhRepoDefaultBranch,
  parseGhUser,
  parseGitHubRemoteUrl,
  parseRemoteUrl,
  planCommentWrites,
  pullRequestMergeBase,
  releasePostLock,
  resolveGhBinary,
  reviewCoversWholePullRequest,
  reviewStartedAfterNotice,
  runPrComment,
  runWithDeadline,
  selectMatchingPull,
  shouldSkipForDefaultOrBaseBranch,
} from "../src/pr-comment.js";
import { commentNoticeLine, commentNoticeSeenAt, formatRemoteNoticeId, hasSeenCommentNotice, readPreparedStamp, recordCommentNotice, repoNoticeKey } from "../src/prepare.js";
import { runReview } from "../src/review-run.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.29.3";

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    [
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@openqodex.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "url./nonexistent-guard/.insteadOf=https://github.com/",
      "-c",
      "url./nonexistent-guard/.pushInsteadOf=https://github.com/",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    },
  );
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

// Neutral fixtures following the exact GitHub REST API v3 JSON shapes verified
// via read-only `gh api` calls against public openqodex/openqodex.
const RECORDED_USER_JSON = JSON.stringify({
  login: "dev-author",
  id: 100001,
  node_id: "MDQ6VXNlcjEwMDAwMQ==",
  type: "User",
  html_url: "https://github.com/dev-author",
});

const RECORDED_REPO_JSON = JSON.stringify({
  id: 300001,
  full_name: "acme/widget",
  default_branch: "main",
});

const RECORDED_PULL_OBJ = {
  number: 42,
  state: "open",
  title: "Fix login redirect",
  user: { login: "dev-author", id: 100001 },
  head: {
    ref: "fix/login",
    sha: "bc3b209491ca45db2b1078248d56e9af8bf96040",
    repo: { full_name: "acme/widget", default_branch: "main" },
  },
  base: {
    ref: "main",
    sha: "0e3bffbe6fed7e2e4d832311a2c8720fe6d5489a",
    repo: { full_name: "acme/widget", default_branch: "main" },
  },
};

const RECORDED_COMMENT_OBJ = {
  id: 200001,
  user: { login: "dev-author", id: 100001 },
  body: "Looks good to merge.",
  created_at: "2026-10-02T07:44:26Z",
};

describe("1. Comment text decision table (every row)", () => {
  const sha = "abc1234567890abcdef1234567890abcdef12345";
  const priorClean = formatCommentBody({ kind: "clean", commitSha: sha });
  const priorChecked = formatCommentBody({ kind: "checked", commitSha: sha });
  const priorAlreadyStale = formatCommentBody({ kind: "later-unreviewed", previousCommit: sha });
  const priorNoSha = `${COMMENT_MARKER}\nChecked before push.\n\n${COMMENT_FOOTER}`;

  const table: Array<{
    name: string;
    input: Parameters<typeof decideCommentText>[0];
    expectedAction: "write" | "skip";
    expectedKind?: "clean" | "found-then-clean" | "checked" | "later-unreviewed";
    expectedLine?: string;
  }> = [
    {
      name: "row 1: matched + whole PR + no open findings + 0 first findings -> clean",
      input: {
        matched: { commitSha: sha, coversWholePr: true, hasOpenFindings: false, firstReviewFindings: 0 },
        allowStaleUpdate: true,
        existingMarkerBodies: [],
      },
      expectedAction: "write",
      expectedKind: "clean",
      expectedLine: "Checked with OpenQodex. The review of commit abc1234 found no issues.",
    },
    {
      name: "row 2a: matched + whole PR + no open findings + 1 first finding -> found-then-clean (singular)",
      input: {
        matched: { commitSha: sha, coversWholePr: true, hasOpenFindings: false, firstReviewFindings: 1 },
        allowStaleUpdate: true,
        existingMarkerBodies: [],
      },
      expectedAction: "write",
      expectedKind: "found-then-clean",
      expectedLine: "Checked with OpenQodex. An earlier review of this branch found 1 issue. The review of commit abc1234 found none.",
    },
    {
      name: "row 2b: matched + whole PR + no open findings + 3 first findings -> found-then-clean (plural)",
      input: {
        matched: { commitSha: sha, coversWholePr: true, hasOpenFindings: false, firstReviewFindings: 3 },
        allowStaleUpdate: false,
        existingMarkerBodies: [],
      },
      expectedAction: "write",
      expectedKind: "found-then-clean",
      expectedLine: "Checked with OpenQodex. An earlier review of this branch found 3 issues. The review of commit abc1234 found none.",
    },
    {
      name: "row 3: matched + whole PR + open findings -> neutral checked (no count, no severity)",
      input: {
        matched: { commitSha: sha, coversWholePr: true, hasOpenFindings: true, firstReviewFindings: 2 },
        allowStaleUpdate: true,
        existingMarkerBodies: [],
      },
      expectedAction: "write",
      expectedKind: "checked",
      expectedLine: "Commit abc1234 was checked with OpenQodex.",
    },
    {
      name: "row 4a: matched + delta review (not whole PR) + no open findings + 0 first -> neutral checked (never claims no issues)",
      input: {
        matched: { commitSha: sha, coversWholePr: false, hasOpenFindings: false, firstReviewFindings: 0 },
        allowStaleUpdate: false,
        existingMarkerBodies: [priorChecked],
      },
      expectedAction: "write",
      expectedKind: "checked",
      expectedLine: "Commit abc1234 was checked with OpenQodex.",
    },
    {
      name: "row 4b: matched + delta review (not whole PR) + no open findings + 2 first -> neutral checked (never claims found-then-clean)",
      input: {
        matched: { commitSha: sha, coversWholePr: false, hasOpenFindings: false, firstReviewFindings: 2 },
        allowStaleUpdate: true,
        existingMarkerBodies: [],
      },
      expectedAction: "write",
      expectedKind: "checked",
      expectedLine: "Commit abc1234 was checked with OpenQodex.",
    },
    {
      name: "row 5: matched + delta review + open findings -> neutral checked",
      input: {
        matched: { commitSha: sha, coversWholePr: false, hasOpenFindings: true, firstReviewFindings: 1 },
        allowStaleUpdate: false,
        existingMarkerBodies: [],
      },
      expectedAction: "write",
      expectedKind: "checked",
      expectedLine: "Commit abc1234 was checked with OpenQodex.",
    },
    {
      name: "row 6: unmatched + catch-up (allowStaleUpdate false) -> skip",
      input: { matched: null, allowStaleUpdate: false, existingMarkerBodies: [priorClean] },
      expectedAction: "skip",
    },
    {
      name: "row 7: unmatched + comment + no existing marker comment -> skip",
      input: { matched: null, allowStaleUpdate: true, existingMarkerBodies: [] },
      expectedAction: "skip",
    },
    {
      name: "row 8: unmatched + comment + existing marker already stale -> skip",
      input: { matched: null, allowStaleUpdate: true, existingMarkerBodies: [priorAlreadyStale] },
      expectedAction: "skip",
    },
    {
      name: "row 9: unmatched + comment + existing marker with commit SHA -> later-unreviewed naming prior SHA",
      input: { matched: null, allowStaleUpdate: true, existingMarkerBodies: [priorChecked] },
      expectedAction: "write",
      expectedKind: "later-unreviewed",
      expectedLine: "Commit abc1234 was checked with OpenQodex. Later commits were not.",
    },
    {
      name: "row 10: unmatched + comment + existing marker without commit SHA -> later-unreviewed generic",
      input: { matched: null, allowStaleUpdate: true, existingMarkerBodies: [priorNoSha] },
      expectedAction: "write",
      expectedKind: "later-unreviewed",
      expectedLine: "An earlier commit was checked with OpenQodex. Later commits were not.",
    },
  ];

  for (const row of table) {
    it(row.name, () => {
      const decision = decideCommentText(row.input);
      expect(decision.action).toBe(row.expectedAction);
      if (decision.action === "write") {
        expect(decision.textInput.kind).toBe(row.expectedKind);
        expect(decision.body).toBe(`${COMMENT_MARKER}\n${row.expectedLine}\n\n${COMMENT_FOOTER}`);
        expect(decision.body).not.toMatch(/\bfixed\b/i);
        if (row.expectedKind === "checked") {
          expect(decision.body).not.toMatch(/critical|major|minor|issue|finding|no issues/i);
          expect(extractCheckedCommit(decision.body)).toBe("abc1234");
        }
      }
    });
  }

  it("formats posted line and unsupported-host line", () => {
    expect(formatPostedLine(12, "acme/widget")).toBe(
      "OpenQodex commented on pull request #12 in acme/widget. To stop it, set pr_comment: off in ~/.openqodex/config.yaml.",
    );
    expect(formatUnsupportedHostLine("github-work")).toBe(
      "No pull request comment: host github-work is not supported yet (github.com only).",
    );
  });
});

describe("2. Remote URL parser enforces github.com only", () => {
  it("accepts only github.com in parseGitHubRemoteUrl while parseRemoteUrl identifies non-github.com hosts", () => {
    expect(parseGitHubRemoteUrl("https://github.com/acme/widget.git")).toEqual({
      host: "github.com",
      owner: "acme",
      name: "widget",
      fullName: "acme/widget",
    });
    expect(parseGitHubRemoteUrl("https://github.com/acme/widget")).toEqual({
      host: "github.com",
      owner: "acme",
      name: "widget",
      fullName: "acme/widget",
    });
    expect(parseGitHubRemoteUrl("ssh://git@github.com/acme/widget.git")).toEqual({
      host: "github.com",
      owner: "acme",
      name: "widget",
      fullName: "acme/widget",
    });
    expect(parseGitHubRemoteUrl("git@github.com:acme/widget.git")).toEqual({
      host: "github.com",
      owner: "acme",
      name: "widget",
      fullName: "acme/widget",
    });
    expect(parseGitHubRemoteUrl("git@GitHub.com:Acme/Widget.git")).toEqual({
      host: "github.com",
      owner: "Acme",
      name: "Widget",
      fullName: "Acme/Widget",
    });
    expect(parseGitHubRemoteUrl("https://GitHub.com/Acme/Widget.git")).toEqual({
      host: "github.com",
      owner: "Acme",
      name: "Widget",
      fullName: "Acme/Widget",
    });
    expect(parseGitHubRemoteUrl("ssh://git@GITHUB.COM/Acme/Widget.git")).toEqual({
      host: "github.com",
      owner: "Acme",
      name: "Widget",
      fullName: "Acme/Widget",
    });
    expect(formatRemoteNoticeId({ host: "GitHub.com", owner: "Acme", name: "Widget" })).toBe("github.com/acme/widget");

    // Non-github.com hosts are refused by parseGitHubRemoteUrl (probe S4).
    for (const nonGh of [
      "https://gitlab.com/acme/widget.git",
      "https://bitbucket.org/acme/widget.git",
      "ssh://git@ghe.example.com:2222/my-org/my.repo.git",
      "git@github-work:acme/widget.git",
      "git@github.com.evil.example:acme/widget.git",
      "https://github.com.evil.example/acme/widget.git",
    ]) {
      expect(parseGitHubRemoteUrl(nonGh), nonGh).toBeNull();
      expect(parseRemoteUrl(nonGh), nonGh).not.toBeNull();
    }

    // Local paths and malformed URLs are rejected by both.
    for (const bad of [
      "/tmp/local-bare.git",
      "file:///tmp/repo.git",
      "https://github.com/owner/repo/extra",
      "https://github.com/owner/..",
      "git@-badhost:owner/repo.git",
    ]) {
      expect(parseGitHubRemoteUrl(bad), bad).toBeNull();
      expect(parseRemoteUrl(bad), bad).toBeNull();
    }
  });
});

describe("3. Parsers, default-branch guard and head-mismatch guard on recorded API shapes", () => {
  it("parses user, repo default_branch, pulls, and paginated comments with strict same-repo and author filters", () => {
    expect(parseGhUser(RECORDED_USER_JSON)).toBe("dev-author");
    expect(parseGhUser("not json")).toBeNull();
    expect(parseGhUser("{}")).toBeNull();

    expect(parseGhRepoDefaultBranch(RECORDED_REPO_JSON)).toBe("main");
    expect(parseGhRepoDefaultBranch("{}")).toBeNull();
    expect(parseGhRepoDefaultBranch("not json")).toBeNull();

    const pulls = parseGhPulls(JSON.stringify([RECORDED_PULL_OBJ]));
    expect(pulls).toHaveLength(1);
    expect(pulls[0]!.baseRef).toBe("main");
    expect(pulls[0]!.baseSha).toBe("0e3bffbe6fed7e2e4d832311a2c8720fe6d5489a");
    expect(pulls[0]!.headRepoDefaultBranch).toBe("main");

    // Same repo (case-insensitive) and same login -> match.
    const matched = selectMatchingPull(pulls, "Acme/Widget", "dev-author");
    expect(matched.reason).toBe("ok");
    expect(matched.match?.number).toBe(42);

    // PR head match vs mismatch (probe S3).
    expect(evaluatePullRequestHead(matched.match!, RECORDED_PULL_OBJ.head.sha)).toBe("match");
    expect(evaluatePullRequestHead(matched.match!, "f".repeat(40))).toBe("mismatch");

    // Fork pull request (base repo != pushed repo) -> never a candidate.
    const forkPull = parseGhPulls(
      JSON.stringify([
        {
          ...RECORDED_PULL_OBJ,
          base: { ...RECORDED_PULL_OBJ.base, repo: { full_name: "upstream/widget", default_branch: "main" } },
        },
      ]),
    );
    expect(selectMatchingPull(forkPull, "acme/widget", "dev-author")).toEqual({ match: null, reason: "fork" });

    // Renamed repository -> fails closed.
    expect(selectMatchingPull(pulls, "acme/old-widget", "dev-author")).toEqual({ match: null, reason: "no-pr" });

    // Different author -> no match.
    expect(selectMatchingPull(pulls, "acme/widget", "other-user")).toEqual({ match: null, reason: "no-pr" });

    // Two matching open PRs -> ambiguous, no-pr.
    const twoPulls = parseGhPulls(JSON.stringify([RECORDED_PULL_OBJ, { ...RECORDED_PULL_OBJ, number: 43 }]));
    expect(selectMatchingPull(twoPulls, "acme/widget", "dev-author")).toEqual({ match: null, reason: "no-pr" });

    // Paginated `gh api --paginate` concatenated JSON arrays + marker matching.
    const markerMine = {
      id: 9001,
      user: { login: "dev-author" },
      body: formatCommentBody({ kind: "clean", commitSha: RECORDED_PULL_OBJ.head.sha }),
    };
    const markerOther = {
      id: 9002,
      user: { login: "teammate" },
      body: formatCommentBody({ kind: "clean", commitSha: RECORDED_PULL_OBJ.head.sha }),
    };
    const concatenated = `${JSON.stringify([RECORDED_COMMENT_OBJ, markerOther])}\n${JSON.stringify([markerMine])}`;
    const parsedComments = parseGhComments(concatenated);
    expect(parsedComments).toHaveLength(3);
    expect(findMarkerComments(parsedComments, "dev-author").map((c) => c.id)).toEqual([9001]);

    // Also accepts --slurp nested arrays.
    const slurped = JSON.stringify([[RECORDED_COMMENT_OBJ], [markerMine]]);
    expect(findMarkerComments(parseGhComments(slurped), "dev-author").map((c) => c.id)).toEqual([9001]);
  });

  it("skips the default branch even when local origin/HEAD is missing, when unknown, or when pushed branch equals PR base branch (probe S6)", () => {
    const pr = parseGhPulls(JSON.stringify([RECORDED_PULL_OBJ]))[0]!;

    // Local origin/HEAD missing, GitHub reports default_branch = main -> skip main, allow fix/login.
    expect(
      shouldSkipForDefaultOrBaseBranch({ remoteBranch: "main", localDefaultBranch: null, remoteDefaultBranch: "main" }),
    ).toBe(true);
    expect(
      shouldSkipForDefaultOrBaseBranch({ remoteBranch: "fix/login", localDefaultBranch: null, remoteDefaultBranch: "main", pr }),
    ).toBe(false);

    // Local origin/HEAD missing AND remote default_branch unknown -> fail closed (skip).
    expect(
      shouldSkipForDefaultOrBaseBranch({ remoteBranch: "fix/login", localDefaultBranch: null, remoteDefaultBranch: null }),
    ).toBe(true);

    // Pushed branch equals the PR's base branch -> skip even if not the repo default branch.
    const releasePr = parseGhPulls(
      JSON.stringify([{ ...RECORDED_PULL_OBJ, head: { ...RECORDED_PULL_OBJ.head, ref: "release" }, base: { ...RECORDED_PULL_OBJ.base, ref: "release" } }]),
    )[0]!;
    expect(
      shouldSkipForDefaultOrBaseBranch({ remoteBranch: "release", localDefaultBranch: "main", remoteDefaultBranch: null, pr: releasePr }),
    ).toBe(true);

    // PR's head/base repo default_branch matches pushed branch -> skip even if local pointer differed.
    expect(
      shouldSkipForDefaultOrBaseBranch({ remoteBranch: "main", localDefaultBranch: "master", remoteDefaultBranch: null, pr }),
    ).toBe(true);
  });
});

describe("4. Write path planner: POST vs PATCH, exact request shape, and account ownership", () => {
  const sha = RECORDED_PULL_OBJ.head.sha;

  it("plans POST when no marker comment by the signed-in account exists, ignoring a teammate's marker comment", () => {
    const teammateMarker = {
      id: 777,
      user: { login: "teammate" },
      body: formatCommentBody({ kind: "clean", commitSha: sha }),
    };
    const comments = parseGhComments(JSON.stringify([RECORDED_COMMENT_OBJ, teammateMarker]));
    const plan = planCommentWrites({
      owner: "acme",
      name: "widget",
      prNumber: 42,
      login: "dev-author",
      comments,
      matched: { commitSha: sha, coversWholePr: true, hasOpenFindings: false, firstReviewFindings: 0 },
      allowStaleUpdate: true,
    });

    expect(plan.action).toBe("post");
    if (plan.action !== "post") throw new Error("expected post");
    expect(plan.historyResult).toBe("posted");
    expect(plan.printedLine).toBe(formatPostedLine(42, "acme/widget"));
    expect(plan.requests).toHaveLength(1);
    const req = plan.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe("repos/acme/widget/issues/42/comments");
    expect(req.body).toBe(formatCommentBody({ kind: "clean", commitSha: sha }));
    expect(req.args).toEqual([
      "api",
      "--hostname",
      GITHUB_HOST,
      "--method",
      "POST",
      "repos/acme/widget/issues/42/comments",
      "-f",
      `body=${req.body}`,
    ]);
  });

  it("plans PATCH for every existing marker comment written by the signed-in account and never another account", () => {
    const mine1 = {
      id: 801,
      user: { login: "Dev-Author" },
      body: formatCommentBody({ kind: "checked", commitSha: "1111111111111111111111111111111111111111" }),
    };
    const mine2 = {
      id: 802,
      user: { login: "dev-author" },
      body: formatCommentBody({ kind: "clean", commitSha: "2222222222222222222222222222222222222222" }),
    };
    const teammateMarker = {
      id: 803,
      user: { login: "teammate" },
      body: formatCommentBody({ kind: "clean", commitSha: sha }),
    };
    const comments = parseGhComments(`${JSON.stringify([RECORDED_COMMENT_OBJ, mine1])}\n${JSON.stringify([teammateMarker, mine2])}`);
    const plan = planCommentWrites({
      owner: "acme",
      name: "widget",
      prNumber: 42,
      login: "dev-author",
      comments,
      matched: { commitSha: sha, coversWholePr: false, hasOpenFindings: false, firstReviewFindings: 0 },
      allowStaleUpdate: false,
    });

    expect(plan.action).toBe("edit");
    if (plan.action !== "edit") throw new Error("expected edit");
    expect(plan.historyResult).toBe("edited");
    expect(plan.printedLine).toBe(formatPostedLine(42, "acme/widget"));
    expect(plan.requests.map((r) => ({ method: r.method, path: r.path }))).toEqual([
      { method: "PATCH", path: "repos/acme/widget/issues/comments/801" },
      { method: "PATCH", path: "repos/acme/widget/issues/comments/802" },
    ]);
    // Delta review -> neutral body, never "found no issues".
    const expectedBody = formatCommentBody({ kind: "checked", commitSha: sha });
    for (const req of plan.requests) {
      expect(req.body).toBe(expectedBody);
      expect(req.args).toEqual(["api", "--hostname", GITHUB_HOST, "--method", "PATCH", req.path, "-f", `body=${expectedBody}`]);
    }
  });

  it("plans PATCH to mark an existing marker comment stale on unmatched `comment`, and skips in catch-up", () => {
    const mine = {
      id: 901,
      user: { login: "dev-author" },
      body: formatCommentBody({ kind: "checked", commitSha: sha }),
    };
    const comments = parseGhComments(JSON.stringify([mine]));

    const stalePlan = planCommentWrites({
      owner: "acme",
      name: "widget",
      prNumber: 42,
      login: "dev-author",
      comments,
      matched: null,
      allowStaleUpdate: true,
    });
    expect(stalePlan.action).toBe("edit");
    if (stalePlan.action !== "edit") throw new Error("expected edit");
    expect(stalePlan.requests[0]!.path).toBe("repos/acme/widget/issues/comments/901");
    expect(stalePlan.requests[0]!.body).toBe(
      formatCommentBody({ kind: "later-unreviewed", previousCommit: sha.slice(0, 7) }),
    );

    const catchUpSkip = planCommentWrites({
      owner: "acme",
      name: "widget",
      prNumber: 42,
      login: "dev-author",
      comments,
      matched: null,
      allowStaleUpdate: false,
    });
    expect(catchUpSkip).toEqual({ action: "skip" });
  });
});

describe("5. gh environment allow list (no enterprise tokens) and repo-local gh refusal", () => {
  it("drops GH_REPO, GH_HOST, enterprise tokens and all GIT_* vars while keeping keyring, Windows, proxy and github.com token vars", () => {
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
      GITHUB_TOKEN: "passed-through-without-reading-2",
      GH_ENTERPRISE_TOKEN: "must-never-pass",
      GITHUB_ENTERPRISE_TOKEN: "must-never-pass",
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
    expect(built.GITHUB_TOKEN).toBe("passed-through-without-reading-2");
    expect(built.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(built.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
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

describe("6. Deadline kills a real hanging Node program and its grandchild holding pipes open (probe S5)", () => {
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

describe("7. Change identity, whole-PR coverage vs delta review (probe S2), and consent timing (probe S1)", () => {
  function setupReviewRepo() {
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
    git(repo, "remote", "set-url", "--push", "origin", "https://github.com/acme/widget.git");
    return { home, bare, repo, mainSha: git(repo, "rev-parse", "HEAD").trim() };
  }

  function pushToBareThenSetUrl(repo: string, bare: string, branch: string, pushUrl = "https://github.com/acme/widget.git") {
    git(repo, "remote", "set-url", "--push", "origin", bare);
    git(repo, "push", "-u", "-q", "-f", "origin", branch);
    git(repo, "remote", "set-url", "--push", "origin", pushUrl);
  }

  it("enforces consent (waits one review after the notice), matches change identity, and refuses clean wording on a delta review (probes S1 and S2)", async () => {
    const { home, bare, repo, mainSha } = setupReviewRepo();
    const emptyBin = tempDir("oq-p6-emptybin-");

    git(repo, "checkout", "-q", "-b", "fix/login");
    writeFileSync(join(repo, "app.js"), "export const v = 1;\nexport const w = 1;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "c1 buggy");
    const c1 = git(repo, "rev-parse", "HEAD").trim();

    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});

    // Probe S1: Review 1 prints the first-time notice and records seen_at.
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(2)] }),
    ).toBe(0);
    const noticeSeenMs = commentNoticeSeenAt(readPreparedStamp(home), repoNoticeKey(repo));
    expect(noticeSeenMs).not.toBeNull();

    // Push C1 (reviewed by Review 1, which started BEFORE notice was recorded).
    pushToBareThenSetUrl(repo, bare, "fix/login");
    const cfg = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;

    const matchedC1 = await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "fix/login", commitSha: c1 });
    expect(matchedC1).not.toBeNull();
    expect(matchedC1!.hasOpenFindings).toBe(true);
    expect(reviewStartedAfterNotice(matchedC1!.line, noticeSeenMs)).toBe(false);

    // Manual `comment` right after Review 1 must NOT post and must print the one-line wait notice.
    const manualLines: string[] = [];
    const manualRes = await runPrComment({
      repoRoot: repo,
      home,
      config: cfg,
      env: { PATH: emptyBin },
      print: (l) => manualLines.push(l),
    });
    expect(manualRes).toBe(COMMENT_WAITS_FOR_NEXT_REVIEW_LINE);
    expect(manualLines).toEqual([COMMENT_WAITS_FOR_NEXT_REVIEW_LINE]);

    // Catch-up right after Review 1 must stay silent and post nothing.
    const catchUpWarns: string[] = [];
    const catchUpRes = await catchUpComment({
      repoRoot: repo,
      home,
      config: cfg,
      env: { PATH: emptyBin },
      warn: (l) => catchUpWarns.push(l),
    });
    expect(catchUpRes).toBeNull();
    expect(catchUpWarns).toEqual([]);

    // C1's review started from main -> covers the whole PR, but has open findings -> neutral text.
    expect(
      await reviewCoversWholePullRequest({
        repoRoot: repo,
        remote: "origin",
        matched: matchedC1!,
        prHeadSha: c1,
        prBaseRef: "main",
        prBaseSha: mainSha,
      }),
    ).toBe(true);

    // Probe S2: Trivial C2 edited on top of pushed C1, reviewed clean (base = C1, delta review!).
    writeFileSync(join(repo, "app.js"), "export const v = 1;\nexport const w = 1;\n// trivial note\n");
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] }),
    ).toBe(0);

    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "c2 trivial");
    const c2 = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "fix/login");

    const matchedC2 = await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "fix/login", commitSha: c2 });
    expect(matchedC2).not.toBeNull();
    expect(matchedC2!.hasOpenFindings).toBe(false);
    // Review 2 started AFTER the notice was recorded -> consent now passes.
    expect(reviewStartedAfterNotice(matchedC2!.line, noticeSeenMs)).toBe(true);

    // PR merge base with main is mainSha, NOT C1 -> coversWholePr MUST be false!
    expect(await pullRequestMergeBase(repo, "origin", c2, "main", mainSha)).toBe(mainSha);
    const coversC2 = await reviewCoversWholePullRequest({
      repoRoot: repo,
      remote: "origin",
      matched: matchedC2!,
      prHeadSha: c2,
      prBaseRef: "main",
      prBaseSha: mainSha,
    });
    expect(coversC2).toBe(false);

    // Decision table MUST produce neutral text, never "found no issues".
    const decisionC2 = decideCommentText({
      matched: {
        commitSha: c2,
        coversWholePr: coversC2,
        hasOpenFindings: matchedC2!.hasOpenFindings,
        firstReviewFindings: matchedC2!.firstReviewFindings,
      },
      allowStaleUpdate: false,
      existingMarkerBodies: [],
    });
    expect(decisionC2.action).toBe("write");
    if (decisionC2.action === "write") {
      expect(decisionC2.textInput.kind).toBe("checked");
      expect(decisionC2.body).toContain(`Commit ${c2.slice(0, 7)} was checked with OpenQodex.`);
      expect(decisionC2.body).not.toContain("found no issues");
    }

    // Commit C3 without reviewing it: must NOT match C2's receipt.
    writeFileSync(join(repo, "app.js"), "export const v = 3;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "c3 unreviewed");
    const c3 = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "fix/login");
    expect(
      await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "fix/login", commitSha: c3 }),
    ).toBeNull();
  }, 60_000);

  it("matches found-then-clean when both reviews cover the whole pull request before first push", async () => {
    const { home, bare, repo, mainSha } = setupReviewRepo();
    git(repo, "checkout", "-q", "-b", "fix/whole");
    writeFileSync(join(repo, "app.js"), "export const v = 1;\nexport const w = 1;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "c1 buggy");

    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});

    // First review before any push (base = main): 2 findings.
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(2)] }),
    ).toBe(0);

    // Fix in working tree before pushing, review again (still base = main): 0 findings.
    writeFileSync(join(repo, "app.js"), "export const v = 2;\n");
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] }),
    ).toBe(0);

    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "c2 clean");
    const c2 = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "fix/whole");

    const cfg = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;
    const matched = await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "fix/whole", commitSha: c2 });
    expect(matched).not.toBeNull();
    expect(matched!.hasOpenFindings).toBe(false);
    expect(matched!.firstReviewFindings).toBe(2);

    const coversWhole = await reviewCoversWholePullRequest({
      repoRoot: repo,
      remote: "origin",
      matched: matched!,
      prHeadSha: c2,
      prBaseRef: "main",
      prBaseSha: mainSha,
    });
    expect(coversWhole).toBe(true);
    const decision = decideCommentText({
      matched: {
        commitSha: c2,
        coversWholePr: coversWhole,
        hasOpenFindings: matched!.hasOpenFindings,
        firstReviewFindings: matched!.firstReviewFindings,
      },
      allowStaleUpdate: true,
      existingMarkerBodies: [],
    });
    expect(decision.action).toBe("write");
    if (decision.action === "write") {
      expect(decision.textInput.kind).toBe("found-then-clean");
      expect(decision.body).toContain("An earlier review of this branch found 2 issues.");
      expect(decision.body).not.toContain("The first review on this branch");
    }
  }, 60_000);

  it("11. probe E (N1): a different repository cloned into the same folder shows the notice again with zero gh calls", async () => {
    const emptyBin = tempDir("oq-p6-probe-e-emptybin-");

    // Variant 1: repo X (acme/widget) -> moved -> repo Y (acme/other) at exact same folder.
    {
      const { home, bare, repo } = setupReviewRepo();
      git(repo, "checkout", "-q", "-b", "fix/login");
      writeFileSync(join(repo, "app.js"), "export const v = 1;\n");

      vi.stubEnv("OPENQODEX_HOME", home);
      vi.stubEnv(DEPTH_ENV, "");
      for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");

      const outX: string[] = [];
      vi.spyOn(process.stdout, "write").mockImplementation((c) => {
        outX.push(String(c));
        return true;
      });
      vi.spyOn(process.stderr, "write").mockImplementation((c) => {
        outX.push(String(c));
        return true;
      });

      const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});
      expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] })).toBe(0);
      expect(outX.join("")).toContain(commentNoticeLine());

      const keyX = repoNoticeKey(repo);
      const gone = join(realpathSync(tempDir("oq-p6-probe-e-gone-")), "gone");
      renameSync(repo, gone);

      const bare2 = realpathSync(tempDir("oq-p6-probe-e-bare2-"));
      git(bare2, "init", "--bare", "-q", "-b", "main");
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q", "-b", "main");
      mkdirSync(join(repo, ".openqodex"), { recursive: true });
      writeFileSync(join(repo, ".openqodex", ".gitignore"), "reviews/\nlatest.json\n");
      writeFileSync(join(repo, ".openqodex", "config.yaml"), readFileSync(join(gone, ".openqodex", "config.yaml"), "utf8"));
      writeFileSync(join(repo, "app.js"), "export const other = 0;\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "other initial");
      git(repo, "remote", "add", "origin", bare2);
      git(repo, "push", "-u", "-q", "origin", "main");
      git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git(repo, "remote", "set-url", "--push", "origin", "https://github.com/acme/other.git");
      git(repo, "checkout", "-q", "-b", "feat/y");

      const keyY = repoNoticeKey(repo);
      expect(keyY).not.toBe(keyX);
      expect(hasSeenCommentNotice(readPreparedStamp(home), keyY)).toBe(false);

      // Repo Y's first review must show the notice again.
      outX.length = 0;
      writeFileSync(join(repo, "app.js"), "export const other = 1;\n");
      expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] })).toBe(0);
      expect(outX.join("")).toContain(commentNoticeLine());

      git(repo, "add", "app.js");
      git(repo, "commit", "-qm", "y1");
      pushToBareThenSetUrl(repo, bare2, "feat/y", "https://github.com/acme/other.git");

      // Both manual `comment` and catch-up wait for a review started after repo Y's notice (zero gh calls).
      const cfgY = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;
      const printed: string[] = [];
      expect(
        await runPrComment({ repoRoot: repo, home, config: cfgY, env: { PATH: emptyBin }, print: (l) => printed.push(l) }),
      ).toBe(COMMENT_WAITS_FOR_NEXT_REVIEW_LINE);
      expect(printed).toEqual([COMMENT_WAITS_FOR_NEXT_REVIEW_LINE]);

      const warns: string[] = [];
      expect(
        await catchUpComment({ repoRoot: repo, home, config: cfgY, env: { PATH: emptyBin }, warn: (l) => warns.push(l) }),
      ).toBeNull();
      expect(warns).toEqual([]);
      void bare;
    }

    // Variant 2 (exact probe E sequence): repo X had a local-only remote at review time,
    // repo Y at the same path also reviewed before setting its github.com push URL, then
    // catch-up runs with push URL acme/other -> must show notice and never reach gh.
    {
      const home = realpathSync(tempDir("oq-p6-probe-e2-home-"));
      const bare1 = realpathSync(tempDir("oq-p6-probe-e2-bare1-"));
      const bare2 = realpathSync(tempDir("oq-p6-probe-e2-bare2-"));
      const repo = realpathSync(tempDir("oq-p6-probe-e2-repo-"));

      git(bare1, "init", "--bare", "-q", "-b", "main");
      git(repo, "init", "-q", "-b", "main");
      mkdirSync(join(repo, ".openqodex"), { recursive: true });
      writeFileSync(join(repo, ".openqodex", ".gitignore"), "reviews/\nlatest.json\n");
      writeFileSync(
        join(repo, ".openqodex", "config.yaml"),
        "version: 1\nscanners:\n  disable: [gitleaks, semgrep, osv-scanner, trivy]\nreview:\n  stages: false\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: medium\n",
      );
      writeFileSync(join(repo, "app.js"), "export const x = 0;\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "x0");
      git(repo, "remote", "add", "origin", bare1);
      git(repo, "push", "-u", "-q", "origin", "main");
      git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git(repo, "checkout", "-q", "-b", "fix/x");

      vi.stubEnv("OPENQODEX_HOME", home);
      vi.stubEnv(DEPTH_ENV, "");
      for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});
      writeFileSync(join(repo, "app.js"), "export const x = 1;\n");
      expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] })).toBe(0);

      const gone = join(realpathSync(tempDir("oq-p6-probe-e2-gone-")), "gone");
      renameSync(repo, gone);
      git(bare2, "init", "--bare", "-q", "-b", "main");
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q", "-b", "main");
      mkdirSync(join(repo, ".openqodex"), { recursive: true });
      writeFileSync(join(repo, ".openqodex", ".gitignore"), "reviews/\nlatest.json\n");
      writeFileSync(join(repo, ".openqodex", "config.yaml"), readFileSync(join(gone, ".openqodex", "config.yaml"), "utf8"));
      writeFileSync(join(repo, "app.js"), "export const y = 0;\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "y0");
      git(repo, "remote", "add", "origin", bare2);
      git(repo, "push", "-u", "-q", "origin", "main");
      git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git(repo, "checkout", "-q", "-b", "feat/y");

      writeFileSync(join(repo, "app.js"), "export const y = 1;\n");
      expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] })).toBe(0);
      git(repo, "add", "app.js");
      git(repo, "commit", "-qm", "y1");
      pushToBareThenSetUrl(repo, bare2, "feat/y", "https://github.com/acme/other.git");

      const cfgY = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;
      const warns: string[] = [];
      expect(
        await catchUpComment({ repoRoot: repo, home, config: cfgY, env: { PATH: emptyBin }, warn: (l) => warns.push(l) }),
      ).toBeNull();
      // Catch-up stops at the notice gate for acme/other instead of calling gh.
      expect(warns).toEqual([commentNoticeLine()]);
      expect(hasSeenCommentNotice(readPreparedStamp(home), repoNoticeKey(repo))).toBe(true);
    }
  }, 60_000);

  it("12. rebase case (N3): uses accurate earlier-review wording after rebase and never leaks counts from an older base", async () => {
    const { home, bare, repo } = setupReviewRepo();
    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});

    // Start branch fix/rebase off main (M1) and review with 2 findings.
    git(repo, "checkout", "-q", "-b", "fix/rebase");
    writeFileSync(join(repo, "app.js"), "export const v = 1;\nexport const w = 1;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "work on M1");
    expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(2)] })).toBe(0);

    // Advance main to M2 and push M2 to origin/main.
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "other.js"), "export const m2 = 1;\n");
    git(repo, "add", "other.js");
    git(repo, "commit", "-qm", "advance main to M2");
    const m2 = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "main");

    // Rebase fix/rebase onto M2.
    git(repo, "checkout", "-q", "fix/rebase");
    git(repo, "rebase", "-q", "main");

    // Review 2 on M2 finds 1 issue; fix in working tree; Review 3 on M2 finds 0 issues.
    expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(1)] })).toBe(0);
    writeFileSync(join(repo, "app.js"), "export const v = 2;\n");
    expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] })).toBe(0);

    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "clean after rebase");
    const head = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "fix/rebase");

    const cfg = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;
    const matched = await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "fix/rebase", commitSha: head });
    expect(matched).not.toBeNull();
    expect(matched!.hasOpenFindings).toBe(false);
    expect(matched!.firstReviewFindings).toBe(1);

    const coversWhole = await reviewCoversWholePullRequest({
      repoRoot: repo,
      remote: "origin",
      matched: matched!,
      prHeadSha: head,
      prBaseRef: "main",
      prBaseSha: m2,
    });
    expect(coversWhole).toBe(true);

    const decision = decideCommentText({
      matched: {
        commitSha: head,
        coversWholePr: coversWhole,
        hasOpenFindings: matched!.hasOpenFindings,
        firstReviewFindings: matched!.firstReviewFindings,
      },
      allowStaleUpdate: true,
      existingMarkerBodies: [],
    });
    expect(decision.action).toBe("write");
    if (decision.action === "write") {
      expect(decision.textInput.kind).toBe("found-then-clean");
      expect(decision.body).toContain("An earlier review of this branch found 1 issue.");
      expect(decision.body).not.toContain("The first review on this branch");
    }

    // Reused branch name on a newer base (M3) with an immediate clean review must NOT
    // inherit findings from M1 or M2.
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "other2.js"), "export const m3 = 1;\n");
    git(repo, "add", "other2.js");
    git(repo, "commit", "-qm", "advance main to M3");
    const m3 = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "main");

    git(repo, "branch", "-D", "fix/rebase");
    git(repo, "checkout", "-q", "-b", "fix/rebase", "main");
    writeFileSync(join(repo, "app.js"), "export const v = 3;\n");
    expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] })).toBe(0);
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "clean on new branch");
    const head2 = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "fix/rebase");

    const matched2 = await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "fix/rebase", commitSha: head2 });
    expect(matched2).not.toBeNull();
    expect(matched2!.firstReviewFindings).toBe(0);
    const covers2 = await reviewCoversWholePullRequest({
      repoRoot: repo,
      remote: "origin",
      matched: matched2!,
      prHeadSha: head2,
      prBaseRef: "main",
      prBaseSha: m3,
    });
    expect(covers2).toBe(true);
    const decision2 = decideCommentText({
      matched: {
        commitSha: head2,
        coversWholePr: covers2,
        hasOpenFindings: matched2!.hasOpenFindings,
        firstReviewFindings: matched2!.firstReviewFindings,
      },
      allowStaleUpdate: true,
      existingMarkerBodies: [],
    });
    expect(decision2.action).toBe("write");
    if (decision2.action === "write") {
      expect(decision2.textInput.kind).toBe("clean");
      expect(decision2.body).toContain(`The review of commit ${head2.slice(0, 7)} found no issues.`);
    }
  }, 60_000);

  it("13. no-reviewer runs (Q): missing, failed/timed-out, scanners-only, and zero-session staged runs never produce 'found no issues'", async () => {
    const { home, bare, repo, mainSha } = setupReviewRepo();
    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const cfg = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;
    const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});

    // 13a. Reviewer missing (unavailable) -> exits 2, never matches.
    git(repo, "checkout", "-q", "-b", "feat/missing");
    writeFileSync(join(repo, "app.js"), "export const v = 10;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "missing reviewer commit");
    const cMissing = git(repo, "rev-parse", "HEAD").trim();
    const missingDriver: ReviewerDriver = {
      name: "claude",
      traced: true,
      detect: async () => ({ ok: false, missing: "claude not installed", fix: "install claude" }),
      start(): ReviewerSession {
        throw new Error("should not start");
      },
    };
    expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [missingDriver] })).toBe(2);
    pushToBareThenSetUrl(repo, bare, "feat/missing");
    expect(await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "feat/missing", commitSha: cMissing })).toBeNull();

    // 13b. Reviewer session failed / timed out -> exits 2, recorded incomplete, never matches.
    git(repo, "checkout", "-q", "-b", "feat/timeout", "main");
    writeFileSync(join(repo, "app.js"), "export const v = 11;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "timed out reviewer commit");
    const cTimeout = git(repo, "rev-parse", "HEAD").trim();
    const timedOutDriver: ReviewerDriver = {
      name: "claude",
      traced: true,
      detect: async () => ({ ok: true, version: "9.9.9", bin: "/fake/claude" }),
      start(): ReviewerSession {
        return {
          pid: 1,
          async send(): Promise<Turn> {
            return {
              finalText: "",
              calls: [],
              usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null },
              sessionId: null,
              failure: "reviewer timed out",
            };
          },
          async close() {},
        };
      },
    };
    expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [timedOutDriver] })).toBe(2);
    pushToBareThenSetUrl(repo, bare, "feat/timeout");
    expect(await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "feat/timeout", commitSha: cTimeout })).toBeNull();

    // 13c. Scanners only (`openqodex scan`) -> never matches.
    git(repo, "checkout", "-q", "-b", "feat/scan-only", "main");
    writeFileSync(join(repo, "app.js"), "export const v = 12;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "scan only commit");
    const cScan = git(repo, "rev-parse", "HEAD").trim();
    const scanOutcome = await runScan({ flags: global, scope: {} });
    expect(scanOutcome.exitCode).toBe(0);
    pushToBareThenSetUrl(repo, bare, "feat/scan-only");
    expect(await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "feat/scan-only", commitSha: cScan })).toBeNull();

    // 13d. Staged exempt-only change (deletes only a blank line, so 0 reviewer sessions start):
    // even if complete, reviewer is null -> reviewCoversWholePullRequest returns false ->
    // decision produces neutral "was checked" line at most, NEVER "found no issues".
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "app.js"), "export const v = 0;\n\nexport const keep = 1;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "add blank line on main");
    const mainWithBlank = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "main");

    writeFileSync(
      join(repo, ".openqodex", "config.yaml"),
      "version: 1\nscanners:\n  disable: [gitleaks, semgrep, osv-scanner, trivy]\nreview:\n  stages: true\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: medium\n",
    );
    git(repo, "add", ".openqodex/config.yaml");
    git(repo, "commit", "-qm", "enable staged");
    const mainStaged = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "main");

    git(repo, "checkout", "-q", "-b", "feat/blank-delete");
    writeFileSync(join(repo, "app.js"), "export const v = 0;\nexport const keep = 1;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "delete blank line only");
    const cBlank = git(repo, "rev-parse", "HEAD").trim();
    let sessionsStarted = 0;
    const countingDriver: ReviewerDriver = {
      name: "claude",
      traced: true,
      detect: async () => ({ ok: true, version: "9.9.9", bin: "/fake/claude" }),
      start(): ReviewerSession {
        sessionsStarted++;
        return stubReviewer(0).start({ snapshotDir: repo, deadline: Date.now() + 60_000, bin: "/fake/claude", web: false });
      },
    };
    expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [countingDriver] })).toBe(0);
    expect(sessionsStarted).toBe(0);
    pushToBareThenSetUrl(repo, bare, "feat/blank-delete");

    const stagedCfg = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;
    const matchedBlank = await matchReviewedCommit({ repoRoot: repo, home, config: stagedCfg, remote: "origin", branch: "feat/blank-delete", commitSha: cBlank });
    expect(matchedBlank).not.toBeNull();
    expect(matchedBlank!.line.reviewer).toBeNull();

    const coversBlank = await reviewCoversWholePullRequest({
      repoRoot: repo,
      remote: "origin",
      matched: matchedBlank!,
      prHeadSha: cBlank,
      prBaseRef: "main",
      prBaseSha: mainStaged,
    });
    expect(coversBlank).toBe(false);

    const decisionBlank = decideCommentText({
      matched: {
        commitSha: cBlank,
        coversWholePr: coversBlank,
        hasOpenFindings: matchedBlank!.hasOpenFindings,
        firstReviewFindings: matchedBlank!.firstReviewFindings,
      },
      allowStaleUpdate: true,
      existingMarkerBodies: [],
    });
    expect(decisionBlank.action).toBe("write");
    if (decisionBlank.action === "write") {
      expect(decisionBlank.textInput.kind).toBe("checked");
      expect(decisionBlank.body).toContain(`Commit ${cBlank.slice(0, 7)} was checked with OpenQodex.`);
      expect(decisionBlank.body).not.toContain("found no issues");
    }
    void mainSha;
    void mainWithBlank;
  }, 60_000);

  it("Claim 5: makes no whole-PR claim when the live PR base commit is missing locally or absent from GitHub output", async () => {
    const { home, bare, repo, mainSha } = setupReviewRepo();
    git(repo, "checkout", "-q", "-b", "feat/missing-base");
    writeFileSync(join(repo, "app.js"), "export const v = 2;\n");

    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] }),
    ).toBe(0);

    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "clean feat");
    const headSha = git(repo, "rev-parse", "HEAD").trim();
    pushToBareThenSetUrl(repo, bare, "feat/missing-base");

    const cfg = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;
    const matched = await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "feat/missing-base", commitSha: headSha });
    expect(matched).not.toBeNull();

    // Control: when the live base SHA is local and matches the review base, it covers the whole PR.
    expect(await pullRequestMergeBase(repo, "origin", headSha, "main", mainSha)).toBe(mainSha);
    expect(
      await reviewCoversWholePullRequest({
        repoRoot: repo,
        remote: "origin",
        matched: matched!,
        prHeadSha: headSha,
        prBaseRef: "main",
        prBaseSha: mainSha,
      }),
    ).toBe(true);

    // Live base SHA missing locally (e.g. rewritten remote main not fetched):
    // local refs/remotes/origin/main still points at stale mainSha, so a fallback
    // to refs/remotes/origin/main would falsely return mainSha and claim whole-PR coverage.
    const missingLiveBaseSha = "deadbeef".repeat(5);
    expect(await pullRequestMergeBase(repo, "origin", headSha, "main", missingLiveBaseSha)).toBeNull();
    const coversMissing = await reviewCoversWholePullRequest({
      repoRoot: repo,
      remote: "origin",
      matched: matched!,
      prHeadSha: headSha,
      prBaseRef: "main",
      prBaseSha: missingLiveBaseSha,
    });
    expect(coversMissing).toBe(false);

    const decisionMissing = decideCommentText({
      matched: {
        commitSha: headSha,
        coversWholePr: coversMissing,
        hasOpenFindings: matched!.hasOpenFindings,
        firstReviewFindings: matched!.firstReviewFindings,
      },
      allowStaleUpdate: true,
      existingMarkerBodies: [],
    });
    expect(decisionMissing.action).toBe("write");
    if (decisionMissing.action === "write") {
      expect(decisionMissing.textInput.kind).toBe("checked");
      expect(decisionMissing.body).toContain(`Commit ${headSha.slice(0, 7)} was checked with OpenQodex.`);
      expect(decisionMissing.body).not.toContain("found no issues");
    }

    // Also when base.sha is absent from GitHub output: never fall back to local tracking ref.
    expect(await pullRequestMergeBase(repo, "origin", headSha, "main", null)).toBeNull();
    expect(await pullRequestMergeBase(repo, "origin", headSha, "main", undefined)).toBeNull();
    expect(
      await reviewCoversWholePullRequest({
        repoRoot: repo,
        remote: "origin",
        matched: matched!,
        prHeadSha: headSha,
        prBaseRef: "main",
        prBaseSha: null,
      }),
    ).toBe(false);
  }, 60_000);
});

describe("8. Post lock", () => {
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

describe("9. Notice gate, off switches, non-github.com hosts (probe S4), and real 3-failure catch-up cap (probe S3)", () => {
  function setupPushedFeatureRepo(remoteUrl = "https://github.com/acme/widget.git") {
    const home = realpathSync(tempDir("oq-p6-gate-home-"));
    const bare = realpathSync(tempDir("oq-p6-gate-bare-"));
    const repo = realpathSync(tempDir("oq-p6-gate-repo-"));
    git(bare, "init", "--bare", "-q", "-b", "main");
    git(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, ".openqodex"), { recursive: true });
    writeFileSync(join(repo, ".openqodex", ".gitignore"), "reviews/\nlatest.json\n");
    writeFileSync(
      join(repo, ".openqodex", "config.yaml"),
      "version: 1\nscanners:\n  disable: [gitleaks, semgrep, osv-scanner, trivy]\nreview:\n  stages: false\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: medium\n",
    );
    writeFileSync(join(repo, "app.js"), "export const v = 0;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-u", "-q", "origin", "main");
    git(repo, "checkout", "-q", "-b", "feat");
    writeFileSync(join(repo, "app.js"), "export const v = 1;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "feat");
    git(repo, "push", "-u", "-q", "origin", "feat");
    git(repo, "remote", "set-url", "--push", "origin", remoteUrl);
    return { home, bare, repo, head: git(repo, "rev-parse", "HEAD").trim() };
  }

  it("prints one unsupported-host line on manual `comment` and stays completely silent on catch-up for non-github.com hosts (probe S4)", async () => {
    const { home, repo } = setupPushedFeatureRepo("git@github-work:acme/widget.git");
    const emptyBin = tempDir("oq-p6-s4-nogh-");
    const cfg = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;

    // Catch-up: silent skip, zero warnings, does not record notice.
    const warns: string[] = [];
    expect(
      await catchUpComment({ repoRoot: repo, home, config: cfg, env: { PATH: emptyBin }, warn: (l) => warns.push(l) }),
    ).toBeNull();
    expect(warns).toEqual([]);
    expect(hasSeenCommentNotice(readPreparedStamp(home), repoNoticeKey(repo))).toBe(false);

    // Manual `openqodex comment`: prints one unsupported-host line and does not record notice.
    const printed: string[] = [];
    const line = await runPrComment({ repoRoot: repo, home, config: cfg, env: { PATH: emptyBin }, print: (l) => printed.push(l) });
    expect(line).toBe(formatUnsupportedHostLine("github-work"));
    expect(printed).toEqual([formatUnsupportedHostLine("github-work")]);
    expect(hasSeenCommentNotice(readPreparedStamp(home), repoNoticeKey(repo))).toBe(false);

    // Subdomain spoofing host is also refused with zero gh calls.
    const spoof = setupPushedFeatureRepo("git@github.com.evil.example:acme/widget.git");
    const spoofCfg = loadConfig(spoof.repo, undefined, { runtimeVersion: "0.29.3" }).config;
    const spoofPrinted: string[] = [];
    const spoofLine = await runPrComment({
      repoRoot: spoof.repo,
      home: spoof.home,
      config: spoofCfg,
      env: { PATH: emptyBin },
      print: (l) => spoofPrinted.push(l),
    });
    expect(spoofLine).toBe(formatUnsupportedHostLine("github.com.evil.example"));
    expect(spoofPrinted).toEqual([formatUnsupportedHostLine("github.com.evil.example")]);
    expect(hasSeenCommentNotice(readPreparedStamp(spoof.home), repoNoticeKey(spoof.repo))).toBe(false);
  });

  it("accepts mixed-case SCP SSH github.com remotes and produces the same notice key in prepare and comment", async () => {
    const { home, repo } = setupPushedFeatureRepo("git@GitHub.com:Acme/Widget.git");
    const emptyBin = tempDir("oq-p6-mixed-case-");
    const cfg = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;

    const parsed = parseGitHubRemoteUrl("git@GitHub.com:Acme/Widget.git");
    expect(parsed).not.toBeNull();
    const prepareKey = repoNoticeKey(repo);
    const commentKey = repoNoticeKey(repo, formatRemoteNoticeId(parsed!));
    expect(prepareKey).toBe(commentKey);

    const printed: string[] = [];
    const line = await runPrComment({ repoRoot: repo, home, config: cfg, env: { PATH: emptyBin }, print: (l) => printed.push(l) });
    expect(line).toBe(commentNoticeLine());
    expect(printed).toEqual([commentNoticeLine()]);
    expect(hasSeenCommentNotice(readPreparedStamp(home), prepareKey)).toBe(true);
  });

  it("prints and records the first-time notice on first run without posting, and skips silently when off, in CI, offline, or on default branch", async () => {
    const { home, repo } = setupPushedFeatureRepo("https://github.com/acme/widget.git");
    const emptyBin = tempDir("oq-p6-no-gh-");

    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv("PATH", `${emptyBin}:/usr/bin:/bin`);
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");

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

  it("real 3-failure catch-up cap: fails if the cap is deleted (real reviewed and pushed commit, probe S3)", async () => {
    const { home, bare, repo } = setupPushedFeatureRepo("https://github.com/acme/widget.git");
    const emptyBin = tempDir("oq-p6-cap-nogh-");

    // Start a fresh branch off main with origin/HEAD set and produce a REAL
    // complete review + receipt for commit H.
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(repo, "remote", "set-url", "--push", "origin", bare);
    git(repo, "checkout", "-q", "-b", "feat-cap", "main");
    writeFileSync(join(repo, "app.js"), "export const v = 42;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "feat cap");
    const head = git(repo, "rev-parse", "HEAD").trim();

    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] }),
    ).toBe(0);

    // Push the reviewed commit to bare, then set github.com push URL.
    git(repo, "push", "-u", "-q", "origin", "feat-cap");
    git(repo, "remote", "set-url", "--push", "origin", "https://github.com/acme/widget.git");
    const cfg = loadConfig(repo, undefined, { runtimeVersion: "0.29.3" }).config;

    // Confirm the commit actually matches the real review in history + home receipt.
    expect(
      await matchReviewedCommit({ repoRoot: repo, home, config: cfg, remote: "origin", branch: "feat-cap", commitSha: head }),
    ).not.toBeNull();

    // Clear prepared.json so notice is not yet recorded: any catch-up that
    // passes the cap will match the real review and print the notice to warn.
    const clearNotice = () => rmSync(join(home, "prepared.json"), { force: true });

    // Record 2 failed lines -> STILL below cap of 3 -> catch-up proceeds past
    // the cap, matches the real review, and prints the first-time notice.
    for (let i = 0; i < 2; i++) {
      await appendCommentHistory(
        repo,
        { v: 1, type: "comment", at: new Date().toISOString(), head, repo: "acme/widget", pr: 42, result: "failed" },
        { env: {} },
      );
    }
    clearNotice();
    const warnsAt2: string[] = [];
    await catchUpComment({ repoRoot: repo, home, config: cfg, env: { PATH: emptyBin }, warn: (l) => warnsAt2.push(l) });
    expect(warnsAt2).toEqual([commentNoticeLine()]);

    // Record a 3rd failed line -> cap of 3 reached -> catch-up stops BEFORE
    // matching or printing the notice. Deleting the cap fails this assertion.
    await appendCommentHistory(
      repo,
      { v: 1, type: "comment", at: new Date().toISOString(), head, repo: "acme/widget", pr: 42, result: "failed" },
      { env: {} },
    );
    clearNotice();
    const warnsAt3: string[] = [];
    await catchUpComment({ repoRoot: repo, home, config: cfg, env: { PATH: emptyBin }, warn: (l) => warnsAt3.push(l) });
    expect(warnsAt3).toEqual([]);
    expect(hasSeenCommentNotice(readPreparedStamp(home), repoNoticeKey(repo))).toBe(false);

    // Also verify a final result ("posted") stops catch-up on a fresh commit.
    git(repo, "remote", "set-url", "--push", "origin", bare);
    writeFileSync(join(repo, "app.js"), "export const v = 43;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "feat posted");
    const head2 = git(repo, "rev-parse", "HEAD").trim();
    recordCommentNotice(home, repoNoticeKey(repo), Date.now() - 10_000);
    expect(
      await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] }),
    ).toBe(0);
    git(repo, "push", "-q", "origin", "feat-cap");
    git(repo, "remote", "set-url", "--push", "origin", "https://github.com/acme/widget.git");
    await appendCommentHistory(
      repo,
      { v: 1, type: "comment", at: new Date().toISOString(), head: head2, repo: "acme/widget", pr: 42, result: "posted" },
      { env: {} },
    );
    clearNotice();
    const warnsPosted: string[] = [];
    await catchUpComment({ repoRoot: repo, home, config: cfg, env: { PATH: emptyBin }, warn: (l) => warnsPosted.push(l) });
    expect(warnsPosted).toEqual([]);
  }, 60_000);

  it("Claim 2: off wins across repo config, --config alt.yaml and machine config for both comment and review catch-up", async () => {
    const { home, bare, repo } = setupPushedFeatureRepo("https://github.com/acme/widget.git");
    const emptyBin = tempDir("oq-claim2-nogh-");
    const altDir = tempDir("oq-claim2-alt-");
    const altOn = join(altDir, "alt-on.yaml");
    const altOff = join(altDir, "alt-off.yaml");
    const baseYaml = (prComment: "on" | "off") =>
      [
        "version: 1",
        "scanners:",
        "  disable: [gitleaks, semgrep, osv-scanner, trivy]",
        "review:",
        "  stages: false",
        `  pr_comment: ${prComment}`,
        "  reviewers:",
        "    - tool: claude",
        "      model: opus",
        "      effort: medium",
        "",
      ].join("\n");
    writeFileSync(altOn, baseYaml("on"));
    writeFileSync(altOff, baseYaml("off"));

    // Produce a real reviewed and pushed commit so catchUpComment would reach
    // the notice/gh path if the repo opt-out were ignored.
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(repo, "remote", "set-url", "--push", "origin", bare);
    git(repo, "checkout", "-q", "-b", "feat-optout", "main");
    writeFileSync(join(repo, "app.js"), "export const v = 99;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "feat optout");

    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { global } = parseFlags(["--cwd", repo, "--config", altOn, "--no-color", "--no-install", "--format", "json"], {});
    // First run a review with repo pr_comment: off and --config alt-on.yaml.
    writeFileSync(join(repo, ".openqodex", "config.yaml"), baseYaml("off"));
    expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] })).toBe(0);
    // Review with --config alt-on.yaml must not record the notice when repo config says off.
    expect(hasSeenCommentNotice(readPreparedStamp(home), repoNoticeKey(repo))).toBe(false);

    git(repo, "push", "-u", "-q", "origin", "feat-optout");
    git(repo, "remote", "set-url", "--push", "origin", "https://github.com/acme/widget.git");

    const altOnCfg = loadConfig(repo, altOn, { runtimeVersion: "0.29.3" }).config;
    const altOffCfg = loadConfig(repo, altOff, { runtimeVersion: "0.29.3" }).config;

    // 1. Repo .openqodex/config.yaml sets off, --config alt-on.yaml sets on: off wins everywhere.
    vi.stubEnv("PATH", `${emptyBin}:/usr/bin:/bin`);
    const out1: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out1.push(String(chunk));
      return true;
    });
    expect(await runComment(["--cwd", repo, "--config", altOn])).toBe(0);
    expect(out1.join("")).toBe("");
    expect(hasSeenCommentNotice(readPreparedStamp(home), repoNoticeKey(repo))).toBe(false);

    const warns1: string[] = [];
    expect(
      await catchUpComment({ repoRoot: repo, home, config: altOnCfg, env: { PATH: emptyBin }, warn: (l) => warns1.push(l) }),
    ).toBeNull();
    expect(warns1).toEqual([]);
    expect(hasSeenCommentNotice(readPreparedStamp(home), repoNoticeKey(repo))).toBe(false);

    // Even if the notice were already seen before, runPrComment stops before the
    // waits-for-next-review check and before any gh call.
    recordCommentNotice(home, repoNoticeKey(repo), Date.now() + 60_000);
    const printedAfterNotice: string[] = [];
    expect(
      await runPrComment({ repoRoot: repo, home, config: altOnCfg, env: { PATH: emptyBin }, print: (l) => printedAfterNotice.push(l) }),
    ).toBeNull();
    expect(printedAfterNotice).toEqual([]);
    rmSync(join(home, "prepared.json"), { force: true });

    // 2. Legacy .openqodex.yaml sets off (no .openqodex/config.yaml), --config alt-on.yaml sets on: off wins.
    rmSync(join(repo, ".openqodex", "config.yaml"));
    writeFileSync(join(repo, ".openqodex.yaml"), baseYaml("off"));
    const warns2: string[] = [];
    expect(
      await catchUpComment({ repoRoot: repo, home, config: altOnCfg, env: { PATH: emptyBin }, warn: (l) => warns2.push(l) }),
    ).toBeNull();
    expect(warns2).toEqual([]);
    expect(await runPrComment({ repoRoot: repo, home, config: altOnCfg, env: { PATH: emptyBin }, print: (l) => warns2.push(l) })).toBeNull();
    expect(warns2).toEqual([]);
    rmSync(join(repo, ".openqodex.yaml"));

    // 3. Unparseable repo .openqodex/config.yaml with --config alt-on.yaml: off wins.
    writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: [broken\n");
    const warns3: string[] = [];
    expect(
      await catchUpComment({ repoRoot: repo, home, config: altOnCfg, env: { PATH: emptyBin }, warn: (l) => warns3.push(l) }),
    ).toBeNull();
    expect(await runPrComment({ repoRoot: repo, home, config: altOnCfg, env: { PATH: emptyBin }, print: (l) => warns3.push(l) })).toBeNull();
    expect(warns3).toEqual([]);

    // 4. Repo .openqodex/config.yaml sets on, --config alt-off.yaml sets off: off still wins.
    writeFileSync(join(repo, ".openqodex", "config.yaml"), baseYaml("on"));
    const warns4: string[] = [];
    expect(
      await catchUpComment({ repoRoot: repo, home, config: altOffCfg, env: { PATH: emptyBin }, warn: (l) => warns4.push(l) }),
    ).toBeNull();
    expect(await runPrComment({ repoRoot: repo, home, config: altOffCfg, env: { PATH: emptyBin }, print: (l) => warns4.push(l) })).toBeNull();
    expect(warns4).toEqual([]);
  }, 60_000);
});
