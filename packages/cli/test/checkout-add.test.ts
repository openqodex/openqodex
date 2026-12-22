// Failure cases for concurrent `git worktree add` against one repository (#134):
// 1. Another process is mid-way creating `.git/worktrees/<name>/commondir` (empty file):
//    addTargetCheckout retries until the file is populated and succeeds.
// 2. The empty `commondir` stays stuck past the retry budget: addTargetCheckout
//    fails cleanly with its usual error and leaves no checkout folder behind.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { addTargetCheckout, removeCheckout } from "../src/checkout.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function initRepo(): { repo: string; sha: string } {
  const repo = tempDir("oq-checkout-add-repo-");
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "a.txt"), "hello\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "init");
  return { repo, sha: git("rev-parse", "HEAD") };
}

describe("addTargetCheckout retries the git worktree commondir race (#134)", () => {
  it("retries when another worktree has an empty commondir that finishes writing", async () => {
    const { repo, sha } = initRepo();
    const oqHome = tempDir("oq-checkout-add-home-");
    const prevHome = process.env.OPENQODEX_HOME;
    process.env.OPENQODEX_HOME = oqHome;
    const other = tempDir("oq-checkout-add-other-");
    const half = join(repo, ".git", "worktrees", "tree");
    mkdirSync(half, { recursive: true });
    writeFileSync(join(half, "gitdir"), `${other}/.git\n`);
    writeFileSync(join(half, "HEAD"), `${sha}\n`);
    writeFileSync(join(half, "locked"), "initializing\n");
    writeFileSync(join(half, "commondir"), "");
    const timer = setTimeout(() => writeFileSync(join(half, "commondir"), "../..\n"), 250);
    try {
      const checkout = await addTargetCheckout(repo, sha, "race-");
      try {
        expect(existsSync(join(checkout.tree, ".git"))).toBe(true);
      } finally {
        await removeCheckout(repo, checkout.folder);
      }
    } finally {
      clearTimeout(timer);
      if (prevHome === undefined) delete process.env.OPENQODEX_HOME;
      else process.env.OPENQODEX_HOME = prevHome;
    }
  });

  it("still fails within the budget and cleans up when commondir stays empty", async () => {
    const { repo, sha } = initRepo();
    const oqHome = tempDir("oq-checkout-add-home-stuck-");
    const prevHome = process.env.OPENQODEX_HOME;
    process.env.OPENQODEX_HOME = oqHome;
    const other = tempDir("oq-checkout-add-other-stuck-");
    const half = join(repo, ".git", "worktrees", "tree");
    mkdirSync(half, { recursive: true });
    writeFileSync(join(half, "gitdir"), `${other}/.git\n`);
    writeFileSync(join(half, "HEAD"), `${sha}\n`);
    writeFileSync(join(half, "locked"), "initializing\n");
    writeFileSync(join(half, "commondir"), "");
    try {
      await expect(addTargetCheckout(repo, sha, "stuck-")).rejects.toThrow(/commondir/);
      const checkouts = join(oqHome, "checkouts");
      expect(existsSync(checkouts) ? readdirSync(checkouts) : []).toEqual([]);
    } finally {
      if (prevHome === undefined) delete process.env.OPENQODEX_HOME;
      else process.env.OPENQODEX_HOME = prevHome;
    }
  });
});
