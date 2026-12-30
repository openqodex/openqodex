// Pull request and merge request comment (P6): `openqodex comment` and review
// cleanup catch-up.
//
// Posts or edits at most one comment per pull request or merge request (found
// by a hidden marker), only on github.com (through gh), gitlab.com, or a
// self-hosted GitLab host listed under gitlab_hosts in ~/.openqodex/config.yaml
// (through glab), only when base and head repositories both equal the pushed
// repository, only after the first-time notice has been shown for that
// repository, and matched to a review strictly by change identity (same base
// commit and same tree via rangeChangeId + exact complete home receipt), never
// by head commit. Never reads tokens, never runs in CI, never changes a
// review's exit code.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@openqodex/core";
import {
  listRepoDir,
  readRepoFile,
  removeRepoFile,
  repoStat,
  safeGit,
  writeRepoFile,
  type Config,
  type GateReceipt,
} from "@openqodex/core";
import { findOnPath, killGroup, spawnGroup } from "@openqodex/review";
import { rangeChangeId } from "./commands/hook.js";
import {
  HISTORY_REL_DIR,
  appendCommentHistory,
  parseHistoryLine,
  type CommentHistoryLine,
  type CommentHistoryResult,
  type HistoryLine,
  type ReviewHistoryLine,
  type SeverityCounts,
} from "./history.js";
import { openqodexHomeDir } from "./launcher.js";
import {
  commentNoticeLine,
  commentNoticeSeenAt,
  formatRemoteNoticeId,
  parseGitLabRemoteUrl,
  parseRemoteUrl,
  readPreparedStamp,
  recordCommentNotice,
  repoNoticeKey,
  type ParsedGitHubRemote,
} from "./prepare.js";
export { parseGitLabRemoteUrl, parseRemoteUrl, type ParsedGitHubRemote } from "./prepare.js";
import { readHomeReceipt } from "./receipts.js";
import { isCiEnvironment } from "./reviewers/list.js";
import { allowedGitLabHosts, prCommentEnabled, readUserConfig } from "./user-config.js";

export const GITHUB_HOST = "github.com";
export const GITLAB_HOST = "gitlab.com";
export const COMMENT_MARKER = "<!-- openqodex:local-check -->";
export const COMMENT_FOOTER = "A note from the author's own machine, not a CI check.";
export const COMMENT_WAITS_FOR_NEXT_REVIEW_LINE =
  "No pull request comment: commenting starts with the next review after the first-time notice.";

const COMMENT_DEADLINE_MS = 20_000;
const CATCHUP_DEADLINE_MS = 3_000;
const LOCK_STALE_MS = 60_000;
const MAX_CANDIDATE_REVIEWS = 5;
const MAX_FAILED_CATCHUP = 3;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MONTH_FILE = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/;
const LOCK_REL_PATH = `${HISTORY_REL_DIR}/post.lock`;
const FINAL_COMMENT_RESULTS = new Set<CommentHistoryResult>(["posted", "edited", "no-pr", "fork"]);

export type CommentTextInput =
  | { kind: "clean"; commitSha: string }
  | { kind: "found-then-clean"; commitSha: string; firstIssues: number }
  | { kind: "checked"; commitSha: string }
  | { kind: "later-unreviewed"; previousCommit: string | null };

export function formatCommentBody(input: CommentTextInput): string {
  let line: string;
  if (input.kind === "clean") {
    line = `Checked with OpenQodex. The review of commit ${input.commitSha.slice(0, 7)} found no issues.`;
  } else if (input.kind === "found-then-clean") {
    const word = input.firstIssues === 1 ? "issue" : "issues";
    line = `Checked with OpenQodex. An earlier review of this branch found ${input.firstIssues} ${word}. The review of commit ${input.commitSha.slice(0, 7)} found none.`;
  } else if (input.kind === "checked") {
    line = `Commit ${input.commitSha.slice(0, 7)} was checked with OpenQodex.`;
  } else if (input.previousCommit !== null && /^[0-9a-f]{7,40}$/i.test(input.previousCommit)) {
    line = `Commit ${input.previousCommit.slice(0, 7)} was checked with OpenQodex. Later commits were not.`;
  } else {
    line = "An earlier commit was checked with OpenQodex. Later commits were not.";
  }
  return `${COMMENT_MARKER}\n${line}\n\n${COMMENT_FOOTER}`;
}

export type CommentDecisionInput = {
  matched: {
    commitSha: string;
    coversWholePr: boolean;
    hasOpenFindings: boolean;
    firstReviewFindings: number;
  } | null;
  allowStaleUpdate: boolean;
  existingMarkerBodies: readonly string[];
};

export type CommentDecision =
  | { action: "write"; textInput: CommentTextInput; body: string }
  | { action: "skip" };

// One decision table for comment wording:
//  - "found no issues" / "found N, now none" is used ONLY when the matched
//    review covered the whole pull request (its base equals the pull request's
//    merge base with its base branch) and has no open findings.
//  - Every other matched review (open findings, delta review, or unknown merge
//    base) gets the neutral line naming only the checked commit.
//  - Unmatched commits never post a new comment; only `openqodex comment`
//    marks an existing marker comment stale, once.
export function decideCommentText(input: CommentDecisionInput): CommentDecision {
  if (input.matched !== null) {
    const { commitSha, coversWholePr, hasOpenFindings, firstReviewFindings } = input.matched;
    let textInput: CommentTextInput;
    if (coversWholePr && !hasOpenFindings) {
      textInput =
        firstReviewFindings > 0
          ? { kind: "found-then-clean", commitSha, firstIssues: firstReviewFindings }
          : { kind: "clean", commitSha };
    } else {
      textInput = { kind: "checked", commitSha };
    }
    return { action: "write", textInput, body: formatCommentBody(textInput) };
  }

  if (!input.allowStaleUpdate || input.existingMarkerBodies.length === 0) {
    return { action: "skip" };
  }
  if (input.existingMarkerBodies.every((body) => body.includes("Later commits were not."))) {
    return { action: "skip" };
  }
  const previousCommit = extractCheckedCommit(input.existingMarkerBodies[0]!);
  const textInput: CommentTextInput = { kind: "later-unreviewed", previousCommit };
  return { action: "write", textInput, body: formatCommentBody(textInput) };
}

export function extractCheckedCommit(body: string): string | null {
  const m = /\b(?:review of commit|Commit) ([0-9a-f]{7,40})\b/i.exec(body);
  return m !== null ? m[1]!.slice(0, 7).toLowerCase() : null;
}

export function formatPostedLine(prNumber: number, repoFullName: string): string {
  return `OpenQodex commented on pull request #${prNumber} in ${repoFullName}. To stop it, set pr_comment: off in ~/.openqodex/config.yaml.`;
}

export function formatGitLabPostedLine(mrIid: number, repoFullName: string): string {
  return `OpenQodex commented on merge request !${mrIid} in ${repoFullName}. To stop it, set pr_comment: off in ~/.openqodex/config.yaml.`;
}

export function formatUnsupportedHostLine(host: string): string {
  return `No pull request comment: host ${host} is not supported yet (github.com, gitlab.com, or a host listed under gitlab_hosts in ~/.openqodex/config.yaml).`;
}

// Resolves the GitLab CLI hostname for a parsed GitLab remote if it is
// gitlab.com (default port) or explicitly listed under machine gitlab_hosts.
export function resolveGitLabHostname(
  remote: Pick<ParsedGitHubRemote, "host" | "port">,
  configuredHosts: ReadonlySet<string>,
): string | null {
  const host = remote.host.toLowerCase();
  if (host === GITHUB_HOST) return null;
  const port = remote.port ?? null;
  if (host === GITLAB_HOST && port === null) return GITLAB_HOST;
  if (port !== null) {
    const withPort = `${host}:${port}`;
    if (configuredHosts.has(withPort)) return withPort;
    if (configuredHosts.has(host)) return host;
    return null;
  }
  if (configuredHosts.has(host)) return host;
  const portMatches = [...configuredHosts].filter((entry) => entry.startsWith(`${host}:`));
  return portMatches.length === 1 ? portMatches[0]! : null;
}

// Accepts only remotes whose host is exactly `github.com`.
export function parseGitHubRemoteUrl(raw: string): ParsedGitHubRemote | null {
  const parsed = parseRemoteUrl(raw);
  if (parsed === null || parsed.host.toLowerCase() !== GITHUB_HOST) return null;
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseGhUser(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.login !== "string") return null;
    const login = parsed.login.trim();
    return login === "" ? null : login;
  } catch {
    return null;
  }
}

export function parseGhRepoDefaultBranch(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.default_branch !== "string") return null;
    const branch = parsed.default_branch.trim();
    return branch === "" ? null : branch;
  } catch {
    return null;
  }
}

export type GhPull = {
  number: number;
  userLogin: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha: string | null;
  headRepoFullName: string | null;
  baseRepoFullName: string | null;
  headRepoDefaultBranch: string | null;
  baseRepoDefaultBranch: string | null;
};

export function parseGhPulls(raw: string): GhPull[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: GhPull[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.number !== "number" || !Number.isInteger(item.number) || item.number <= 0) continue;
    const user = isRecord(item.user) && typeof item.user.login === "string" ? item.user.login.trim() : "";
    const head = isRecord(item.head) ? item.head : null;
    const base = isRecord(item.base) ? item.base : null;
    const headRef = head !== null && typeof head.ref === "string" ? head.ref.trim() : "";
    const headSha = head !== null && typeof head.sha === "string" ? head.sha.trim() : "";
    const baseRef = base !== null && typeof base.ref === "string" ? base.ref.trim() : "";
    const baseShaRaw = base !== null && typeof base.sha === "string" ? base.sha.trim() : "";
    const baseSha = baseShaRaw !== "" ? baseShaRaw : null;
    if (user === "" || headSha === "") continue;
    const headRepo = head !== null && isRecord(head.repo) ? head.repo : null;
    const baseRepo = base !== null && isRecord(base.repo) ? base.repo : null;
    const headRepoFullName = headRepo !== null && typeof headRepo.full_name === "string" ? headRepo.full_name.trim() : null;
    const baseRepoFullName = baseRepo !== null && typeof baseRepo.full_name === "string" ? baseRepo.full_name.trim() : null;
    const headRepoDefaultBranch =
      headRepo !== null && typeof headRepo.default_branch === "string" && headRepo.default_branch.trim() !== ""
        ? headRepo.default_branch.trim()
        : null;
    const baseRepoDefaultBranch =
      baseRepo !== null && typeof baseRepo.default_branch === "string" && baseRepo.default_branch.trim() !== ""
        ? baseRepo.default_branch.trim()
        : null;
    out.push({
      number: item.number,
      userLogin: user,
      headRef,
      headSha,
      baseRef,
      baseSha,
      headRepoFullName,
      baseRepoFullName,
      headRepoDefaultBranch,
      baseRepoDefaultBranch,
    });
  }
  return out;
}

export function shouldSkipForDefaultOrBaseBranch(opts: {
  remoteBranch: string;
  localDefaultBranch: string | null;
  remoteDefaultBranch: string | null;
  pr?: Pick<GhPull, "baseRef" | "headRepoDefaultBranch" | "baseRepoDefaultBranch">;
}): boolean {
  if (opts.localDefaultBranch !== null && opts.remoteBranch === opts.localDefaultBranch) return true;
  if (opts.localDefaultBranch === null) {
    if (opts.remoteDefaultBranch === null) return true;
    if (opts.remoteBranch === opts.remoteDefaultBranch) return true;
  }
  if (opts.pr !== undefined) {
    if (opts.pr.baseRef !== "" && opts.remoteBranch === opts.pr.baseRef) return true;
    if (opts.pr.headRepoDefaultBranch !== null && opts.remoteBranch === opts.pr.headRepoDefaultBranch) return true;
    if (opts.pr.baseRepoDefaultBranch !== null && opts.remoteBranch === opts.pr.baseRepoDefaultBranch) return true;
  }
  return false;
}

export function evaluatePullRequestHead(pr: Pick<GhPull, "headSha">, targetSha: string): "match" | "mismatch" {
  return pr.headSha === targetSha ? "match" : "mismatch";
}

export function selectMatchingPull(
  pulls: readonly GhPull[],
  pushedFullName: string,
  login: string,
): { match: GhPull; reason: "ok" } | { match: null; reason: "no-pr" | "fork" } {
  const targetRepo = pushedFullName.toLowerCase();
  const targetUser = login.toLowerCase();
  const byUser = pulls.filter((p) => p.userLogin.toLowerCase() === targetUser);
  const exact = byUser.filter(
    (p) =>
      p.baseRepoFullName !== null &&
      p.headRepoFullName !== null &&
      p.baseRepoFullName.toLowerCase() === targetRepo &&
      p.headRepoFullName.toLowerCase() === targetRepo,
  );
  if (exact.length === 1) return { match: exact[0]!, reason: "ok" };
  if (exact.length > 1) return { match: null, reason: "no-pr" };
  const isFork = byUser.some(
    (p) =>
      p.headRepoFullName !== null &&
      p.baseRepoFullName !== null &&
      p.headRepoFullName.toLowerCase() === targetRepo &&
      p.baseRepoFullName.toLowerCase() !== targetRepo,
  );
  return { match: null, reason: isFork ? "fork" : "no-pr" };
}

export type GhComment = {
  id: number;
  userLogin: string;
  body: string;
};

// Parses JSON arrays returned by `gh api --paginate` (which concatenates one
// JSON array per page as `[...][...]`), single JSON arrays `[...]`, or
// `--slurp` nested arrays `[[...], [...]]`.
function parseConcatenatedJsonArrays(raw: string): unknown[] {
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return [];
    if (parsed.every((item) => Array.isArray(item))) {
      return (parsed as unknown[][]).flat();
    }
    return parsed;
  } catch {
    // Fall through to scanning concatenated top-level arrays `[...][...]`.
  }
  const items: unknown[] = [];
  let i = 0;
  const len = trimmed.length;
  while (i < len) {
    while (i < len && /\s/.test(trimmed[i]!)) i++;
    if (i >= len || trimmed[i] !== "[") break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < len; j++) {
      const ch = trimmed[j]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "[") {
        depth++;
      } else if (ch === "]") {
        depth--;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }
    if (end < 0) break;
    try {
      const page: unknown = JSON.parse(trimmed.slice(i, end));
      if (Array.isArray(page)) items.push(...page);
    } catch {
      break;
    }
    i = end;
  }
  return items;
}

export function parseGhComments(raw: string): GhComment[] {
  const items = parseConcatenatedJsonArrays(raw);
  const out: GhComment[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "number" || !Number.isInteger(item.id) || item.id <= 0) continue;
    const user = isRecord(item.user) && typeof item.user.login === "string" ? item.user.login.trim() : "";
    if (user === "" || typeof item.body !== "string") continue;
    out.push({ id: item.id, userLogin: user, body: item.body });
  }
  return out;
}

export function findMarkerComments(comments: readonly GhComment[], login: string): GhComment[] {
  const target = login.toLowerCase();
  return comments.filter((c) => {
    if (c.userLogin.toLowerCase() !== target) return false;
    const first = c.body.split(/\r?\n/, 1)[0]?.trim() ?? "";
    return first === COMMENT_MARKER;
  });
}

export type GlabProject = {
  id: number;
  pathWithNamespace: string;
  defaultBranch: string | null;
};

export function parseGlabUser(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.username !== "string") return null;
    const username = parsed.username.trim();
    return username === "" ? null : username;
  } catch {
    return null;
  }
}

export function parseGlabProject(raw: string): GlabProject | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.id !== "number" || !Number.isInteger(parsed.id) || parsed.id <= 0) return null;
    const pathWithNamespace = typeof parsed.path_with_namespace === "string" ? parsed.path_with_namespace.trim() : "";
    if (pathWithNamespace === "") return null;
    const defaultBranch =
      typeof parsed.default_branch === "string" && parsed.default_branch.trim() !== ""
        ? parsed.default_branch.trim()
        : null;
    return { id: parsed.id, pathWithNamespace, defaultBranch };
  } catch {
    return null;
  }
}

export type GlabMergeRequest = {
  iid: number;
  authorUsername: string;
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  baseSha: string | null;
  sourceProjectId: number | null;
  targetProjectId: number | null;
};

export function parseGlabMergeRequests(raw: string): GlabMergeRequest[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: GlabMergeRequest[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.iid !== "number" || !Number.isInteger(item.iid) || item.iid <= 0) continue;
    const author = isRecord(item.author) && typeof item.author.username === "string" ? item.author.username.trim() : "";
    const sourceBranch = typeof item.source_branch === "string" ? item.source_branch.trim() : "";
    const targetBranch = typeof item.target_branch === "string" ? item.target_branch.trim() : "";
    const diffRefs = isRecord(item.diff_refs) ? item.diff_refs : null;
    const shaField = typeof item.sha === "string" ? item.sha.trim() : "";
    const diffHeadSha = diffRefs !== null && typeof diffRefs.head_sha === "string" ? diffRefs.head_sha.trim() : "";
    const headSha = shaField !== "" ? shaField : diffHeadSha;
    const baseShaRaw = diffRefs !== null && typeof diffRefs.base_sha === "string" ? diffRefs.base_sha.trim() : "";
    const baseSha = baseShaRaw !== "" ? baseShaRaw : null;
    if (author === "" || headSha === "") continue;
    const sourceProjectId =
      typeof item.source_project_id === "number" && Number.isInteger(item.source_project_id) && item.source_project_id > 0
        ? item.source_project_id
        : null;
    const targetProjectId =
      typeof item.target_project_id === "number" && Number.isInteger(item.target_project_id) && item.target_project_id > 0
        ? item.target_project_id
        : null;
    out.push({
      iid: item.iid,
      authorUsername: author,
      sourceBranch,
      targetBranch,
      headSha,
      baseSha,
      sourceProjectId,
      targetProjectId,
    });
  }
  return out;
}

export function selectMatchingMergeRequest(
  mrs: readonly GlabMergeRequest[],
  projectId: number,
  username: string,
): { match: GlabMergeRequest; reason: "ok" } | { match: null; reason: "no-pr" | "fork" } {
  const targetUser = username.toLowerCase();
  const byUser = mrs.filter((m) => m.authorUsername.toLowerCase() === targetUser);
  const exact = byUser.filter((m) => m.sourceProjectId === projectId && m.targetProjectId === projectId);
  if (exact.length === 1) return { match: exact[0]!, reason: "ok" };
  if (exact.length > 1) return { match: null, reason: "no-pr" };
  const isFork = byUser.some((m) => m.sourceProjectId === projectId && m.targetProjectId !== null && m.targetProjectId !== projectId);
  return { match: null, reason: isFork ? "fork" : "no-pr" };
}

export function parseGlabNotes(raw: string): GhComment[] {
  const items = parseConcatenatedJsonArrays(raw);
  const out: GhComment[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (item.system === true) continue;
    if (typeof item.id !== "number" || !Number.isInteger(item.id) || item.id <= 0) continue;
    const author = isRecord(item.author) && typeof item.author.username === "string" ? item.author.username.trim() : "";
    if (author === "" || typeof item.body !== "string") continue;
    out.push({ id: item.id, userLogin: author, body: item.body });
  }
  return out;
}

export type GhWriteRequest = {
  method: "POST" | "PATCH" | "PUT";
  path: string;
  body: string;
  args: string[];
};

export type CommentWritePlan =
  | { action: "skip" }
  | {
      action: "post" | "edit";
      requests: GhWriteRequest[];
      historyResult: "posted" | "edited";
      printedLine: string;
    };

export type PlanCommentWritesOptions = {
  owner: string;
  name: string;
  prNumber: number;
  login: string;
  comments: readonly GhComment[];
  matched: CommentDecisionInput["matched"];
  allowStaleUpdate: boolean;
};

// Plans the exact GitHub API write requests (POST new comment or PATCH every
// existing marker comment authored by the signed-in login) against github.com.
export function planCommentWrites(opts: PlanCommentWritesOptions): CommentWritePlan {
  const markerComments = findMarkerComments(opts.comments, opts.login);
  const decision = decideCommentText({
    matched: opts.matched,
    allowStaleUpdate: opts.allowStaleUpdate,
    existingMarkerBodies: markerComments.map((c) => c.body),
  });
  if (decision.action === "skip") return { action: "skip" };

  const repoFullName = `${opts.owner}/${opts.name}`;
  const printedLine = formatPostedLine(opts.prNumber, repoFullName);
  if (markerComments.length > 0) {
    const requests: GhWriteRequest[] = markerComments.map((existing) => {
      const path = `repos/${opts.owner}/${opts.name}/issues/comments/${existing.id}`;
      return {
        method: "PATCH",
        path,
        body: decision.body,
        args: ["api", "--hostname", GITHUB_HOST, "--method", "PATCH", path, "-f", `body=${decision.body}`],
      };
    });
    return { action: "edit", requests, historyResult: "edited", printedLine };
  }

  const path = `repos/${opts.owner}/${opts.name}/issues/${opts.prNumber}/comments`;
  return {
    action: "post",
    requests: [
      {
        method: "POST",
        path,
        body: decision.body,
        args: ["api", "--hostname", GITHUB_HOST, "--method", "POST", path, "-f", `body=${decision.body}`],
      },
    ],
    historyResult: "posted",
    printedLine,
  };
}

export type PlanGitLabCommentWritesOptions = {
  hostname: string;
  projectPath: string;
  mrIid: number;
  username: string;
  notes: readonly GhComment[];
  matched: CommentDecisionInput["matched"];
  allowStaleUpdate: boolean;
};

// Plans the exact GitLab API v4 write requests (POST new note or PUT every
// existing marker note authored by the signed-in username) against hostname.
export function planGitLabCommentWrites(opts: PlanGitLabCommentWritesOptions): CommentWritePlan {
  const markerNotes = findMarkerComments(opts.notes, opts.username);
  const decision = decideCommentText({
    matched: opts.matched,
    allowStaleUpdate: opts.allowStaleUpdate,
    existingMarkerBodies: markerNotes.map((c) => c.body),
  });
  if (decision.action === "skip") return { action: "skip" };

  const encodedProject = encodeURIComponent(opts.projectPath);
  const printedLine = formatGitLabPostedLine(opts.mrIid, opts.projectPath);
  if (markerNotes.length > 0) {
    const requests: GhWriteRequest[] = markerNotes.map((existing) => {
      const path = `projects/${encodedProject}/merge_requests/${opts.mrIid}/notes/${existing.id}`;
      return {
        method: "PUT",
        path,
        body: decision.body,
        args: ["api", "--hostname", opts.hostname, "--method", "PUT", path, "-f", `body=${decision.body}`],
      };
    });
    return { action: "edit", requests, historyResult: "edited", printedLine };
  }

  const path = `projects/${encodedProject}/merge_requests/${opts.mrIid}/notes`;
  return {
    action: "post",
    requests: [
      {
        method: "POST",
        path,
        body: decision.body,
        args: ["api", "--hostname", opts.hostname, "--method", "POST", path, "-f", `body=${decision.body}`],
      },
    ],
    historyResult: "posted",
    printedLine,
  };
}

// Strict environment allow list for `gh`: drops GH_REPO, GH_HOST, GH_DEBUG,
// GH_BROWSER, GH_EDITOR, enterprise token variables, and every GIT_* variable.
// Token variables for github.com are passed through by name without ever
// inspecting or logging their values.
const GH_ENV_ALLOW = [
  // Every platform
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "TMPDIR",
  "GH_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  // Proxy and certificates
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  // Token variables for github.com (passed by name, never read)
  "GH_TOKEN",
  "GITHUB_TOKEN",
  // Linux keyring
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  // Windows
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "SystemRoot",
  "PATHEXT",
  "TEMP",
  "TMP",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

export function buildGhEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of GH_ENV_ALLOW) {
    if (Object.prototype.hasOwnProperty.call(baseEnv, key) && baseEnv[key] !== undefined) {
      env[key] = baseEnv[key];
    }
  }
  env.GH_PROMPT_DISABLED = "1";
  env.GH_PAGER = "";
  env.PAGER = "";
  env.GH_NO_UPDATE_NOTIFIER = "1";
  env.NO_COLOR = "1";
  env.CLICOLOR = "0";
  return env;
}

export function resolveGhBinary(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return findOnPath("gh", [repoRoot], env.PATH ?? "", process.platform, env.PATHEXT ?? "");
}

// Strict environment allow list for `glab`: drops GITLAB_HOST, GITLAB_URI,
// GITLAB_REPO, GLAB_DEBUG, BROWSER, EDITOR, GitHub variables and every GIT_*
// variable. Token variables are passed through by name without ever reading
// or logging their values.
const GLAB_ENV_ALLOW = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "TMPDIR",
  "GLAB_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "GITLAB_TOKEN",
  "GLAB_TOKEN",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "SystemRoot",
  "PATHEXT",
  "TEMP",
  "TMP",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

export function buildGlabEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of GLAB_ENV_ALLOW) {
    if (Object.prototype.hasOwnProperty.call(baseEnv, key) && baseEnv[key] !== undefined) {
      env[key] = baseEnv[key];
    }
  }
  env.NO_PROMPT = "1";
  env.GLAB_CHECK_UPDATE = "false";
  env.PAGER = "";
  env.NO_COLOR = "1";
  env.CLICOLOR = "0";
  return env;
}

export function resolveGlabBinary(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return findOnPath("glab", [repoRoot], env.PATH ?? "", process.platform, env.PATHEXT ?? "");
}

export type DeadlineRunResult = {
  ok: boolean;
  timedOut: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
};

// Runs a program in its own process group under a hard deadline. At the
// deadline, kills the process group (taskkill on Windows), destroys stdout and
// stderr, and unref's the child so a grandchild holding pipes cannot keep Node
// waiting.
export function runWithDeadline(
  program: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<DeadlineRunResult> {
  if (opts.timeoutMs <= 0) {
    return Promise.resolve({ ok: false, timedOut: true, code: null, stdout: "", stderr: "deadline exceeded" });
  }
  return new Promise((done) => {
    let settled = false;
    const finish = (res: DeadlineRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(res);
    };

    const child = spawnGroup(program, [...args], {
      cwd: opts.cwd,
      env: opts.env,
    });
    // Close stdin at once so gh never blocks waiting for interactive input.
    child.stdin?.end();

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_OUTPUT_BYTES) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes < MAX_OUTPUT_BYTES) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
    });

    const timer = setTimeout(() => {
      killGroup(child);
      try {
        child.stdin?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      try {
        child.unref();
      } catch {
        // ignore
      }
      finish({
        ok: false,
        timedOut: true,
        code: null,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    }, opts.timeoutMs);

    child.once("error", (error) => {
      finish({
        ok: false,
        timedOut: false,
        code: null,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: error.message,
      });
    });

    child.once("close", (code) => {
      finish({
        ok: code === 0,
        timedOut: false,
        code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

// Exclusive post lock in `.openqodex/reviews/history/post.lock` (ignored by git).
// Held and younger than 60s -> false (skip). Older than 60s -> replaced.
export async function acquirePostLock(repoRoot: string, now = Date.now()): Promise<boolean> {
  const ignored = await safeGit(repoRoot, ["check-ignore", "-q", "--", LOCK_REL_PATH]);
  if (ignored.code !== 0) return false;
  const payload = `${process.pid}\n${new Date(now).toISOString()}\n`;
  try {
    if (writeRepoFile(repoRoot, LOCK_REL_PATH, payload, { exclusive: true, mode: 0o600 })) {
      return true;
    }
    const st = repoStat(repoRoot, LOCK_REL_PATH);
    if (st === null || now - st.mtimeMs < LOCK_STALE_MS) return false;
    removeRepoFile(repoRoot, LOCK_REL_PATH);
    return writeRepoFile(repoRoot, LOCK_REL_PATH, payload, { exclusive: true, mode: 0o600 });
  } catch {
    return false;
  }
}

export function releasePostLock(repoRoot: string): void {
  try {
    removeRepoFile(repoRoot, LOCK_REL_PATH);
  } catch {
    // ignore
  }
}

function sumCounts(counts: SeverityCounts): number {
  return counts.critical + counts.major + counts.minor + counts.nitpick + counts.info;
}

export async function readLocalHistoryLines(repoRoot: string): Promise<HistoryLine[]> {
  let names: string[];
  try {
    names = listRepoDir(repoRoot, HISTORY_REL_DIR);
  } catch {
    return [];
  }
  const monthFiles = names.filter((n) => MONTH_FILE.test(n)).sort();
  const lines: HistoryLine[] = [];
  for (const name of monthFiles) {
    const relPath = `${HISTORY_REL_DIR}/${name}`;
    const tracked = await safeGit(repoRoot, ["ls-files", "--error-unmatch", "--", relPath]);
    if (tracked.code === 0) continue;
    let text: string | null;
    try {
      text = readRepoFile(repoRoot, relPath);
    } catch {
      continue;
    }
    if (text === null) continue;
    for (const raw of text.split("\n")) {
      const parsed = parseHistoryLine(raw);
      if (parsed !== null) lines.push(parsed);
    }
  }
  return lines;
}

type CompleteReviewLine = Extract<ReviewHistoryLine, { status: "complete" | "incomplete" }> & { status: "complete" };

export type MatchedReview = {
  line: CompleteReviewLine;
  receipt: GateReceipt;
  hasOpenFindings: boolean;
  firstReviewFindings: number;
};

// Matches a pushed commit to a complete review by change identity (same base
// commit and same tree via rangeChangeId + exact complete home receipt).
// Checks at most the 5 newest complete reviews for this branch. No fallback.
export async function matchReviewedCommit(opts: {
  repoRoot: string;
  home: string;
  config: Config;
  remote: string;
  branch: string;
  commitSha: string;
  historyLines?: readonly HistoryLine[];
}): Promise<MatchedReview | null> {
  const allLines = opts.historyLines ?? (await readLocalHistoryLines(opts.repoRoot));
  const branchCompletes = allLines
    .filter(
      (l): l is CompleteReviewLine =>
        l.type === "review" && l.status === "complete" && l.branch === opts.branch && l.base !== null,
    )
    .map((line, index) => ({ line, index, ms: Date.parse(line.at) }));

  // Newest first, at most 5.
  const newestFirst = [...branchCompletes]
    .sort((a, b) => (b.ms !== a.ms ? b.ms - a.ms : b.index - a.index))
    .slice(0, MAX_CANDIDATE_REVIEWS);

  for (const { line } of newestFirst) {
    const base = line.base!;
    const ancestor = await safeGit(opts.repoRoot, ["merge-base", "--is-ancestor", "--", base, opts.commitSha]);
    if (ancestor.code !== 0) continue;

    const computed = await rangeChangeId(core, opts.repoRoot, opts.config, opts.remote, opts.commitSha, base);
    if ("unknown" in computed || computed.id !== line.change) continue;

    const receipt = readHomeReceipt(opts.home, opts.repoRoot, line.change);
    if (receipt === null || receipt.kind !== "complete" || receipt.change_id !== line.change) continue;

    const hasOpenFindings = receipt.counts !== null || sumCounts(line.counts) > 0;
    let firstReviewFindings = 0;
    if (!hasOpenFindings) {
      const sameGroup = branchCompletes
        .filter((item) => item.line.base === line.base && item.line.scope === line.scope)
        .sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.index - b.index));
      const earliest = sameGroup[0]?.line;
      if (earliest !== undefined) firstReviewFindings = sumCounts(earliest.counts);
    }
    return { line, receipt, hasOpenFindings, firstReviewFindings };
  }

  return null;
}

export function reviewStartedAfterNotice(line: ReviewHistoryLine, noticeSeenMs: number | null): boolean {
  if (noticeSeenMs === null) return false;
  const startedMs = line.started_at !== undefined ? Date.parse(line.started_at) : Date.parse(line.at) - line.ms;
  return Number.isFinite(startedMs) && startedMs > noticeSeenMs;
}

export async function pullRequestMergeBase(
  repoRoot: string,
  _remote: string,
  prHeadSha: string,
  _prBaseRef: string,
  prBaseSha?: string | null,
): Promise<string | null> {
  if (prBaseSha === undefined || prBaseSha === null || !/^[0-9a-f]{40}$/i.test(prBaseSha)) {
    return null;
  }
  return gitStdout(repoRoot, ["merge-base", "--", prHeadSha, prBaseSha]);
}

export async function reviewCoversWholePullRequest(opts: {
  repoRoot: string;
  remote: string;
  matched: MatchedReview;
  prHeadSha: string;
  prBaseRef: string;
  prBaseSha?: string | null;
}): Promise<boolean> {
  if (opts.matched.line.scope !== "change" || opts.matched.line.base === null || opts.matched.line.reviewer === null) {
    return false;
  }
  const resolvedBase = await gitStdout(opts.repoRoot, ["rev-parse", "--verify", "--quiet", `${opts.matched.line.base}^{commit}`]);
  if (resolvedBase === null) return false;
  const mergeBase = await pullRequestMergeBase(opts.repoRoot, opts.remote, opts.prHeadSha, opts.prBaseRef, opts.prBaseSha);
  if (mergeBase === null) return false;
  return resolvedBase.toLowerCase() === mergeBase.toLowerCase();
}

type PushContext = {
  provider: "github" | "gitlab";
  hostname: string;
  branch: string;
  remote: string;
  remoteBranch: string;
  headSha: string;
  trackingSha: string;
  localDefaultBranch: string | null;
  parsedRemote: ParsedGitHubRemote;
};

type PushContextResult =
  | { ok: true; ctx: PushContext }
  | { ok: false; unsupportedHost: string | null };

async function gitStdout(repoRoot: string, args: string[]): Promise<string | null> {
  const res = await safeGit(repoRoot, args);
  if (res.code !== 0) return null;
  const text = res.stdout.toString("utf8").trim();
  return text === "" ? null : text;
}

async function resolvePushContext(
  repoRoot: string,
  explicitRemote: string | undefined,
  gitlabHosts: ReadonlySet<string>,
): Promise<PushContextResult> {
  const branch = await gitStdout(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (branch === null) return { ok: false, unsupportedHost: null };
  const headSha = await gitStdout(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (headSha === null) return { ok: false, unsupportedHost: null };

  const refInfo = await safeGit(repoRoot, [
    "for-each-ref",
    "--format=%(push:remotename)%00%(push:remoteref)%00%(push)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)",
    `refs/heads/${branch}`,
  ]);
  const [
    pushRemote = "",
    pushRemoteRef = "",
    pushTrackingRef = "",
    upstreamRemote = "",
    upstreamRemoteRef = "",
    upstreamTrackingRef = "",
  ] = refInfo.code === 0 ? refInfo.stdout.toString("utf8").replace(/\r?\n$/, "").split("\0") : ["", "", "", "", "", ""];

  const remote = explicitRemote ?? pushRemote;
  if (remote === "") return { ok: false, unsupportedHost: null };

  const remotePrefix = `refs/remotes/${remote}/`;
  let remoteBranch = "";
  let trackingRef = "";
  if (pushRemote === remote && pushTrackingRef.startsWith(remotePrefix)) {
    trackingRef = pushTrackingRef;
    remoteBranch = pushRemoteRef.startsWith("refs/heads/")
      ? pushRemoteRef.slice("refs/heads/".length)
      : pushTrackingRef.slice(remotePrefix.length);
  } else if (upstreamRemote === remote && upstreamRemoteRef.startsWith("refs/heads/") && upstreamTrackingRef !== "") {
    remoteBranch = upstreamRemoteRef.slice("refs/heads/".length);
    trackingRef = upstreamTrackingRef;
  } else if (explicitRemote !== undefined) {
    const candidateRef = `${remotePrefix}${branch}`;
    const exists = await gitStdout(repoRoot, ["rev-parse", "--verify", "--quiet", candidateRef]);
    if (exists === null) return { ok: false, unsupportedHost: null };
    remoteBranch = branch;
    trackingRef = candidateRef;
  } else {
    return { ok: false, unsupportedHost: null };
  }

  const trackingSha = await gitStdout(repoRoot, ["rev-parse", "--verify", "--quiet", trackingRef]);
  if (trackingSha === null) return { ok: false, unsupportedHost: null };

  // Check remote URL and enforce supported hosts before any gh or glab call.
  const remoteUrl = await gitStdout(repoRoot, ["remote", "get-url", "--push", "--", remote]);
  if (remoteUrl === null) return { ok: false, unsupportedHost: null };
  const parsedGh = parseGitHubRemoteUrl(remoteUrl);
  let provider: "github" | "gitlab";
  let hostname: string;
  let parsedRemote: ParsedGitHubRemote;
  if (parsedGh !== null) {
    provider = "github";
    hostname = GITHUB_HOST;
    parsedRemote = parsedGh;
  } else {
    const parsedGl = parseGitLabRemoteUrl(remoteUrl);
    if (parsedGl === null) {
      const parsedAny = parseRemoteUrl(remoteUrl);
      return { ok: false, unsupportedHost: parsedAny?.host ?? null };
    }
    const glHost = resolveGitLabHostname(parsedGl, gitlabHosts);
    if (glHost === null) return { ok: false, unsupportedHost: parsedGl.host };
    provider = "gitlab";
    hostname = glHost;
    parsedRemote = parsedGl;
  }

  // Skip when the branch is known locally to be the remote's default branch.
  const defaultHead = await gitStdout(repoRoot, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
  const prefix = `refs/remotes/${remote}/`;
  const localDefaultBranch =
    defaultHead !== null && defaultHead.startsWith(prefix) ? defaultHead.slice(prefix.length) : null;
  if (localDefaultBranch !== null && localDefaultBranch === remoteBranch) {
    return { ok: false, unsupportedHost: null };
  }

  return {
    ok: true,
    ctx: { provider, hostname, branch, remote, remoteBranch, headSha, trackingSha, localDefaultBranch, parsedRemote },
  };
}

function ghFailureDetail(res: DeadlineRunResult, tool = "gh"): string {
  if (res.timedOut) return "timed out";
  if (res.code !== null) return `exit ${res.code}`;
  return `could not run ${tool}`;
}

function recordCommentSafely(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  head: string,
  repoFullName: string,
  pr: number | null,
  result: CommentHistoryResult,
): Promise<boolean> {
  const line: CommentHistoryLine = {
    v: 1,
    type: "comment",
    at: new Date().toISOString(),
    head,
    repo: repoFullName,
    pr,
    result,
  };
  return appendCommentHistory(repoRoot, line, { env, warn: () => undefined }).catch(() => false);
}

type PostFlowOptions = {
  repoRoot: string;
  home: string;
  config: Config;
  ctx: PushContext;
  targetSha: string;
  matched: MatchedReview | null;
  allowStaleUpdate: boolean;
  deadlineMs: number;
  env: NodeJS.ProcessEnv;
  print: (line: string) => void;
};

async function executeGitHubComment(opts: PostFlowOptions): Promise<string | null> {
  if (opts.ctx.parsedRemote.host !== GITHUB_HOST) return null;
  const ghBin = resolveGhBinary(opts.repoRoot, opts.env);
  if (ghBin === null) return null;

  const ghEnv = buildGhEnv(opts.env);
  const deadlineAt = Date.now() + opts.deadlineMs;
  const scratchCwd = mkdtempSync(join(tmpdir(), "oq-gh-"));

  const runGhArgs = (args: readonly string[]): Promise<DeadlineRunResult> =>
    runWithDeadline(ghBin, args, {
      cwd: scratchCwd,
      env: ghEnv,
      timeoutMs: deadlineAt - Date.now(),
    });

  const callGh = (args: readonly string[]): Promise<DeadlineRunResult> =>
    runGhArgs(["api", "--hostname", GITHUB_HOST, ...args]);

  const fail = async (res: DeadlineRunResult, prNumber: number | null): Promise<null> => {
    await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, prNumber, "failed");
    opts.print(`No pull request comment: the GitHub CLI call failed (${ghFailureDetail(res)}).`);
    return null;
  };

  try {
    // 4b. When the local default branch pointer is missing, ask GitHub for the
    // repository's default branch inside the same deadline; if still unknown,
    // post no comment.
    let remoteDefaultBranch: string | null = null;
    if (opts.ctx.localDefaultBranch === null) {
      const repoPath = `repos/${opts.ctx.parsedRemote.owner}/${opts.ctx.parsedRemote.name}`;
      const repoRes = await callGh([repoPath]);
      if (!repoRes.ok) return await fail(repoRes, null);
      remoteDefaultBranch = parseGhRepoDefaultBranch(repoRes.stdout);
      if (remoteDefaultBranch === null) {
        await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, null, "failed");
        return null;
      }
      if (
        shouldSkipForDefaultOrBaseBranch({
          remoteBranch: opts.ctx.remoteBranch,
          localDefaultBranch: null,
          remoteDefaultBranch,
        })
      ) {
        await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, null, "no-pr");
        return null;
      }
    }

    // 5. gh api user gives the login.
    const userRes = await callGh(["user"]);
    if (!userRes.ok) return await fail(userRes, null);
    const login = parseGhUser(userRes.stdout);
    if (login === null) {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, null, "failed");
      opts.print("No pull request comment: the GitHub CLI returned an unexpected user response.");
      return null;
    }

    // 6. List open PRs for pushed owner:remoteBranch.
    const headQuery = encodeURIComponent(`${opts.ctx.parsedRemote.owner}:${opts.ctx.remoteBranch}`);
    const pullsPath = `repos/${opts.ctx.parsedRemote.owner}/${opts.ctx.parsedRemote.name}/pulls?state=open&head=${headQuery}`;
    const pullsRes = await callGh([pullsPath]);
    if (!pullsRes.ok) return await fail(pullsRes, null);

    const pulls = parseGhPulls(pullsRes.stdout);
    const selected = selectMatchingPull(pulls, opts.ctx.parsedRemote.fullName, login);
    if (selected.match === null) {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, null, selected.reason);
      return null;
    }

    const pr = selected.match;
    if (
      shouldSkipForDefaultOrBaseBranch({
        remoteBranch: opts.ctx.remoteBranch,
        localDefaultBranch: opts.ctx.localDefaultBranch,
        remoteDefaultBranch,
        pr,
      })
    ) {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, pr.number, "no-pr");
      return null;
    }

    // Never comment on a pull request whose head differs from the pushed commit
    // we checked; record the attempt so catch-up stops after 3 tries.
    if (evaluatePullRequestHead(pr, opts.targetSha) === "mismatch") {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, pr.number, "failed");
      return null;
    }

    // 7. Take the post lock.
    const locked = await acquirePostLock(opts.repoRoot);
    if (!locked) {
      opts.print("No pull request comment: another comment run is in progress.");
      return null;
    }

    try {
      // 8. List existing comments on the PR.
      const commentsPath = `repos/${opts.ctx.parsedRemote.owner}/${opts.ctx.parsedRemote.name}/issues/${pr.number}/comments`;
      const commentsRes = await callGh(["--paginate", commentsPath]);
      if (!commentsRes.ok) return await fail(commentsRes, pr.number);

      const coversWholePr =
        opts.matched !== null
          ? await reviewCoversWholePullRequest({
              repoRoot: opts.repoRoot,
              remote: opts.ctx.remote,
              matched: opts.matched,
              prHeadSha: pr.headSha,
              prBaseRef: pr.baseRef,
              prBaseSha: pr.baseSha,
            })
          : false;

      const plan = planCommentWrites({
        owner: opts.ctx.parsedRemote.owner,
        name: opts.ctx.parsedRemote.name,
        prNumber: pr.number,
        login,
        comments: parseGhComments(commentsRes.stdout),
        matched:
          opts.matched !== null
            ? {
                commitSha: opts.targetSha,
                coversWholePr,
                hasOpenFindings: opts.matched.hasOpenFindings,
                firstReviewFindings: opts.matched.firstReviewFindings,
              }
            : null,
        allowStaleUpdate: opts.allowStaleUpdate,
      });
      if (plan.action === "skip") return null;

      for (const req of plan.requests) {
        const writeRes = await runGhArgs(req.args);
        if (!writeRes.ok) return await fail(writeRes, pr.number);
      }

      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, pr.number, plan.historyResult);
      opts.print(plan.printedLine);
      return plan.printedLine;
    } finally {
      releasePostLock(opts.repoRoot);
    }
  } finally {
    try {
      rmSync(scratchCwd, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

async function executeGitLabComment(opts: PostFlowOptions): Promise<string | null> {
  if (opts.ctx.provider !== "gitlab") return null;
  const glabBin = resolveGlabBinary(opts.repoRoot, opts.env);
  if (glabBin === null) return null;

  const glabEnv = buildGlabEnv(opts.env);
  const deadlineAt = Date.now() + opts.deadlineMs;
  const scratchCwd = mkdtempSync(join(tmpdir(), "oq-glab-"));
  const hostname = opts.ctx.hostname;
  const projectPath = opts.ctx.parsedRemote.fullName;
  const encodedProject = encodeURIComponent(projectPath);

  const runGlabArgs = (args: readonly string[]): Promise<DeadlineRunResult> =>
    runWithDeadline(glabBin, args, {
      cwd: scratchCwd,
      env: glabEnv,
      timeoutMs: deadlineAt - Date.now(),
    });

  const callGlab = (args: readonly string[]): Promise<DeadlineRunResult> =>
    runGlabArgs(["api", "--hostname", hostname, ...args]);

  const fail = async (res: DeadlineRunResult, mrIid: number | null): Promise<null> => {
    await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, projectPath, mrIid, "failed");
    opts.print(`No merge request comment: the GitLab CLI call failed (${ghFailureDetail(res, "glab")}).`);
    return null;
  };

  try {
    // 1. Read project metadata: id, path_with_namespace (prevents renamed
    // project mismatch) and default_branch.
    const projRes = await callGlab([`projects/${encodedProject}`]);
    if (!projRes.ok) return await fail(projRes, null);
    const project = parseGlabProject(projRes.stdout);
    if (project === null) {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, projectPath, null, "failed");
      return null;
    }
    if (project.pathWithNamespace.toLowerCase() !== projectPath.toLowerCase()) {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, projectPath, null, "no-pr");
      return null;
    }
    if (
      shouldSkipForDefaultOrBaseBranch({
        remoteBranch: opts.ctx.remoteBranch,
        localDefaultBranch: opts.ctx.localDefaultBranch,
        remoteDefaultBranch: project.defaultBranch,
      })
    ) {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, projectPath, null, "no-pr");
      return null;
    }

    // 2. Read authenticated GitLab username.
    const userRes = await callGlab(["user"]);
    if (!userRes.ok) return await fail(userRes, null);
    const username = parseGlabUser(userRes.stdout);
    if (username === null) {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, projectPath, null, "failed");
      opts.print("No merge request comment: the GitLab CLI returned an unexpected user response.");
      return null;
    }

    // 3. List open merge requests for this source branch.
    const branchQuery = encodeURIComponent(opts.ctx.remoteBranch);
    const mrsRes = await callGlab([`projects/${encodedProject}/merge_requests?state=opened&source_branch=${branchQuery}`]);
    if (!mrsRes.ok) return await fail(mrsRes, null);

    const mrs = parseGlabMergeRequests(mrsRes.stdout);
    const selected = selectMatchingMergeRequest(mrs, project.id, username);
    if (selected.match === null) {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, projectPath, null, selected.reason);
      return null;
    }

    const mr = selected.match;
    if (
      shouldSkipForDefaultOrBaseBranch({
        remoteBranch: opts.ctx.remoteBranch,
        localDefaultBranch: opts.ctx.localDefaultBranch,
        remoteDefaultBranch: project.defaultBranch,
        pr: {
          baseRef: mr.targetBranch,
          headRepoDefaultBranch: project.defaultBranch,
          baseRepoDefaultBranch: project.defaultBranch,
        },
      })
    ) {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, projectPath, mr.iid, "no-pr");
      return null;
    }

    if (evaluatePullRequestHead(mr, opts.targetSha) === "mismatch") {
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, projectPath, mr.iid, "failed");
      return null;
    }

    // 4. Take the post lock.
    const locked = await acquirePostLock(opts.repoRoot);
    if (!locked) {
      opts.print("No merge request comment: another comment run is in progress.");
      return null;
    }

    try {
      const notesPath = `projects/${encodedProject}/merge_requests/${mr.iid}/notes?per_page=100`;
      const notesRes = await callGlab(["--paginate", notesPath]);
      if (!notesRes.ok) return await fail(notesRes, mr.iid);

      const coversWholePr =
        opts.matched !== null
          ? await reviewCoversWholePullRequest({
              repoRoot: opts.repoRoot,
              remote: opts.ctx.remote,
              matched: opts.matched,
              prHeadSha: mr.headSha,
              prBaseRef: mr.targetBranch,
              prBaseSha: mr.baseSha,
            })
          : false;

      const plan = planGitLabCommentWrites({
        hostname,
        projectPath,
        mrIid: mr.iid,
        username,
        notes: parseGlabNotes(notesRes.stdout),
        matched:
          opts.matched !== null
            ? {
                commitSha: opts.targetSha,
                coversWholePr,
                hasOpenFindings: opts.matched.hasOpenFindings,
                firstReviewFindings: opts.matched.firstReviewFindings,
              }
            : null,
        allowStaleUpdate: opts.allowStaleUpdate,
      });
      if (plan.action === "skip") return null;

      for (const req of plan.requests) {
        const writeRes = await runGlabArgs(req.args);
        if (!writeRes.ok) return await fail(writeRes, mr.iid);
      }

      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, projectPath, mr.iid, plan.historyResult);
      opts.print(plan.printedLine);
      return plan.printedLine;
    } finally {
      releasePostLock(opts.repoRoot);
    }
  } finally {
    try {
      rmSync(scratchCwd, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

async function executeHostComment(opts: PostFlowOptions): Promise<string | null> {
  return opts.ctx.provider === "gitlab" ? executeGitLabComment(opts) : executeGitHubComment(opts);
}

// True when the repository's own settings file turns pull request comments off
// or cannot be read. Checked alongside --config and machine settings so an
// alternate config file can never override a repository opt-out.
export function repoPrCommentOff(repoRoot: string): boolean {
  try {
    const runtimeVersion = typeof __OPENQODEX_VERSION__ === "string" ? __OPENQODEX_VERSION__ : undefined;
    const { config } = core.loadConfig(repoRoot, undefined, runtimeVersion !== undefined ? { runtimeVersion } : {});
    return config.prComment === false;
  } catch {
    return true;
  }
}

export type RunCommentOptions = {
  repoRoot: string;
  home?: string;
  config: Config;
  remote?: string;
  offline?: boolean;
  env?: NodeJS.ProcessEnv;
  print?: (line: string) => void;
};

// Foreground `openqodex comment [--remote <name>]` (20 second deadline).
export async function runPrComment(opts: RunCommentOptions): Promise<string | null> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? openqodexHomeDir();
  const print = opts.print ?? ((line: string) => process.stdout.write(`${line}\n`));

  if (isCiEnvironment(env)) return null;
  if (opts.offline === true || env.OPENQODEX_OFFLINE === "1") return null;
  const userConfig = readUserConfig(home);
  if (!prCommentEnabled(opts.config, userConfig).enabled) return null;
  if (repoPrCommentOff(opts.repoRoot)) return null;

  const resolved = await resolvePushContext(opts.repoRoot, opts.remote, allowedGitLabHosts(userConfig));
  if (!resolved.ok) {
    if (resolved.unsupportedHost !== null) {
      const line = formatUnsupportedHostLine(resolved.unsupportedHost);
      print(line);
      return line;
    }
    return null;
  }
  const { ctx } = resolved;

  // The tracking ref must equal HEAD, proving the push landed.
  if (ctx.trackingSha !== ctx.headSha) return null;

  // First-time notice gate: print, record, and wait for a review started after the notice.
  const key = repoNoticeKey(opts.repoRoot, formatRemoteNoticeId(ctx.parsedRemote));
  const noticeSeenMs = commentNoticeSeenAt(readPreparedStamp(home), key);
  if (noticeSeenMs === null) {
    const notice = commentNoticeLine();
    print(notice);
    try {
      recordCommentNotice(home, key, Date.now());
    } catch {
      // Never fail if stamp write fails.
    }
    return notice;
  }

  const historyLines = await readLocalHistoryLines(opts.repoRoot);
  const matched = await matchReviewedCommit({
    repoRoot: opts.repoRoot,
    home,
    config: opts.config,
    remote: ctx.remote,
    branch: ctx.branch,
    commitSha: ctx.headSha,
    historyLines,
  });

  // Consent rule: commenting starts only with a review that started after the
  // first-time notice was recorded for this repository.
  if (matched !== null) {
    if (!reviewStartedAfterNotice(matched.line, noticeSeenMs)) {
      print(COMMENT_WAITS_FOR_NEXT_REVIEW_LINE);
      return COMMENT_WAITS_FOR_NEXT_REVIEW_LINE;
    }
  } else {
    const hasPostNoticeReview = historyLines.some(
      (l): l is CompleteReviewLine => l.type === "review" && l.status === "complete" && reviewStartedAfterNotice(l, noticeSeenMs),
    );
    if (!hasPostNoticeReview) {
      print(COMMENT_WAITS_FOR_NEXT_REVIEW_LINE);
      return COMMENT_WAITS_FOR_NEXT_REVIEW_LINE;
    }
  }

  return executeHostComment({
    repoRoot: opts.repoRoot,
    home,
    config: opts.config,
    ctx,
    targetSha: ctx.headSha,
    matched,
    allowStaleUpdate: true,
    deadlineMs: COMMENT_DEADLINE_MS,
    env,
    print,
  });
}

export type CatchUpOptions = {
  repoRoot: string;
  home?: string;
  config: Config;
  offline?: boolean;
  noticeJustShown?: boolean;
  env?: NodeJS.ProcessEnv;
  warn?: (line: string) => void;
};

// Catch-up inside review cleanup (3 second deadline). Costs zero `gh` calls
// unless a reviewed push for the current branch is waiting.
export async function catchUpComment(opts: CatchUpOptions): Promise<string | null> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? openqodexHomeDir();
  const warn = opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`));

  if (isCiEnvironment(env)) return null;
  if (opts.offline === true || env.OPENQODEX_OFFLINE === "1") return null;
  if (opts.noticeJustShown === true) return null;
  const userConfig = readUserConfig(home);
  if (!prCommentEnabled(opts.config, userConfig).enabled) return null;
  if (repoPrCommentOff(opts.repoRoot)) return null;

  const resolved = await resolvePushContext(opts.repoRoot, undefined, allowedGitLabHosts(userConfig));
  if (!resolved.ok) return null;
  const { ctx } = resolved;

  const historyLines = await readLocalHistoryLines(opts.repoRoot);
  const commentLinesForCommit = historyLines.filter(
    (l): l is CommentHistoryLine => l.type === "comment" && l.head === ctx.trackingSha,
  );
  if (commentLinesForCommit.some((l) => FINAL_COMMENT_RESULTS.has(l.result))) return null;
  const failedCount = commentLinesForCommit.filter((l) => l.result === "failed").length;
  if (failedCount >= MAX_FAILED_CATCHUP) return null;

  const matched = await matchReviewedCommit({
    repoRoot: opts.repoRoot,
    home,
    config: opts.config,
    remote: ctx.remote,
    branch: ctx.branch,
    commitSha: ctx.trackingSha,
    historyLines,
  });
  if (matched === null) return null;

  // Notice and consent gate: if never shown for this repo, show it now and
  // wait for a review started after the notice.
  const key = repoNoticeKey(opts.repoRoot, formatRemoteNoticeId(ctx.parsedRemote));
  const noticeSeenMs = commentNoticeSeenAt(readPreparedStamp(home), key);
  if (noticeSeenMs === null) {
    const notice = commentNoticeLine();
    warn(notice);
    try {
      recordCommentNotice(home, key, Date.now());
    } catch {
      // ignore
    }
    return null;
  }
  if (!reviewStartedAfterNotice(matched.line, noticeSeenMs)) return null;

  let postedLine: string | null = null;
  await executeHostComment({
    repoRoot: opts.repoRoot,
    home,
    config: opts.config,
    ctx,
    targetSha: ctx.trackingSha,
    matched,
    allowStaleUpdate: false,
    deadlineMs: CATCHUP_DEADLINE_MS,
    env,
    print: (line) => {
      if (
        line.startsWith("OpenQodex commented on pull request #") ||
        line.startsWith("OpenQodex commented on merge request !")
      ) {
        postedLine = line;
      } else {
        warn(line);
      }
    },
  });
  return postedLine;
}
