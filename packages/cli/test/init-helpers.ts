// Shared setup for the init and hook tests: temp homes and repos whose paths
// contain a space, and runs of the built CLI as a real subprocess.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { homeEnv } from "../../../tests/home-env.mjs";
import { tempDir } from "../../../tests/temp-dirs.mjs";
import { CI_MARKERS } from "../src/telemetry/config.js";

export const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin.js");

export type Sandbox = { root: string; home: string; oqHome: string; repo: string };

// homeEnv, with git reading its settings from that home and nowhere else: not
// from the system's file, and not from variables, which can name another global
// file, a template with hooks or another repo, or carry the settings of a
// `git -c` the tests run under. Windows ignores the case of a variable's name.
function gitHomeEnv(home: string): NodeJS.ProcessEnv {
  const e = homeEnv(home);
  for (const key of Object.keys(e)) if (key.toUpperCase().startsWith("GIT_")) delete e[key];
  delete e.XDG_CONFIG_HOME;
  return { ...e, GIT_CONFIG_NOSYSTEM: "1" };
}

// The environment of the git a test runs itself: a home that holds a name and
// an email and nothing else. With the developer's own home, git would read
// their ~/.gitconfig, and a machine-wide pre-push hook set there (the one
// `openqodex init` installs) would stop the practice pushes (#644).
// GIT_OPTIONAL_LOCKS=0 so git status never rewrites the index between snapshots.
let gitHome: string | null = null;
export function gitEnv(): NodeJS.ProcessEnv {
  if (gitHome === null || !existsSync(gitHome)) {
    gitHome = realpathSync(tempDir("oq-git-home-"));
    writeFileSync(join(gitHome, ".gitconfig"), "[user]\n\temail = test@example.com\n\tname = Test\n");
  }
  return { ...gitHomeEnv(gitHome), GIT_OPTIONAL_LOCKS: "0" };
}

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

// One base template repository per worker, copied (never hardlinked) for each
// sandbox() call: avoids 8 sync git spawns per empty sandbox and 6 per seeded
// sandbox while keeping every repository's .git folder completely independent.
let baseRepo: string | null = null;
function baseTemplate(): string {
  if (baseRepo !== null && existsSync(baseRepo)) return baseRepo;
  const dir = realpathSync(tempDir("oq-base-repo-"));
  git(dir, "init", "-q", "-b", "main");
  // Git may start background maintenance after a commit and leave a lock file
  // for a moment; the snapshot tests compare every file, so switch it off.
  appendFileSync(
    join(dir, ".git", "config"),
    [
      "[maintenance]",
      "\tauto = false",
      "[gc]",
      "\tauto = 0",
      "[user]",
      "\temail = test@example.com",
      "\tname = Test",
      "[commit]",
      "\tgpgsign = false",
      "",
    ].join("\n"),
  );
  git(dir, "commit", "-q", "--allow-empty", "-m", "start");
  baseRepo = dir;
  return dir;
}

// A temp home and a temp repo with one commit holding `files`. The default
// repo tracks no file, so `init` starts no scanner install from a test.
export function sandbox(files: Record<string, string> = {}, rootName = "oq test "): Sandbox {
  const root = realpathSync(tempDir(rootName));
  const home = join(root, "home dir");
  const repo = join(root, "the repo");
  mkdirSync(home, { recursive: true });
  cpSync(baseTemplate(), repo, { recursive: true });
  const entries = Object.entries(files);
  if (entries.length > 0) {
    for (const [path, content] of entries) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "--amend", "-m", "start");
  }
  return { root, home, oqHome: join(home, ".openqodex"), repo };
}

// What ties a run to the developer's own agents: their config folders, which
// would point init at the real ones (Goose's moves with XDG_CONFIG_HOME and
// GOOSE_PATH_ROOT), and the markers of the agent session the tests may run
// in, which would decide init's consent and the reviewer order.
export const AGENT_ENV = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "GOOSE_PATH_ROOT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CURSOR_AGENT", "ANTIGRAVITY_AGENT"];

// A PATH with git, node and the system folders and no coding agent, so
// init's reviewer check never runs a real claude or codex, which would write
// into the test home. Git and node are linked from where this PATH finds them.
let agentFree: string | null = null;
export function agentFreePath(): string {
  if (agentFree !== null) return agentFree;
  const dir = realpathSync(tempDir("oq-agent-free-bin-"));
  for (const name of ["git", "node"]) {
    for (const folder of (process.env.PATH ?? "").split(delimiter)) {
      if (folder !== "" && existsSync(join(folder, name))) {
        symlinkSync(realpathSync(join(folder, name)), join(dir, name));
        break;
      }
    }
  }
  agentFree = [dir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
  return agentFree;
}

// A PATH like agentFreePath() whose `git` reports 2.49.0 for `--version` and
// forwards every other call to the real git binary, for testing the older-Git
// (< 2.54.0) hook-file and marked-block paths on machines with Git 2.54+.
let oldGit: string | null = null;
export function oldGitPath(): string {
  if (oldGit !== null) return oldGit;
  const dir = realpathSync(tempDir("oq-old-git-bin-"));
  let realGit = "";
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    if (folder !== "" && existsSync(join(folder, "git"))) {
      realGit = realpathSync(join(folder, "git"));
      break;
    }
  }
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    if (folder !== "" && existsSync(join(folder, "node"))) {
      symlinkSync(realpathSync(join(folder, "node")), join(dir, "node"));
      break;
    }
  }
  const shim = join(dir, "git");
  writeFileSync(
    shim,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.49.0"; exit 0; fi\nexec '${realGit.replace(/'/g, "'\\''")}' "$@"\n`,
  );
  chmodSync(shim, 0o755);
  oldGit = [dir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
  return oldGit;
}

// Reads `hook.openqodex.command` from the sandbox's global git config, or null.
export function globalConfigHook(s: Sandbox): string | null {
  const r = spawnSync("git", ["config", "--global", "--get", "hook.openqodex.command"], { cwd: s.repo, env: env(s), encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() !== "" ? r.stdout.trim() : null;
}

export function env(s: Sandbox, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  // No update worker from a test run through the launcher: it would reach
  // the registry and leave update.json behind. self-update.test.ts turns it on.
  const e: NodeJS.ProcessEnv = { ...gitHomeEnv(s.home), OPENQODEX_HOME: s.oqHome, OPENQODEX_AUTO_UPDATE: "0", PATH: agentFreePath() };
  delete e.OPENQODEX_SKIP;
  // Clear ambient test-runner telemetry opt-out vars so `init` tests exercise
  // default setup (local builds send no telemetry anyway); telemetry-opt-out
  // tests pass OPENQODEX_TELEMETRY or DO_NOT_TRACK explicitly via `extra`.
  delete e.OPENQODEX_TELEMETRY;
  delete e.DO_NOT_TRACK;
  for (const key of AGENT_ENV) delete e[key];
  // The CI markers of the machine running the tests (CI=true on GitHub's
  // runners) turn off updates, review history and the pull request notice;
  // a test that wants CI passes it in `extra`.
  for (const key of CI_MARKERS) delete e[key];
  const merged: NodeJS.ProcessEnv = { ...e };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  return merged;
}

// The CLI run in a real terminal (fixtures/pty-run.py): `steps` are the
// [text to wait for, keys to type] pairs, "\r" for Enter. stdout holds what
// the terminal showed, colours taken out. `init` gets --no-review as in cli().
const PTY = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "pty-run.py");
export function inTerminal(s: Sandbox, args: string[], steps: ([string, string] | [string, string, string])[], opts: { env?: Record<string, string>; review?: boolean } = {}): SpawnSyncReturns<string> {
  const python = (process.env.PATH ?? "").split(delimiter).map((d) => join(d, "python3")).find((p) => existsSync(p));
  if (python === undefined) throw new Error("python3 is needed to run the CLI in a terminal");
  const argv = args[0] === "init" && !opts.review ? [...args, "--no-review"] : args;
  return spawnSync(python, [PTY, JSON.stringify(steps), process.execPath, BIN, ...argv], { cwd: s.repo, env: env(s, opts.env), encoding: "utf8", timeout: 90_000 });
}

// The prompts a terminal run asked, each once, as clack prints them after the
// answer ("◇  Write these files?").
export function promptsAsked(stdout: string): string[] {
  return [...new Set(stdout.split("\n").filter((l) => l.startsWith("◇")).map((l) => l.slice(1).trim()))];
}

// `init` gets --no-review unless `review` is set: the tests of what init
// installs compare files before and after, and the review it ends with
// writes a report folder. init-review.test.ts tests that review.
export function cli(s: Sandbox, args: string[], opts: { cwd?: string; input?: string; env?: Record<string, string | undefined>; review?: boolean } = {}): SpawnSyncReturns<string> {
  const argv = args[0] === "init" && !opts.review ? [...args, "--no-review"] : args;
  return spawnSync(process.execPath, [BIN, ...argv], {
    cwd: opts.cwd ?? s.repo,
    env: env(s, opts.env),
    input: opts.input ?? "",
    encoding: "utf8",
    timeout: 60_000,
  });
}

// Every file under `dir` (relative path to sha256), symlinks and all.
export function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[relative(dir, full)] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

// The whole sandbox: home, the repo's work tree and its .git folder.
export function snapshot(s: Sandbox): Record<string, string> {
  return tree(s.root);
}

export function status(s: Sandbox): string {
  return git(s.repo, "status", "--porcelain", "--untracked-files=all");
}

// A live lock on every tool makes the background install skip it, so a test
// that tracks files never starts a download.
export function lockTools(s: Sandbox): void {
  const tools = Object.keys((JSON.parse(readFileSync(join(BIN, "..", "..", "toolchain.json"), "utf8")) as { tools: Record<string, unknown> }).tools);
  for (const tool of tools) {
    mkdirSync(join(s.oqHome, "tools", tool), { recursive: true });
    writeFileSync(join(s.oqHome, "tools", tool, ".lock"), `${process.pid} test\n`);
  }
}
