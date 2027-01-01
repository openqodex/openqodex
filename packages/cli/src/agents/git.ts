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

type IgnoreMatch = { source: string; pattern: string; negated: boolean };

function gitIgnoreMatch(repoRoot: string, path: string): IgnoreMatch | null {
  const r = spawnSync("git", ["check-ignore", "-v", "-z", "--stdin"], {
    cwd: repoRoot,
    env: safeGitEnv(),
    input: `${path}\0`,
    encoding: "utf8",
    timeout: 15_000,
  });
  if (r.status !== 0 || !r.stdout) return null;
  const parts = r.stdout.split("\0");
  // Format: <source>\0<linenum>\0<pattern>\0<pathname>\0
  if (parts.length < 4 || parts[0] === "" || parts[2] === "") return null;
  const pattern = parts[2];
  return { source: parts[0], pattern, negated: pattern.startsWith("!") };
}

function sameResolvedPath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return norm(a) === norm(b);
}

function isExcludeFileSource(repoRoot: string, source: string, excludeFile: string | null): boolean {
  if (excludeFile === null) return false;
  if (source === ".git/info/exclude") return true;
  const resolved = isAbsolute(source) ? source : resolve(repoRoot, source);
  return sameResolvedPath(resolved, excludeFile);
}

function isExplicitNegation(pattern: string, name: string): boolean {
  if (!pattern.startsWith("!")) return false;
  const body = pattern.slice(1);
  if (/[*?[\]]/.test(body)) return false;
  return body === name || body.endsWith(`/${name}`);
}

function isIgnoredByGitignoreFiles(repoRoot: string, path: string): boolean {
  const r = spawnSync("git", ["ls-files", "--others", "--ignored", "--exclude-per-directory=.gitignore", "--", path], {
    cwd: repoRoot,
    env: safeGitEnv(),
    encoding: "utf8",
    timeout: 15_000,
  });
  return r.status === 0 && r.stdout.trim() !== "";
}

// Removes `dir` and any empty ancestor folders strictly inside `repoRoot`.
export function removeEmptyRepoFolders(guard: Guard, dir: string, repoRoot: string): void {
  let cur = resolve(dir);
  const root = resolve(repoRoot);
  while (cur !== root) {
    const rel = relative(root, cur);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) break;
    try {
      if (!guard.removeEmptyFolder(cur)) break;
    } catch {
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function isTrackedSync(repoRoot: string, path: string): boolean {
  return (
    spawnSync("git", ["ls-files", "--error-unmatch", "--", relative(repoRoot, path)], {
      cwd: repoRoot,
      env: safeGitEnv(),
      stdio: "ignore",
      timeout: 15_000,
    }).status === 0
  );
}

// Keeps a user-scope rule file in the repository out of commits without
// writing inside `.git`: creates a self-ignoring `.gitignore` beside the
// rule file when none exists, or appends the anchored rule filename to an
// existing one unless git already ignores the rule.
export function planRuleGitignore(
  rulePath: string,
  repoRoot: string,
  record: InstallRecord,
  guard: Guard,
  excludeFile: string | null = null,
): Action {
  const dir = dirname(rulePath);
  const name = basename(rulePath);
  const pattern = `/${name}`;
  const ignoreFile = join(dir, ".gitignore");
  guard.check(ignoreFile);
  if (isTrackedSync(repoRoot, rulePath)) {
    return { verb: "skip", path: ignoreFile, note: `${name} is tracked by git` };
  }
  const text = readText(ignoreFile);
  const match = gitIgnoreMatch(repoRoot, rulePath);

  if (match !== null) {
    if (match.negated) {
      // Do not fight an explicit negation for this file, whichever ignore file holds it.
      if (isExplicitNegation(match.pattern, name)) {
        return { verb: "skip", path: ignoreFile, note: `${name} is unignored by ${match.pattern} in ${match.source}; left alone` };
      }
    } else {
      const ownLegacyExclude =
        isExcludeFileSource(repoRoot, match.source, excludeFile) &&
        excludeFile !== null &&
        record.excludes.some((e) => sameResolvedPath(e.file, excludeFile) && e.line === match.pattern);
      if (!ownLegacyExclude) {
        return { verb: "skip", path: ignoreFile, note: `${name} already ignored by git` };
      }
      // Ignored only by our own legacy `.git/info/exclude` line: write the
      // local `.gitignore` unless `.gitignore` files already cover the rule.
      const coveredByGitignore =
        readText(rulePath) !== null
          ? isIgnoredByGitignoreFiles(repoRoot, rulePath)
          : text !== null &&
            (record.files.some((f) => f.path === ignoreFile && sha256(text) === f.sha256) ||
              (record.excludes.some((e) => e.file === ignoreFile && e.line === pattern && e.repo === repoRoot) && lines(text).includes(pattern)));
      if (coveredByGitignore) {
        return { verb: "skip", path: ignoreFile, note: `${name} already ignored by git` };
      }
    }
  }

  if (text !== null) {
    const all = lines(text);
    const at = all.lastIndexOf(pattern);
    if (at !== -1 && !all.slice(at + 1).some((l) => l.trimStart().startsWith("!"))) {
      return { verb: "skip", path: ignoreFile, note: `${name} already in .gitignore` };
    }
    const next = text === "" ? `${pattern}\n` : `${text}${text.endsWith("\n") ? "" : "\n"}${pattern}\n`;
    const mine = { file: ignoreFile, line: pattern, repo: repoRoot };
    return {
      verb: "append",
      path: ignoreFile,
      note: `ignore ${name} so git status does not change`,
      guard: { path: ignoreFile, before: text },
      apply: () => {
        guard.write(ignoreFile, next, { keepMode: true });
        record.files = record.files.filter((f) => f.path !== ignoreFile);
        record.excludes = record.excludes.filter((e) => !(e.file === ignoreFile && e.line === pattern && e.repo === repoRoot));
        record.excludes.push(mine);
      },
    };
  }
  const content = `/.gitignore\n${pattern}\n`;
  return {
    verb: "create",
    path: ignoreFile,
    note: `ignore ${name} so git status does not change`,
    guard: { path: ignoreFile, before: null },
    apply: () => {
      guard.write(ignoreFile, content, { keepMode: true });
      record.excludes = record.excludes.filter((e) => !(e.file === ignoreFile && e.line === pattern && e.repo === repoRoot));
      record.files = record.files.filter((f) => f.path !== ignoreFile);
      record.files.push({ path: ignoreFile, sha256: sha256(content), usesLauncher: false });
    },
  };
}

export function planRuleGitignoreRemoval(rulePath: string, repoRoot: string, record: InstallRecord, guard: Guard): Action | null {
  const dir = dirname(rulePath);
  const name = basename(rulePath);
  const pattern = `/${name}`;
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
      const all = lines(before);
      let removed = false;
      for (const own of ["/.gitignore", pattern]) {
        const at = all.indexOf(own);
        if (at !== -1) {
          all.splice(at, 1);
          removed = true;
        }
      }
      if (!removed) {
        forget();
        return { verb: "keep", path: ignoreFile, note: `${name} .gitignore was edited after install; left in place` };
      }
      const next = all.join("\n");
      if (next.trim() === "") {
        return {
          verb: "remove",
          path: ignoreFile,
          note: `remove .gitignore for ${name}`,
          guard: { path: ignoreFile, before },
          apply: () => {
            guard.remove(ignoreFile);
            forget();
            removeEmptyRepoFolders(guard, dir, repoRoot);
          },
        };
      }
      return {
        verb: "update",
        path: ignoreFile,
        note: `remove ${pattern} from edited .gitignore`,
        guard: { path: ignoreFile, before },
        apply: () => {
          guard.write(ignoreFile, next, { keepMode: true });
          forget();
        },
      };
    }
    return {
      verb: "remove",
      path: ignoreFile,
      note: `remove .gitignore for ${name}`,
      guard: { path: ignoreFile, before },
      apply: () => {
        guard.remove(ignoreFile);
        forget();
        removeEmptyRepoFolders(guard, dir, repoRoot);
      },
    };
  }
  return planUnexclude(ignoreFile, pattern, repoRoot, record, guard);
}
