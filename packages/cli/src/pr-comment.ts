// Pull request comment (P6): `openqodex comment` and review cleanup catch-up.
//
// Posts or edits at most one comment per pull request (found by a hidden
// marker), only on GitHub, only when base and head repositories both equal the
// pushed repository, only after the first-time notice has been shown for that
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
  hasSeenCommentNotice,
  readPreparedStamp,
  recordCommentNotice,
  repoNoticeKey,
} from "./prepare.js";
import { readHomeReceipt } from "./receipts.js";
import { isCiEnvironment } from "./reviewers/list.js";
import { prCommentEnabled, readUserConfig } from "./user-config.js";

export const COMMENT_MARKER = "<!-- openqodex:local-check -->";
export const COMMENT_FOOTER = "A note from the author's own machine, not a CI check.";

const COMMENT_DEADLINE_MS = 20_000;
const CATCHUP_DEADLINE_MS = 3_000;
const LOCK_STALE_MS = 60_000;
const MAX_CANDIDATE_REVIEWS = 5;
const MAX_FAILED_CATCHUP = 3;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MONTH_FILE = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/;
const LOCK_REL_PATH = `${HISTORY_REL_DIR}/post.lock`;
const FINAL_COMMENT_RESULTS = new Set<CommentHistoryResult>(["posted", "edited", "no-pr", "fork"]);

const SAFE_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type CommentTextInput =
  | { kind: "clean"; commitSha: string }
  | { kind: "found-then-clean"; commitSha: string; firstIssues: number }
  | { kind: "findings-open"; commitSha: string }
  | { kind: "later-unreviewed"; previousCommit: string | null };

export function formatCommentBody(input: CommentTextInput): string {
  let line: string;
  if (input.kind === "clean") {
    line = `Checked with OpenQodex before push. The review of commit ${input.commitSha.slice(0, 7)} found no issues.`;
  } else if (input.kind === "found-then-clean") {
    const word = input.firstIssues === 1 ? "issue" : "issues";
    line = `Checked with OpenQodex before push. The first review on this branch found ${input.firstIssues} ${word}. The review of commit ${input.commitSha.slice(0, 7)} found none.`;
  } else if (input.kind === "findings-open") {
    line = `Commit ${input.commitSha.slice(0, 7)} was checked with OpenQodex.`;
  } else if (input.previousCommit !== null && /^[0-9a-f]{7,40}$/i.test(input.previousCommit)) {
    line = `Commit ${input.previousCommit.slice(0, 7)} was checked with OpenQodex. Later commits were not.`;
  } else {
    line = "An earlier commit was checked with OpenQodex. Later commits were not.";
  }
  return `${COMMENT_MARKER}\n${line}\n\n${COMMENT_FOOTER}`;
}

export function extractCheckedCommit(body: string): string | null {
  const m = /\b(?:review of commit|Commit) ([0-9a-f]{7,40})\b/i.exec(body);
  return m !== null ? m[1]!.slice(0, 7).toLowerCase() : null;
}

export function formatPostedLine(prNumber: number, repoFullName: string): string {
  return `OpenQodex commented on pull request #${prNumber} in ${repoFullName}. To stop it, set pr_comment: off in ~/.openqodex/config.yaml.`;
}

export type ParsedGitHubRemote = {
  host: string;
  owner: string;
  name: string;
  fullName: string;
};

function validateRemoteParts(host: string, owner: string, rawName: string): ParsedGitHubRemote | null {
  const name = rawName.endsWith(".git") ? rawName.slice(0, -4) : rawName;
  if (!SAFE_PART.test(host) || !SAFE_PART.test(owner) || !SAFE_PART.test(name)) return null;
  if (host === ".." || owner === ".." || name === ".." || host.includes("..") || owner.includes("..") || name.includes("..")) {
    return null;
  }
  return { host, owner, name, fullName: `${owner}/${name}` };
}

// Parses https://, ssh:// and git@host: remote URLs into host, owner and name.
export function parseGitHubRemoteUrl(raw: string): ParsedGitHubRemote | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  if (trimmed.startsWith("https://") || trimmed.startsWith("ssh://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (url.search !== "" || url.hash !== "") return null;
    if (url.protocol === "https:" && (url.username !== "" || url.password !== "")) return null;
    const parts = url.pathname.replace(/^\/+|\/+$/g, "").split("/");
    if (parts.length !== 2) return null;
    return validateRemoteParts(url.hostname, parts[0]!, parts[1]!);
  }

  // SCP-like SSH form: git@host:owner/name(.git)
  const scp = /^[^@\s/]+@([^:\s/]+):([^/\s]+)\/([^/\s]+?)\/?$/.exec(trimmed);
  if (scp !== null) {
    return validateRemoteParts(scp[1]!, scp[2]!, scp[3]!);
  }

  return null;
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

export type GhPull = {
  number: number;
  userLogin: string;
  headSha: string;
  headRepoFullName: string | null;
  baseRepoFullName: string | null;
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
    const headSha = head !== null && typeof head.sha === "string" ? head.sha.trim() : "";
    if (user === "" || headSha === "") continue;
    const headRepo = head !== null && isRecord(head.repo) && typeof head.repo.full_name === "string" ? head.repo.full_name.trim() : null;
    const baseRepo = base !== null && isRecord(base.repo) && typeof base.repo.full_name === "string" ? base.repo.full_name.trim() : null;
    out.push({
      number: item.number,
      userLogin: user,
      headSha,
      headRepoFullName: headRepo,
      baseRepoFullName: baseRepo,
    });
  }
  return out;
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

// Strict environment allow list for `gh`: drops GH_REPO, GH_HOST, GH_DEBUG,
// GH_BROWSER, GH_EDITOR and every GIT_* variable. Token variables are passed
// through by name without ever inspecting or logging their values.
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
  // Token variables (passed by name, never read)
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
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

type PushContext = {
  branch: string;
  remote: string;
  remoteBranch: string;
  headSha: string;
  trackingSha: string;
  parsedRemote: ParsedGitHubRemote;
};

async function gitStdout(repoRoot: string, args: string[]): Promise<string | null> {
  const res = await safeGit(repoRoot, args);
  if (res.code !== 0) return null;
  const text = res.stdout.toString("utf8").trim();
  return text === "" ? null : text;
}

async function resolvePushContext(repoRoot: string, explicitRemote?: string): Promise<PushContext | null> {
  const branch = await gitStdout(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (branch === null) return null;
  const headSha = await gitStdout(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (headSha === null) return null;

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
  if (remote === "") return null;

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
    if (exists === null) return null;
    remoteBranch = branch;
    trackingRef = candidateRef;
  } else {
    return null;
  }

  const trackingSha = await gitStdout(repoRoot, ["rev-parse", "--verify", "--quiet", trackingRef]);
  if (trackingSha === null) return null;

  // Skip when the branch is the remote's default branch.
  const defaultHead = await gitStdout(repoRoot, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
  const prefix = `refs/remotes/${remote}/`;
  if (defaultHead !== null && defaultHead.startsWith(prefix) && defaultHead.slice(prefix.length) === remoteBranch) {
    return null;
  }

  const remoteUrl = await gitStdout(repoRoot, ["remote", "get-url", "--push", "--", remote]);
  if (remoteUrl === null) return null;
  const parsedRemote = parseGitHubRemoteUrl(remoteUrl);
  if (parsedRemote === null) return null;

  return { branch, remote, remoteBranch, headSha, trackingSha, parsedRemote };
}

function ghFailureDetail(res: DeadlineRunResult): string {
  if (res.timedOut) return "timed out";
  if (res.code !== null) return `exit ${res.code}`;
  return "could not run gh";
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
  const ghBin = resolveGhBinary(opts.repoRoot, opts.env);
  if (ghBin === null) return null;

  const ghEnv = buildGhEnv(opts.env);
  const deadlineAt = Date.now() + opts.deadlineMs;
  const scratchCwd = mkdtempSync(join(tmpdir(), "oq-gh-"));

  const callGh = (args: readonly string[]): Promise<DeadlineRunResult> =>
    runWithDeadline(ghBin, ["api", "--hostname", opts.ctx.parsedRemote.host, ...args], {
      cwd: scratchCwd,
      env: ghEnv,
      timeoutMs: deadlineAt - Date.now(),
    });

  const fail = async (res: DeadlineRunResult, prNumber: number | null): Promise<null> => {
    await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, prNumber, "failed");
    opts.print(`No pull request comment: the GitHub CLI call failed (${ghFailureDetail(res)}).`);
    return null;
  };

  try {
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
    // Never comment on a pull request whose head differs from the pushed commit we checked.
    if (pr.headSha !== opts.targetSha) return null;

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

      const markerComments = findMarkerComments(parseGhComments(commentsRes.stdout), login);

      let body: string;
      if (opts.matched !== null) {
        if (opts.matched.hasOpenFindings) {
          body = formatCommentBody({ kind: "findings-open", commitSha: opts.targetSha });
        } else if (opts.matched.firstReviewFindings > 0) {
          body = formatCommentBody({
            kind: "found-then-clean",
            commitSha: opts.targetSha,
            firstIssues: opts.matched.firstReviewFindings,
          });
        } else {
          body = formatCommentBody({ kind: "clean", commitSha: opts.targetSha });
        }
      } else {
        // No matching review: only `comment` updates an existing marker comment.
        if (!opts.allowStaleUpdate || markerComments.length === 0) return null;
        if (markerComments.every((c) => c.body.includes("Later commits were not."))) return null;
        const previousCommit = extractCheckedCommit(markerComments[0]!.body);
        body = formatCommentBody({ kind: "later-unreviewed", previousCommit });
      }

      if (markerComments.length > 0) {
        for (const existing of markerComments) {
          const patchPath = `repos/${opts.ctx.parsedRemote.owner}/${opts.ctx.parsedRemote.name}/issues/comments/${existing.id}`;
          const patchRes = await callGh(["--method", "PATCH", patchPath, "-f", `body=${body}`]);
          if (!patchRes.ok) return await fail(patchRes, pr.number);
        }
        await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, pr.number, "edited");
        const line = formatPostedLine(pr.number, opts.ctx.parsedRemote.fullName);
        opts.print(line);
        return line;
      }

      const postRes = await callGh(["--method", "POST", commentsPath, "-f", `body=${body}`]);
      if (!postRes.ok) return await fail(postRes, pr.number);
      await recordCommentSafely(opts.repoRoot, opts.env, opts.targetSha, opts.ctx.parsedRemote.fullName, pr.number, "posted");
      const line = formatPostedLine(pr.number, opts.ctx.parsedRemote.fullName);
      opts.print(line);
      return line;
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
  if (!prCommentEnabled(opts.config, readUserConfig(home)).enabled) return null;

  const ctx = await resolvePushContext(opts.repoRoot, opts.remote);
  if (ctx === null) return null;

  // The tracking ref must equal HEAD, proving the push landed.
  if (ctx.trackingSha !== ctx.headSha) return null;

  // First-time notice gate: print, record, and wait until the next run before posting.
  const key = repoNoticeKey(opts.repoRoot);
  if (!hasSeenCommentNotice(readPreparedStamp(home), key)) {
    const notice = commentNoticeLine();
    print(notice);
    try {
      recordCommentNotice(home, key);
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

  return executeGitHubComment({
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
  if (!prCommentEnabled(opts.config, readUserConfig(home)).enabled) return null;

  const ctx = await resolvePushContext(opts.repoRoot);
  if (ctx === null) return null;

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

  // Notice gate: if never shown for this repo, show it now and post only next run.
  const key = repoNoticeKey(opts.repoRoot);
  if (!hasSeenCommentNotice(readPreparedStamp(home), key)) {
    const notice = commentNoticeLine();
    warn(notice);
    try {
      recordCommentNotice(home, key);
    } catch {
      // ignore
    }
    return null;
  }

  let postedLine: string | null = null;
  await executeGitHubComment({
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
      if (line.startsWith("OpenQodex commented on pull request #")) postedLine = line;
      else warn(line);
    },
  });
  return postedLine;
}
