// What `review <target>` reviews: a branch, a GitHub pull request or a GitLab
// merge request, its head commit, its base and the merge base of the two. The
// head is fetched from its remote first unless --offline, so a stale
// remote-tracking ref is refreshed. A pull request's head is GitHub's
// `pull/<n>/head` ref, and a merge request's head is GitLab's
// `merge-requests/<n>/head` ref, both read with git's own credentials. `gh`
// (for GitHub) and `glab` (for GitLab), when installed and signed in, only
// name the base and the title and body (the author's stated intent,
// intent.ts); without them the next source is used. No token is ever read here.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { OpenQodexError, safeGitEnv } from "@openqodex/core";
import type { BaseSource } from "@openqodex/core";

const execFileAsync = promisify(execFile);

const GH_TIMEOUT_MS = 20_000;
const FETCH_TIMEOUT_MS = 300_000;

export type Resolved = {
  spec: string;
  headSha: string;
  baseRef: string;
  baseSource: BaseSource;
  baseSha: string;
  mergeBase: string;
  // The run's own ref holding a fetched pull request head, dropped at its end; null for a branch.
  tmpRef: string | null;
  // One plain line each, for stderr.
  notes: string[];
  // A pull request's title and body as gh read them; null for a branch,
  // offline, or without gh.
  pullRequest: PullRequestText | null;
};

export type PullRequestText = { title: string; body: string; url: string | null };

type Parsed =
  | { kind: "branch"; name: string }
  | { kind: "pr"; number: number; owner: string | null; repo: string | null }
  | { kind: "mr"; number: number; host: string | null; projectPath: string | null };

const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/;
const MR_URL = /^https:\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?\/([^?#]+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function validHost(host: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host) && !host.includes("..");
}

function validPort(port: string | undefined): boolean {
  if (port === undefined) return true;
  const n = Number(port);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function validProjectPath(raw: string): string | null {
  const trimmed = raw.replace(/^\/+|\/+$/g, "");
  const parts = trimmed.split("/");
  if (parts.length < 2) return null;
  for (const part of parts) {
    if (!SAFE_SEGMENT.test(part) || part === ".." || part.includes("..")) return null;
  }
  return parts.join("/");
}

export function parseTarget(spec: string): Parsed {
  const hash = /^#(\d+)$/.exec(spec);
  if (hash) return { kind: "pr", number: Number(hash[1]), owner: null, repo: null };
  const bang = /^!(\d+)$/.exec(spec);
  if (bang) return { kind: "mr", number: Number(bang[1]), host: null, projectPath: null };
  const url = PR_URL.exec(spec);
  if (url) return { kind: "pr", number: Number(url[3]), owner: url[1], repo: url[2] };
  const mr = MR_URL.exec(spec);
  if (mr) {
    const host = mr[1]!.toLowerCase();
    const projectPath = validProjectPath(mr[3]!);
    if (host !== "github.com" && validHost(host) && validPort(mr[2]) && projectPath !== null) {
      return { kind: "mr", number: Number(mr[4]), host, projectPath };
    }
  }
  if (/^[a-z]+:\/\//i.test(spec)) throw new OpenQodexError(`not a branch, GitHub pull request link, or GitLab merge request link: ${spec}`);
  return { kind: "branch", name: spec };
}

// git with nothing from the repo's config run: no hooks, no prompt for a password.
async function git(repoRoot: string, args: string[], timeout = 60_000): Promise<{ ok: boolean; out: string; err: string }> {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
      cwd: repoRoot,
      timeout,
      maxBuffer: 16 << 20,
      // No inherited GIT_* variable, no prompt, no lazy fetch.
      env: safeGitEnv(),
    });
    return { ok: true, out: stdout.trim(), err: "" };
  } catch (error) {
    const e = error as { stderr?: string; message: string };
    return { ok: false, out: "", err: (e.stderr ?? e.message).trim().split("\n")[0] ?? "" };
  }
}

async function commitOf(repoRoot: string, ref: string): Promise<string | null> {
  const r = await git(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return r.ok && r.out !== "" ? r.out : null;
}

async function remotes(repoRoot: string): Promise<string[]> {
  const r = await git(repoRoot, ["remote"]);
  return r.ok ? r.out.split("\n").filter((l) => l !== "") : [];
}

// origin, else the only remote.
async function defaultRemote(repoRoot: string): Promise<string> {
  const all = await remotes(repoRoot);
  if (all.includes("origin")) return "origin";
  if (all.length === 1) return all[0];
  throw new OpenQodexError(all.length === 0 ? "this repository has no remote to fetch from" : "this repository has several remotes and none is origin; name the branch as <remote>/<branch>");
}

// "owner/repo" (lower case) of a remote URL whose host is exactly github.com,
// in the forms git accepts: https://[user@]github.com/o/r[.git],
// ssh://[user@]github.com[:port]/o/r[.git] and the scp-like
// [user@]github.com:o/r[.git]. Null for any other host or path shape.
export function githubRepoOf(url: string): string | null {
  let host: string;
  let path: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(url);
  if (scheme) {
    if (!/^(https?|ssh|git)$/i.test(scheme[1])) return null;
    const slash = scheme[2].indexOf("/");
    if (slash === -1) return null;
    const authority = scheme[2].slice(0, slash);
    host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d+$/, "");
    path = scheme[2].slice(slash + 1);
  } else {
    const scp = /^(?:[^@/:]+@)?([^/:]+):(.*)$/.exec(url);
    if (!scp) return null;
    host = scp[1];
    path = scp[2];
  }
  if (host.toLowerCase() !== "github.com") return null;
  const m = /^([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(path);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

async function remoteFor(repoRoot: string, owner: string, repo: string): Promise<string> {
  for (const name of await remotes(repoRoot)) {
    const url = await git(repoRoot, ["remote", "get-url", name]);
    if (url.ok && githubRepoOf(url.out) === `${owner}/${repo.replace(/\.git$/, "")}`.toLowerCase()) return name;
  }
  throw new OpenQodexError(`the pull request is on github.com/${owner}/${repo}, which is not a remote of this repository`);
}

// { host, path } (lower case) of a GitLab remote URL (gitlab.com or a
// self-hosted host, with optional subgroups such as group/sub/project), in the
// forms git accepts: https://[user@]host[:port]/path[.git],
// http://[user@]host[:port]/path[.git], ssh://[user@]host[:port]/path[.git],
// git://host[:port]/path[.git], and the scp-like [user@]host:path[.git].
// Null for github.com, local paths, or an invalid host or path shape.
export function gitlabRepoOf(url: string): { host: string; path: string } | null {
  let host: string;
  let path: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(url);
  if (scheme) {
    if (!/^(https?|ssh|git)$/i.test(scheme[1])) return null;
    const slash = scheme[2].indexOf("/");
    if (slash === -1) return null;
    const authority = scheme[2].slice(0, slash);
    const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
    const portMatch = /^(.*):(\d+)$/.exec(hostPort);
    if (portMatch) {
      if (!validPort(portMatch[2])) return null;
      host = portMatch[1]!;
    } else {
      host = hostPort;
    }
    path = scheme[2].slice(slash + 1);
  } else {
    const scp = /^(?:[^@/:]+@)?([^/:]+):(.*)$/.exec(url);
    if (!scp) return null;
    host = scp[1]!;
    path = scp[2]!;
  }
  const normalizedHost = host.toLowerCase();
  if (normalizedHost === "github.com" || !validHost(normalizedHost)) return null;
  const stripped = path.replace(/\/+$/, "").replace(/\.git$/, "");
  const normalizedPath = validProjectPath(stripped);
  if (normalizedPath === null) return null;
  return { host: normalizedHost, path: normalizedPath.toLowerCase() };
}

async function gitlabRemoteFor(repoRoot: string, host: string, projectPath: string): Promise<string> {
  const wantHost = host.toLowerCase();
  const wantPath = projectPath.replace(/\.git$/, "").toLowerCase();
  for (const name of await remotes(repoRoot)) {
    const url = await git(repoRoot, ["remote", "get-url", name]);
    const parsed = url.ok ? gitlabRepoOf(url.out) : null;
    if (parsed !== null && parsed.host === wantHost && parsed.path === wantPath) return name;
  }
  throw new OpenQodexError(`the merge request is on ${host}/${projectPath}, which is not a remote of this repository`);
}

// Fetches exactly `refspec`, into the destination it names and nowhere else:
// no configured mapping (--refmap=), no tags, no pruning, no submodules, no
// background maintenance, and no FETCH_HEAD for another run to read.
async function fetch(repoRoot: string, remote: string, refspec: string, what: string): Promise<void> {
  const r = await git(
    repoRoot,
    [
      "-c", "fetch.prune=false", "-c", "fetch.pruneTags=false", "-c", "fetch.writeCommitGraph=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
      "fetch", "--quiet", "--refmap=", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance",
      remote, refspec,
    ],
    FETCH_TIMEOUT_MS,
  );
  if (!r.ok) throw new OpenQodexError(`could not fetch ${what} from ${remote}: ${r.err}`);
}

// A ref of this run only, for a fetched pull request head: two reviews at
// once never read each other's. Named with the time, so a ref left by a run
// that died is known by its age.
export const TEMP_REFS = "refs/openqodex/tmp/";

export async function dropTempRef(repoRoot: string, ref: string): Promise<void> {
  await git(repoRoot, ["update-ref", "-d", ref]);
}

// Removes temporary refs older than a day: runs that never reached their end.
export async function sweepTempRefs(repoRoot: string): Promise<void> {
  const r = await git(repoRoot, ["for-each-ref", "--format=%(refname)", TEMP_REFS]);
  if (!r.ok) return;
  for (const ref of r.out.split("\n")) {
    const at = Number(/\/(\d+)-[0-9a-f]+$/.exec(ref)?.[1]);
    if (Number.isFinite(at) && Date.now() - at > 24 * 3600_000) await dropTempRef(repoRoot, ref);
  }
}

// Refreshes a remote-tracking branch from its remote. The name goes into a
// refspec, so it must be a valid branch name first: no colon, no wildcard.
async function validBranch(repoRoot: string, branch: string): Promise<boolean> {
  return !branch.startsWith("-") && (await git(repoRoot, ["check-ref-format", `refs/heads/${branch}`])).ok;
}

async function refresh(repoRoot: string, remote: string, branch: string): Promise<void> {
  if (!(await validBranch(repoRoot, branch))) throw new OpenQodexError(`not a valid branch name: ${branch}`);
  await fetch(repoRoot, remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`, branch);
}

// <remote>/<branch> when `name` starts with a remote's name.
async function splitRemote(repoRoot: string, name: string): Promise<{ remote: string; branch: string } | null> {
  for (const remote of await remotes(repoRoot)) {
    if (name.startsWith(`${remote}/`) && name.length > remote.length + 1) return { remote, branch: name.slice(remote.length + 1) };
  }
  return null;
}

// The base branch `gh` names: for a pull request, its base; for a branch, the
// base of its one open pull request. Null when gh is missing, not signed in,
// fails, or finds no single answer.
async function ghBase(repoRoot: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("gh", args, {
      cwd: repoRoot,
      timeout: GH_TIMEOUT_MS,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    });
    const names = stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
    return names.length === 1 ? names[0] : null;
  } catch {
    return null;
  }
}

type GhPullRequest = { base: string; repo: string | null; pullRequest: PullRequestText };

// gh's JSON for a pull request: the base branch it names, the repository it
// was opened against ("owner/repo"), and its title and body whole, line
// breaks kept (as \n). Null when the answer is not that JSON or names no base.
export function parsePullRequestView(stdout: string): GhPullRequest | null {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = (key: string) => (typeof v?.[key] === "string" ? (v[key] as string) : "");
  const base = text("baseRefName").trim();
  if (base === "") return null;
  const url = text("url").trim();
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(url);
  const lines = (s: string) => s.replace(/\r\n?/g, "\n");
  // The address shown as the stated intent's source: only a plain https
  // address of a pull request, with no login, query or fragment, else none.
  const shown = /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/.test(url) ? url : null;
  return { base, repo: m ? `${m[1]}/${m[2]}` : null, pullRequest: { title: lines(text("title")).trim(), body: lines(text("body")), url: shown } };
}

// For a pull request, what gh says of it, or null without gh. Read as JSON,
// never through ghBase's one-line reader: a body runs over many lines.
async function ghPullRequest(repoRoot: string, which: string): Promise<GhPullRequest | null> {
  try {
    const { stdout } = await execFileAsync("gh", ["pr", "view", which, "--json", "baseRefName,url,title,body"], {
      cwd: repoRoot,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 16 << 20,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    });
    return parsePullRequestView(stdout);
  } catch {
    return null;
  }
}

type GlabMergeRequest = { base: string; host: string | null; projectPath: string | null; pullRequest: PullRequestText };

const GLAB_CLEAN_MR_URL = /^https:\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?\/([^?#]+?)\/-\/merge_requests\/\d+$/;

// glab's JSON for a merge request: the target branch it names, the host and
// project path from web_url, and its title and description whole, line breaks
// kept (as \n). Null when the answer is not that JSON or names no target_branch.
export function parseMergeRequestView(stdout: string): GlabMergeRequest | null {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = (key: string) => (typeof v?.[key] === "string" ? (v[key] as string) : "");
  const base = text("target_branch").trim();
  if (base === "") return null;
  const url = text("web_url").trim();
  const m = GLAB_CLEAN_MR_URL.exec(url);
  let host: string | null = null;
  let projectPath: string | null = null;
  let shown: string | null = null;
  if (m !== null) {
    const candidateHost = m[1]!.toLowerCase();
    const candidatePath = validProjectPath(m[3]!);
    if (candidateHost !== "github.com" && validHost(candidateHost) && validPort(m[2]) && candidatePath !== null) {
      host = candidateHost;
      projectPath = candidatePath.toLowerCase();
      shown = url;
    }
  }
  const lines = (s: string) => s.replace(/\r\n?/g, "\n");
  return { base, host, projectPath, pullRequest: { title: lines(text("title")).trim(), body: lines(text("description")), url: shown } };
}

function glabEnv(): NodeJS.ProcessEnv {
  return { ...process.env, NO_PROMPT: "1", GLAB_CHECK_UPDATE: "false", NO_COLOR: "1", PAGER: "" };
}

async function glabMergeRequest(repoRoot: string, iid: number, repoFlag?: string): Promise<GlabMergeRequest | null> {
  const args = ["mr", "view", String(iid), "--output", "json", ...(repoFlag !== undefined ? ["-R", repoFlag] : [])];
  try {
    const { stdout } = await execFileAsync("glab", args, {
      cwd: repoRoot,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 16 << 20,
      env: glabEnv(),
    });
    return parseMergeRequestView(stdout);
  } catch {
    return null;
  }
}

async function glabBase(repoRoot: string, branch: string, repoFlag: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "glab",
      ["mr", "list", "--source-branch", branch, "--state", "opened", "--output", "json", "-R", repoFlag],
      { cwd: repoRoot, timeout: GH_TIMEOUT_MS, maxBuffer: 16 << 20, env: glabEnv() },
    );
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed) || parsed.length !== 1) return null;
    const item = parsed[0] as Record<string, unknown> | null;
    const target = typeof item?.target_branch === "string" ? item.target_branch.trim() : "";
    return target !== "" ? target : null;
  } catch {
    return null;
  }
}

type Head = {
  sha: string;
  remote: string | null;
  branch: string | null;
  prNumber: number | null;
  tmpRef?: string;
  // For a pull request or merge request online: the base gh or glab named
  // (null: no answer, or answered for a request not on the fetched remote's
  // repository), and its title and body.
  ghBase?: string | null;
  // gh or glab answered, for a request not on the fetched remote's repository.
  ghElsewhere?: boolean;
  pullRequest?: PullRequestText | null;
  note?: string;
};

async function resolveHead(repoRoot: string, spec: string, parsed: Parsed, offline: boolean): Promise<Head> {
  const missing = (what: string) =>
    new OpenQodexError(`${what} is not available locally and --offline forbids fetching it; run without --offline, or fetch it first`);
  if (parsed.kind === "pr") {
    // gh, when it is there, names the repository the pull request was opened
    // against; a remote for that repository is where its head and base live
    // (a fork with an upstream remote), else origin.
    const gh = offline ? null : await ghPullRequest(repoRoot, parsed.owner ? spec : String(parsed.number));
    let remote: string;
    if (parsed.owner && parsed.repo) remote = await remoteFor(repoRoot, parsed.owner, parsed.repo);
    else {
      const [owner, repo] = gh?.repo?.split("/") ?? [];
      const viaGh = owner && repo ? await remoteFor(repoRoot, owner, repo).catch(() => null) : null;
      remote = viaGh ?? (await defaultRemote(repoRoot));
    }
    // The title and body are the author's claim about this change, and the
    // base is where it merges, so both pass only when gh's pull request is on
    // the very repository the head is fetched from: a github.com remote whose
    // owner and name gh's answer names. Any other answer, or none OpenQodex
    // can match, passes neither, as if gh had not answered.
    const ghRepo = gh?.repo?.toLowerCase() ?? null;
    const remoteUrl = ghRepo === null ? null : await git(repoRoot, ["remote", "get-url", remote]);
    const sameRepo = remoteUrl !== null && remoteUrl.ok && githubRepoOf(remoteUrl.out) === ghRepo;
    const ghInfo = offline ? {} : { ghBase: sameRepo ? (gh?.base ?? null) : null, ghElsewhere: gh !== null && !sameRepo, pullRequest: sameRepo ? (gh?.pullRequest ?? null) : null, note: `pull request ${parsed.number} is read from the remote ${remote}` };
    if (offline) {
      // Only what a fetch configured for pull requests left here.
      for (const ref of [`refs/remotes/${remote}/pr/${parsed.number}`, `refs/pull/${parsed.number}/head`]) {
        const sha = await commitOf(repoRoot, ref);
        if (sha !== null) return { sha, remote, branch: null, prNumber: parsed.number };
      }
      throw missing(`pull request ${parsed.number}`);
    }
    const tmpRef = `${TEMP_REFS}${Date.now()}-${randomBytes(6).toString("hex")}`;
    await fetch(repoRoot, remote, `+refs/pull/${parsed.number}/head:${tmpRef}`, `pull request ${parsed.number}`);
    const sha = await commitOf(repoRoot, tmpRef);
    if (sha === null) throw new OpenQodexError(`the fetch of pull request ${parsed.number} returned no commit`);
    return { sha, remote, branch: null, prNumber: parsed.number, tmpRef, ...ghInfo };
  }

  if (parsed.kind === "mr") {
    const repoFlag = parsed.host && parsed.projectPath ? `${parsed.host}/${parsed.projectPath}` : undefined;
    const glab = offline ? null : await glabMergeRequest(repoRoot, parsed.number, repoFlag);
    let remote: string;
    if (parsed.host && parsed.projectPath) remote = await gitlabRemoteFor(repoRoot, parsed.host, parsed.projectPath);
    else {
      const viaGlab =
        glab?.host && glab.projectPath
          ? await gitlabRemoteFor(repoRoot, glab.host, glab.projectPath).catch(() => null)
          : null;
      remote = viaGlab ?? (await defaultRemote(repoRoot));
    }
    const remoteUrl = glab === null ? null : await git(repoRoot, ["remote", "get-url", remote]);
    const remoteInfo = remoteUrl !== null && remoteUrl.ok ? gitlabRepoOf(remoteUrl.out) : null;
    const sameRepo =
      remoteInfo !== null &&
      glab !== null &&
      glab.host !== null &&
      glab.projectPath !== null &&
      remoteInfo.host === glab.host &&
      remoteInfo.path === glab.projectPath;
    const glabInfo = offline
      ? {}
      : {
          ghBase: sameRepo ? (glab?.base ?? null) : null,
          ghElsewhere: glab !== null && !sameRepo,
          pullRequest: sameRepo ? (glab?.pullRequest ?? null) : null,
          note: `merge request ${parsed.number} is read from the remote ${remote}`,
        };
    if (offline) {
      for (const ref of [`refs/remotes/${remote}/merge-requests/${parsed.number}`, `refs/merge-requests/${parsed.number}/head`]) {
        const sha = await commitOf(repoRoot, ref);
        if (sha !== null) return { sha, remote, branch: null, prNumber: parsed.number };
      }
      throw missing(`merge request ${parsed.number}`);
    }
    const tmpRef = `${TEMP_REFS}${Date.now()}-${randomBytes(6).toString("hex")}`;
    await fetch(repoRoot, remote, `+refs/merge-requests/${parsed.number}/head:${tmpRef}`, `merge request ${parsed.number}`);
    const sha = await commitOf(repoRoot, tmpRef);
    if (sha === null) throw new OpenQodexError(`the fetch of merge request ${parsed.number} returned no commit`);
    return { sha, remote, branch: null, prNumber: parsed.number, tmpRef, ...glabInfo };
  }

  const name = parsed.name;
  const split = await splitRemote(repoRoot, name);
  if (split === null) {
    // A local branch is the developer's own: read as it is, never fetched.
    const local = await commitOf(repoRoot, `refs/heads/${name}`);
    if (local !== null) return { sha: local, remote: null, branch: name, prNumber: null };
  }
  const remote = split?.remote ?? (await defaultRemote(repoRoot));
  const branch = split?.branch ?? name;
  if (!offline) await refresh(repoRoot, remote, branch);
  const sha = await commitOf(repoRoot, `refs/remotes/${remote}/${branch}`);
  if (sha === null) throw offline ? missing(spec) : new OpenQodexError(`no branch ${branch} on ${remote}`);
  return { sha, remote, branch, prNumber: null };
}

async function partialClone(repoRoot: string): Promise<boolean> {
  const r = await git(repoRoot, ["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"]);
  return r.ok && r.out !== "";
}

async function gitAtLeast(repoRoot: string, major: number, minor: number): Promise<boolean> {
  const m = /(\d+)\.(\d+)/.exec((await git(repoRoot, ["--version"])).out);
  return m !== null && (Number(m[1]) > major || (Number(m[1]) === major && Number(m[2]) >= minor));
}

export async function resolveTarget(args: {
  repoRoot: string;
  spec: string;
  offline: boolean;
  base: string | undefined; // --base
  defaultBase: string | null; // review.default_base
}): Promise<Resolved> {
  const { repoRoot, spec, offline } = args;
  const parsed = parseTarget(spec);
  // git before 2.44 ignores GIT_NO_LAZY_FETCH and would fetch a missing file
  // of a partial clone during the checkout, which --offline forbids.
  if (offline && (await partialClone(repoRoot)) && !(await gitAtLeast(repoRoot, 2, 44))) {
    throw new OpenQodexError("this is a partial clone and this git is older than 2.44, which fetches missing files on its own; update git, or run without --offline");
  }
  const head = await resolveHead(repoRoot, spec, parsed, offline);
  try {
    return { ...(await resolveBase(args, parsed, head)), tmpRef: head.tmpRef ?? null };
  } catch (error) {
    if (head.tmpRef !== undefined) await dropTempRef(repoRoot, head.tmpRef);
    throw error;
  }
}

async function resolveBase(
  args: { repoRoot: string; spec: string; offline: boolean; base: string | undefined; defaultBase: string | null },
  parsed: Parsed,
  head: Head,
): Promise<Omit<Resolved, "tmpRef">> {
  const { repoRoot, spec, offline } = args;
  const notes: string[] = head.note === undefined ? [] : [head.note];

  // A base on a remote (<remote>/<branch>) is fetched when online, whether or
  // not this clone has seen it, so commits already on the base are never
  // shown as part of the target. Anything else (a sha, main~3) is read here.
  const at = async (ref: string): Promise<string | null> => {
    const split = await splitRemote(repoRoot, ref);
    if (!offline && split !== null && (await validBranch(repoRoot, split.branch))) await refresh(repoRoot, split.remote, split.branch);
    return commitOf(repoRoot, ref);
  };

  let base: { ref: string; source: BaseSource; sha: string } | null = null;
  if (args.base !== undefined) {
    const sha = await at(args.base);
    if (sha === null) throw new OpenQodexError(`base not found: ${args.base}`);
    base = { ref: args.base, source: "--base", sha };
  }

  if (base === null) {
    let name: string | null = null;
    let baseSource: BaseSource = parsed.kind === "mr" ? "the merge request" : "the pull request";
    if (!offline) {
      if (parsed.kind === "pr" || parsed.kind === "mr") name = head.ghBase ?? null;
      else if (head.branch !== null) {
        const branchRemote = head.remote ?? (await defaultRemote(repoRoot).catch(() => null));
        const remoteUrl = branchRemote !== null ? await git(repoRoot, ["remote", "get-url", branchRemote]) : null;
        const gitlabRemote = remoteUrl !== null && remoteUrl.ok ? gitlabRepoOf(remoteUrl.out) : null;
        if (gitlabRemote !== null) {
          name = await glabBase(repoRoot, head.branch, `${gitlabRemote.host}/${gitlabRemote.path}`);
          baseSource = "the merge request";
        } else {
          name = await ghBase(repoRoot, ["pr", "list", "--head", head.branch, "--state", "open", "--json", "baseRefName", "--jq", ".[].baseRefName"]);
        }
      }
    }
    if (name !== null) {
      const remote = head.remote ?? (await defaultRemote(repoRoot));
      await refresh(repoRoot, remote, name);
      const ref = `${remote}/${name}`;
      const sha = await commitOf(repoRoot, ref);
      if (sha !== null) base = { ref, source: baseSource, sha };
    } else if (parsed.kind === "pr") {
      notes.push(
        offline
          ? "--offline: the pull request's base is not known without gh, so the next base source is used"
          : head.ghElsewhere === true
            ? `gh named a pull request OpenQodex cannot match to the remote ${head.remote}, so its base is not used; the next base source is used`
            : "gh is not installed or not signed in here, so the pull request's base is not known; the next base source is used",
      );
    } else if (parsed.kind === "mr") {
      notes.push(
        offline
          ? "--offline: the merge request's base is not known without glab, so the next base source is used"
          : head.ghElsewhere === true
            ? `glab named a merge request OpenQodex cannot match to the remote ${head.remote}, so its base is not used; the next base source is used`
            : "glab is not installed or not signed in here, so the merge request's base is not known; the next base source is used",
      );
    }
  }

  if (base === null && args.defaultBase !== null) {
    for (const ref of [args.defaultBase, `origin/${args.defaultBase}`]) {
      const sha = await at(ref);
      if (sha !== null) {
        base = { ref, source: "review.default_base", sha };
        break;
      }
    }
    if (base === null) throw new OpenQodexError(`review.default_base: ${args.defaultBase} is not a ref here or a branch on origin; fetch it or change the config`);
  }

  if (base === null) {
    const remote = head.remote ?? (await defaultRemote(repoRoot));
    // Set by clone; read here without the network.
    const symbolic = await git(repoRoot, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
    if (symbolic.ok && symbolic.out !== "") {
      const ref = symbolic.out.replace(/^refs\/remotes\//, "");
      const sha = await at(ref);
      if (sha !== null) base = { ref, source: "the remote's default branch", sha };
    }
  }
  if (base === null) throw new OpenQodexError(`no base found for ${spec}: pass --base <ref>`);

  const mb = await git(repoRoot, ["merge-base", base.sha, head.sha]);
  if (!mb.ok || mb.out === "") throw new OpenQodexError(`${spec} shares no history with its base ${base.ref}; pass --base <ref>`);
  return { spec, headSha: head.sha, baseRef: base.ref, baseSource: base.source, baseSha: base.sha, mergeBase: mb.out, notes, pullRequest: head.pullRequest ?? null };
}
