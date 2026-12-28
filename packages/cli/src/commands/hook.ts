// `openqodex hook check`: the agent push gate the Claude Code and Codex hook
// entries call before a shell command. `openqodex hook install|uninstall`:
// the optional git pre-push hook, the gate that sees every real push. Both
// look up the review of what is pushed; neither scans nor starts a review.
// The agent hook is a reminder about the commits of the current branch, not
// the boundary: a push can send more. The git pre-push hook, which git hands
// the exact ranges, is the authoritative check.
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { errorCode, readText, sha256 } from "../agents/files.js";
import { Guard, homeGuard } from "../agents/guarded-fs.js";
import { gitCommonDir, gitDirs, gitPath, isConfigHookActive, isConfigHookVersion, repoRootOf, supportsConfigHooks } from "../agents/git.js";
import { ownedFile, type Action } from "../agents/plan.js";
import { pushCommands } from "../agents/push-command.js";
import { withBoundary } from "../agents/lock.js";
import { loadRecord, samePinned, saveRecord, serialize, type InstallRecord } from "../agents/record.js";
import { EXIT_OK, EXIT_TOOL_FAILED } from "../exit-codes.js";
import { readInstructions } from "../instructions.js";
import { readHomeReceipt, readHomeReceipts } from "../receipts.js";
import type { ChangeEntry, GateReceipt, PushReason, PushedEntry } from "@openqodex/core";
import { directRunner, launcherPath, launcherRunner, openqodexHomeDir, planRuntime, shQuote } from "../launcher.js";
import { noteFolder, record as recordEvent, silenceRun } from "../telemetry/dispatch.js";
import { pushCheckedProps, type PushOutcome, type PushSource } from "../telemetry/events.js";

const execFileAsync = promisify(execFile);

const USAGE = [
  "usage: openqodex hook check [--agent <claude-code|codex>]   (called by the agent hook, reads its JSON on stdin)",
  "       openqodex hook install [--force] [--yes]              (adds a git pre-push hook)",
  "       openqodex hook uninstall",
  "       openqodex hook pre-push                               (run by the git pre-push hook, reads git's lines on stdin)",
  "       openqodex hook pre-push-global                        (run by the git 2.54+ global config hook)",
].join("\n");

export const GIT_HOOK_MARKER = "# openqodex pre-push hook: openqodex hook uninstall removes it";
export const HOOK_BLOCK_START = "# openqodex:start";
export const HOOK_BLOCK_END = "# openqodex:end";

// Set when a hook subcommand exited silently (no settings file, opt-out,
// config-hook step-aside, or no pushed refs) so trigger.ts prints no notice.
let silentHookExit = false;
export function hookExitedSilently(): boolean {
  return silentHookExit;
}

// ---------- hook check ----------

const STDIN_DEADLINE_MS = 3000;
const STDIN_CAP_BYTES = 1 << 20;

type HookInput = { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown };

// The whole of stdin, or null when it is not closed within the deadline or
// grows past the cap. Either way the check abstains.
function readStdin(): Promise<string | null> {
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let finished = false;
    const finish = (value: string | null): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      if (value === null) process.stdin.destroy();
      done(value);
    };
    const timer = setTimeout(() => finish(null), STDIN_DEADLINE_MS);
    process.stdin.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > STDIN_CAP_BYTES) finish(null);
      else chunks.push(chunk);
    });
    process.stdin.once("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    process.stdin.once("error", () => finish(null));
  });
}

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

// One output shape for both agents: Claude Code and Codex both read
// hookSpecificOutput.permissionDecision "deny", additionalContext and
// systemMessage from a PreToolUse hook. Never "allow" or "ask".
// Each non-blocking message uses one channel only: actionable warnings go to
// additionalContext (for the model), and a passing check goes to systemMessage
// (one line for the developer on screen).
function abstainWith(message: string): void {
  emit({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: message } });
}

function notifyScreen(message: string): void {
  emit({ hookSpecificOutput: { hookEventName: "PreToolUse" }, systemMessage: message });
}

function deny(message: string): void {
  emit({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: message } });
}

export async function aliasOf(folder: string, name: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["config", "--get", `alias.${name}`], { cwd: folder, timeout: 2000 });
    return stdout.trim() === "" ? null : stdout.trim();
  } catch {
    return null;
  }
}

type Core = typeof import("@openqodex/core");
type Config = ReturnType<Core["loadConfig"]>["config"];

const git = async (repoRoot: string, args: string[]): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd: repoRoot, timeout: 10_000 });
    return stdout.trim() === "" ? null : stdout.trim();
  } catch {
    return null;
  }
};
const commitOf = (repoRoot: string, rev: string) => git(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]);

// The change id of one pushed range, the id a review of it records. The
// range runs from what the remote branch holds (`remoteSha`), or for a new
// branch from the merge base with the base a review uses (review.default_base,
// else the remote's default branch), to the pushed commit. Two ranges count
// as the same when they start at the same commit and end in the same tree:
// the change id hashes the base commit and the diff between them. So a
// review of base B to H does not cover a push of H over a remote commit R
// that is not B, such as a force push over work the review never saw.
export async function rangeChangeId(core: Core, repoRoot: string, config: Config, remote: string, localSha: string, remoteSha: string | null): Promise<{ id: string; base: string; entries: ChangeEntry[] } | { unknown: string }> {
  let base: string | null = null;
  if (remoteSha !== null) {
    base = await commitOf(repoRoot, remoteSha);
    if (base === null) return { unknown: `the remote's commit ${remoteSha.slice(0, 12)} is not in this repository, so the push cannot be matched to a review; fetch, then push again` };
  } else {
    const named = config.defaultBase !== null ? [config.defaultBase, `${remote}/${config.defaultBase}`] : [`refs/remotes/${remote}/HEAD`];
    for (const ref of named) {
      const sha = await commitOf(repoRoot, ref);
      base = sha === null ? null : await git(repoRoot, ["merge-base", sha, localSha]);
      if (base !== null) break;
    }
    if (base === null) return { unknown: "this push starts a new branch and no base to measure it from was found (review.default_base, or the remote's default branch)" };
  }
  const change = await core.getTreeChange({ repoRoot, baseRef: base, baseSha: base, headSha: localSha, exclude: config.exclude, idOnly: true });
  return { id: change.id, base, entries: change.entries ?? [] };
}

async function repoPolicyHash(core: Core, repoRoot: string, config: Config): Promise<string> {
  let owners = "";
  try {
    owners = readInstructions(repoRoot);
  } catch {
    return core.reviewPolicyHash(config, { instructionsHash: "unreadable" });
  }
  const set = await core.resolveInstructionFiles({
    repoRoot,
    paths: config.instructionsFiles ?? [],
    owners,
    source: "work tree",
  });
  return core.reviewPolicyHash(config, { instructionsHash: set.hash });
}

// The block_on_severity the config sets in commit `base`, read from git as
// loadConfig reads the work tree: .openqodex/config.yaml, else the legacy
// .openqodex.yaml, and neither through a link or past the size cap. Null
// when that config is missing, a link, too big or not valid, or git cannot
// read it: only a config that validly chose blocking blocks.
async function blockingAt(core: Core, repoRoot: string, base: string): Promise<{ severity: string; file: string } | null> {
  const run = async (args: string[]): Promise<string> =>
    (await execFileAsync("git", args, { cwd: repoRoot, timeout: 10_000, maxBuffer: 2 * core.CONFIG_MAX_BYTES, env: { ...process.env, ...core.SERVER_GIT_ENV } })).stdout;
  // One path per call, so other files under .openqodex/ never reach the
  // output: a path names the entry itself, never what a folder holds.
  const entry = async (path: string): Promise<{ mode: string; sha: string; size: number } | null> => {
    const [meta = "", name] = (await run(["ls-tree", "-z", "-l", "--full-tree", base, "--", path])).split("\0")[0]!.split("\t");
    const [mode = "", , sha = "", size] = meta.split(/\s+/);
    return name === path ? { mode, sha, size: Number(size) } : null;
  };
  try {
    const folder = await entry(".openqodex");
    if (folder?.mode === "120000") return null;
    const entries = new Map<string, { mode: string; sha: string; size: number } | null>([
      [core.CONFIG_FILE, folder?.mode === "040000" ? await entry(core.CONFIG_FILE) : null],
      [core.LEGACY_CONFIG_FILE, await entry(core.LEGACY_CONFIG_FILE)],
    ]);
    const files = [core.CONFIG_FILE, core.LEGACY_CONFIG_FILE].filter((f) => entries.get(f) !== null);
    // loadConfig reads both files before it picks one: either one a link,
    // not a file or too big stops it.
    if (files.some((f) => !["100644", "100755"].includes(entries.get(f)!.mode) || !(entries.get(f)!.size <= core.CONFIG_MAX_BYTES))) return null;
    const file = files[0];
    if (file === undefined) return null;
    const text = await run(["cat-file", "blob", entries.get(file)!.sha]);
    const severity = core.parseConfig(text, file, { runtimeVersion: __OPENQODEX_VERSION__ }).config.blockOnSeverity;
    return severity === null ? null : { severity, file };
  } catch {
    return null;
  }
}

// The commits a pushed range starts from, all of them commits the remote
// has: for a branch the remote has, its old tip; for a new branch, the
// nearest ancestors of the pushed commit that a remote-tracking ref of
// `remote` contains, or the pushed commit itself when one does. Neither
// review.default_base nor the remote's HEAD ref is needed. Empty when the
// remote has none of the branch or git fails. Replace refs are off, and
// git's output is read as it comes, so no output limit applies.
async function remoteBases(core: Core, repoRoot: string, remote: string, range: Range): Promise<string[]> {
  if (range.remoteSha !== null) {
    const base = await commitOf(repoRoot, range.remoteSha);
    return base === null ? [] : [base];
  }
  const head = await commitOf(repoRoot, range.local);
  if (head === null) return [];
  return new Promise((done) => {
    const child = spawn("git", ["rev-list", "--boundary", head, "--not", `--remotes=${remote}`], {
      cwd: repoRoot,
      timeout: 10_000,
      env: { ...process.env, ...core.SERVER_GIT_ENV },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const bases: string[] = [];
    let sent = 0;
    let rest = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("-")) bases.push(line.slice(1));
        else sent++;
      }
    });
    child.once("error", () => done([]));
    child.once("close", (code) => done(code !== 0 ? [] : sent === 0 ? [head] : bases));
  });
}

// The work tree's config cannot be read (`error`). A lookup that fails for
// its own reasons never stops a push, but a push can carry the broken config
// itself. So the push stops when the config in any base of any pushed range
// (remoteBases) chose blocking; otherwise the error stands.
async function brokenConfig(core: Core, repoRoot: string, remote: string, error: unknown): Promise<number> {
  for (const range of pushedRanges(await readAll())) {
    for (const base of await remoteBases(core, repoRoot, remote, range)) {
      const blocking = await blockingAt(core, repoRoot, base);
      if (blocking === null) continue;
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `OpenQodex cannot read this repo's config: ${reason}\nThis repo blocks a push without a passing review (block_on_severity: ${blocking.severity} in ${blocking.file} at ${base.slice(0, 12)}). Fix the config, then push again.\n`,
      );
      return 1;
    }
  }
  throw error;
}

// How many saved reviews a push looks through for one that contains it, so a
// push stays fast however many reviews are saved.
const CONTAINING_LIMIT = 20;

type MatchedReceipt = { receipt: GateReceipt; containingMatch: boolean };

function entriesContainAll(container: readonly PushedEntry[], subset: readonly PushedEntry[]): boolean {
  const byPath = new Map(container.map((e) => [e.path, e]));
  for (const p of subset) {
    const c = byPath.get(p.path);
    if (c === undefined || c.mode !== p.mode || c.blob !== p.blob) return false;
  }
  return true;
}

// The newest complete review whose reviewed entries or containing range cover
// the pushed change, among the newest saved reviews (CONTAINING_LIMIT).
// Matches same-base receipts via reviewed_entries (allowing leftover untracked
// or excluded files from the review) and containing-ancestor receipts only when
// every pushed entry appears identically in the reviewed change (blocking
// canceled intermediate edits from sneaking through). Prefers a receipt that
// matches the current policy; falls back to a content-matching receipt with
// mismatched policy so checkPush reports policy mismatch accurately.
async function containingReceipt(
  core: Core,
  repoRoot: string,
  config: Config,
  saved: GateReceipt[],
  pushBase: string,
  localSha: string,
  pushedId: string,
  pushedEntries: readonly PushedEntry[],
  policyHash: string,
): Promise<MatchedReceipt | null> {
  let checkedPushBaseAncestor: boolean | null = null;
  const pushBaseIsAncestor = async (): Promise<boolean> => {
    if (checkedPushBaseAncestor === null) checkedPushBaseAncestor = await isAncestor(repoRoot, pushBase, localSha);
    return checkedPushBaseAncestor;
  };
  // The change from one base to the pushed commit, worked out once per base.
  const fromBase = new Map<string, { id: string; entries: ChangeEntry[] } | null>();
  let policyMismatchFallback: MatchedReceipt | null = null;

  const consider = (match: MatchedReceipt): MatchedReceipt | null => {
    const probe = core.checkPush({
      currentChangeId: pushedId,
      receipt: match.receipt,
      config,
      policyHash,
      pushedBaseSha: pushBase,
      pushedEntries,
      containingMatch: match.containingMatch,
    });
    if (probe.reason !== "other_settings") return match;
    policyMismatchFallback ??= match;
    return null;
  };

  for (const receipt of saved) {
    if (receipt.kind !== "complete") continue;
    if (receipt.base.sha === pushBase) {
      if (receipt.reviewed_entries !== undefined && core.matchesReviewedEntries(receipt, pushedEntries, false) !== null) {
        const accepted = consider({ receipt, containingMatch: false });
        if (accepted !== null) return accepted;
      }
      continue;
    }
    if (!(await pushBaseIsAncestor())) continue;
    let span = fromBase.get(receipt.base.sha);
    if (span === undefined) {
      const base = await commitOf(repoRoot, receipt.base.sha);
      if (base !== null && (await isAncestor(repoRoot, base, pushBase))) {
        const c = await core.getTreeChange({ repoRoot, baseRef: base, baseSha: base, headSha: localSha, exclude: config.exclude, idOnly: true });
        span = { id: c.id, entries: c.entries ?? [] };
      } else {
        span = null;
      }
      fromBase.set(receipt.base.sha, span);
    }
    if (span === null) continue;
    if (receipt.reviewed_entries !== undefined) {
      if (
        core.matchesReviewedEntries(receipt, span.entries, false) !== null &&
        core.matchesReviewedEntries(receipt, pushedEntries, true) !== null
      ) {
        const accepted = consider({ receipt, containingMatch: true });
        if (accepted !== null) return accepted;
      }
    } else if (span.id === receipt.change_id && entriesContainAll(span.entries, pushedEntries)) {
      const accepted = consider({ receipt: { ...receipt, change_id: pushedId }, containingMatch: false });
      if (accepted !== null) return accepted;
    }
  }
  return policyMismatchFallback;
}

async function isAncestor(repoRoot: string, older: string, newer: string, env: Readonly<Record<string, string>> = {}): Promise<boolean> {
  try {
    await execFileAsync("git", ["merge-base", "--is-ancestor", older, newer], { cwd: repoRoot, timeout: 10_000, env: { ...process.env, ...env } });
    return true;
  } catch {
    return false;
  }
}

// The one command shape the agent hook recognises, after trimming: `git
// push`, then plain words separated by single spaces: any of these options,
// an optional remote name, and at most one refspec that is `HEAD` or the
// current branch's name. Two additions around it: a leading `cd <folder> && `
// (the push is then judged in that folder), and one output trim at the end:
// `2>&1`, `2>/dev/null`, `| tail -n N`, `| tail -N`, the same with head, or
// `2>&1` before one of those pipes. The folder is plain words, or one quoted
// run without `$`, a backtick or a backslash; it is absolute or starts with
// `./` or `../`, because the shell can find any other name through CDPATH. Anything else (`src:dst`, `+`, `--no-verify`, a second refspec, any
// other option, other quotes, `$`, `;`, `||`, a second `&&`, a second `cd`,
// any other pipe or redirect, a newline, `-C`, a wrapper) is not recognised.
// For a recognised line the hook asks whether the commits the current branch
// adds to the remote have a review; it never works out any other push.
const PLAIN_OPTIONS = new Set(["-u", "--set-upstream", "-f", "--force", "--force-with-lease"]);
const REMOTE = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;
const CD = /^cd ('[^'$`\\\n\r]*'|"[^"$`\\\n\r]*"|[A-Za-z0-9._/][A-Za-z0-9._/-]*) && /;
const TRIM = / (?:2>&1(?: \| (?:tail|head) (?:-n \d+|-\d+))?|2>\/dev\/null|\| (?:tail|head) (?:-n \d+|-\d+))$/;

// A recognised line: the folder its leading `cd` names (null for none) and
// the push itself, without the `cd` and the output trim; null when the line
// is not recognised.
export function plainLine(command: string): { folder: string | null; push: string } | null {
  let push = command.trim();
  let folder: string | null = null;
  const cd = CD.exec(push);
  if (cd !== null) {
    folder = cd[1]!.replace(/^(['"])(.*)\1$/s, "$2");
    // Only a path the shell cannot look up through CDPATH: absolute, or
    // starting with `.` or `..` as a whole first part.
    if (!/^(\/|\.\.?(\/|$))/.test(folder)) return null;
    push = push.slice(cd[0].length);
  }
  push = push.replace(TRIM, "");
  return plainWords(push) === null ? null : { folder, push };
}

// The remote and the refspec the line names, in that order; null when the
// line is not recognised.
function plainWords(command: string): string[] | null {
  const words = command.trim().split(" ");
  if (words[0] !== "git" || words[1] !== "push") return null;
  const rest = words.slice(2).filter((w) => !PLAIN_OPTIONS.has(w));
  if (rest.length > 2 || (rest[0] !== undefined && !REMOTE.test(rest[0])) || (rest[1] !== undefined && !BRANCH.test(rest[1]))) return null;
  return rest;
}

// The refspec the line names, "" for none; null when the line is not recognised.
export function plainPush(command: string): string | null {
  const line = plainLine(command);
  const rest = line === null ? null : plainWords(line.push);
  return rest === null ? null : (rest[1] ?? "");
}

// Whether the remote already has `sha`: a remote-tracking ref of `remote`
// contains it. A commit only a local branch holds does not count. Replace
// refs are off, as onlyStateChanged reads the change.
async function remoteHolds(core: Core, repoRoot: string, remote: string, sha: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("git", ["for-each-ref", "--count=1", "--format=%(refname)", `--contains=${sha}`, `refs/remotes/${remote}/`], { cwd: repoRoot, timeout: 10_000, env: { ...process.env, ...core.SERVER_GIT_ENV } });
    return stdout.trim() !== "";
  } catch {
    return false;
  }
}

// The commits from `base`, which the remote has (`held`, else a
// remote-tracking ref of `remote` contains it), to `head` change nothing but
// .openqodex/, which a review leaves out: no review can record such a push.
// A git error is false, so the push is looked up as before.
async function onlyState(core: Core, repoRoot: string, remote: string, base: string, head: string, held: boolean): Promise<boolean> {
  try {
    return (held || (await remoteHolds(core, repoRoot, remote, base))) && (await core.onlyStateChanged(repoRoot, base, head));
  } catch {
    return false;
  }
}

const FORCE_OPTIONS = new Set(["-f", "--force", "--force-with-lease"]);

// The agent hook's skip, for a recognised line: HEAD changes nothing but
// .openqodex/ from the review's `base` (onlyState), and the work tree and
// index change nothing but .openqodex/ from HEAD, so the developer's current
// work is what the push sends. The remote is the one the line names, else
// the one git pushes the current branch to. Never for a push that could
// remove commits from the remote branch (a force option, or a remote tip
// that is not an ancestor of HEAD), or that sends more than the current
// branch (push.default matching, a remote's push refspecs or mirror
// setting, push.followTags).
async function onlyStateWork(core: Core, repoRoot: string, command: string, base: string): Promise<boolean> {
  const current = await git(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const head = await commitOf(repoRoot, "HEAD");
  const words = plainWords(command);
  if (current === null || head === null || words === null) return false;
  if (command.trim().split(" ").some((w) => FORCE_OPTIONS.has(w))) return false;
  const remote =
    words[0] ??
    (await git(repoRoot, ["config", "--get", `branch.${current}.pushRemote`])) ??
    (await git(repoRoot, ["config", "--get", "remote.pushDefault"])) ??
    (await git(repoRoot, ["config", "--get", `branch.${current}.remote`])) ??
    "origin";
  const pushDefault = await git(repoRoot, ["config", "--get", "push.default"]);
  if (pushDefault === "matching") return false;
  if ((await git(repoRoot, ["config", "--get-all", `remote.${remote}.push`])) !== null) return false;
  if ((await git(repoRoot, ["config", "--type=bool", "--get", `remote.${remote}.mirror`])) === "true") return false;
  if ((await git(repoRoot, ["config", "--type=bool", "--get", "push.followTags"])) === "true") return false;
  // The remote branch the push updates: the upstream's name under
  // push.default upstream with no refspec, else the current branch's.
  const merge = words[1] === undefined && pushDefault === "upstream" ? await git(repoRoot, ["config", "--get", `branch.${current}.merge`]) : null;
  const target = merge?.replace(/^refs\/heads\//, "") ?? current;
  const tip = await commitOf(repoRoot, `refs/remotes/${remote}/${target}`);
  if (tip !== null && !(await isAncestor(repoRoot, tip, head, core.SERVER_GIT_ENV))) return false;
  if (!(await onlyState(core, repoRoot, remote, base, head, false))) return false;
  try {
    const work = await core.getChange({ repoRoot, scope: { uncommitted: true }, exclude: [], idOnly: true });
    return work.id === core.emptyChangeId(work.baseSha);
  } catch {
    return false;
  }
}

// Whether a repository opted out of the git pre-push hook (--hook none) in
// install.json: this work tree's own recorded choice wins; otherwise a choice
// recorded for the repository's shared git common dir applies (Trap T7).
export async function isRepoHookOptedOut(record: InstallRecord, repoRoot: string): Promise<boolean> {
  const own = record.hookChoices.find((c) => c.repo === repoRoot);
  if (own !== undefined) return own.hook === "none";
  const noneChoices = record.hookChoices.filter((c) => c.hook === "none");
  const noneCommons = (record.hookCommonDirs ?? []).filter((c) => c.hook === "none");
  if (noneChoices.length === 0 && noneCommons.length === 0) return false;
  const common = await gitCommonDir(repoRoot);
  if (common === null) return false;
  const byCommon = (record.hookCommonDirs ?? []).find((c) => c.commonDir === common);
  if (byCommon !== undefined) return byCommon.hook === "none";
  // Legacy records before hookCommonDirs: use the most recent choice recorded
  // for a sibling work tree sharing this common dir.
  for (let i = record.hookChoices.length - 1; i >= 0; i--) {
    const c = record.hookChoices[i]!;
    if ((await gitCommonDir(c.repo)) === common) return c.hook === "none";
  }
  return false;
}

const PASTED_PRE_PUSH_RE = /(?:^|[\s/'"])openqodex(?:@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)?['"]?\s+hook\s+pre-push(?:\s|$)/;

function hasPastedPrePushCommand(text: string): boolean {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (PASTED_PRE_PUSH_RE.test(line)) return true;
  }
  return false;
}

function hasOpenQodexHookContent(text: string): boolean {
  return text.includes(GIT_HOOK_MARKER) || text.includes(HOOK_BLOCK_START) || hasPastedPrePushCommand(text);
}

function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    if (process.platform !== "win32" && (st.mode & 0o111) === 0) return false;
    return true;
  } catch {
    return false;
  }
}

function isHookFileActive(path: string, requireExecutable: boolean): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    if (requireExecutable && process.platform !== "win32" && (st.mode & 0o111) === 0) return false;
    const text = readText(path);
    return text !== null && hasOpenQodexHookContent(text);
  } catch {
    return false;
  }
}

const LEFTHOOK_HOOK_RE = /\b(?:call_lefthook|lefthook)\b.*\brun\b.*\bpre-push\b/;

function isLefthookHookFile(path: string): boolean {
  if (!isExecutableFile(path)) return false;
  const text = readText(path);
  if (text === null) return false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (LEFTHOOK_HOOK_RE.test(line)) return true;
  }
  return false;
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const LEFTHOOK_CONFIGS = [
  "lefthook.yml",
  "lefthook.yaml",
  ".lefthook.yml",
  ".lefthook.yaml",
  "lefthook-local.yml",
  "lefthook-local.yaml",
  ".lefthook-local.yml",
  ".lefthook-local.yaml",
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lefthookJobsHavePrePush(jobs: unknown): boolean {
  if (!Array.isArray(jobs)) return false;
  for (const job of jobs) {
    if (!isPlainObject(job) || job.skip === true) continue;
    if (typeof job.run === "string" && hasPastedPrePushCommand(job.run)) return true;
    if (isPlainObject(job.group) && lefthookJobsHavePrePush(job.group.jobs)) return true;
  }
  return false;
}

async function hasLefthookPrePush(repoRoot: string): Promise<boolean> {
  const existingConfigs = LEFTHOOK_CONFIGS.map((name) => join(repoRoot, name)).filter((p) => existsSync(p));
  if (existingConfigs.length > 0) {
    const { parse } = await import("yaml");
    for (const cfgPath of existingConfigs) {
      try {
        const raw = readText(cfgPath);
        if (raw === null) continue;
        const doc: unknown = parse(raw);
        if (!isPlainObject(doc)) continue;
        const prePush = doc["pre-push"];
        if (!isPlainObject(prePush) || prePush.skip === true) continue;
        if (isPlainObject(prePush.commands)) {
          for (const cmd of Object.values(prePush.commands)) {
            if (!isPlainObject(cmd) || cmd.skip === true) continue;
            if (typeof cmd.run === "string" && hasPastedPrePushCommand(cmd.run)) return true;
          }
        }
        if (lefthookJobsHavePrePush(prePush.jobs)) return true;
      } catch {
        // Unreadable or invalid YAML: ignore and keep checking.
      }
    }
  }
  const scriptsDir = join(repoRoot, ".lefthook", "pre-push");
  try {
    if (statSync(scriptsDir).isDirectory()) {
      for (const entry of readdirSync(scriptsDir)) {
        if (isHookFileActive(join(scriptsDir, entry), false)) return true;
      }
    }
  } catch {
    // no .lefthook/pre-push directory
  }
  return false;
}

// True when a Git-level OpenQodex pre-push check (the machine-wide Git 2.54.0+
// config hook, an installed hook file, a marked block, or a pasted v0.29 line
// in Husky or Lefthook wired into Git) will run for `repoRoot`. When true, the
// agent hook stays silent so only one voice speaks. When in doubt, returns
// false so the agent check runs.
async function hasActiveGitHook(repoRoot: string, home: string): Promise<boolean> {
  let record: InstallRecord | null = null;
  try {
    record = loadRecord(home);
  } catch {
    // unreadable install record: fall through to file check
  }
  if (await isConfigHookActive(repoRoot)) {
    if (record === null || !(await isRepoHookOptedOut(record, repoRoot))) return true;
  }
  let hooksDir: string;
  try {
    hooksDir = await gitPath(repoRoot, "hooks");
  } catch {
    return false;
  }
  const hookPath = join(hooksDir, "pre-push");
  const resolvedHooksDir = realOrResolved(hooksDir);
  const huskyDir = realOrResolved(join(repoRoot, ".husky"));
  const huskyUnderDir = realOrResolved(join(repoRoot, ".husky", "_"));

  if (isHookFileActive(hookPath, true)) {
    // Husky v8 points core.hooksPath at .husky; HUSKY=0 skips it.
    if (process.env.HUSKY === "0" && resolvedHooksDir === huskyDir) return false;
    return true;
  }

  // Husky v9 points core.hooksPath at .husky/_ and runs .husky/_/pre-push -> h -> .husky/pre-push.
  if (
    process.env.HUSKY !== "0" &&
    resolvedHooksDir === huskyUnderDir &&
    (await git(repoRoot, ["config", "--get", "core.hooksPath"])) !== null &&
    isExecutableFile(hookPath) &&
    existsSync(join(hooksDir, "h")) &&
    isHookFileActive(join(repoRoot, ".husky", "pre-push"), false)
  ) {
    return true;
  }

  // Lefthook installs a pre-push script at Git's hooks path that calls lefthook run pre-push.
  if (process.env.LEFTHOOK !== "0" && isLefthookHookFile(hookPath) && (await hasLefthookPrePush(repoRoot))) {
    return true;
  }

  return false;
}

const OUTCOME_RANK: Record<PushOutcome, number> = { passed: 1, noted: 2, stopped: 3 };
const REASON_RANK: Record<PushReason, number> = {
  skipped: 1,
  reviewed: 2,
  incomplete: 3,
  cannot_tell: 4,
  other_settings: 5,
  earlier_version: 6,
  not_reviewed: 7,
  blocked_findings: 8,
};

type CheckResult = { outcome: PushOutcome; reason: PushReason };

function worseResult(a: CheckResult | null, b: CheckResult): CheckResult {
  if (a === null) return b;
  if (OUTCOME_RANK[b.outcome] !== OUTCOME_RANK[a.outcome]) return OUTCOME_RANK[b.outcome] > OUTCOME_RANK[a.outcome] ? b : a;
  return REASON_RANK[b.reason] > REASON_RANK[a.reason] ? b : a;
}

function outcomeOf(decision: { decision: "abstain" | "deny"; reason: PushReason }): PushOutcome {
  if (decision.decision === "deny") return "stopped";
  return decision.reason === "reviewed" ? "passed" : "noted";
}

function recordPushChecked(args: { source: PushSource; outcome: PushOutcome; reason: PushReason; blocking: boolean; started: number }): void {
  recordEvent("push.checked", () =>
    pushCheckedProps({
      source: args.source,
      outcome: args.outcome,
      reason: args.reason,
      blocking: args.blocking,
      durationMs: Date.now() - args.started,
    }),
  );
}

// Resolves what a recognised plain `git push` command sends, reusing the same
// remote and target-branch rules as git so `hook check` checks committed work
// (Trap T14) instead of getting fooled by unrelated dirty work-tree edits.
async function resolveAgentPushTarget(
  repoRoot: string,
  pushCommand: string,
): Promise<{
  remote: string;
  remoteSha: string | null;
  head: string | null;
  force: boolean;
  multiTarget: boolean;
}> {
  const current = await git(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const head = await commitOf(repoRoot, "HEAD");
  const words = plainWords(pushCommand) ?? [];
  const force = pushCommand.trim().split(" ").some((w) => FORCE_OPTIONS.has(w));
  const remote =
    words[0] ??
    (current !== null ? await git(repoRoot, ["config", "--get", `branch.${current}.pushRemote`]) : null) ??
    (await git(repoRoot, ["config", "--get", "remote.pushDefault"])) ??
    (current !== null ? await git(repoRoot, ["config", "--get", `branch.${current}.remote`]) : null) ??
    "origin";
  const pushDefault = await git(repoRoot, ["config", "--get", "push.default"]);
  const multiTarget =
    pushDefault === "matching" ||
    (await git(repoRoot, ["config", "--get-all", `remote.${remote}.push`])) !== null ||
    (await git(repoRoot, ["config", "--type=bool", "--get", `remote.${remote}.mirror`])) === "true" ||
    (await git(repoRoot, ["config", "--type=bool", "--get", "push.followTags"])) === "true";
  const merge = words[1] === undefined && pushDefault === "upstream" && current !== null ? await git(repoRoot, ["config", "--get", `branch.${current}.merge`]) : null;
  const target = merge?.replace(/^refs\/heads\//, "") ?? (words[1] !== undefined && words[1] !== "HEAD" ? words[1] : current);
  const remoteSha = target !== null ? await commitOf(repoRoot, `refs/remotes/${remote}/${target}`) : null;
  return { remote, remoteSha, head, force, multiTarget };
}

function pushReviewRunner(home: string): string {
  const launcher = launcherPath(home);
  return existsSync(launcher) ? launcherRunner(launcher) : directRunner();
}

function cannotTell(runner: string): string {
  return `OpenQodex could not tell what this push sends. Run ${runner} review and push with plain git push.`;
}

async function decide(input: HookInput): Promise<void> {
  const started = Date.now();
  if (typeof input.tool_name === "string" && input.tool_name !== "Bash") return;
  const command = input.tool_input?.command;
  if (typeof command !== "string") return;
  const cwd = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : process.cwd();
  const pushes = await pushCommands(command, cwd, aliasOf);
  if (pushes.length === 0) return;

  // Loaded only for a push, so every other shell command stays fast.
  const core = await import("@openqodex/core");
  const home = openqodexHomeDir();
  const runner = pushReviewRunner(home);
  const line = plainLine(command);
  const spec = plainPush(command);
  // A recognised line runs in `cwd`, or in the folder its `cd` names; any
  // other is checked in the folders it pushes from, as one the hook cannot
  // tell.
  const roots: string[] = [];
  const noVerifyRoots = new Set<string>();
  const denials = new Set<string>();
  const notes = new Set<string>();
  const passes = new Set<string>();
  const targets = line !== null ? [{ folder: resolve(cwd, line.folder ?? "."), noVerify: false }] : pushes;
  for (const target of targets) {
    try {
      const root = await core.findRepoRoot(target.folder);
      if (!roots.includes(root)) roots.push(root);
      if (target.noVerify) noVerifyRoots.add(root);
    } catch {
      // not a repository: git itself will say so. A `cd` folder that is not
      // a checkout leaves the hook unable to tell where the push runs.
      if (line !== null && line.folder !== null) notes.add(cannotTell(runner));
    }
  }

  if (process.env.OPENQODEX_SKIP === "1") {
    let anyConfigured = false;
    let anyBlocking = false;
    for (const repoRoot of roots) {
      const { config, path } = core.loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ });
      if (path === null) continue;
      if (!noVerifyRoots.has(repoRoot) && (await hasActiveGitHook(repoRoot, home))) continue;
      anyConfigured = true;
      if (config.blockOnSeverity !== null) anyBlocking = true;
      noteFolder(repoRoot);
    }
    if (anyConfigured) {
      recordPushChecked({ source: "agent", outcome: "noted", reason: "skipped", blocking: anyBlocking, started });
      abstainWith("OpenQodex check skipped (OPENQODEX_SKIP is set)");
    }
    return;
  }

  for (const repoRoot of roots) {
    const { config, path } = core.loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ });
    // A repository opts in with a settings file (.openqodex/config.yaml, or
    // the legacy .openqodex.yaml). Without one the hook says nothing.
    if (path === null) continue;
    // One voice per push: when a Git-level check is active for this repo and
    // the push does not bypass it with --no-verify, stay silent and let the
    // Git hook speak once.
    if (!noVerifyRoots.has(repoRoot) && (await hasActiveGitHook(repoRoot, home))) continue;
    noteFolder(repoRoot);
    const blocking = config.blockOnSeverity !== null;
    const where = (m: string) => (roots.length > 1 ? `${repoRoot}: ${m}` : m);
    const branch = spec === null || spec === "" || spec === "HEAD" ? null : await git(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (spec === null || (spec !== "" && spec !== "HEAD" && spec !== branch)) {
      // Not recognised: no record, never reviewed. It denies under a threshold.
      if (blocking) denials.add(where(cannotTell(runner)));
      else notes.add(where(cannotTell(runner)));
      recordPushChecked({ source: "agent", outcome: blocking ? "stopped" : "noted", reason: "cannot_tell", blocking, started });
      continue;
    }

    // Reuse the Git check's committed-range lookup so unrelated dirty files in
    // the work tree never trigger a false "not reviewed" warning (Trap T14).
    const target = await resolveAgentPushTarget(repoRoot, line!.push);
    const found = target.head !== null ? await rangeChangeId(core, repoRoot, config, target.remote, target.head, target.remoteSha) : null;
    const policyHash = await repoPolicyHash(core, repoRoot, config);

    let changeId: string;
    let receipt: GateReceipt | null;
    let pushedBaseSha: string | undefined;
    let pushedEntries: PushedEntry[] | undefined;
    let containingMatch = false;
    if (found !== null && "id" in found && target.head !== null) {
      const canSkipState =
        !target.force &&
        !target.multiTarget &&
        (target.remoteSha === null || (await isAncestor(repoRoot, target.remoteSha, target.head, core.SERVER_GIT_ENV)));
      if (canSkipState && (await onlyState(core, repoRoot, target.remote, found.base, target.head, target.remoteSha !== null))) {
        recordPushChecked({ source: "agent", outcome: "passed", reason: "skipped", blocking, started });
        continue;
      }
      changeId = found.id;
      pushedBaseSha = found.base;
      pushedEntries = found.entries;
      const exact = readHomeReceipt(home, repoRoot, changeId);
      let matched: MatchedReceipt | null = exact !== null ? { receipt: exact, containingMatch: false } : null;
      const exactPolicyOff =
        matched !== null &&
        core.checkPush({ currentChangeId: changeId, receipt: matched.receipt, config, policyHash, pushedBaseSha, pushedEntries }).reason === "other_settings";
      if (matched === null || exactPolicyOff) {
        const saved = readHomeReceipts(home, repoRoot, CONTAINING_LIMIT);
        const alt = await containingReceipt(core, repoRoot, config, saved, found.base, target.head, changeId, found.entries, policyHash);
        if (
          alt !== null &&
          (matched === null ||
            core.checkPush({ currentChangeId: changeId, receipt: alt.receipt, config, policyHash, pushedBaseSha, pushedEntries, containingMatch: alt.containingMatch }).reason !== "other_settings")
        ) {
          matched = alt;
        }
      }
      receipt = matched?.receipt ?? readHomeReceipt(home, repoRoot, "latest");
      containingMatch = matched?.containingMatch ?? false;
    } else {
      // No remote or base ref could be resolved (for example a new repo with
      // no remote yet): fall back to the work-tree change lookup.
      const change = await core.getChange({ repoRoot, scope: {}, exclude: config.exclude, defaultBase: config.defaultBase, idOnly: true });
      if (await onlyStateWork(core, repoRoot, line!.push, change.baseSha)) {
        recordPushChecked({ source: "agent", outcome: "passed", reason: "skipped", blocking, started });
        continue;
      }
      changeId = change.id;
      pushedBaseSha = change.baseSha;
      pushedEntries = change.entries;
      receipt = readHomeReceipt(home, repoRoot, changeId) ?? readHomeReceipt(home, repoRoot, "latest");
    }

    // Only the record in the developer's own home counts, never one under
    // the repository's .openqodex/, which a branch can carry.
    const decision = core.checkPush({ currentChangeId: changeId, receipt, config, runner, policyHash, pushedBaseSha, pushedEntries, containingMatch });
    recordPushChecked({ source: "agent", outcome: outcomeOf(decision), reason: decision.reason, blocking, started });
    if (decision.decision === "deny") denials.add(where(decision.message ?? "OpenQodex blocks this push"));
    else if (decision.message) {
      if (decision.reason === "reviewed" && receipt?.kind === "complete" && receipt.seats_asked === undefined) {
        passes.add(where(decision.message));
      } else {
        notes.add(where(decision.message));
      }
    }
  }
  if (denials.size > 0) deny([...denials, ...notes].join("\n"));
  else if (notes.size > 0) abstainWith([...notes].join("\n"));
  else if (passes.size > 0) notifyScreen([...passes].join("\n"));
}

async function check(): Promise<number> {
  try {
    const raw = await readStdin();
    if (raw === null) return EXIT_OK;
    const input = JSON.parse(raw) as unknown;
    if (typeof input !== "object" || input === null) return EXIT_OK;
    await decide(input as HookInput);
  } catch (error) {
    // Never break a push by accident: say why on stderr, print nothing.
    process.stderr.write(`openqodex hook check: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  return EXIT_OK;
}

// ---------- hook pre-push ----------

const ZERO_SHA = /^0+$/;

function readAll(): Promise<string> {
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.once("end", () => done(Buffer.concat(chunks).toString("utf8")));
    process.stdin.once("error", () => done(Buffer.concat(chunks).toString("utf8")));
  });
}

// The ranges a push sends, from git's lines on stdin: `<local ref> <local
// sha> <remote ref> <remote sha>`. An all-zero local sha deletes the remote
// ref and sends nothing; an all-zero remote sha starts a new branch (null).
// No lines (a push that sends nothing) is no range: nothing to check.
type Range = { localRef: string; local: string; remoteRef: string; remoteSha: string | null };

function pushedRanges(input: string): Range[] {
  const lines = input.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const out = new Map<string, Range>();
  for (const l of lines) {
    const [localRef = "", local, remoteRef = "", remote] = l.split(/\s+/);
    if (local === undefined || ZERO_SHA.test(local)) continue;
    const remoteSha = remote === undefined || ZERO_SHA.test(remote) ? null : remote;
    if (remoteSha === local) continue; // the remote has it already: nothing is sent
    out.set(`${local} ${remoteSha}`, { localRef, local, remoteRef, remoteSha });
  }
  return [...out.values()];
}

async function runGitPrePushCheck(opts: {
  source: PushSource;
  core: Core;
  repoRoot: string;
  config: Config;
  remote: string;
  started: number;
}): Promise<number> {
  const { source, core, repoRoot, config, remote, started } = opts;
  const ranges = pushedRanges(await readAll());
  if (ranges.length === 0) {
    silenceRun();
    silentHookExit = true;
    return EXIT_OK;
  }
  const blocking = config.blockOnSeverity !== null;
  if (process.env.OPENQODEX_SKIP === "1") {
    process.stderr.write("OpenQodex check skipped (OPENQODEX_SKIP is set)\n");
    recordPushChecked({ source, outcome: "noted", reason: "skipped", blocking, started });
    return EXIT_OK;
  }
  const home = openqodexHomeDir();
  const runner = pushReviewRunner(home);
  const policyHash = await repoPolicyHash(core, repoRoot, config);
  // Only the records in the developer's own home count (see hook check).
  const newest = readHomeReceipt(home, repoRoot, "latest");
  const saved = readHomeReceipts(home, repoRoot, CONTAINING_LIMIT);
  const messages = new Set<string>();
  let denied = false;
  let summary: CheckResult | null = null;
  for (const range of ranges) {
    const found = await rangeChangeId(core, repoRoot, config, remote, range.local, range.remoteSha);
    // The remote's old tip is a commit the remote has; a new branch's base
    // counts only when a remote-tracking ref contains it.
    if ("id" in found && (await onlyState(core, repoRoot, remote, found.base, range.local, range.remoteSha !== null))) {
      summary = worseResult(summary, { outcome: "passed", reason: "skipped" });
      continue;
    }
    if (!("id" in found)) {
      messages.add(`OpenQodex could not tell what this push sends (${found.unknown}). Run ${runner} review, then push again.`);
      if (blocking) denied = true;
      summary = worseResult(summary, { outcome: blocking ? "stopped" : "noted", reason: "cannot_tell" });
      continue;
    }
    const changeId = found.id;
    const exact = readHomeReceipt(home, repoRoot, changeId);
    let matched: MatchedReceipt | null = exact !== null ? { receipt: exact, containingMatch: false } : null;
    const exactPolicyOff =
      matched !== null &&
      core.checkPush({ currentChangeId: changeId, receipt: matched.receipt, config, policyHash, pushedBaseSha: found.base, pushedEntries: found.entries }).reason === "other_settings";
    if (matched === null || exactPolicyOff) {
      const alt = await containingReceipt(core, repoRoot, config, saved, found.base, range.local, changeId, found.entries, policyHash);
      if (
        alt !== null &&
        (matched === null ||
          core.checkPush({ currentChangeId: changeId, receipt: alt.receipt, config, policyHash, pushedBaseSha: found.base, pushedEntries: found.entries, containingMatch: alt.containingMatch }).reason !== "other_settings")
      ) {
        matched = alt;
      }
    }
    const receipt = matched?.receipt ?? newest;
    const decision = core.checkPush({
      currentChangeId: changeId,
      receipt,
      config,
      runner,
      policyHash,
      pushedBaseSha: found.base,
      pushedEntries: found.entries,
      containingMatch: matched?.containingMatch ?? false,
    });
    if (decision.decision === "deny") denied = true;
    summary = worseResult(summary, { outcome: outcomeOf(decision), reason: decision.reason });
    if (decision.message === null) continue;
    // A branch the remote has, with no upstream here: a review measures it
    // from another base than the push, so say how to line the two up.
    const unreviewed = decision.reason === "not_reviewed" || decision.reason === "earlier_version";
    const branch = range.remoteRef.replace(/^refs\/heads\//, "");
    const upstream = range.localRef.startsWith("refs/heads/") ? await git(repoRoot, ["for-each-ref", "--format=%(upstream)", range.localRef]) : null;
    const local = range.localRef.replace(/^refs\/heads\//, "");
    const fix = unreviewed && range.remoteSha !== null && upstream === null ? ` If you reviewed it already, set upstream with git branch --set-upstream-to ${shQuote(`${remote}/${branch}`)} ${shQuote(local)}. Then run ${runner} review and push.` : "";
    messages.add(`${decision.message}${fix}`);
  }
  if (summary !== null) {
    recordPushChecked({ source, outcome: summary.outcome, reason: summary.reason, blocking, started });
  }
  for (const m of messages) process.stderr.write(`${m}\n`);
  return denied ? 1 : EXIT_OK;
}

// `openqodex hook pre-push <remote>`, run by the per-repo git pre-push hook.
// The same lookup as the agent hook (core checkPush), for exactly what is
// pushed. Silent (exit 0, zero output) when the repo has no OpenQodex settings
// file (Trap T6) or when Git's config hook `openqodex` already runs for this
// push (Trap T4).
async function prePush(args: string[]): Promise<number> {
  const started = Date.now();
  // Git sets these for hooks; they would point git at another index or tree.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete process.env[name];
  const repoRoot = await repoRootOf(process.cwd());
  if (repoRoot === null) return fail("openqodex hook pre-push: run it inside a git repository");
  // Trap T4: config hooks run before hookdir hooks; if Git's config hook is
  // active in this repository, step aside so only one voice speaks.
  if (await isConfigHookActive(repoRoot)) {
    silenceRun();
    silentHookExit = true;
    return EXIT_OK;
  }
  const core = await import("@openqodex/core");
  const remote = args[0] ?? "origin";
  let config: Config;
  let configPath: string | null;
  try {
    ({ config, path: configPath } = core.loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ }));
  } catch (error) {
    return brokenConfig(core, repoRoot, remote, error);
  }
  // Trap T6: a repository opts in with a settings file. Without one, exit silently.
  if (configPath === null) {
    silenceRun();
    silentHookExit = true;
    return EXIT_OK;
  }
  return runGitPrePushCheck({ source: "git_file", core, repoRoot, config, remote, started });
}

// `openqodex hook pre-push-global <remote>`, run by the Git 2.54.0+ machine-wide
// config hook. Silent in any repository without a settings file (Trap T6) or
// opted out with `--hook none` across any work tree (Trap T7).
async function prePushGlobal(args: string[]): Promise<number> {
  const started = Date.now();
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete process.env[name];
  const repoRoot = await repoRootOf(process.cwd());
  if (repoRoot === null) {
    silenceRun();
    silentHookExit = true;
    return EXIT_OK;
  }
  const home = openqodexHomeDir();
  try {
    const record = loadRecord(home);
    if (await isRepoHookOptedOut(record, repoRoot)) {
      silenceRun();
      silentHookExit = true;
      return EXIT_OK;
    }
  } catch {
    // unreadable install record: keep checking
  }
  const core = await import("@openqodex/core");
  const remote = args[0] ?? "origin";
  let config: Config;
  let configPath: string | null;
  try {
    ({ config, path: configPath } = core.loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ }));
  } catch (error) {
    return brokenConfig(core, repoRoot, remote, error);
  }
  if (configPath === null) {
    silenceRun();
    silentHookExit = true;
    return EXIT_OK;
  }
  return runGitPrePushCheck({ source: "git_config", core, repoRoot, config, remote, started });
}

// ---------- hook install / uninstall ----------

// Shell-function wrapper for Git 2.54.0+ config hooks (Traps T2, T3, T13):
// Git appends hook arguments at the end of `hook.openqodex.command`, so a bare
// `... "$@" || [ $? -ne 1 ]` fails syntax. Wrapping in `f() { ... }; f`
// passes Git's arguments safely, fails open when the launcher is missing or
// exits non-1 (including downgrade to an older version that lacks
// `pre-push-global`), and still stops the push on exit 1.
export const MISSING_LAUNCHER_LINE =
  "This push was not checked because OpenQodex is not installed. Run npx openqodex init to install it.";

export function configHookCommand(launcher: string): string {
  const q = shQuote(launcher);
  const msg = shQuote(MISSING_LAUNCHER_LINE);
  return `f() { if [ -x ${q} ]; then ${q} hook pre-push-global "$@" || [ $? -ne 1 ]; else if [ -f .openqodex/config.yaml ] || [ -f .openqodex.yaml ]; then echo ${msg} >&2; fi; return 0; fi; }; f`;
}

// Where `git config --global` writes on this machine.
export function globalGitConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GIT_CONFIG_GLOBAL !== undefined && env.GIT_CONFIG_GLOBAL !== "") return env.GIT_CONFIG_GLOBAL;
  const xdgBase = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== "" ? env.XDG_CONFIG_HOME : join(homedir(), ".config");
  const xdg = join(xdgBase, "git", "config");
  if (existsSync(xdg)) return xdg;
  return join(homedir(), ".gitconfig");
}

async function readGlobalConfigHook(): Promise<{ event: string | null; command: string | null; origin: string | null }> {
  const get = async (key: string): Promise<{ value: string | null; origin: string | null }> => {
    try {
      const { stdout } = await execFileAsync("git", ["config", "--global", "--show-origin", "-z", "--get", key], { timeout: 5000 });
      const parts = stdout.split("\0");
      if (parts.length >= 2) {
        const rawOrigin = parts[0]!;
        const origin = rawOrigin.startsWith("file:") ? rawOrigin.slice("file:".length) : rawOrigin;
        const value = parts[1]!;
        return { value: value === "" ? null : value, origin };
      }
      return { value: null, origin: null };
    } catch {
      return { value: null, origin: null };
    }
  };
  const ev = await get("hook.openqodex.event");
  const cmd = await get("hook.openqodex.command");
  return { event: ev.value, command: cmd.value, origin: cmd.origin ?? ev.origin };
}

async function writeGlobalConfigHook(command: string): Promise<void> {
  await execFileAsync("git", ["config", "--global", "hook.openqodex.event", "pre-push"], { timeout: 5000 });
  await execFileAsync("git", ["config", "--global", "hook.openqodex.command", command], { timeout: 5000 });
}

async function removeGlobalConfigHook(createdFile?: string): Promise<void> {
  try {
    await execFileAsync("git", ["config", "--global", "--remove-section", "hook.openqodex"], { timeout: 5000 });
  } catch {
    // already absent
  }
  if (createdFile !== undefined && existsSync(createdFile)) {
    const remaining = readText(createdFile);
    if (remaining !== null && remaining.trim() === "") {
      try {
        rmSync(createdFile, { force: true });
      } catch {
        // leave if unwritable
      }
    }
  }
}

export async function planGitConfigHook(record: InstallRecord, home: string): Promise<Action> {
  const launcher = launcherPath(home);
  const cmd = configHookCommand(launcher);
  const current = await readGlobalConfigHook();
  const path = current.origin ?? globalGitConfigPath();
  const label = "git global pre-push hook";
  if (current.event === "pre-push" && current.command === cmd) {
    if (record.gitConfigHook === undefined) record.gitConfigHook = { path, command: cmd };
    return { verb: "skip", path, note: `${label} already present` };
  }
  if (current.event !== null || current.command !== null) {
    const ours =
      (record.gitConfigHook !== undefined && current.command === record.gitConfigHook.command) ||
      (current.command !== null && current.command.includes("hook pre-push-global"));
    if (!ours) {
      return { verb: "keep", path, note: `${label}: hook.openqodex is already set to another command; left alone` };
    }
    return {
      verb: "update",
      path,
      note: `${label}: checks every push in repos with an OpenQodex settings file`,
      apply: async () => {
        await writeGlobalConfigHook(cmd);
        const origin = (await readGlobalConfigHook()).origin ?? path;
        record.gitConfigHook = {
          path: origin,
          command: cmd,
          ...(record.gitConfigHook?.createdFile ? { createdFile: record.gitConfigHook.createdFile } : {}),
        };
      },
    };
  }
  const existed = existsSync(path);
  return {
    verb: existed ? "update" : "create",
    path,
    note: `${label}: checks every push in repos with an OpenQodex settings file`,
    apply: async () => {
      await writeGlobalConfigHook(cmd);
      const origin = (await readGlobalConfigHook()).origin ?? path;
      record.gitConfigHook = { path: origin, command: cmd, ...(!existed ? { createdFile: origin } : {}) };
    },
  };
}

export async function planGitConfigHookRemoval(record: InstallRecord, home: string): Promise<Action | null> {
  const current = await readGlobalConfigHook();
  const launcher = launcherPath(home);
  if (current.event === null && current.command === null) {
    delete record.gitConfigHook;
    return null;
  }
  const ours =
    (record.gitConfigHook !== undefined && current.command === record.gitConfigHook.command) ||
    current.command === configHookCommand(launcher) ||
    (current.command !== null && current.command.includes("hook pre-push-global") && current.command.includes(launcher));
  const path = record.gitConfigHook?.path ?? current.origin ?? globalGitConfigPath();
  if (!ours) {
    const had = record.gitConfigHook !== undefined;
    delete record.gitConfigHook;
    return had ? { verb: "keep", path, note: "git global pre-push hook was edited after install; left in place" } : null;
  }
  return {
    verb: "remove",
    path,
    note: "git global pre-push hook",
    apply: async () => {
      await removeGlobalConfigHook(record.gitConfigHook?.createdFile);
      delete record.gitConfigHook;
    },
  };
}

// Removes the global Git config hook on `update --rollback` (Trap T13) and
// clears post-upgrade markers so a future upgrade can migrate cleanly again.
export async function removeConfigHookForRollback(home: string): Promise<void> {
  const record = loadRecord(home);
  const before = serialize(record);
  const action = await planGitConfigHookRemoval(record, home);
  if (action?.apply !== undefined) await action.apply();
  delete record.postUpgradeDone;
  saveRecord(home, record, before, homeGuard(home));
  const { resetPreparedForRollback } = await import("../prepare.js");
  resetPreparedForRollback(home);
}

// The pre-push hook. It hands git's lines to `hook pre-push`. Only exit 1
// (block_on_severity is set and no passing review of what is pushed exists)
// stops the push; a lookup or a launcher that cannot run exits 2 or 127,
// which never does.
export function gitHookScript(launcher: string): string {
  return [
    "#!/bin/sh",
    GIT_HOOK_MARKER,
    `${shQuote(launcher)} hook pre-push "$@"`,
    "status=$?",
    '[ "$status" -eq 1 ] && exit 1',
    "exit 0",
    "",
  ].join("\n");
}

// The line to add to a pre-push hook openqodex does not write (husky,
// lefthook, a hook of the developer's own). The same exit mapping as the hook
// it writes: only exit 1 stops the push; a tool that fails (exit 2) or
// cannot start never does. `args` hands on git's hook arguments (the remote
// name and URL): "$@" in a shell hook; empty for lefthook (see hookManager).
export function hookLine(command: string, args = '"$@"'): string {
  return `${command} hook pre-push ${args === "" ? "" : `${args} `}|| [ $? -ne 1 ]`;
}

// Marked block placed at the top of `.husky/pre-push` or an existing foreign
// `.git/hooks/pre-push` on Git older than 2.54.0 (Piece B7). Runs first, saves
// git's ref lines from stdin, runs the OpenQodex check on them (failing open on
// any exit code other than 1), and replays stdin to the rest of the hook so a
// foreign hook that reads stdin (such as git lfs) still gets every line. If
// `mktemp` fails, it skips OpenQodex with one stderr line so shared stdin passes
// untouched to later hooks.
// Safe under `set -e`, `set -u` and `set -o pipefail` in sh, bash, dash, ksh
// and zsh: checks `command -v` first so a missing launcher never triggers
// bash 3.2 `-e` turning exit 127 into exit 1, defaults `TMPDIR`, guards `$@`
// with `${1+"$@"}`, catches `mktemp`/`cat` failures, and checks `-r` before `exec`.
export function hookMarkedBlock(command: string, probe?: string): string {
  const check = probe ?? command.match(/^(?:'[^']*'|\S+)/)?.[0] ?? command;
  return [
    HOOK_BLOCK_START,
    GIT_HOOK_MARKER,
    `if command -v ${check} >/dev/null 2>&1; then`,
    '  oq_in=$(mktemp "${TMPDIR:-/tmp}/openqodex-pre-push.XXXXXX" 2>/dev/null || true)',
    "  oq_s=0",
    '  if [ -n "$oq_in" ]; then',
    '    cat 2>/dev/null > "$oq_in" || true',
    `    ${command} hook pre-push \${1+"$@"} < "$oq_in" || oq_s=$?`,
    '    if [ "$oq_s" -eq 1 ]; then rm -f "$oq_in" 2>/dev/null || true; exit 1; fi',
    '    if [ -r "$oq_in" ]; then exec < "$oq_in"; fi',
    '    rm -f "$oq_in" 2>/dev/null || true',
    "  else",
    '    printf \'%s\\n\' "OpenQodex: skipped pre-push check because a temporary file could not be created." >&2 || true',
    "  fi",
    "  unset oq_in oq_s",
    "fi",
    HOOK_BLOCK_END,
  ].join("\n");
}

const POSIX_SHELLS = new Set(["sh", "bash", "dash", "ksh", "zsh"]);
const ENV_VALUE_FLAGS = new Set(["-u", "-C", "-P", "-a", "--unset", "--chdir"]);

function pathBasename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

// True when `content` is plain UTF-8 text (no NUL byte, no UTF-8 BOM) that a
// POSIX-compatible shell will run: no `#!` line (git runs it with sh), or a
// `#!` line whose interpreter is sh, bash, dash, ksh or zsh, directly or
// through `env`.
export function isPosixShellHookContent(content: Buffer | string): boolean {
  let text: string;
  if (Buffer.isBuffer(content)) {
    if (content.includes(0)) return false;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
    } catch {
      return false;
    }
  } else {
    if (content.includes("\0")) return false;
    text = content;
  }
  if (text.startsWith("\uFEFF")) return false;
  if (!text.startsWith("#!")) return true;
  const nl = text.indexOf("\n");
  const firstLine = (nl === -1 ? text : text.slice(0, nl)).replace(/\r$/, "");
  const rest = firstLine.slice(2).trim();
  if (rest === "") return false;
  const tokens = rest.split(/[ \t]+/);
  let idx = 0;
  let cmd = pathBasename(tokens[idx]!);
  if (cmd === "env") {
    idx++;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === "--") {
        idx++;
        break;
      }
      if (ENV_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx++;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx++;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) return false;
    cmd = pathBasename(tokens[idx]!);
  }
  return POSIX_SHELLS.has(cmd);
}

function readHookBytes(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${errorCode(error) ?? (error as Error).message})`);
  }
}

// Restricts hook writes to the hook's own directory (`.git/hooks`, the
// configured `core.hooksPath`, or `.husky`), even when the caller's broader
// Guard also allows `repoRoot` or the user's home directory.
function hookDirGuard(path: string): Guard {
  return new Guard({ repoRoot: null, gitFolders: [], roots: [dirname(path)] });
}

const NPX_HOOK_LINE = (): string => hookLine(`npx -y openqodex@${__OPENQODEX_VERSION__}`, '"$@"');

function unsupportedHookMessage(path: string): string {
  return `${path} is written in another language; run ${NPX_HOOK_LINE()} from it`;
}

function hookBlockBounds(text: string): { start: number; end: number } | null {
  const start = text.indexOf(HOOK_BLOCK_START);
  if (start === -1) return null;
  const endAt = text.indexOf(HOOK_BLOCK_END, start);
  if (endAt === -1) return null;
  return { start, end: endAt + HOOK_BLOCK_END.length };
}

function prependHookBlock(before: string | null, block: string): string {
  if (before === null) return `#!/bin/sh\n${block}\n`;
  if (before === "") return `${block}\n`;
  if (before.startsWith("#!")) {
    const nl = before.indexOf("\n");
    if (nl === -1) return `${before}\n${block}\n`;
    const shebang = before.slice(0, nl + 1);
    const rest = before.slice(nl + 1);
    return `${shebang}${block}\n${rest}`;
  }
  return `${block}\n${before}`;
}

function stripHookBlock(text: string): string | null {
  const at = hookBlockBounds(text);
  if (at === null) return null;
  let before = text.slice(0, at.start);
  let after = text.slice(at.end);
  if (after.startsWith("\r\n")) after = after.slice(2);
  else if (after.startsWith("\n")) after = after.slice(1);
  // Drop one extra blank line added before a legacy appended block.
  if (after === "" && before.endsWith("\n\n")) before = before.slice(0, -1);
  return `${before}${after}`;
}

const MANAGED_LINE = (manager: HookManager): string => hookLine(`npx -y openqodex@${__OPENQODEX_VERSION__}`, manager.args);

async function hookFile(): Promise<{ repoRoot: string; path: string } | null> {
  const repoRoot = await repoRootOf(process.cwd());
  if (repoRoot === null) return null;
  return { repoRoot, path: await gitHookPath(repoRoot) };
}

export async function gitHookPath(repoRoot: string): Promise<string> {
  return join(await gitPath(repoRoot, "hooks"), "pre-push");
}

// A hook manager the repo uses, and how its pre-push command gets git's
// arguments. Husky runs .husky/pre-push as a shell script with git's
// arguments. Lefthook inserts them raw in place of {1} and {2} in its `run`
// line, so a remote URL holding a quote and `$(...)` would run as shell code:
// the lefthook line passes none, and the push is looked up against origin.
type HookManager = { kind: "husky" | "lefthook"; label: string; args: string };

function hookManager(repoRoot: string): HookManager | null {
  if (existsSync(join(repoRoot, ".husky"))) return { kind: "husky", label: "husky (.husky/pre-push)", args: '"$@"' };
  for (const name of ["lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml"]) {
    if (existsSync(join(repoRoot, name))) return { kind: "lefthook", label: `lefthook (${name}, under pre-push commands)`, args: "" };
  }
  return null;
}

function fail(message: string): number {
  process.stderr.write(`${message}\n`);
  return EXIT_TOOL_FAILED;
}

async function applyAll(actions: Action[]): Promise<void> {
  for (const a of actions) {
    if (!a.apply) continue;
    if (a.guard && readText(a.guard.path) !== a.guard.before) throw new Error(`changed while openqodex was running, nothing written to ${a.guard.path}`);
    await a.apply();
  }
}

// The answer init records for its hook question; `hook install` records
// yes and `hook uninstall` forgets it, so a later init does not undo either.
export function setHookChoice(record: InstallRecord, repo: string, hook: "pre-push" | "none", commonDir?: string | null): void {
  record.hookChoices = record.hookChoices.filter((c) => c.repo !== repo);
  record.hookChoices.push({ repo, hook });
  if (commonDir !== undefined && commonDir !== null) {
    record.hookCommonDirs = (record.hookCommonDirs ?? []).filter((c) => c.commonDir !== commonDir);
    record.hookCommonDirs.push({ commonDir, hook });
  }
}

export async function clearHookChoice(record: InstallRecord, repo: string, commonDir?: string | null): Promise<void> {
  record.hookChoices = record.hookChoices.filter((c) => c.repo !== repo);
  const common = commonDir !== undefined ? commonDir : await gitCommonDir(repo);
  if (common !== null && record.hookCommonDirs !== undefined) {
    let stillUsed = false;
    for (const c of record.hookChoices) {
      if ((await gitCommonDir(c.repo)) === common) {
        stillUsed = true;
        break;
      }
    }
    if (!stillUsed) {
      record.hookCommonDirs = record.hookCommonDirs.filter((c) => c.commonDir !== common);
      if (record.hookCommonDirs.length === 0) delete record.hookCommonDirs;
    }
  }
}

function planHookBlockInstall(opts: {
  path: string;
  block: string;
  usesLauncher: boolean;
  label: string;
  record: InstallRecord;
  guard: Guard;
}): Action {
  const { path, block, usesLauncher, label, record, guard } = opts;
  const beforeBytes = readHookBytes(path);
  if (beforeBytes !== null && !isPosixShellHookContent(beforeBytes)) {
    return { verb: "keep", path, note: `${label}: ${unsupportedHookMessage(path)}` };
  }
  const before = beforeBytes === null ? null : beforeBytes.toString("utf8");
  const blocks = record.hookBlocks ?? [];
  const rec = blocks.find((b) => b.path === path);
  const remember = (createdFile: boolean): void => {
    const next = (record.hookBlocks ?? []).filter((b) => b.path !== path);
    next.push({ path, block, createdFile, usesLauncher });
    record.hookBlocks = next;
  };
  if (before === null) {
    return {
      verb: "create",
      path,
      note: `${label}: add OpenQodex pre-push block`,
      guard: { path, before },
      apply: () => {
        hookDirGuard(path).check(path);
        guard.write(path, prependHookBlock(null, block), { mode: 0o755 });
        remember(true);
      },
    };
  }
  const at = hookBlockBounds(before);
  if (at === null) {
    return {
      verb: "update",
      path,
      note: `${label}: add OpenQodex pre-push block`,
      guard: { path, before },
      apply: () => {
        hookDirGuard(path).check(path);
        guard.write(path, prependHookBlock(before, block), { mode: 0o755, keepMode: true });
        remember(false);
      },
    };
  }
  const existing = before.slice(at.start, at.end);
  const ours = existing === block || (rec !== undefined && existing === rec.block) || samePinned(block, existing);
  if (ours) {
    const stripped = stripHookBlock(before);
    const replaced = stripped !== null ? prependHookBlock(stripped, block) : before.slice(0, at.start) + block + before.slice(at.end);
    if (replaced === before) {
      if (rec === undefined) remember(false);
      return { verb: "skip", path, note: `${label} block already present` };
    }
    return {
      verb: "replace",
      path,
      note: `${label}: update OpenQodex pre-push block`,
      guard: { path, before },
      apply: () => {
        hookDirGuard(path).check(path);
        guard.write(path, replaced, { mode: 0o755, keepMode: true });
        remember(rec?.createdFile ?? false);
      },
    };
  }
  return { verb: "keep", path, note: `${label} block was edited; left as it is` };
}

function planHookBlockRemoval(path: string, record: InstallRecord, guard: Guard): Action | null {
  const before = readText(path);
  const rec = (record.hookBlocks ?? []).find((b) => b.path === path);
  const forget = (): void => {
    if (record.hookBlocks === undefined) return;
    record.hookBlocks = record.hookBlocks.filter((b) => b.path !== path);
    if (record.hookBlocks.length === 0) delete record.hookBlocks;
  };
  if (before === null) {
    forget();
    return null;
  }
  const at = hookBlockBounds(before);
  if (at === null) {
    forget();
    return null;
  }
  const existing = before.slice(at.start, at.end);
  const ours = (rec !== undefined && (existing === rec.block || samePinned(rec.block, existing))) || existing.includes(GIT_HOOK_MARKER);
  if (!ours) {
    forget();
    return rec !== undefined ? { verb: "keep", path, note: "git pre-push hook block was edited after install; left in place" } : null;
  }
  const stripped = stripHookBlock(before);
  if (stripped === null) {
    forget();
    return null;
  }
  const onlyShebang = stripped.trim() === "" || stripped.trim() === "#!/bin/sh";
  const removeWhole = Boolean(rec?.createdFile) && onlyShebang;
  return {
    verb: removeWhole ? "remove" : "update",
    path,
    note: removeWhole ? "git pre-push hook" : "remove OpenQodex block from pre-push hook",
    guard: { path, before },
    apply: () => {
      if (removeWhole) guard.remove(path);
      else {
        hookDirGuard(path).check(path);
        guard.write(path, stripped, { keepMode: true });
      }
      forget();
    },
  };
}

export type GitHookPlan = {
  path: string;
  // Set when the repo runs its hooks through a hook manager.
  manager: string | null;
  // A pre-push hook that is not ours is there and --force / --yes was not given.
  foreign: boolean;
  // True when the existing hook file is not plain-text POSIX shell.
  unsupported: boolean;
  // True when the plan writes a global Git 2.54.0+ config hook.
  configHook: boolean;
  // True when the plan writes a marked block into a tracked repo file (e.g. .husky/pre-push).
  inRepo: boolean;
  action: Action;
};

// What installing the pre-push hook would do. On Git 2.54.0+, writes the
// machine-wide Git config hook (Piece B5). On older Git, writes `.git/hooks/pre-push`
// or, when `allowBlock` is true (with consent, never during background upgrade),
// adds a marked block to `.husky/pre-push` or a foreign pre-push hook (Piece B7).
export async function planGitHook(
  repoRoot: string,
  record: InstallRecord,
  home: string,
  force: boolean,
  guard: Guard,
  opts: { allowBlock?: boolean; gitVersion?: [number, number, number] | null } = {},
): Promise<GitHookPlan> {
  const useConfigHook = opts.gitVersion !== undefined ? isConfigHookVersion(opts.gitVersion) : await supportsConfigHooks(repoRoot);
  if (useConfigHook) {
    const action = await planGitConfigHook(record, home);
    return { path: action.path, manager: null, foreign: false, unsupported: false, configHook: true, inRepo: false, action };
  }

  const path = await gitHookPath(repoRoot);
  // The hooks folder git names (core.hooksPath can move it) is one init writes.
  guard.add(dirname(path));
  const launcher = launcherPath(home);
  const manager = hookManager(repoRoot);
  const label = "git pre-push hook";
  if (manager !== null) {
    if (manager.kind === "husky") {
      const huskyPath = join(repoRoot, ".husky", "pre-push");
      const huskyBytes = readHookBytes(huskyPath);
      if (huskyBytes !== null && !isPosixShellHookContent(huskyBytes)) {
        return {
          path: huskyPath,
          manager: manager.label,
          foreign: false,
          unsupported: true,
          configHook: false,
          inRepo: false,
          action: { verb: "keep", path: huskyPath, note: `${label}: ${unsupportedHookMessage(huskyPath)}` },
        };
      }
      if (opts.allowBlock) {
        guard.add(dirname(huskyPath));
        const block = hookMarkedBlock(`npx -y openqodex@${__OPENQODEX_VERSION__}`, "npx");
        const action = planHookBlockInstall({ path: huskyPath, block, usesLauncher: false, label: "husky pre-push hook", record, guard });
        return { path: huskyPath, manager: manager.label, foreign: false, unsupported: false, configHook: false, inRepo: true, action };
      }
    }
    return {
      path,
      manager: manager.label,
      foreign: false,
      unsupported: false,
      configHook: false,
      inRepo: false,
      action: { verb: "keep", path, note: `${label}: this repo manages its hooks with ${manager.label}; add ${MANAGED_LINE(manager)} there` },
    };
  }
  const script = gitHookScript(launcher);
  const currentBytes = readHookBytes(path);
  if (currentBytes !== null && !isPosixShellHookContent(currentBytes) && !force) {
    return {
      path,
      manager,
      foreign: false,
      unsupported: true,
      configHook: false,
      inRepo: false,
      action: { verb: "keep", path, note: `${label}: ${unsupportedHookMessage(path)}` },
    };
  }
  const current = currentBytes === null ? null : currentBytes.toString("utf8");
  // An entry already there keeps its place, so a run that changes nothing
  // leaves the record byte for byte as it was.
  const remember = (): void => {
    const entry = { path, sha256: sha256(script), usesLauncher: true };
    const at = record.files.findIndex((f) => f.path === path);
    if (at === -1) record.files.push(entry);
    else record.files = record.files.map((f, i) => (i === at ? entry : f)).filter((f, i) => i === at || f.path !== path);
  };
  if (current === script) {
    remember();
    return { path, manager, foreign: false, unsupported: false, configHook: false, inRepo: false, action: { verb: "skip", path, note: `${label} already present` } };
  }
  const foreign = current !== null && !ownedFile(record, path, current);
  if (foreign && !force) {
    if (opts.allowBlock || hookBlockBounds(current) !== null) {
      const quotedLauncher = shQuote(launcher);
      const block = hookMarkedBlock(quotedLauncher, quotedLauncher);
      const action = planHookBlockInstall({ path, block, usesLauncher: true, label, record, guard });
      return { path, manager, foreign: false, unsupported: false, configHook: false, inRepo: false, action };
    }
    return {
      path,
      manager,
      foreign: true,
      unsupported: false,
      configHook: false,
      inRepo: false,
      action: { verb: "keep", path, note: `${label}: a hook openqodex did not write is there; add ${hookLine(shQuote(launcher))} to it, run openqodex hook install --yes to add a marked block, or run openqodex hook install --force` },
    };
  }
  return {
    path,
    manager,
    foreign: false,
    unsupported: false,
    configHook: false,
    inRepo: false,
    action: {
      verb: current === null ? "create" : foreign ? "replace" : "update",
      path,
      note: `${label}: a review check before every push${foreign ? ` (the old hook is saved beside it)` : ""}`,
      guard: { path, before: current },
      apply: () => {
        hookDirGuard(path).check(path);
        if (foreign) {
          const backup = guard.backup(path, current);
          record.backups.push({ path: backup, of: path });
          process.stdout.write(`The previous hook is saved as ${backup}\n`);
        }
        guard.write(path, script, { mode: 0o755 });
        remember();
      },
    },
  };
}

// What removing the repo-level pre-push hook (whole file or marked blocks in
// `.git/hooks/pre-push` / `.husky/pre-push`) would do.
export async function planGitHookRemovals(repoRoot: string, record: InstallRecord, home: string, guard: Guard): Promise<Action[]> {
  const actions: Action[] = [];
  const path = await gitHookPath(repoRoot);
  guard.add(dirname(path));
  const current = readText(path);
  const ours = current !== null && (ownedFile(record, path, current) || current === gitHookScript(launcherPath(home)));
  const recorded = record.files.some((f) => f.path === path);
  const forget = (): void => {
    record.files = record.files.filter((f) => f.path !== path);
  };
  if (ours) {
    const backups = record.backups.filter((b) => b.of === path);
    const last = backups[backups.length - 1];
    const restore = last !== undefined && readText(last.path) !== null;
    actions.push({
      verb: restore ? "restore" : "remove",
      path,
      note: restore ? "git pre-push hook removed; the previous hook is put back" : "git pre-push hook",
      guard: { path, before: current },
      apply: () => {
        guard.remove(path);
        if (restore) {
          guard.rename(last.path, path);
          record.backups = record.backups.filter((b) => b !== last);
        }
        forget();
      },
    });
  } else {
    forget();
    const blockAction = planHookBlockRemoval(path, record, guard);
    if (blockAction !== null) actions.push(blockAction);
    else if (current !== null && recorded) {
      actions.push({ verb: "keep", path, note: "git pre-push hook was edited after install; left in place" });
    }
  }
  const huskyPath = join(repoRoot, ".husky", "pre-push");
  if (huskyPath !== path && existsSync(huskyPath)) {
    guard.add(dirname(huskyPath));
    const huskyAction = planHookBlockRemoval(huskyPath, record, guard);
    if (huskyAction !== null) actions.push(huskyAction);
  }
  return actions;
}

// Kept for callers expecting a single action.
export async function planGitHookRemoval(repoRoot: string, record: InstallRecord, home: string, guard: Guard): Promise<Action | null> {
  const actions = await planGitHookRemovals(repoRoot, record, home, guard);
  return actions[0] ?? null;
}

async function confirmHookWrite(question: string): Promise<boolean> {
  const prompts = await import("@clack/prompts");
  const answer = await prompts.confirm({ message: question, initialValue: true });
  return !prompts.isCancel(answer) && answer === true;
}

async function install(args: string[]): Promise<number> {
  const force = args.includes("--force");
  const yes = args.includes("--yes") || args.includes("-y");
  const unknown = args.filter((a) => a !== "--force" && a !== "--yes" && a !== "-y");
  if (unknown.length > 0) return fail(`openqodex hook install: unknown argument: ${unknown[0]}\n${USAGE}`);
  const target = await hookFile();
  if (target === null) return fail("openqodex hook install: run it inside a git repository");
  const home = openqodexHomeDir();
  const launcher = launcherPath(home);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const useConfigHook = await supportsConfigHooks(target.repoRoot);
  const manager = useConfigHook ? null : hookManager(target.repoRoot);

  if (manager !== null && manager.kind === "lefthook") {
    process.stdout.write(
      `This repo manages its git hooks with ${manager.label}. Add this line to its pre-push hook:\n  ${MANAGED_LINE(manager)}\nNothing was written.\n`,
    );
    return EXIT_OK;
  }

  const huskyBytes = !useConfigHook && manager !== null && manager.kind === "husky" ? readHookBytes(join(target.repoRoot, ".husky", "pre-push")) : null;
  const huskyUnsupported = huskyBytes !== null && !isPosixShellHookContent(huskyBytes);

  let allowBlock = yes;
  if (!useConfigHook && manager !== null && manager.kind === "husky" && !yes && !huskyUnsupported) {
    if (interactive) {
      allowBlock = await confirmHookWrite(`Add an OpenQodex pre-push block to ${join(target.repoRoot, ".husky", "pre-push")}?`);
      if (!allowBlock) {
        process.stdout.write("Nothing was written.\n");
        return EXIT_OK;
      }
    } else {
      process.stdout.write(
        `This repo manages its git hooks with ${manager.label}. Add this line to its pre-push hook:\n  ${MANAGED_LINE(manager)}\nOr run openqodex hook install --yes to add an OpenQodex marked block to .husky/pre-push.\nNothing was written.\n`,
      );
      return EXIT_OK;
    }
  }

  const guard = new Guard({ repoRoot: target.repoRoot, gitFolders: await gitDirs(target.repoRoot), roots: [home] });
  return withBoundary(home, { wait: 60_000 }, async () => {
    const record = loadRecord(home);
    const recordBefore = serialize(record);
    try {
      let plan = await planGitHook(target.repoRoot, record, home, force, guard, { allowBlock });
      if (plan.unsupported) {
        const alreadyOff = await isRepoHookOptedOut(record, target.repoRoot);
        if (!alreadyOff) {
          setHookChoice(record, target.repoRoot, "none", await gitCommonDir(target.repoRoot));
          process.stdout.write(`${unsupportedHookMessage(plan.path)}\n`);
        }
        return EXIT_OK;
      }
      // The hook always calls the launcher, so exit 1 can only be the scan's verdict.
      const runtime = planRuntime(record, __OPENQODEX_VERSION__, home, guard);
      const refused = runtime.find((a) => a.failed);
      if (refused) return fail(`openqodex hook install: ${refused.path}: ${refused.note}`);
      await applyAll(runtime);
      if (plan.foreign && interactive && !force) {
        const ok = await confirmHookWrite(`${target.path} already exists. Add an OpenQodex pre-push block to it?`);
        if (!ok) {
          process.stdout.write("Nothing was written.\n");
          return EXIT_OK;
        }
        plan = await planGitHook(target.repoRoot, record, home, force, guard, { allowBlock: true });
      }
      if (plan.foreign) {
        return fail(
          `openqodex hook install: ${target.path} already exists and is not ours. Add this line to it:\n  ${hookLine(shQuote(launcher))}\nor run openqodex hook install --yes to add an OpenQodex marked block, or --force to replace it (the old hook is kept beside it).`,
        );
      }
      if (plan.action.verb === "skip") {
        const wasOff = await isRepoHookOptedOut(record, target.repoRoot);
        if (wasOff) {
          setHookChoice(record, target.repoRoot, "pre-push", await gitCommonDir(target.repoRoot));
          process.stdout.write(`Enabled the OpenQodex pre-push hook for this repository: ${plan.path}\n`);
          return EXIT_OK;
        }
        process.stdout.write(`The OpenQodex pre-push hook is already installed: ${plan.path}\n`);
        return EXIT_OK;
      }
      if (plan.action.apply === undefined) {
        process.stdout.write(`${plan.action.note}\n`);
        return EXIT_OK;
      }
      await applyAll([plan.action]);
      setHookChoice(record, target.repoRoot, "pre-push", await gitCommonDir(target.repoRoot));
      const { markPreparedIfSatisfied } = await import("../prepare.js");
      await markPreparedIfSatisfied(record, homedir(), home);
      process.stdout.write(
        plan.configHook
          ? `Installed the OpenQodex global pre-push hook: ${plan.path}\nBefore each push in any repository with an OpenQodex settings file, it checks for a review of what the push sends (openqodex review), and stops the push only when the config sets block_on_severity and that review is missing or blocked. Undo for this repository: openqodex hook uninstall. Undo for every repository: openqodex init --uninstall\n`
          : `Installed the OpenQodex pre-push hook: ${plan.path}\nBefore each push it checks for a review of what the push sends (openqodex review), and stops the push only when the config sets block_on_severity and that review is missing or blocked. Undo: openqodex hook uninstall\n`,
      );
      return EXIT_OK;
    } finally {
      saveRecord(home, record, recordBefore, guard);
    }
  });
}

async function uninstall(args: string[]): Promise<number> {
  if (args.length > 0) return fail(`openqodex hook uninstall: unknown argument: ${args[0]}\n${USAGE}`);
  const target = await hookFile();
  if (target === null) return fail("openqodex hook uninstall: run it inside a git repository");
  const home = openqodexHomeDir();
  const guard = new Guard({ repoRoot: target.repoRoot, gitFolders: await gitDirs(target.repoRoot), roots: [home] });
  return withBoundary(home, { wait: 60_000 }, async () => {
    const record = loadRecord(home);
    const recordBefore = serialize(record);
    try {
      const actions = await planGitHookRemovals(target.repoRoot, record, home, guard);
      const applicable = actions.filter((a) => a.apply !== undefined);
      const configActive = await isConfigHookActive(target.repoRoot);
      const alreadyOptedOut = await isRepoHookOptedOut(record, target.repoRoot);
      const optOutConfig = configActive && !alreadyOptedOut;
      if (applicable.length === 0 && !optOutConfig) {
        if (configActive && alreadyOptedOut) {
          process.stdout.write("The OpenQodex pre-push check is already off for this repository.\n");
          return EXIT_OK;
        }
        const current = readText(target.path);
        const kept = actions.find((a) => a.verb === "keep");
        process.stdout.write(
          kept !== undefined
            ? `${kept.path} was edited after install; left in place.\n`
            : current === null
              ? "No pre-push hook is installed.\n"
              : `${target.path} is not the OpenQodex hook; left in place.\n`,
        );
        return EXIT_OK;
      }
      await applyAll(applicable);
      // Record the per-repository off choice (as --hook none does) so this
      // repository stays off without removing the machine-wide git config hook.
      setHookChoice(record, target.repoRoot, "none", await gitCommonDir(target.repoRoot));
      for (const action of applicable) {
        process.stdout.write(
          action.verb === "restore"
            ? `Removed the OpenQodex pre-push hook and put the previous hook back: ${action.path}\n`
            : action.verb === "update"
              ? `Removed the OpenQodex pre-push block from ${action.path}\n`
              : `Removed the OpenQodex pre-push hook: ${action.path}\n`,
        );
      }
      if (optOutConfig) {
        process.stdout.write(
          "Turned off the OpenQodex pre-push check for this repository. To remove the global hook for every repository: openqodex init --uninstall\n",
        );
      }
      return EXIT_OK;
    } finally {
      saveRecord(home, record, recordBefore, guard);
    }
  });
}

export async function run(args: string[]): Promise<number> {
  silentHookExit = false;
  const [sub, ...rest] = args;
  try {
    if (sub === "check") return await check();
    if (sub === "pre-push") return await prePush(rest);
    if (sub === "pre-push-global") return await prePushGlobal(rest);
    if (sub === "install") return await install(rest);
    if (sub === "uninstall") return await uninstall(rest);
  } catch (error) {
    return fail(`openqodex hook ${sub}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return fail(USAGE);
}
