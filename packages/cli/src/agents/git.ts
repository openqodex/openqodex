// The few git lookups `init` and `hook` need. Never through a shell.
import { execFile, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { safeGitEnv } from "@openqodex/core";
import type { Action } from "./plan.js";
import { assertNotSymlink, readText, sha256 } from "./files.js";
import type { Guard } from "./guarded-fs.js";
import type { InstallRecord } from "./record.js";

const execFileAsync = promisify(execFile);

async function gitLine(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 1 << 20 });
    const line = stdout.trim();
    return line === "" ? null : line;
  } catch {
    return null;
  }
}

// The top of the work tree, or null outside a git repository.
export async function repoRootOf(cwd: string): Promise<string | null> {
  return gitLine(cwd, ["rev-parse", "--show-toplevel"]);
}

// `git rev-parse --git-path <name>` as an absolute path. Honours worktrees
// and core.hooksPath.
export async function gitPath(repoRoot: string, name: string): Promise<string> {
  const p = await gitLine(repoRoot, ["rev-parse", "--git-path", name]);
  if (p === null) throw new Error(`git rev-parse --git-path ${name} failed in ${repoRoot}`);
  return isAbsolute(p) ? p : resolve(repoRoot, p);
}

// The repository's git folders, absolute: this work tree's own and the one
// all work trees share (the same folder outside a linked work tree).
export async function gitDirs(repoRoot: string): Promise<string[]> {
  const out: string[] = [];
  for (const flag of ["--absolute-git-dir", "--git-common-dir"]) {
    const p = await gitLine(repoRoot, ["rev-parse", flag]);
    if (p !== null) out.push(isAbsolute(p) ? p : resolve(repoRoot, p));
  }
  return out;
}

// The canonical path of the shared git folder (`--git-common-dir`), identical
// across every linked work tree of the same repository.
export async function gitCommonDir(repoRoot: string): Promise<string | null> {
  const p = await gitLine(repoRoot, ["rev-parse", "--git-common-dir"]);
  if (p === null) return null;
  const abs = isAbsolute(p) ? p : resolve(repoRoot, p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

// The version of `git` on PATH, checked at run time so a machine with more
// than one git binary always gets the right answer.
export async function gitVersion(cwd?: string): Promise<[number, number, number] | null> {
  try {
    const { stdout } = await execFileAsync("git", ["--version"], { cwd, timeout: 5000, maxBuffer: 64 * 1024 });
    const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(stdout);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? "0")] : null;
  } catch {
    return null;
  }
}

// Config hooks (`hook.<name>.event` / `hook.<name>.command`) arrived in Git 2.54.0.
export function isConfigHookVersion(v: [number, number, number] | null): boolean {
  return v !== null && (v[0] > 2 || (v[0] === 2 && v[1] >= 54));
}

export async function supportsConfigHooks(cwd?: string): Promise<boolean> {
  return isConfigHookVersion(await gitVersion(cwd));
}

// True when Git's own config hook `openqodex` is active (and not disabled) for
// `pre-push` in `repoRoot`. Returns false on Git older than 2.54.0 or when
// `hook.openqodex.enabled` is false (which `git hook list` prefixes with
// `disabled\t`).
export async function isConfigHookActive(repoRoot: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("git", ["hook", "list", "pre-push"], { cwd: repoRoot, timeout: 5000, maxBuffer: 64 * 1024 });
    return stdout.split(/\r?\n/).some((line) => line === "openqodex");
  } catch {
    return false;
  }
}

// True when `file` lies in the work tree and outside every git folder that
// lies inside the work tree: a path git could stage. A git folder that holds
// the work tree (a work tree at /x/repo.git/main) excludes nothing, or no
// file in that work tree would count.
export function inWorkTree(repoRoot: string, gitFolders: string[], file: string): boolean {
  const within = (dir: string, path: string) => {
    const rel = relative(dir, path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  const excluding = gitFolders.filter((dir) => within(repoRoot, dir) && relative(repoRoot, dir) !== "");
  return within(repoRoot, file) && !excluding.some((dir) => within(dir, file));
}

// Whether git tracks this file: a team file that was committed stays on uninstall.
export async function isTracked(repoRoot: string, file: string): Promise<boolean> {
  return (await gitLine(repoRoot, ["ls-files", "--", relative(repoRoot, file)])) !== null;
}

// The line in .git/info/exclude that hides one repo file from git status.
export function excludeLine(repoRoot: string, file: string): string {
  return `/${relative(repoRoot, file).split("\\").join("/")}`;
}

function lines(text: string | null): string[] {
  return text === null ? [] : text.split("\n");
}

// Adds the line unless it is there. A line that was there before init is the
// developer's and is not recorded; a line another work tree of the same
// repository added (worktrees share the exclude file) is shared.
export function planExclude(excludeFile: string, line: string, repo: string, record: InstallRecord, guard: Guard): Action {
  assertNotSymlink(excludeFile);
  const text = readText(excludeFile);
  const recs = record.excludes.filter((e) => e.file === excludeFile && e.line === line);
  const mine = { file: excludeFile, line, repo };
  if (lines(text).includes(line)) {
    if (recs.length > 0 && !recs.some((e) => e.repo === repo)) record.excludes.push(mine);
    return { verb: "skip", path: excludeFile, note: `${line} already excluded from git` };
  }
  const next = text === null || text === "" ? `${line}\n` : `${text}${text.endsWith("\n") ? "" : "\n"}${line}\n`;
  return {
    verb: text === null ? "create" : "append",
    path: excludeFile,
    note: `exclude ${line} so git status does not change`,
    guard: { path: excludeFile, before: text },
    apply: () => {
      guard.write(excludeFile, next, { keepMode: true });
      record.excludes = record.excludes.filter((e) => !(e.file === excludeFile && e.line === line && e.repo === repo));
      record.excludes.push(mine);
    },
  };
}

// Removes the line only when we added it and no other recorded work tree
// still needs it.
export function planUnexclude(excludeFile: string, line: string, repo: string, record: InstallRecord, guard: Guard): Action | null {
  const recs = record.excludes.filter((e) => e.file === excludeFile && e.line === line);
  if (!recs.some((e) => e.repo === repo)) return null;
  const forget = (): void => {
    record.excludes = record.excludes.filter((e) => !(e.file === excludeFile && e.line === line && e.repo === repo));
  };
  const others = recs.filter((e) => e.repo !== repo);
  if (others.length > 0) {
    forget();
    return { verb: "keep", path: excludeFile, note: `${line} is still needed by ${others[0].repo}` };
  }
  assertNotSymlink(excludeFile);
  const text = readText(excludeFile);
  const all = lines(text);
  const at = all.lastIndexOf(line);
  if (text === null || at === -1) {
    forget();
    return null;
  }
  const next = [...all.slice(0, at), ...all.slice(at + 1)].join("\n");
  return {
    verb: "update",
    path: excludeFile,
    note: `remove ${line}`,
    guard: { path: excludeFile, before: text },
    apply: () => {
      guard.write(excludeFile, next, { keepMode: true });
      forget();
    },
  };
}

function isIgnoredByGit(repoRoot: string, path: string): boolean {
  return spawnSync("git", ["check-ignore", "-q", "--", path], { cwd: repoRoot, env: safeGitEnv(), stdio: "ignore", timeout: 15_000 }).status === 0;
}

// Keeps a user-scope rule file in the repository out of commits without
// writing inside `.git`: creates a self-ignoring `.gitignore` beside the
// rule file when none exists, or appends the rule's filename to an existing
// one unless git already ignores the rule.
export function planRuleGitignore(rulePath: string, repoRoot: string, record: InstallRecord, guard: Guard): Action {
  const dir = dirname(rulePath);
  const name = basename(rulePath);
  const ignoreFile = join(dir, ".gitignore");
  guard.check(ignoreFile);
  const text = readText(ignoreFile);
  if (text !== null) {
    if (lines(text).includes(name) || isIgnoredByGit(repoRoot, rulePath)) {
      return { verb: "skip", path: ignoreFile, note: `${name} already ignored by git` };
    }
    const next = text === "" ? `${name}\n` : `${text}${text.endsWith("\n") ? "" : "\n"}${name}\n`;
    const mine = { file: ignoreFile, line: name, repo: repoRoot };
    return {
      verb: "append",
      path: ignoreFile,
      note: `ignore ${name} so git status does not change`,
      guard: { path: ignoreFile, before: text },
      apply: () => {
        guard.write(ignoreFile, next, { keepMode: true });
        record.excludes = record.excludes.filter((e) => !(e.file === ignoreFile && e.line === name && e.repo === repoRoot));
        record.excludes.push(mine);
      },
    };
  }
  if (isIgnoredByGit(repoRoot, rulePath)) {
    return { verb: "skip", path: ignoreFile, note: `${name} already ignored by git` };
  }
  const content = `.gitignore\n${name}\n`;
  return {
    verb: "create",
    path: ignoreFile,
    note: `ignore ${name} so git status does not change`,
    guard: { path: ignoreFile, before: null },
    apply: () => {
      guard.write(ignoreFile, content, { keepMode: true });
      record.files = record.files.filter((f) => f.path !== ignoreFile);
      record.files.push({ path: ignoreFile, sha256: sha256(content), usesLauncher: false });
    },
  };
}

export function planRuleGitignoreRemoval(rulePath: string, repoRoot: string, record: InstallRecord, guard: Guard): Action | null {
  const dir = dirname(rulePath);
  const name = basename(rulePath);
  const ignoreFile = join(dir, ".gitignore");
  const rec = record.files.find((f) => f.path === ignoreFile);
  if (rec !== undefined) {
    guard.check(ignoreFile);
    const before = readText(ignoreFile);
    const forget = (): void => {
      record.files = record.files.filter((f) => f.path !== ignoreFile);
    };
    if (before === null) {
      forget();
      return null;
    }
    if (sha256(before) !== rec.sha256) {
      forget();
      return { verb: "keep", path: ignoreFile, note: `${name} .gitignore was edited after install; left in place` };
    }
    return {
      verb: "remove",
      path: ignoreFile,
      note: `remove .gitignore for ${name}`,
      guard: { path: ignoreFile, before },
      apply: () => {
        guard.remove(ignoreFile);
        forget();
        try {
          guard.removeEmptyFolder(dir);
        } catch {
          // folder is not empty or not ours
        }
      },
    };
  }
  return planUnexclude(ignoreFile, name, repoRoot, record, guard);
}
