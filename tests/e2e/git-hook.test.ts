import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "./global-setup.js";
import { demo, git, run, writeConfig } from "./support.js";
import { removeTempDirs, tempDir } from "../temp-dirs.mjs";

afterAll(removeTempDirs);

// `hook install` and a real `git push` to a local bare remote. The hook looks
// up the review of what is pushed; it never scans or reviews by itself. On
// Git 2.54.0 or newer the install writes the check into the global git
// config, so the install and both pushes share one config file they can write.
describe("git pre-push hook", () => {
  let dir: string; let home: string; let remote: string; let env: NodeJS.ProcessEnv;
  const remoteHead = () => git(remote, "rev-parse", "main").trim();
  beforeAll(() => {
    dir = demo("git-hook"); home = tempDir("oq-hook-home-"); remote = join(dir, "../hook-remote.git");
    env = { GIT_CONFIG_GLOBAL: join(home, ".gitconfig") };
    git(dir, "init", "--bare", remote);
    git(dir, "remote", "add", "origin", remote);
    const installed = run("git-hook-install", dir, ["hook", "install"], { home, env });
    if (installed.status !== 0) throw new Error(installed.stderr);
    git(dir, "push", "-u", "origin", "HEAD:main");
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "Planted change");
  }, 300_000);

  it("prints one line asking for a review, no raw scanner finding, and lets the push through when nothing blocks", () => {
    const push = run("git-hook-warn-push", dir, ["git push origin HEAD:main"], { shell: true, home, env });
    expect(push.stdout + push.stderr).toContain("OpenQodex has not reviewed this change");
    expect(push.stdout + push.stderr).not.toContain("hadolint");
    expect(push.status).toBe(0);
    expect(remoteHead()).toBe(git(dir, "rev-parse", "HEAD").trim());
  });
  it("refuses an unreviewed push when block_on_severity is set", () => {
    writeConfig(dir, "review:\n  block_on_severity: major\n");
    const config = join(dir, "app/config.py");
    writeFileSync(config, readFileSync(config, "utf8").replace(/sk_live_([A-Za-z0-9])/, (_, c: string) => `sk_live_${c === "A" ? "B" : "A"}`));
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "Change the secret");
    const before = remoteHead();
    const refused = run("git-hook-block-push", dir, ["git push origin HEAD:main"], { shell: true, home, env });
    expect(refused.status).not.toBe(0);
    expect(remoteHead()).toBe(before);
  });
});
