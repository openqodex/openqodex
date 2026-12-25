// The home folder a test gives the CLI it starts (#207).
//
// Ways it could fail, written before the code:
//  1. On Windows the CLI's home is the developer's real profile: Node's
//     homedir() reads USERPROFILE there, and the test sets only HOME, so init
//     and uninstall write and remove files in that profile.
//  2. The host's UserProfile, HOMEDRIVE or HOMEPATH, in any case, reaches the
//     CLI beside the test's home.
//  3. The shared init and hook sandbox (init-helpers env) gives no
//     USERPROFILE.
//  4. The shared git helper reads the developer's own global git config, so
//     the hooks set there run on the pushes the tests make (#644).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { homeEnv } from "./home-env.mjs";
import { env, git, gitEnv } from "../packages/cli/test/init-helpers.js";
import { removeTempDirs, tempDir } from "./temp-dirs.mjs";

afterAll(removeTempDirs);

it("1. sets HOME and USERPROFILE to the test's home, and keeps the rest", () => {
  const e = homeEnv("/t/home", { HOME: "/real", PATH: "/bin" });
  expect(e).toEqual({ HOME: "/t/home", USERPROFILE: "/t/home", PATH: "/bin" });
});

it("2. drops the host's home variables in any case", () => {
  const e = homeEnv("/t/home", { Home: "/real", UserProfile: "C:\\real", HOMEDRIVE: "C:", homepath: "\\Users\\real", PATH: "/bin" });
  expect(e).toEqual({ HOME: "/t/home", USERPROFILE: "/t/home", PATH: "/bin" });
});

it("3. the init and hook sandbox gives USERPROFILE the same folder as HOME", () => {
  const e = env({ root: "/t", home: "/t/home dir", oqHome: "/t/home dir/.openqodex", repo: "/t/the repo" });
  expect(e.HOME).toBe("/t/home dir");
  expect(e.USERPROFILE).toBe("/t/home dir");
});

it("4. the shared git helper takes no setting from the developer's own git config", () => {
  const developer = tempDir("oq-developer-home-");
  const config = join(developer, ".gitconfig");
  writeFileSync(config, "[core]\n\thooksPath = /developer/hooks\n");
  const repo = tempDir("oq-git-repo-");
  vi.stubEnv("HOME", developer);
  vi.stubEnv("USERPROFILE", developer);
  try {
    git(repo, "init", "-q");
    expect(git(repo, "config", "--list")).not.toContain("/developer/hooks");
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    expect(git(repo, "config", "--list")).not.toContain("/developer/hooks");
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'core.hooksPath'='/developer/hooks'");
    expect(git(repo, "config", "--list")).not.toContain("/developer/hooks");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.hooksPath");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "/developer/hooks");
    expect(git(repo, "config", "--list")).not.toContain("/developer/hooks");
    // A name no installed template has, so only this one can bring it.
    mkdirSync(join(developer, "template", "hooks"), { recursive: true });
    writeFileSync(join(developer, "template", "hooks", "from-developer"), "");
    vi.stubEnv("GIT_TEMPLATE_DIR", join(developer, "template"));
    const fresh = tempDir("oq-git-fresh-");
    git(fresh, "init", "-q");
    expect(existsSync(join(fresh, ".git", "hooks", "from-developer"))).toBe(false);
    vi.stubEnv("Git_Config_Global", config);
    vi.stubEnv("Xdg_Config_Home", developer);
    const readElsewhere = ["GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME"];
    expect(Object.keys(gitEnv()).filter((key) => readElsewhere.includes(key.toUpperCase()))).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});
