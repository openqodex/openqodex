// Temporary detached checkouts of one commit. `review` reads its snapshot,
// and `review <target>` a branch or a pull request, in one under the
// developer's own `<openqodex home>/checkouts/`, created 0700, which is
// removed at the end of the run (or, for `--agent`, outlives the process
// until finalize) and is swept by age.
//
// A target checkout is made from someone else's code, so making it runs
// nothing: no hook, no clean, smudge or process filter (large file storage
// included), no submodule. It carries a marker file beside the tree that
// names the repository, so a later review can tell an abandoned one of its
// own from anything else.
import { execFile, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { OpenQodexError, quoteAlternate, readRepoFile, safeGit, safeGitEnv } from "@openqodex/core";
import { checkoutsDir, lfsPaths } from "@openqodex/review";
import type { SnapshotMaker } from "@openqodex/review";

// How many changed files a checkout stores in Git LFS: the review core's
// count, which the server's snapshots use too.
export { lfsPaths };

const execFileAsync = promisify(execFile);

export const CHECKOUT_MARKER = "openqodex-checkout.json";

// A checkout older than this with no finalize is abandoned.
const ABANDONED_MS = 24 * 3600_000;

// The most time a sweep spends on git forgetting removed work trees.
const PRUNE_MS = 5_000;

export type Checkout = { folder: string; tree: string };
type Marker = { repo: string; sha: string; created: string };

async function gitOut(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 16 << 20, env: env ?? process.env });
    return stdout.trim();
  } catch {
    return null;
  }
}

// The same folder, however it is spelled (/var and /private/var on macOS).
function sameDir(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

// True when `tree` is <home>/checkouts/<one folder>/tree.
export function inCheckouts(tree: string): boolean {
  return sameDir(dirname(dirname(tree)), checkoutsDir());
}

// A target review's checkout, in a new 0700 folder under <home>/checkouts/,
// itself a real folder made 0700. The marker is written first, so even a
// checkout that dies half made is swept later. The work tree is added empty,
// then filled with every filter driver its own effective config names
// switched off: an include can add drivers only for linked work trees, so
// the developer's work tree does not know them all. No missing object is
// fetched: a partial clone without it fails in one line.
// `tree`: fill the work tree from this git tree instead of the commit's, with
// its new objects read from a temporary object folder: the developer's
// committed, uncommitted and untracked work, as the change source staged it.
export async function addTargetCheckout(
  repoRoot: string,
  sha: string,
  prefix: string,
  tree?: { sha: string; objects: string; alternates: string },
): Promise<Checkout> {
  const parent = checkoutsDir();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const st = lstatSync(parent);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new OpenQodexError(`${parent} is not a real folder; remove it and run the review again`);
  const folder = mkdtempSync(join(parent, prefix));
  const work = join(folder, "tree");
  const marker: Marker = { repo: repoRoot, sha, created: new Date().toISOString() };
  writeFileSync(join(folder, CHECKOUT_MARKER), `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
  const fail = async (step: string, stderr: string): Promise<never> => {
    await removeCheckout(repoRoot, folder);
    const why = stderr.trim().split("\n")[0] ?? "";
    if (/lazy fetch|promisor|missing (blob|tree|object)|unable to read|bad object/i.test(stderr)) {
      throw new OpenQodexError(`a file of ${sha.slice(0, 12)} is not downloaded in this partial clone, and openqodex fetches nothing for a checkout; run git fetch and try again (${why})`);
    }
    throw new OpenQodexError(`could not ${step} ${sha.slice(0, 12)} to review it: ${why}`);
  };
  // Concurrent `git worktree add` runs in the same repository can hit a brief
  // window where git created another worktree's admin `commondir` file before
  // writing its line, making git fail with `...worktrees/<name>/commondir`.
  // Retry only that transient race when our work folder was not created yet.
  const WORKTREE_COMMONDIR_RACE = /worktrees[/\\][^/\\\s]+[/\\]commondir/;
  const WORKTREE_RETRY_MS = 50;
  const WORKTREE_RETRY_BUDGET_MS = 2_000;
  const deadline = Date.now() + WORKTREE_RETRY_BUDGET_MS;
  let added = await safeGit(repoRoot, ["worktree", "add", "--no-checkout", "--detach", "--quiet", work, sha]);
  while (
    added.code !== 0 &&
    WORKTREE_COMMONDIR_RACE.test(added.stderr) &&
    !existsSync(work) &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, WORKTREE_RETRY_MS));
    added = await safeGit(repoRoot, ["worktree", "add", "--no-checkout", "--detach", "--quiet", work, sha]);
  }
  if (added.code !== 0) return fail("add a work tree for", added.stderr);
  // core.symlinks=false: a link in the target becomes a small file holding its
  // target text, so no tool that reads the checkout follows it out.
  const env = tree ? { GIT_OBJECT_DIRECTORY: tree.objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: quoteAlternate(tree.alternates) } : undefined;
  const filled = await safeGit(work, ["-c", "core.symlinks=false", "read-tree", "--reset", "-u", tree?.sha ?? "HEAD"], undefined, env);
  if (filled.code !== 0) return fail("check out", filled.stderr);
  return { folder, tree: work };
}

// A checkout folder, its tree first and its marker last: a removal cut short
// (Node 22 removes a folder's entries in name order, the marker before the
// tree) still leaves a marked folder the sweep can age.
function removeFolder(folder: string): void {
  rmSync(join(folder, "tree"), { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
}

export async function removeCheckout(repoRoot: string, folder: string): Promise<void> {
  await gitOut(repoRoot, ["worktree", "remove", "--force", join(folder, "tree")]);
  removeFolder(folder);
}

// The same at once and synchronously, for a signal handler that exits right
// after it: the folder goes, then git forgets the work tree.
export function removeCheckoutNow(repoRoot: string, checkout: Checkout): void {
  removeFolder(checkout.folder);
  spawnSync("git", ["worktree", "prune"], { cwd: repoRoot, stdio: "ignore", timeout: 5_000 });
}

// The marker of a target checkout folder, or null when it is not one of
// ours: a real folder (never a link) directly under <home>/checkouts/,
// holding a regular marker file.
function markerOf(folder: string): (Marker & { mtimeMs: number }) | null {
  try {
    if (!sameDir(dirname(folder), checkoutsDir())) return null;
    const dir = lstatSync(folder);
    const file = lstatSync(join(folder, CHECKOUT_MARKER));
    if (!dir.isDirectory() || dir.isSymbolicLink() || !file.isFile()) return null;
    const value = JSON.parse(readFileSync(join(folder, CHECKOUT_MARKER), "utf8")) as Marker;
    return typeof value.repo === "string" ? { ...value, mtimeMs: file.mtimeMs } : null;
  } catch {
    return null;
  }
}

// Removes a target checkout only when its folder is ours for this
// repository, so a path read from a run folder can never name anything else.
export async function removeTargetCheckout(repoRoot: string, tree: string): Promise<void> {
  const folder = dirname(tree);
  const marker = markerOf(folder);
  if (marker !== null && marker.repo === repoRoot) await removeCheckout(repoRoot, folder);
}

// The developer's repository when `root` is the tree of a target checkout.
export function checkoutOwner(root: string): string | null {
  return markerOf(dirname(root))?.repo ?? null;
}

// The name OpenQodex gives a snapshot folder: `work-` or a change's 12
// character short id and a dash, then the six characters mkdtemp adds.
const SNAPSHOT_NAME = /^(?:work|[0-9a-f]{12})-[A-Za-z0-9]{6}$/;

// True when a folder with no valid marker is a snapshot OpenQodex made, as a
// checkout that died before or while writing its marker leaves it: a
// snapshot's name, and nothing in it, or nothing but a regular marker file
// that was read and does not parse. A marker that cannot be read throws, so
// its folder is kept. A folder that holds a `tree` folder is never one: a
// removal deletes the tree before the marker (removeFolder), so a leftover
// with a tree keeps its marker, and nothing else proves OpenQodex made it.
function unmarkedSnapshot(name: string, folder: string): boolean {
  if (!SNAPSHOT_NAME.test(name)) return false;
  const entries = readdirSync(folder);
  if (entries.length === 0) return true;
  if (entries.length !== 1 || entries[0] !== CHECKOUT_MARKER || !lstatSync(join(folder, CHECKOUT_MARKER)).isFile()) return false;
  const text = readFileSync(join(folder, CHECKOUT_MARKER), "utf8");
  try {
    return typeof (JSON.parse(text) as Partial<Marker> | null)?.repo !== "string";
  } catch {
    return true;
  }
}

// Removes a folder unmarkedSnapshot found empty or holding only a broken
// marker, never recursively: the marker file goes, then the folder only if
// it is still empty. Anything written there since the check stays.
export function removeUnmarkedFolder(folder: string): void {
  // Not recursive: removes a file, and throws on a folder of that name.
  rmSync(join(folder, CHECKOUT_MARKER), { force: true });
  try {
    rmdirSync(folder);
  } catch {
    // No longer empty: left alone.
  }
}

// Removes every checkout older than a day, whichever repository made it: a
// review that was never finalized, or a removal cut short. A younger one may
// belong to a review still in progress, in any repository; an older one is
// removed even if a review still uses it. A folder is aged by its marker.
// With no valid marker, it goes only when unmarkedSnapshot proves OpenQodex
// made it, aged by the folder itself; anything else is left alone. Lists only
// <home>/checkouts/, which must be a real folder, by lstat, and never follows
// a link. A folder that cannot be removed is left for the next sweep. Then
// git forgets the work trees that are gone, in each repository still there,
// for at most five seconds in all: git's own housekeeping prunes the rest.
// `now` is the clock that deadline is read from, in milliseconds; the default
// never jumps when the system time is changed.
export async function sweepCheckouts(now: () => number = () => performance.now()): Promise<void> {
  const parent = checkoutsDir();
  let names: string[];
  try {
    const st = lstatSync(parent);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    names = readdirSync(parent);
  } catch {
    return;
  }
  const repos = new Set<string>();
  for (const name of names) {
    const folder = join(parent, name);
    try {
      const st = lstatSync(folder);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      const marker = markerOf(folder);
      if (marker === null && !unmarkedSnapshot(name, folder)) continue;
      if (Date.now() - (marker?.mtimeMs ?? st.mtimeMs) < ABANDONED_MS) continue;
      if (marker === null) {
        removeUnmarkedFolder(folder);
        continue;
      }
      removeFolder(folder);
      repos.add(marker.repo);
    } catch {
      // Gone already, or locked: the next sweep tries again.
    }
  }
  // One repository at a time: a sweep of many never starts many git processes at once.
  const deadline = now() + PRUNE_MS;
  for (const repo of repos) {
    const left = deadline - now();
    if (left <= 0) break;
    // execFile takes whole milliseconds only.
    await pruneWorktrees(repo, Math.ceil(Math.min(left, PRUNE_MS)));
  }
}

// git forgets the work trees of `repo` whose folder is gone. The path comes
// from an old marker, so the repository may be gone or replaced: git runs
// only in a real folder holding .git, with no hook, no file system monitor
// and no inherited GIT_* variable, for at most `timeout` milliseconds. At
// the timeout git is killed outright, so one that ignores SIGTERM stops too.
async function pruneWorktrees(repo: string, timeout: number): Promise<void> {
  try {
    const st = lstatSync(repo);
    if (!st.isDirectory() || st.isSymbolicLink() || !existsSync(join(repo, ".git"))) return;
    await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "worktree", "prune"], { cwd: repo, env: safeGitEnv(), timeout, killSignal: "SIGKILL" });
  } catch {
    // A repository git cannot prune keeps its records; they name no folder.
  }
}

// The repo's settings files as they are in its work tree, never the ones the
// checked-out commit holds.
const STATE_SETTINGS = [".openqodex/config.yaml", ".openqodex/custom-instructions.md", ".openqodex/.gitignore"];

// Replaces the checked-out commit's own `.openqodex` folder (and, with
// `rootConfig`, its root config) with the work tree's settings. What the
// commit holds there never reaches the scan: links that point anywhere, or
// run state such as a receipt. rmSync removes a link itself and never follows
// one inside a folder it removes; the files are then created exclusively in
// a fresh real folder. A target review leaves the root config as the target
// has it: it is part of the code under review, and its config is read from
// the developer's repository instead.
// With `copySettings` false, leave the fresh folder empty without reading the work tree.
export function placeSettings(repoRoot: string, tree: string, rootConfig: boolean, copySettings = true): void {
  rmSync(join(tree, ".openqodex"), { recursive: true, force: true });
  if (rootConfig) rmSync(join(tree, ".openqodex.yaml"), { recursive: true, force: true });
  mkdirSync(join(tree, ".openqodex"));
  if (!copySettings) return;
  for (const rel of rootConfig ? [".openqodex.yaml", ...STATE_SETTINGS] : STATE_SETTINGS) {
    // From the work tree through the repo state reader: a link there stops the scan with one line.
    const text = readRepoFile(repoRoot, rel);
    if (text !== null) writeFileSync(join(tree, rel), text, { flag: "wx" });
  }
}

// The review's snapshots, as the review core makes and removes them: a
// detached work tree under <home>/checkouts/ (the working state, or a
// target's head with the developer's settings files placed over the
// commit's, or an empty `.openqodex` folder when `copySettings` is false).
export function laptopSnapshots(copySettings = true): SnapshotMaker {
  return {
    make: addTargetCheckout,
    placeSettings: (repoRoot, tree) => placeSettings(repoRoot, tree, false, copySettings),
    lfsPaths,
    remove: (repoRoot, snapshot) => removeTargetCheckout(repoRoot, snapshot.tree),
    removeNow: removeCheckoutNow,
  };
}
