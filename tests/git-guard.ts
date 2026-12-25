// Global setup for the unit tests: no test reads the Git settings of the
// developer who runs it. A hook, a signing key, a default branch or an ignored
// file name set there fails tests that have nothing to do with it (#644).
//
// Every worker inherits what is set here, and so does every program a test
// starts with the environment it was given.
// - HOME is a folder of links to everything in the developer's home except
//   Git's own files, and holds a small .gitconfig instead. A variable such as
//   GIT_CONFIG_GLOBAL is not enough: the product drops every GIT_* variable
//   before it runs Git (packages/core/src/safe-git.ts). An empty home is too
//   much: installed scanners, pnpm and Rust are found through it.
// - The caller's GIT_* variables go. They can carry the settings of a `git -c`,
//   a template folder with hooks, or another repository (a Git hook that
//   starts the tests sets GIT_DIR).
// - GIT_CONFIG_NOSYSTEM keeps the machine's own file (/etc/gitconfig) out. The
//   product's calls without GIT_* variables still read that one; they switch
//   hooks off themselves.
//
// Every test shares that .gitconfig, so none may write to it: a test of a
// command that changes the global settings gives the command a home of its own
// (tests/home-env.mjs). The run fails when the file changed.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { homeEnv } from "./home-env.mjs";

// A name and an email, so a commit works on a machine where Git has none. No
// upkeep in the background: after a commit, Git starts one that writes to .git
// while the test compares it.
const SETTINGS = "[user]\n\tname = Test\n\temail = test@example.com\n[maintenance]\n\tauto = false\n";

function link(from: string, to: string, without: string[]): void {
  mkdirSync(to, { recursive: true });
  for (const name of existsSync(from) ? readdirSync(from) : []) if (!without.includes(name)) symlinkSync(join(from, name), join(to, name));
}

export default function setup(): () => void {
  const callers = { ...process.env };
  const home = mkdtempSync(join(tmpdir(), "oq-test-home-"));
  link(homedir(), home, [".gitconfig", ".config"]);
  link(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), join(home, ".config"), ["git"]);
  writeFileSync(join(home, ".gitconfig"), SETTINGS);

  // Windows ignores the case of a variable's name.
  for (const key of Object.keys(process.env)) if (/^(GIT_|XDG_CONFIG_HOME$)/i.test(key)) delete process.env[key];
  Object.assign(process.env, homeEnv(home), { GIT_CONFIG_NOSYSTEM: "1" });

  return () => {
    for (const key of Object.keys(process.env)) if (!(key in callers)) delete process.env[key];
    Object.assign(process.env, callers);
    const after = readFileSync(join(home, ".gitconfig"), "utf8");
    // Removes the links, never what they point at.
    rmSync(home, { recursive: true, force: true });
    if (after !== SETTINGS) throw new Error(`a test changed the Git settings every test shares. Give the command it runs a home of its own (tests/home-env.mjs). The file held:\n${after}`);
  };
}
