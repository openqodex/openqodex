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
import { afterAll, expect, it } from "vitest";
import { homeEnv } from "./home-env.mjs";
import { env } from "../packages/cli/test/init-helpers.js";
import { removeTempDirs } from "./temp-dirs.mjs";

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
