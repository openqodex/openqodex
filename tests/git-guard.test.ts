// The run guard (tests/git-guard.ts) keeps the Git settings of the developer
// who runs the tests out of every test.
//
// Ways it could fail, written before the code:
// 1. Git still reads a setting of the developer's: from ~/.gitconfig, from
//    ~/.config/git (its ignore file is read whatever the global file is),
//    from $XDG_CONFIG_HOME, or from a GIT_* variable; and not only the Git a
//    test runs, but the Git the product runs without the GIT_* variables.
// 2. A commit needs the developer's own name and email.
// 3. A test writes to the settings every test shares, and nobody is told.
// 4. The caller's variables are gone after the run.
// 5. What else the developer keeps in the home folder is no longer found, so
//    a test that needs an installed scanner skips; or the end of the run
//    removes it.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { safeGitEnv } from "../packages/core/src/safe-git.js";
import setup from "./git-guard.js";
import { removeTempDirs, tempDir } from "./temp-dirs.mjs";

afterAll(removeTempDirs);
afterEach(() => vi.unstubAllEnvs());

function git(cwd: string, args: string[], env = process.env): string {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

// A developer whose settings break a commit in every way the guard names, as
// the environment the guard starts from. The home also holds a tool.
function developer(): string {
  const home = tempDir("oq-guard-developer-");
  const config = "[core]\n\thooksPath = /developer/hooks\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /developer/gpg\n";
  writeFileSync(join(home, ".gitconfig"), config);
  for (const folder of [".config", "xdg"]) {
    mkdirSync(join(home, folder, "git"), { recursive: true });
    writeFileSync(join(home, folder, "git", "config"), config);
    writeFileSync(join(home, folder, "git", "ignore"), "*\n");
    writeFileSync(join(home, folder, "git", "attributes"), "* -diff\n");
  }
  mkdirSync(join(home, "tools"));
  writeFileSync(join(home, "tools", "scanner"), "installed\n");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home); // the home on Windows
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
  vi.stubEnv("GIT_DIR", "/developer/repo/.git");
  vi.stubEnv("GIT_CONFIG_PARAMETERS", "'core.hooksPath'='/developer/hooks'");
  return home;
}

it("lets no setting of the developer reach a commit, a status or a diff, and puts their variables back (1, 2, 4)", () => {
  developer();
  const before = { ...process.env };
  const teardown = setup();
  try {
    for (const env of [process.env, safeGitEnv()]) {
      const repo = tempDir("oq-guard-repo-");
      git(repo, ["init", "-q"], env);
      expect(git(repo, ["config", "--list"], env)).not.toContain("developer");
      writeFileSync(join(repo, "a.txt"), "one\n");
      expect(git(repo, ["status", "--porcelain"], env)).toBe("?? a.txt");
      git(repo, ["add", "a.txt"], env);
      git(repo, ["commit", "-q", "-m", "first"], env);
      expect(git(repo, ["show", "--format=%an <%ae>"], env)).toMatch(/^Test <test@example\.com>[^]*\+one$/);
    }
  } finally {
    teardown();
  }
  expect(process.env).toEqual(before);
});

it("fails the run when a test wrote to the shared settings, and shows what it wrote (3)", () => {
  developer();
  const teardown = setup();
  git(tempDir("oq-guard-repo-"), ["config", "--global", "hook.openqodex.command", "a machine-wide hook"]);
  expect(teardown).toThrow(/a test changed the Git settings every test shares[^]*command = a machine-wide hook/);
});

it("still finds what else the developer's home holds, and leaves it there (5)", () => {
  const home = developer();
  const teardown = setup();
  const found = readFileSync(join(homedir(), "tools", "scanner"), "utf8");
  teardown();
  expect(found).toBe("installed\n");
  expect(readFileSync(join(home, "tools", "scanner"), "utf8")).toBe("installed\n");
});
