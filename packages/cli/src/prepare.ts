// Prepare step at the start of every review and inside init:
//  - One machine stamp: ~/.openqodex/prepared.json (0600, home guard).
//  - Machine upgrade housekeeping (previously the detached __post-upgrade
//    helper): runs only when started by the launcher on runtime/current's
//    version and the stamp names another version; takes the install lock with
//    wait 0; retries up to 3 times on failure, then prints once and stops.
//  - History ignore line: ensures .openqodex/.gitignore ignores reviews/history/
//    when missing, with 0 git spawns and 0 writes on the normal path.
//  - Reviewer config fill-in (Option B): returns early on an in-memory check.
//  - First-time PR comment notice: keyed by git common dir and push remote in
//    prepared.json so linked worktrees share one notice and a different
//    repository cloned into the same folder gets its own notice; 0 git spawns
//    and 0 writes once seen.
//
// A failure in prepare warns once and never changes a review's exit code.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { CONFIG_MAX_BYTES, STATE_DIR, highEffortNote, readRepoFile, repoStat, safeGit, type ReviewerEntry } from "@openqodex/core";
import type { ReviewerDriver } from "@openqodex/review";
import { AGENTS } from "./agents/detect.js";
import { readText, sha256 } from "./agents/files.js";
import { supportsConfigHooks } from "./agents/git.js";
import { Guard, homeGuard } from "./agents/guarded-fs.js";
import { claudeHome, codexHome, gooseHome } from "./agents/homes.js";
import { BoundaryError, withBoundary } from "./agents/lock.js";
import { ownedFile, planInstall, type Ctx } from "./agents/plan.js";
import { loadRecord, recordPath, saveRecord, serialize, type InstallRecord } from "./agents/record.js";
import { targetsFor } from "./agents/targets.js";
import { planGitConfigHook } from "./commands/hook.js";
import { ensureHistoryIgnored, historyMonthPath } from "./history.js";
import { activeVersion, launcherPath, launcherRunner, launcherStarted, openqodexHomeDir } from "./launcher.js";
import { machineDrivers } from "./reviewers/allowed.js";
import { autoFillRepoConfig, isCiEnvironment, needsReviewerFill } from "./reviewers/list.js";
import { prCommentEnabled, readUserConfig } from "./user-config.js";

export const PR_COMMENT_SINCE = "0.30.0";
export const PREPARE_MAX_ATTEMPTS = 3;
export const PREPARE_CAP_LINE = "OpenQodex could not finish the upgrade housekeeping after 3 tries. Run openqodex init to retry.";

const STAMP_FILE = "prepared.json";
const MAX_STAMP_BYTES = 256 * 1024;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const SAFE_REMOTE_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type ParsedGitHubRemote = {
  host: string;
  owner: string;
  name: string;
  fullName: string;
  port?: string | null;
};

function validateHost(host: string): string | null {
  const normalizedHost = host.toLowerCase();
  if (!SAFE_REMOTE_PART.test(normalizedHost) || normalizedHost === ".." || normalizedHost.includes("..")) return null;
  return normalizedHost;
}

function validateRemoteParts(host: string, owner: string, rawName: string): ParsedGitHubRemote | null {
  const normalizedHost = validateHost(host);
  if (normalizedHost === null) return null;
  const name = rawName.endsWith(".git") ? rawName.slice(0, -4) : rawName;
  if (!SAFE_REMOTE_PART.test(owner) || !SAFE_REMOTE_PART.test(name)) return null;
  if (owner === ".." || name === ".." || owner.includes("..") || name.includes("..")) {
    return null;
  }
  return { host: normalizedHost, owner, name, fullName: `${owner}/${name}` };
}

function validateGitLabParts(host: string, rawParts: string[], port: string | null): ParsedGitHubRemote | null {
  const normalizedHost = validateHost(host);
  if (normalizedHost === null || normalizedHost === "github.com") return null;
  if (rawParts.length < 2) return null;
  const parts = rawParts.map((part, idx) => (idx === rawParts.length - 1 && part.endsWith(".git") ? part.slice(0, -4) : part));
  for (const part of parts) {
    if (!SAFE_REMOTE_PART.test(part) || part === ".." || part.includes("..")) return null;
  }
  const owner = parts.slice(0, -1).join("/");
  const name = parts[parts.length - 1]!;
  return { host: normalizedHost, owner, name, fullName: `${owner}/${name}`, ...(port !== null ? { port } : {}) };
}

// Parses https://, ssh:// and git@host: remote URLs into host, owner and name.
export function parseRemoteUrl(raw: string): ParsedGitHubRemote | null {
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

// Parses GitLab remote URLs (gitlab.com and self-hosted hosts), including
// nested subgroup paths like group/subgroup/project and optional HTTPS ports.
// Refuses github.com and local paths.
export function parseGitLabRemoteUrl(raw: string): ParsedGitHubRemote | null {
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
    const parts = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter((p) => p !== "");
    const port = url.protocol === "https:" && url.port !== "" ? url.port : null;
    return validateGitLabParts(url.hostname, parts, port);
  }

  // SCP-like SSH form: git@host:group[/subgroup...]/project(.git)
  const scp = /^[^@\s/]+@([^:\s/]+):([^\s]+?)\/?$/.exec(trimmed);
  if (scp !== null) {
    const parts = scp[2]!.replace(/^\/+|\/+$/g, "").split("/").filter((p) => p !== "");
    return validateGitLabParts(scp[1]!, parts, null);
  }

  return null;
}

export function formatRemoteNoticeId(remote: Pick<ParsedGitHubRemote, "host" | "owner" | "name">): string {
  return `${remote.host.toLowerCase()}/${remote.owner.toLowerCase()}/${remote.name.toLowerCase()}`;
}

export type PreparedNotice = { hash: string; seen_at: string; [key: string]: unknown };

export type PreparedStamp = {
  v: number;
  version: string | null;
  attempts: number;
  attempt_version?: string;
  swept_at: string | null;
  notices: PreparedNotice[];
  high_effort_notices?: PreparedNotice[];
  [key: string]: unknown;
};

export function emptyPreparedStamp(): PreparedStamp {
  return { v: 1, version: null, attempts: 0, swept_at: null, notices: [] };
}

export function preparedStampPath(home: string): string {
  return join(home, STAMP_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPreparedStamp(home: string): PreparedStamp {
  try {
    const buf = homeGuard(home).read(preparedStampPath(home), MAX_STAMP_BYTES);
    if (buf === null) return emptyPreparedStamp();
    const parsed: unknown = JSON.parse(buf.toString("utf8"));
    if (!isRecord(parsed)) return emptyPreparedStamp();
    const v = typeof parsed.v === "number" && Number.isInteger(parsed.v) && parsed.v >= 1 ? parsed.v : 1;
    const notices: PreparedNotice[] = Array.isArray(parsed.notices)
      ? parsed.notices.filter(isRecord).flatMap((entry) =>
          typeof entry.hash === "string" && typeof entry.seen_at === "string"
            ? [{ ...entry, hash: entry.hash, seen_at: entry.seen_at }]
            : [],
        )
      : [];
    const highEffortNotices: PreparedNotice[] | undefined = Array.isArray(parsed.high_effort_notices)
      ? parsed.high_effort_notices.filter(isRecord).flatMap((entry) =>
          typeof entry.hash === "string" && typeof entry.seen_at === "string"
            ? [{ ...entry, hash: entry.hash, seen_at: entry.seen_at }]
            : [],
        )
      : undefined;
    const attempts =
      typeof parsed.attempts === "number" && Number.isInteger(parsed.attempts) && parsed.attempts >= 0
        ? parsed.attempts
        : 0;
    const attemptVersion = typeof parsed.attempt_version === "string" ? parsed.attempt_version : undefined;
    const out: PreparedStamp = {
      ...parsed,
      v,
      version: typeof parsed.version === "string" ? parsed.version : null,
      attempts,
      swept_at: typeof parsed.swept_at === "string" ? parsed.swept_at : null,
      notices,
    };
    if (highEffortNotices !== undefined) out.high_effort_notices = highEffortNotices;
    else delete out.high_effort_notices;
    if (attemptVersion !== undefined) out.attempt_version = attemptVersion;
    else delete out.attempt_version;
    return out;
  } catch {
    return emptyPreparedStamp();
  }
}

export function writePreparedStamp(home: string, stamp: PreparedStamp): void {
  const text = `${JSON.stringify(stamp, null, 2)}\n`;
  homeGuard(home).write(preparedStampPath(home), text, { mode: 0o600, folderMode: 0o700 });
}

export function commentNoticeLine(): string {
  return `OpenQodex will comment once on your pull requests to say a commit was checked. To stop it, set review.pr_comment: off in .openqodex/config.yaml, or pr_comment: off in ~/.openqodex/config.yaml (version ${PR_COMMENT_SINCE} or newer).`;
}

function firstLine(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.split("\n")[0] ?? "unknown error";
}

type GitDirs = { gitDir: string | null; commonDir: string };

// Resolves the repository's git directory and common git directory without
// spawning git on regular checkouts and linked worktrees. Falls back to
// `git rev-parse --git-common-dir` only when .git has an unusual shape.
function resolveGitDirs(repoRoot: string): GitDirs {
  try {
    const dotGit = join(repoRoot, ".git");
    const st = lstatSync(dotGit);
    if (st.isDirectory()) {
      const real = realpathSync(dotGit);
      return { gitDir: real, commonDir: real };
    }
    if (st.isFile()) {
      const content = readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match !== null) {
        const rawDir = match[1]!.trim();
        const gitDir = realpathSync(isAbsolute(rawDir) ? rawDir : resolve(repoRoot, rawDir));
        const commonFile = join(gitDir, "commondir");
        if (existsSync(commonFile)) {
          const commonRel = readFileSync(commonFile, "utf8").trim();
          if (commonRel !== "") {
            const commonPath = isAbsolute(commonRel) ? commonRel : resolve(gitDir, commonRel);
            return { gitDir, commonDir: realpathSync(commonPath) };
          }
        }
        return { gitDir, commonDir: gitDir };
      }
    }
  } catch {
    // Fall through to git.
  }
  const r = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: repoRoot, encoding: "utf8" });
  if (r.status === 0) {
    const raw = r.stdout.trim();
    if (raw !== "") {
      const resolved = isAbsolute(raw) ? raw : resolve(repoRoot, raw);
      try {
        const real = realpathSync(resolved);
        return { gitDir: null, commonDir: real };
      } catch {
        return { gitDir: null, commonDir: resolved };
      }
    }
  }
  try {
    return { gitDir: null, commonDir: realpathSync(repoRoot) };
  } catch {
    return { gitDir: null, commonDir: resolve(repoRoot) };
  }
}

function unquoteGitConfigValue(raw: string): string {
  let out = "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === "#" || ch === ";")) break;
    out += ch;
  }
  return out.trim();
}

type GitConfigRemotes = {
  remotes: Map<string, { url?: string; pushurl?: string }>;
  branches: Map<string, { remote?: string; pushRemote?: string }>;
  pushDefault?: string;
};

function parseGitConfigRemotes(text: string, state: GitConfigRemotes): void {
  let section = "";
  let subsection: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[")) {
      const header = /^\[\s*([A-Za-z0-9-]+)(?:\s+"((?:\\.|[^"\\])*)")?\s*\]/.exec(trimmed);
      if (header !== null) {
        section = header[1]!.toLowerCase();
        subsection = header[2] !== undefined ? header[2]!.replace(/\\(.)/g, "$1") : null;
      } else {
        section = "";
        subsection = null;
      }
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const val = unquoteGitConfigValue(trimmed.slice(eq + 1));
    if (val === "") continue;

    if (section === "remote" && subsection !== null) {
      let entry = state.remotes.get(subsection);
      if (entry === undefined) {
        entry = {};
        state.remotes.set(subsection, entry);
      }
      if (key === "pushurl" && entry.pushurl === undefined) entry.pushurl = val;
      else if (key === "url" && entry.url === undefined) entry.url = val;
    } else if (section === "remote" && subsection === null) {
      if (key === "pushdefault") state.pushDefault = val;
    } else if (section === "branch" && subsection !== null) {
      let entry = state.branches.get(subsection);
      if (entry === undefined) {
        entry = {};
        state.branches.set(subsection, entry);
      }
      if (key === "pushremote") entry.pushRemote = val;
      else if (key === "remote") entry.remote = val;
    }
  }
}

function readSmallText(path: string, maxBytes: number): string | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

// Reads the push remote's host/owner/name directly from git metadata with zero
// git spawns. Returns null when the repository has no parsed remote.
function resolveRepoRemoteId(dirs: GitDirs): string | null {
  const state: GitConfigRemotes = { remotes: new Map(), branches: new Map() };
  const commonConfig = readSmallText(join(dirs.commonDir, "config"), MAX_GIT_CONFIG_BYTES);
  if (commonConfig !== null) parseGitConfigRemotes(commonConfig, state);
  if (dirs.gitDir !== null && dirs.gitDir !== dirs.commonDir) {
    const worktreeConfig = readSmallText(join(dirs.gitDir, "config.worktree"), MAX_GIT_CONFIG_BYTES);
    if (worktreeConfig !== null) parseGitConfigRemotes(worktreeConfig, state);
  }
  if (state.remotes.size === 0) return null;

  let branch: string | null = null;
  const headPath = join(dirs.gitDir ?? dirs.commonDir, "HEAD");
  const headText = readSmallText(headPath, 4096);
  if (headText !== null) {
    const match = /^ref:\s*refs\/heads\/(.+)$/m.exec(headText.trim());
    if (match !== null) branch = match[1]!.trim();
  }

  const branchEntry = branch !== null ? state.branches.get(branch) : undefined;
  const candidates = [branchEntry?.pushRemote, state.pushDefault, branchEntry?.remote, "origin"];
  let remoteName: string | null = null;
  for (const name of candidates) {
    if (name !== undefined && state.remotes.has(name)) {
      remoteName = name;
      break;
    }
  }
  if (remoteName === null && state.remotes.size === 1) {
    remoteName = state.remotes.keys().next().value ?? null;
  }
  if (remoteName === null) return null;

  const entry = state.remotes.get(remoteName);
  const rawUrl = entry?.pushurl ?? entry?.url;
  if (rawUrl === undefined) return null;
  const parsed = parseRemoteUrl(rawUrl) ?? parseGitLabRemoteUrl(rawUrl);
  return parsed !== null ? formatRemoteNoticeId(parsed) : null;
}

// Stable repository key shared across all linked worktrees of one repository
// and bound to the push remote's host/owner/name so a different repository
// cloned into the same folder gets its own notice.
export function repoNoticeKey(repoRoot: string, remoteId?: string | null): string {
  const dirs = resolveGitDirs(repoRoot);
  const resolvedRemote = remoteId === undefined ? resolveRepoRemoteId(dirs) : remoteId;
  const raw = resolvedRemote !== null ? `${dirs.commonDir}\0${resolvedRemote}` : dirs.commonDir;
  return createHash("sha256").update(raw).digest("hex");
}

export function commentNoticeSeenAt(stamp: PreparedStamp, key: string): number | null {
  const entry = stamp.notices.find((item) => item.hash === key);
  if (entry === undefined) return null;
  const ms = Date.parse(entry.seen_at);
  return Number.isFinite(ms) ? ms : null;
}

export function hasSeenCommentNotice(stamp: PreparedStamp, key: string): boolean {
  return commentNoticeSeenAt(stamp, key) !== null;
}

export function recordCommentNotice(home: string, key: string, now = Date.now()): void {
  const stamp = readPreparedStamp(home);
  const at = new Date(now).toISOString();
  const nextNotices = stamp.notices.filter((entry) => entry.hash !== key);
  nextNotices.push({ hash: key, seen_at: at });
  writePreparedStamp(home, { ...stamp, notices: nextNotices });
}

export function hasSeenHighEffortNotice(stamp: PreparedStamp, key: string): boolean {
  const entry = stamp.high_effort_notices?.find((item) => item.hash === key);
  if (entry === undefined) return false;
  return Number.isFinite(Date.parse(entry.seen_at));
}

export function recordHighEffortNotice(home: string, key: string, now = Date.now()): void {
  const stamp = readPreparedStamp(home);
  const at = new Date(now).toISOString();
  const nextNotices = (stamp.high_effort_notices ?? []).filter((entry) => entry.hash !== key);
  nextNotices.push({ hash: key, seen_at: at });
  writePreparedStamp(home, { ...stamp, high_effort_notices: nextNotices });
}

// Fast in-memory check of .openqodex/.gitignore: returns true when the file
// covers reviews/history/ with no later negation line.
export function gitignoreCoversHistory(text: string): boolean {
  let covered = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("!")) {
      const target = line.slice(1).replace(/^\/+/, "");
      if (target === "reviews" || target === "reviews/" || target === "reviews/history" || target === "reviews/history/" || target.startsWith("reviews/history/")) {
        covered = false;
      }
      continue;
    }
    const pattern = line.replace(/^\/+/, "");
    if (pattern === "reviews" || pattern === "reviews/" || pattern === "reviews/history" || pattern === "reviews/history/") {
      covered = true;
    }
  }
  return covered;
}

function previouslyAcceptedPrePush(record: InstallRecord): boolean {
  if (record.hookChoices.some((c) => c.hook === "pre-push")) return true;
  if ((record.hookCommonDirs ?? []).some((c) => c.hook === "pre-push")) return true;
  return record.files.some((f) => f.usesLauncher && (f.path.endsWith("/pre-push") || f.path.endsWith("\\pre-push")));
}

function buildUpgradeNotice(opts: {
  refreshedHooks: string[];
  codexRefreshed: boolean;
  configHookInstalled: boolean;
  launcher: string;
}): string {
  const parts: string[] = [];
  if (opts.codexRefreshed) parts.push("refreshed Codex hook (run /hooks in Codex once)");
  else if (opts.refreshedHooks.length > 0) parts.push("refreshed agent hook");
  if (opts.configHookInstalled) parts.push("enabled the global Git pre-push hook");
  const runner = launcherRunner(opts.launcher);
  const undo = `${runner} init --uninstall`;
  return `OpenQodex upgraded your hooks: ${parts.join(", ")}. Undo: ${undo}`;
}

// True when every step owned by machine upgrade housekeeping is already done
// on disk (no unmodified owned user-scope hook-json entry still needs an
// update, and on Git 2.54.0+ the global config hook is in place if accepted).
export async function housekeepingSatisfied(
  record: InstallRecord,
  userHome: string,
  home: string,
  version: string = __OPENQODEX_VERSION__,
): Promise<boolean> {
  const copy = structuredClone(record);
  const launcher = launcherPath(home);
  const runner = launcherRunner(launcher);
  const roots = [userHome, claudeHome(userHome), codexHome(userHome), gooseHome(userHome), home];
  const guard = new Guard({ repoRoot: null, gitFolders: [], roots });
  const seenPaths = new Set<string>();
  for (const agent of AGENTS) {
    const targets = targetsFor({
      agent,
      scope: "user",
      home: userHome,
      repoRoot: null,
      version,
      runner,
      launcher,
      clineCli: false,
    }).targets;
    for (const t of targets) {
      if (t.kind !== "hook-json") continue;
      if (seenPaths.has(t.path)) continue;
      seenPaths.add(t.path);
      if (!copy.hooks.some((h) => h.path === t.path)) continue;
      try {
        const action = planInstall(t, { record: copy, scope: "user", repoRoot: null, guard });
        if (action.verb === "update" && action.apply !== undefined) return false;
      } catch {
        return false;
      }
    }
  }
  if (previouslyAcceptedPrePush(copy) && (await supportsConfigHooks(userHome))) {
    try {
      const action = await planGitConfigHook(copy, home);
      if ((action.verb === "create" || action.verb === "update") && action.apply !== undefined) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function stampMachineVersion(home: string, version: string): void {
  const fresh = readPreparedStamp(home);
  const next: PreparedStamp = { ...fresh, version, attempts: 0 };
  delete next.attempt_version;
  writePreparedStamp(home, next);
}

export function formatUnwritableStampLine(home: string, error: unknown): string {
  return `openqodex: skipped upgrade housekeeping because ${preparedStampPath(home)} cannot be written (${firstLine(error)}). Fix permissions or replace that file, then run openqodex init.`;
}

function recordMachineFailure(home: string, version: string, error: unknown, warn: (line: string) => void): void {
  let nextAttempts = 1;
  try {
    const fresh = readPreparedStamp(home);
    const prev = fresh.attempt_version === version ? fresh.attempts : 0;
    nextAttempts = prev + 1;
    writePreparedStamp(home, { ...fresh, attempts: nextAttempts, attempt_version: version });
  } catch (stampError) {
    warn(formatUnwritableStampLine(home, stampError));
    return;
  }
  if (nextAttempts >= PREPARE_MAX_ATTEMPTS) {
    warn(PREPARE_CAP_LINE);
  } else {
    warn(`openqodex: upgrade housekeeping failed: ${firstLine(error)}. Will retry on the next review.`);
  }
}

export function resetPreparedForRollback(home: string): void {
  try {
    if (!existsSync(preparedStampPath(home))) return;
    const fresh = readPreparedStamp(home);
    const next: PreparedStamp = { ...fresh, version: null, attempts: 0 };
    delete next.attempt_version;
    writePreparedStamp(home, next);
  } catch {
    // Rollback itself already succeeded.
  }
}

export async function markPreparedIfSatisfied(
  record: InstallRecord,
  userHome: string,
  home: string,
  version: string = __OPENQODEX_VERSION__,
): Promise<void> {
  if (!existsSync(launcherPath(home))) return;
  if (!(await housekeepingSatisfied(record, userHome, home, version))) return;
  const stamp = readPreparedStamp(home);
  if (stamp.version === version && stamp.attempts === 0 && stamp.attempt_version === undefined) return;
  stampMachineVersion(home, version);
}

// The fill-in rewrote a config.yaml init recorded as its own and still
// unchanged: the record follows the text the fill-in wrote, as init's own
// fill-in does, so uninstall still removes it. A developer's edit leaves the
// record as it is. The caller holds the install boundary.
function followFilledConfig(home: string, path: string, written: { before: string; after: string }): void {
  const record = loadRecord(home);
  const recordBefore = serialize(record);
  if (!ownedFile(record, path, written.before)) return;
  record.files.find((f) => f.path === path)!.sha256 = sha256(written.after);
  saveRecord(home, record, recordBefore);
}

async function ensureHistoryIgnoredIfNeeded(repoRoot: string, now: number, warn: (line: string) => void): Promise<void> {
  const ignorePath = join(STATE_DIR, ".gitignore");
  const current = readRepoFile(repoRoot, ignorePath);
  if (current !== null) {
    if (gitignoreCoversHistory(current)) return;
  } else if (repoStat(repoRoot, STATE_DIR) === null) {
    // .openqodex does not exist yet; ensureStateDir will create .gitignore with reviews/.
    return;
  }
  const relPath = historyMonthPath(new Date(now).toISOString());
  const ignored = await safeGit(repoRoot, ["check-ignore", "-q", "--", relPath]);
  if (ignored.code === 0) return;
  const tracked = await safeGit(repoRoot, ["ls-files", "--error-unmatch", "--", relPath]);
  if (tracked.code === 0) return;
  ensureHistoryIgnored(repoRoot, { print: warn });
}

export type PrepareOptions = {
  home?: string;
  userHome?: string;
  repoRoot?: string;
  configPath?: string | null;
  reviewerEntries?: readonly ReviewerEntry[];
  autoFill?: boolean;
  drivers?: readonly ReviewerDriver[];
  reportDir?: string;
  prCommentOff?: boolean;
  skipMachine?: boolean;
  version?: string;
  now?: number;
  env?: NodeJS.ProcessEnv;
  entry?: string;
  warn?: (line: string) => void;
};

export type PrepareResult = {
  machineRan: boolean;
  configUpdated: boolean;
  commentNotice: string | null;
  markNoticeShown: () => void;
};

export async function prepare(opts: PrepareOptions = {}): Promise<PrepareResult> {
  const home = opts.home ?? openqodexHomeDir();
  const userHome = opts.userHome ?? homedir();
  const version = opts.version ?? __OPENQODEX_VERSION__;
  const now = opts.now ?? Date.now();
  const env = opts.env ?? process.env;
  const entry = opts.entry ?? process.argv[1];
  const warn = opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`));

  let machineRan = false;
  let configUpdated = false;
  let commentNotice: string | null = null;
  let markNoticeShown: () => void = () => undefined;

  let stamp = readPreparedStamp(home);

  // 1. Machine upgrade housekeeping: one cheap stamp check on the normal path.
  if (opts.skipMachine !== true && stamp.version !== version) {
    const capped = stamp.attempt_version === version && stamp.attempts >= PREPARE_MAX_ATTEMPTS;
    if (!capped && launcherStarted(env, entry) && activeVersion(home) === version) {
      try {
        await withBoundary(home, { wait: 0 }, async () => {
          const currentStamp = readPreparedStamp(home);
          if (currentStamp.version === version) return;
          if (currentStamp.attempt_version === version && currentStamp.attempts >= PREPARE_MAX_ATTEMPTS) return;

          // Prove the stamp file can be written before running any repair so
          // prepare never runs a repair whose attempt count it cannot record.
          try {
            writePreparedStamp(home, currentStamp);
          } catch (error) {
            warn(formatUnwritableStampLine(home, error));
            return;
          }

          machineRan = true;
          const launcher = launcherPath(home);
          if (!existsSync(launcher) || !existsSync(recordPath(home))) {
            stampMachineVersion(home, version);
            return;
          }

          const record = loadRecord(home);
          const recordBefore = serialize(record);
          const runner = launcherRunner(launcher);
          const roots = [userHome, claudeHome(userHome), codexHome(userHome), gooseHome(userHome), home];
          const guard = new Guard({ repoRoot: null, gitFolders: [], roots });

          const refreshedHooks: string[] = [];
          let codexRefreshed = false;
          let configHookInstalled = false;
          let stepError: unknown = null;
          const seenPaths = new Set<string>();

          for (const agent of AGENTS) {
            const targets = targetsFor({
              agent,
              scope: "user",
              home: userHome,
              repoRoot: null,
              version,
              runner,
              launcher,
              clineCli: false,
            }).targets;
            for (const t of targets) {
              if (t.kind !== "hook-json") continue;
              if (seenPaths.has(t.path)) continue;
              seenPaths.add(t.path);
              if (!record.hooks.some((h) => h.path === t.path)) continue;
              const ctx: Ctx = { record, scope: "user", repoRoot: null, guard };
              try {
                const action = planInstall(t, ctx);
                if (action.verb !== "update" || action.apply === undefined) continue;
                if (action.guard && readText(action.guard.path) !== action.guard.before) continue;
                await action.apply();
                refreshedHooks.push(t.path);
                if (agent === "codex") codexRefreshed = true;
              } catch (error) {
                stepError ??= error;
              }
            }
          }

          if (previouslyAcceptedPrePush(record) && (await supportsConfigHooks(userHome))) {
            try {
              const action = await planGitConfigHook(record, home);
              if ((action.verb === "create" || action.verb === "update") && action.apply !== undefined) {
                await action.apply();
                configHookInstalled = true;
              }
            } catch (error) {
              stepError ??= error;
            }
          }

          try {
            saveRecord(home, record, recordBefore, guard);
          } catch (error) {
            stepError ??= error;
          }

          if (stepError !== null) {
            recordMachineFailure(home, version, stepError, warn);
            return;
          }

          stampMachineVersion(home, version);
          if (refreshedHooks.length > 0 || configHookInstalled) {
            warn(buildUpgradeNotice({ refreshedHooks, codexRefreshed, configHookInstalled, launcher }));
          }
        });
        stamp = readPreparedStamp(home);
      } catch (error) {
        if (error instanceof BoundaryError && error.held) {
          // Another process holds the install boundary; retry next review without burning an attempt.
        } else {
          recordMachineFailure(home, version, error, warn);
          stamp = readPreparedStamp(home);
        }
      }
    }
  }

  const ci = isCiEnvironment(env);

  // 2. Repo-level housekeeping: history ignore, p1 reviewer fill-in, and PR comment notice.
  if (opts.repoRoot !== undefined && opts.reportDir === undefined && !ci) {
    try {
      await ensureHistoryIgnoredIfNeeded(opts.repoRoot, now, warn);
    } catch (error) {
      warn(`openqodex: review prepare failed: ${firstLine(error)}.`);
    }

    if (opts.autoFill === true && opts.configPath !== undefined && opts.configPath !== null) {
      try {
        const configPath = resolve(opts.configPath);
        const repoRoot = opts.repoRoot;
        const fill = () => autoFillRepoConfig(repoRoot, configPath, opts.drivers ?? machineDrivers());
        let filled: Awaited<ReturnType<typeof fill>> | null = null;
        let current: string | null = null;
        try {
          current = readRepoFile(repoRoot, configPath, CONFIG_MAX_BYTES);
        } catch {
          // The fill-in refuses this file too and says nothing; so does this.
        }
        // A config with nothing to fill takes no lock.
        if (current !== null && needsReviewerFill(current).needed) {
          // The install record may name this file, and init may be writing
          // both: the rewrite and the record change together under the
          // install boundary.
          try {
            filled = await withBoundary(home, { wait: 0 }, async () => {
              const result = await fill();
              if (result.written !== undefined && existsSync(recordPath(home))) {
                try {
                  followFilledConfig(home, configPath, result.written);
                } catch (error) {
                  // The file is filled; the review still reads the new settings.
                  warn(`openqodex: review prepare failed: ${firstLine(error)}.`);
                }
              }
              return result;
            });
          } catch (error) {
            if (!(error instanceof BoundaryError)) throw error;
            // Held by another process: the fill-in waits for the next review.
            // No lock on this machine and no install record: nothing to keep in step.
            if (!error.held) {
              if (existsSync(recordPath(home))) throw error;
              filled = await fill();
            }
          }
        }
        if (filled !== null) {
          if (filled.note !== null) warn(filled.note);
          configUpdated = filled.updated;
        }
      } catch (error) {
        warn(`openqodex: review prepare failed: ${firstLine(error)}.`);
      }
    }

    if (opts.reviewerEntries !== undefined) {
      try {
        const shownFile =
          opts.configPath !== undefined && opts.configPath !== null
            ? relative(opts.repoRoot, opts.configPath).replace(/\\/g, "/")
            : undefined;
        const note = highEffortNote(opts.reviewerEntries, shownFile);
        if (note !== null) {
          const key = repoNoticeKey(opts.repoRoot);
          if (!hasSeenHighEffortNotice(stamp, key)) {
            warn(note);
            try {
              recordHighEffortNotice(home, key, opts.now ?? Date.now());
              stamp = readPreparedStamp(home);
            } catch {
              // If the record cannot be saved, the note may repeat on the next review.
            }
          }
        }
      } catch (error) {
        warn(`openqodex: review prepare failed: ${firstLine(error)}.`);
      }
    }

    try {
      const enabled = prCommentEnabled({ prComment: opts.prCommentOff !== true }, readUserConfig(home)).enabled;
      if (enabled) {
        const key = repoNoticeKey(opts.repoRoot);
        if (!hasSeenCommentNotice(stamp, key)) {
          commentNotice = commentNoticeLine();
          markNoticeShown = () => {
            try {
              recordCommentNotice(home, key, opts.now ?? Date.now());
            } catch {
              // Never fail a review if the notice stamp cannot be saved.
            }
          };
        }
      }
    } catch (error) {
      warn(`openqodex: review prepare failed: ${firstLine(error)}.`);
    }
  }

  return { machineRan, configUpdated, commentNotice, markNoticeShown };
}

// Called inside `init`'s install boundary once its work succeeds.
export async function prepareInInit(opts: {
  record: InstallRecord;
  userHome: string;
  home: string;
  version: string;
  repoRoot: string | null;
  env?: NodeJS.ProcessEnv;
  warn?: (line: string) => void;
}): Promise<void> {
  const warn = opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    await markPreparedIfSatisfied(opts.record, opts.userHome, opts.home, opts.version);
  } catch (error) {
    warn(`openqodex: prepare failed: ${firstLine(error)}.`);
  }
  if (opts.repoRoot !== null && !isCiEnvironment(opts.env)) {
    try {
      await ensureHistoryIgnoredIfNeeded(opts.repoRoot, Date.now(), warn);
    } catch {
      // Never fail init on history ignore housekeeping.
    }
  }
}
