// GitLab and self-hosted GitLab support: target resolution (!<iid> and MR URLs),
// local check comments through glab with machine gitlab_hosts allowlist, and
// the hardened GitLab CI runner script (scripts/gitlab-ci-review.sh).
//
// Ways it could fail, written before the code:
//  1. A GitLab merge request shorthand (!42) or self-hosted MR link (with nested
//     subgroups or a custom port) fails to parse, or an invalid/non-https MR URL
//     or a github.com URL is accepted as a GitLab merge request.
//  2. gitlabRepoOf fails on https, ssh:// with port, or SCP SSH remotes with
//     nested subgroups, or accepts github.com, local paths, or path traversal.
//  3. glab names a merge request on another host or project than the fetched
//     remote, and OpenQodex uses that MR's target branch or title/description
//     anyway instead of dropping both and noting why.
//  4. Machine gitlab_hosts accepts invalid entries or github.com, fails to warn
//     on invalid values, or allows commenting on an unconfigured self-hosted
//     host (probe S4).
//  5. GitLab API v4 parsers fail on real project, user, MR or paginated note
//     shapes, accept a fork MR, accept a system note or teammate marker note,
//     fail to URL-encode nested subgroup paths, or POST instead of PUT when
//     the signed-in account already has a marker note.
//  6. buildGlabEnv leaks GITLAB_HOST, GITLAB_URI, GITLAB_REPO, GH_*, GIT_* or
//     unrelated secrets, or resolveGlabBinary runs a glab inside the repository.
//  7. End-to-end runPrComment / catchUpComment on a self-hosted GitLab remote
//     fails to post on first run, fails to edit in place on second run, posts
//     on a renamed project, or posts to an unconfigured host.
//  8. scripts/gitlab-ci-review.sh lets an MR head config weaken base config
//     under OPENQODEX_CONFIG_FROM=base, fails to emit valid GitLab Code Quality
//     JSON, fails to upsert a single MR comment via CI_API_V4_URL (POST then
//     PUT), or accepts invalid input values.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@openqodex/core";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { parseFlags } from "../src/flags.js";
import {
  COMMENT_MARKER,
  buildGlabEnv,
  catchUpComment,
  formatCommentBody,
  formatGitLabPostedLine,
  formatUnsupportedHostLine,
  parseGitLabRemoteUrl,
  parseGlabMergeRequests,
  parseGlabNotes,
  parseGlabProject,
  parseGlabUser,
  planGitLabCommentWrites,
  resolveGitLabHostname,
  resolveGlabBinary,
  runPrComment,
  selectMatchingMergeRequest,
} from "../src/pr-comment.js";
import { recordCommentNotice, repoNoticeKey } from "../src/prepare.js";
import { runReview } from "../src/review-run.js";
import { gitlabRepoOf, parseMergeRequestView, parseTarget, resolveTarget } from "../src/target.js";
import { CI_MARKERS } from "../src/telemetry/config.js";
import { allowedGitLabHosts, invalidGitLabHostsWarning, parseGitLabHosts, readUserConfig, USER_KEYS } from "../src/user-config.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
const savedPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = savedPath;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.32.0";

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(here, "..", "..", "..");
const GITLAB_CI_SCRIPT = join(REPO_ROOT, "scripts", "gitlab-ci-review.sh");
const CLI_BIN = join(REPO_ROOT, "packages", "cli", "dist", "bin.js");

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" } },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function runBashAsync(script: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn("bash", [script], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", fail);
    child.once("close", (status) => done({ status, stdout, stderr }));
  });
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

describe("1 and 2. GitLab MR target parsing and remote URL matching", () => {
  it("parses !number, gitlab.com MR URLs, and self-hosted GitLab MR URLs with nested subgroups and ports", () => {
    expect(parseTarget("!42")).toEqual({ kind: "mr", number: 42, host: null, projectPath: null });
    expect(parseTarget("https://gitlab.com/acme/widget/-/merge_requests/19")).toEqual({
      kind: "mr",
      number: 19,
      host: "gitlab.com",
      projectPath: "acme/widget",
    });
    expect(parseTarget("https://gitlab.internal.example/platform/core/api/-/merge_requests/7/diffs")).toEqual({
      kind: "mr",
      number: 7,
      host: "gitlab.internal.example",
      projectPath: "platform/core/api",
    });
    expect(parseTarget("https://gitlab.internal.example:8443/team/sub/repo/-/merge_requests/3?tab=notes")).toEqual({
      kind: "mr",
      number: 3,
      host: "gitlab.internal.example",
      projectPath: "team/sub/repo",
    });
  });

  it("refuses malformed, http, traversal, and github.com merge request links", () => {
    for (const bad of [
      "http://gitlab.internal.example/acme/widget/-/merge_requests/7",
      "https://github.com/acme/widget/-/merge_requests/7",
      "https://gitlab.internal.example/onlyone/-/merge_requests/7",
      "https://gitlab.internal.example/acme/../widget/-/merge_requests/7",
      "https://user@gitlab.internal.example/acme/widget/-/merge_requests/7",
      "https://gitlab.internal.example:99999/acme/widget/-/merge_requests/7",
    ]) {
      expect(() => parseTarget(bad), bad).toThrow(/not a branch, GitHub pull request link, or GitLab merge request link/);
    }
  });

  it("gitlabRepoOf accepts every git remote form including nested subgroups and refuses github.com or traversal", () => {
    for (const [url, expected] of [
      ["https://gitlab.internal.example/Platform/Core/API.git", { host: "gitlab.internal.example", path: "platform/core/api" }],
      ["https://gitlab.internal.example:8443/acme/widget/", { host: "gitlab.internal.example", path: "acme/widget" }],
      ["https://oauth2@gitlab.internal.example/acme/widget.git", { host: "gitlab.internal.example", path: "acme/widget" }],
      ["ssh://git@gitlab.internal.example:2222/group/sub/repo.git", { host: "gitlab.internal.example", path: "group/sub/repo" }],
      ["git@gitlab.internal.example:group/sub/repo.git", { host: "gitlab.internal.example", path: "group/sub/repo" }],
      ["https://gitlab.com/acme/widget", { host: "gitlab.com", path: "acme/widget" }],
    ] as const) {
      expect(gitlabRepoOf(url), url).toEqual(expected);
    }

    for (const bad of [
      "https://github.com/acme/widget.git",
      "git@github.com:acme/widget.git",
      "/srv/git/acme/widget.git",
      "file:///srv/git/acme/widget.git",
      "https://gitlab.internal.example/single.git",
      "https://gitlab.internal.example/acme/../widget.git",
    ]) {
      expect(gitlabRepoOf(bad), bad).toBeNull();
    }
  });
});

describe("3. GitLab merge request target resolution and glab trust boundary", () => {
  function mrRepos(originUrl: string | null): { top: string; dev: string; bare: string } {
    const top = tempDir("oq-gl-target-");
    const work = join(top, "work");
    mkdirSync(work);
    git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, "a.txt"), "one\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "Base");
    git(work, "checkout", "-qb", "feature");
    writeFileSync(join(work, "a.txt"), "two\n");
    git(work, "commit", "-qam", "Feature");
    const bare = join(top, "upstream.git");
    git(top, "init", "-q", "--bare", "-b", "main", bare);
    git(work, "push", "-q", bare, "main:refs/heads/main", "main:refs/heads/release", "feature:refs/merge-requests/7/head", "feature:refs/heads/feature");
    const dev = join(top, "dev");
    git(top, "clone", "-q", bare, dev);
    if (originUrl !== null) {
      const ssh = join(top, "ssh");
      writeFileSync(ssh, `#!/bin/sh\nexec git upload-pack '${bare}'\n`);
      chmodSync(ssh, 0o755);
      git(dev, "config", "core.sshCommand", ssh);
      git(dev, "remote", "set-url", "origin", originUrl);
    }
    return { top, dev, bare };
  }

  function glabAnswers(mrViewPayload: unknown, mrListPayload: unknown = []): void {
    const bin = tempDir("oq-gl-target-glab-");
    const viewFile = join(bin, "view.json");
    const listFile = join(bin, "list.json");
    writeFileSync(viewFile, JSON.stringify(mrViewPayload));
    writeFileSync(listFile, JSON.stringify(mrListPayload));
    writeFileSync(
      join(bin, "glab"),
      `#!/bin/sh\nif [ "$1" = "mr" ] && [ "$2" = "list" ]; then cat '${listFile}'; else cat '${viewFile}'; fi\n`,
    );
    chmodSync(join(bin, "glab"), 0o755);
    process.env.PATH = `${bin}:${savedPath}`;
  }

  it("parses glab mr view JSON and validates web_url cleanly", () => {
    const parsed = parseMergeRequestView(
      JSON.stringify({
        target_branch: "release",
        web_url: "https://gitlab.internal.example/platform/core/api/-/merge_requests/7",
        title: "Fix auth",
        description: "Line 1\r\nLine 2",
      }),
    );
    expect(parsed).toEqual({
      base: "release",
      host: "gitlab.internal.example",
      projectPath: "platform/core/api",
      pullRequest: {
        title: "Fix auth",
        body: "Line 1\nLine 2",
        url: "https://gitlab.internal.example/platform/core/api/-/merge_requests/7",
      },
    });
    expect(parseMergeRequestView("not json")).toBeNull();
    expect(parseMergeRequestView(JSON.stringify({ title: "No target" }))).toBeNull();
  });

  it("fetches refs/merge-requests/<iid>/head and takes base and stated intent when glab matches the remote", async () => {
    const { dev } = mrRepos("ssh://git@gitlab.internal.example:2222/platform/core/api.git");
    glabAnswers({
      target_branch: "release",
      web_url: "https://gitlab.internal.example/platform/core/api/-/merge_requests/7",
      title: "Harden auth",
      description: "Checks session tokens.",
    });

    const byBang = await resolveTarget({ repoRoot: dev, spec: "!7", offline: false, base: undefined, defaultBase: null });
    expect(byBang.baseRef).toBe("origin/release");
    expect(byBang.baseSource).toBe("the merge request");
    expect(byBang.pullRequest).toEqual({
      title: "Harden auth",
      body: "Checks session tokens.",
      url: "https://gitlab.internal.example/platform/core/api/-/merge_requests/7",
    });

    const byUrl = await resolveTarget({
      repoRoot: dev,
      spec: "https://gitlab.internal.example/platform/core/api/-/merge_requests/7",
      offline: false,
      base: undefined,
      defaultBase: null,
    });
    expect(byUrl.baseRef).toBe("origin/release");
    expect(byUrl.baseSource).toBe("the merge request");
    expect(byUrl.pullRequest?.title).toBe("Harden auth");
  });

  it("drops both base and text when glab answers for another host or project", async () => {
    const { dev } = mrRepos("ssh://git@gitlab.internal.example/platform/core/api.git");
    glabAnswers({
      target_branch: "release",
      web_url: "https://gitlab.other.example/platform/core/api/-/merge_requests/7",
      title: "Wrong host",
      description: "Should never pass.",
    });

    const resolved = await resolveTarget({ repoRoot: dev, spec: "!7", offline: false, base: undefined, defaultBase: null });
    expect(resolved.baseRef).toBe("origin/main");
    expect(resolved.baseSource).toBe("the remote's default branch");
    expect(resolved.pullRequest).toBeNull();
    expect(resolved.notes.join("\n")).toMatch(/glab named a merge request OpenQodex cannot match to the remote origin/);
  });

  it("resolves a branch target's base through glab mr list on a self-hosted GitLab remote", async () => {
    const { dev } = mrRepos("ssh://git@gitlab.internal.example/platform/core/api.git");
    glabAnswers({}, [{ iid: 7, target_branch: "release" }]);

    const resolved = await resolveTarget({ repoRoot: dev, spec: "origin/feature", offline: false, base: undefined, defaultBase: null });
    expect(resolved.baseRef).toBe("origin/release");
    expect(resolved.baseSource).toBe("the merge request");
  });

  it("refuses to fetch under --offline unless refs/merge-requests/<iid>/head is already local", async () => {
    const { dev, bare } = mrRepos("ssh://git@gitlab.internal.example/platform/core/api.git");
    await expect(
      resolveTarget({ repoRoot: dev, spec: "!7", offline: true, base: "origin/main", defaultBase: null }),
    ).rejects.toThrow(/--offline/);

    const headSha = git(bare, "rev-parse", "refs/merge-requests/7/head");
    git(dev, "fetch", "-q", bare, "refs/merge-requests/7/head:refs/merge-requests/7/head");
    const offlineResolved = await resolveTarget({ repoRoot: dev, spec: "!7", offline: true, base: "origin/main", defaultBase: null });
    expect(offlineResolved.headSha).toBe(headSha);
    expect(offlineResolved.pullRequest).toBeNull();
  });
});

describe("4, 5 and 6. Machine gitlab_hosts config, GitLab API v4 parsers, planner, and glab env isolation", () => {
  it("validates gitlab_hosts in machine config and warns on invalid entries", () => {
    expect(USER_KEYS).toContain("gitlab_hosts");
    expect(parseGitLabHosts(["GitLab.Example.com", "gitlab.internal.corp:8443", "gitlab.example.com"])).toEqual({
      hosts: ["gitlab.example.com", "gitlab.internal.corp:8443"],
      invalid: [],
    });
    expect(parseGitLabHosts(["github.com", "https://gitlab.example.com", "bad..host", "host:99999"])).toEqual({
      hosts: [],
      invalid: ["github.com", "https://gitlab.example.com", "bad..host", "host:99999"],
    });

    const home = realpathSync(tempDir("oq-gl-usercfg-"));
    writeFileSync(join(home, "config.yaml"), "gitlab_hosts:\n  - gitlab.example.com\n  - github.com\n");
    const cfg = readUserConfig(home);
    expect([...allowedGitLabHosts(cfg)]).toEqual(["gitlab.example.com"]);
    expect(invalidGitLabHostsWarning(cfg)).toContain("gitlab_hosts");
  });

  it("parses GitLab remotes with nested subgroups and resolves allowed self-hosted hostnames", () => {
    const parsed = parseGitLabRemoteUrl("ssh://git@gitlab.internal.example:2222/platform/core/api.git");
    expect(parsed).toEqual({
      host: "gitlab.internal.example",
      owner: "platform/core",
      name: "api",
      fullName: "platform/core/api",
    });

    const allowed = new Set(["gitlab.internal.example:8443"]);
    expect(resolveGitLabHostname(parsed!, allowed)).toBe("gitlab.internal.example:8443");
    expect(resolveGitLabHostname({ host: "gitlab.com" }, new Set())).toBe("gitlab.com");
    expect(resolveGitLabHostname({ host: "gitlab.unlisted.example" }, allowed)).toBeNull();
    expect(resolveGitLabHostname({ host: "github.com" }, new Set(["github.com"]))).toBeNull();
  });

  it("parses GitLab user, project, merge requests, paginated notes, and plans POST vs PUT writes", () => {
    expect(parseGlabUser(JSON.stringify({ username: "dev-author", id: 9 }))).toBe("dev-author");
    expect(parseGlabUser("{}")).toBeNull();

    expect(
      parseGlabProject(JSON.stringify({ id: 55, path_with_namespace: "platform/core/api", default_branch: "main" })),
    ).toEqual({ id: 55, pathWithNamespace: "platform/core/api", defaultBranch: "main" });

    const sha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const mrObj = {
      iid: 12,
      author: { username: "dev-author" },
      source_branch: "fix/auth",
      target_branch: "main",
      sha,
      diff_refs: { base_sha: baseSha, head_sha: sha },
      source_project_id: 55,
      target_project_id: 55,
    };
    const mrs = parseGlabMergeRequests(JSON.stringify([mrObj]));
    expect(mrs).toHaveLength(1);
    expect(selectMatchingMergeRequest(mrs, 55, "dev-author").reason).toBe("ok");

    // Fork MR (source_project_id === 55, target_project_id === 999) -> fork.
    const forkMrs = parseGlabMergeRequests(JSON.stringify([{ ...mrObj, target_project_id: 999 }]));
    expect(selectMatchingMergeRequest(forkMrs, 55, "dev-author")).toEqual({ match: null, reason: "fork" });

    // Different author -> no-pr.
    expect(selectMatchingMergeRequest(mrs, 55, "other")).toEqual({ match: null, reason: "no-pr" });

    // Notes: system notes ignored; paginated arrays merged; teammate marker ignored.
    const systemNote = { id: 1, system: true, author: { username: "dev-author" }, body: `${COMMENT_MARKER}\nsystem` };
    const teammateMarker = {
      id: 2,
      system: false,
      author: { username: "teammate" },
      body: formatCommentBody({ kind: "clean", commitSha: sha }),
    };
    const myMarker = {
      id: 3,
      system: false,
      author: { username: "dev-author" },
      body: formatCommentBody({ kind: "checked", commitSha: "1".repeat(40) }),
    };
    const notesPage1 = JSON.stringify([systemNote, teammateMarker]);
    const notesPage2 = JSON.stringify([myMarker]);
    const parsedNotes = parseGlabNotes(`${notesPage1}\n${notesPage2}`);
    expect(parsedNotes.map((n) => n.id)).toEqual([2, 3]);

    // First run (no marker note by dev-author) -> POST with URL-encoded subgroup path.
    const postPlan = planGitLabCommentWrites({
      hostname: "gitlab.internal.example",
      projectPath: "platform/core/api",
      mrIid: 12,
      username: "dev-author",
      notes: [parsedNotes[0]!],
      matched: { commitSha: sha, coversWholePr: true, hasOpenFindings: false, firstReviewFindings: 0 },
      allowStaleUpdate: true,
    });
    expect(postPlan.action).toBe("post");
    if (postPlan.action !== "post") throw new Error("expected post");
    expect(postPlan.printedLine).toBe(formatGitLabPostedLine(12, "platform/core/api"));
    expect(postPlan.requests[0]!.method).toBe("POST");
    expect(postPlan.requests[0]!.path).toBe("projects/platform%2Fcore%2Fapi/merge_requests/12/notes");
    expect(postPlan.requests[0]!.args.slice(0, 6)).toEqual([
      "api",
      "--hostname",
      "gitlab.internal.example",
      "--method",
      "POST",
      "projects/platform%2Fcore%2Fapi/merge_requests/12/notes",
    ]);

    // Second run (marker note 3 exists) -> PUT note 3 only, never teammate note 2.
    const editPlan = planGitLabCommentWrites({
      hostname: "gitlab.internal.example",
      projectPath: "platform/core/api",
      mrIid: 12,
      username: "dev-author",
      notes: parsedNotes,
      matched: { commitSha: sha, coversWholePr: true, hasOpenFindings: false, firstReviewFindings: 2 },
      allowStaleUpdate: true,
    });
    expect(editPlan.action).toBe("edit");
    if (editPlan.action !== "edit") throw new Error("expected edit");
    expect(editPlan.requests).toHaveLength(1);
    expect(editPlan.requests[0]!.method).toBe("PUT");
    expect(editPlan.requests[0]!.path).toBe("projects/platform%2Fcore%2Fapi/merge_requests/12/notes/3");
  });

  it("buildGlabEnv drops host overrides, GitHub tokens, GIT_* and secrets; resolveGlabBinary refuses repo-local glab", () => {
    const built = buildGlabEnv({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      SSL_CERT_FILE: "/etc/ssl/custom-ca.pem",
      GITLAB_TOKEN: "glpat-passed-by-name",
      GITLAB_HOST: "evil.example",
      GITLAB_URI: "https://evil.example",
      GITLAB_REPO: "evil/repo",
      GLAB_DEBUG: "1",
      GH_TOKEN: "must-not-pass",
      GIT_DIR: "/repo/.git",
      UNRELATED_SECRET: "must-not-pass",
    });
    expect(built.PATH).toBe("/usr/bin");
    expect(built.SSL_CERT_FILE).toBe("/etc/ssl/custom-ca.pem");
    expect(built.GITLAB_TOKEN).toBe("glpat-passed-by-name");
    expect(built.NO_PROMPT).toBe("1");
    expect(built.GLAB_CHECK_UPDATE).toBe("false");
    expect(built.GITLAB_HOST).toBeUndefined();
    expect(built.GITLAB_URI).toBeUndefined();
    expect(built.GITLAB_REPO).toBeUndefined();
    expect(built.GLAB_DEBUG).toBeUndefined();
    expect(built.GH_TOKEN).toBeUndefined();
    expect(built.GIT_DIR).toBeUndefined();
    expect(built.UNRELATED_SECRET).toBeUndefined();

    const repo = realpathSync(tempDir("oq-gl-repoglab-"));
    const binDir = join(repo, "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "glab"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(binDir, "glab"), 0o755);
    expect(resolveGlabBinary(repo, { PATH: binDir })).toBeNull();
  });
});

describe("7. End-to-end openqodex comment and catch-up on self-hosted GitLab", () => {
  it("posts on first run, edits in place on second run, and refuses unconfigured self-hosted hosts", async () => {
    const home = realpathSync(tempDir("oq-gl-comment-home-"));
    const bare = realpathSync(tempDir("oq-gl-comment-bare-"));
    const repo = realpathSync(tempDir("oq-gl-comment-repo-"));
    const host = "gitlab.internal.example";
    const remoteUrl = `https://${host}/platform/core/api.git`;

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
    git(repo, "commit", "-qm", "initial");
    const mainSha = git(repo, "rev-parse", "HEAD");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-u", "-q", "origin", "main");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    // Pre-record first-time notice before the review starts.
    git(repo, "remote", "set-url", "--push", "origin", remoteUrl);
    recordCommentNotice(home, repoNoticeKey(repo), Date.now() - 10_000);
    git(repo, "remote", "set-url", "--push", "origin", bare);

    git(repo, "checkout", "-q", "-b", "fix/gl");
    writeFileSync(join(repo, "app.js"), "export const v = 1;\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-qm", "fix gl");
    const headSha = git(repo, "rev-parse", "HEAD");

    vi.stubEnv("OPENQODEX_HOME", home);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of CI_MARKERS) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { global } = parseFlags(["--cwd", repo, "--no-color", "--no-install", "--format", "json"], {});
    expect(await runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [stubReviewer(0)] })).toBe(0);

    git(repo, "push", "-u", "-q", "origin", "fix/gl");
    git(repo, "remote", "set-url", "--push", "origin", remoteUrl);
    const cfg = loadConfig(repo, undefined, { runtimeVersion: "0.32.0" }).config;

    // Without gitlab_hosts in machine config, self-hosted host is refused.
    const emptyBin = tempDir("oq-gl-empty-");
    const unconfiguredOut: string[] = [];
    const resUnconfigured = await runPrComment({
      repoRoot: repo,
      home,
      config: cfg,
      env: { PATH: emptyBin },
      print: (l) => unconfiguredOut.push(l),
    });
    expect(resUnconfigured).toBe(formatUnsupportedHostLine(host));
    expect(unconfiguredOut).toEqual([formatUnsupportedHostLine(host)]);

    // Configure gitlab_hosts in machine config and provide a stateful stand-in glab.
    writeFileSync(join(home, "config.yaml"), `gitlab_hosts:\n  - ${host}\n`);
    const glabBinDir = tempDir("oq-gl-bin-");
    const stateFile = join(glabBinDir, "state.json");
    writeFileSync(stateFile, JSON.stringify({ calls: [], notes: [] }));
    const glabScript = join(glabBinDir, "glab");
    writeFileSync(
      glabScript,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
state.calls.push(args);
const hostIdx = args.indexOf("--hostname");
const hostname = hostIdx >= 0 ? args[hostIdx + 1] : null;
if (hostname !== ${JSON.stringify(host)}) { process.exit(1); }
const methodIdx = args.indexOf("--method");
const method = methodIdx >= 0 ? args[methodIdx + 1] : "GET";
const bodyArg = args.find((a) => a.startsWith("body="));
const pathArg = args.find((a) => !a.startsWith("-") && a !== "api" && a !== hostname && a !== method && a !== bodyArg);
if (method === "GET" && pathArg === "projects/platform%2Fcore%2Fapi") {
  process.stdout.write(JSON.stringify({ id: 55, path_with_namespace: "platform/core/api", default_branch: "main" }));
} else if (method === "GET" && pathArg === "user") {
  process.stdout.write(JSON.stringify({ username: "dev-author" }));
} else if (method === "GET" && pathArg && pathArg.startsWith("projects/platform%2Fcore%2Fapi/merge_requests?")) {
  process.stdout.write(JSON.stringify([{ iid: 12, author: { username: "dev-author" }, source_branch: "fix/gl", target_branch: "main", sha: ${JSON.stringify(headSha)}, diff_refs: { base_sha: ${JSON.stringify(mainSha)}, head_sha: ${JSON.stringify(headSha)} }, source_project_id: 55, target_project_id: 55 }]));
} else if (method === "GET" && pathArg && pathArg.startsWith("projects/platform%2Fcore%2Fapi/merge_requests/12/notes")) {
  process.stdout.write(JSON.stringify(state.notes));
} else if (method === "POST" && pathArg === "projects/platform%2Fcore%2Fapi/merge_requests/12/notes") {
  const note = { id: 501, system: false, author: { username: "dev-author" }, body: bodyArg.slice(5) };
  state.notes.push(note);
  process.stdout.write(JSON.stringify(note));
} else if (method === "PUT" && pathArg === "projects/platform%2Fcore%2Fapi/merge_requests/12/notes/501") {
  state.notes[0].body = bodyArg.slice(5);
  process.stdout.write(JSON.stringify(state.notes[0]));
} else {
  process.stderr.write("unexpected: " + JSON.stringify(args));
  process.exit(1);
}
fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
`,
    );
    chmodSync(glabScript, 0o755);

    // First comment run: POSTs note 501.
    const printed1: string[] = [];
    const out1 = await runPrComment({
      repoRoot: repo,
      home,
      config: cfg,
      env: { PATH: `${glabBinDir}:${savedPath}` },
      print: (l) => printed1.push(l),
    });
    expect(out1).toBe(formatGitLabPostedLine(12, "platform/core/api"));
    expect(printed1).toEqual([formatGitLabPostedLine(12, "platform/core/api")]);
    const state1 = JSON.parse(readFileSync(stateFile, "utf8")) as { notes: { id: number; body: string }[] };
    expect(state1.notes).toHaveLength(1);
    expect(state1.notes[0]!.body).toContain("found no issues");

    // Second comment run: edits note 501 in place via PUT, still 1 note.
    const printed2: string[] = [];
    const out2 = await runPrComment({
      repoRoot: repo,
      home,
      config: cfg,
      env: { PATH: `${glabBinDir}:${savedPath}` },
      print: (l) => printed2.push(l),
    });
    expect(out2).toBe(formatGitLabPostedLine(12, "platform/core/api"));
    const state2 = JSON.parse(readFileSync(stateFile, "utf8")) as { calls: string[][]; notes: { id: number; body: string }[] };
    expect(state2.notes).toHaveLength(1);
    expect(state2.calls.some((c) => c.includes("PUT"))).toBe(true);

    // Catch-up on the already-commented commit does nothing (0 extra glab calls).
    const callsBeforeCatchUp = state2.calls.length;
    const catchUp = await catchUpComment({
      repoRoot: repo,
      home,
      config: cfg,
      env: { PATH: `${glabBinDir}:${savedPath}` },
      warn: () => undefined,
    });
    expect(catchUp).toBeNull();
    const state3 = JSON.parse(readFileSync(stateFile, "utf8")) as { calls: string[][] };
    expect(state3.calls.length).toBe(callsBeforeCatchUp);
  }, 60_000);
});

describe("8. Hardened GitLab CI runner script (scripts/gitlab-ci-review.sh)", () => {
  it("refuses invalid configuration variables before running", () => {
    const dir = tempDir("oq-gl-ci-invalid-");
    const r = spawnSync("bash", [GITLAB_CI_SCRIPT], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, OPENQODEX_CONFIG_FROM: "evil" },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("OPENQODEX_CONFIG_FROM");
  });

  it("reads base config, generates GitLab Code Quality JSON, and upserts one MR comment via local GitLab API v4", async () => {
    const repo = realpathSync(tempDir("oq-gl-ci-repo-"));
    const oqHome = realpathSync(tempDir("oq-gl-ci-home-"));
    git(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, ".openqodex"), { recursive: true });
    writeFileSync(
      join(repo, ".openqodex", "config.yaml"),
      "version: 1\nreview:\n  block_on_severity: minor\n",
    );
    writeFileSync(join(repo, "app.py"), "def ok():\n    return 1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base commit");
    const baseSha = git(repo, "rev-parse", "HEAD");

    // MR branch tries to weaken block_on_severity in its own config and adds an
    // inline suppression comment (minor finding in OpenQodex scan).
    git(repo, "checkout", "-q", "-b", "mr-branch");
    writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  block_on_severity: critical\n");
    writeFileSync(join(repo, "app.py"), "def ok():\n    return 1  # nosec\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "mr change with suppression");

    // Local HTTP server implementing GitLab API v4 MR notes endpoints.
    const notes: { id: number; system: boolean; body: string }[] = [];
    const requests: { method: string; url: string; token: string | undefined }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        requests.push({ method: req.method ?? "", url: req.url ?? "", token: req.headers["private-token"] as string | undefined });
        res.setHeader("Content-Type", "application/json");
        if (req.method === "GET" && req.url?.startsWith("/api/v4/projects/42/merge_requests/9/notes")) {
          res.end(JSON.stringify(notes));
          return;
        }
        if (req.method === "POST" && req.url === "/api/v4/projects/42/merge_requests/9/notes") {
          const parsed = JSON.parse(bodyStr) as { body: string };
          const created = { id: 701, system: false, body: parsed.body };
          notes.push(created);
          res.statusCode = 201;
          res.end(JSON.stringify(created));
          return;
        }
        if (req.method === "PUT" && req.url === "/api/v4/projects/42/merge_requests/9/notes/701") {
          const parsed = JSON.parse(bodyStr) as { body: string };
          notes[0]!.body = parsed.body;
          res.end(JSON.stringify(notes[0]));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "not found" }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const apiV4Url = `http://127.0.0.1:${port}/api/v4`;

    try {
      const runEnv: NodeJS.ProcessEnv = {
        ...process.env,
        OPENQODEX_HOME: oqHome,
        OPENQODEX_BIN: CLI_BIN,
        OPENQODEX_REVIEW: "off",
        OPENQODEX_OFFLINE: "1",
        OPENQODEX_CONFIG_FROM: "base",
        OPENQODEX_POST_COMMENT: "true",
        OPENQODEX_GITLAB_TOKEN: "glpat-local-test-token",
        CI_PIPELINE_SOURCE: "merge_request_event",
        CI_MERGE_REQUEST_DIFF_BASE_SHA: baseSha,
        CI_MERGE_REQUEST_IID: "9",
        CI_MERGE_REQUEST_TITLE: "Test MR",
        CI_MERGE_REQUEST_DESCRIPTION: "Testing GitLab CI runner",
        CI_API_V4_URL: apiV4Url,
        CI_PROJECT_ID: "42",
      };

      // First run: base config blocks at minor -> exits 1, writes Code Quality JSON, POSTs note 701.
      const r1 = await runBashAsync(GITLAB_CI_SCRIPT, repo, runEnv);
      expect(r1.status, `stdout=${r1.stdout}\nstderr=${r1.stderr}`).toBe(1);
      expect(existsSync(join(repo, "openqodex-report", "report.json"))).toBe(true);
      expect(existsSync(join(repo, "openqodex-report", "report.md"))).toBe(true);
      expect(existsSync(join(repo, "gl-code-quality-report.json"))).toBe(true);

      const cq = JSON.parse(readFileSync(join(repo, "gl-code-quality-report.json"), "utf8")) as Array<{
        description: string;
        fingerprint: string;
        severity: string;
        location: { path: string; lines: { begin: number } };
      }>;
      expect(cq.length).toBeGreaterThanOrEqual(1);
      expect(cq[0]!.location.path).toBe("app.py");
      expect(cq[0]!.location.lines.begin).toBe(2);
      expect(cq[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(notes).toHaveLength(1);
      expect(notes[0]!.body).toContain("<!-- openqodex:ci-review -->");
      expect(requests.some((req) => req.method === "POST" && req.token === "glpat-local-test-token")).toBe(true);

      // Second run: edits note 701 in place via PUT, still 1 note.
      const r2 = await runBashAsync(GITLAB_CI_SCRIPT, repo, {
        ...runEnv,
        OPENQODEX_ARTIFACT_DIR: join(oqHome, "art2"),
        OPENQODEX_CODEQUALITY_FILE: join(oqHome, "cq2.json"),
      });
      expect(r2.status, `stdout=${r2.stdout}\nstderr=${r2.stderr}`).toBe(1);
      expect(notes).toHaveLength(1);
      expect(requests.some((req) => req.method === "PUT" && req.url.endsWith("/notes/701"))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);
});
