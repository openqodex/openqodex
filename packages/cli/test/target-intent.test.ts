// A pull request's title and body, as stated intent, come only from the pull
// request whose code is reviewed: the one on the repository the head was
// fetched from. A stand-in gh answers for a pull request, and the remote is
// a local bare repository reached through a stand-in ssh command, so its
// address is a github.com one.
//
// Ways it could fail, written before the code:
//  1. gh names a pull request on another repository, the head is fetched
//     from origin anyway, and the other pull request's text is passed as the
//     author's claim about this change.
//  2. gh's answer names no repository OpenQodex can match, and its text is
//     passed anyway.
//  3. The check drops the text of the right pull request too.
//  4. gh names a pull request on another repository, and that pull
//     request's base branch is taken as the base of this one.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { resolveTarget } from "../src/target.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
const savedPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = savedPath;
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

// A bare repository with main, release and pull request 7, and a clone of it whose
// origin is `originUrl`: a github.com address served by the stand-in ssh
// command, or null to keep the clone's own file path.
function repos(originUrl: string | null): string {
  const top = tempDir("oq-target-intent-");
  const work = join(top, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, "a.txt"), "one\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "Base");
  git(work, "checkout", "-qb", "feature");
  writeFileSync(join(work, "a.txt"), "two\n");
  git(work, "commit", "-qam", "Feature");
  const bare = join(top, "upstream.git");
  git(top, "init", "-q", "--bare", "-b", "main", bare);
  git(work, "push", "-q", bare, "main:refs/heads/main", "main:refs/heads/release", "feature:refs/pull/7/head");
  const dev = join(top, "dev");
  git(top, "clone", "-q", bare, dev);
  if (originUrl !== null) {
    const ssh = join(top, "ssh");
    writeFileSync(ssh, `#!/bin/sh\nexec git upload-pack '${bare}'\n`);
    chmodSync(ssh, 0o755);
    git(dev, "config", "core.sshCommand", ssh);
    git(dev, "remote", "set-url", "origin", originUrl);
  }
  return dev;
}

// A stand-in gh on PATH whose `pr view` answers for a pull request at `url`
// whose base branch is `base`.
function ghAnswers(url: string, base = "main"): void {
  const bin = tempDir("oq-target-intent-gh-");
  const answer = join(bin, "answer.json");
  writeFileSync(answer, JSON.stringify({ baseRefName: base, url, title: "Someone's title", body: "Someone's body." }));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ncat '${answer}'\n`);
  chmodSync(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${savedPath}`;
}

const resolve = (dev: string, spec: string) => resolveTarget({ repoRoot: dev, spec, offline: false, base: "origin/main", defaultBase: null });

describe("pull request text as stated intent", () => {
  it("passes the text of the pull request on the repository the head was fetched from", async () => {
    const dev = repos("ssh://git@github.com/o/r.git");
    ghAnswers("https://github.com/o/r/pull/7");
    expect((await resolve(dev, "#7")).pullRequest).toEqual({ title: "Someone's title", body: "Someone's body.", url: "https://github.com/o/r/pull/7" });
    expect((await resolve(dev, "https://github.com/o/r/pull/7")).pullRequest?.title).toBe("Someone's title");
  });

  it("passes no text when gh's pull request is on another repository than the fetched head", async () => {
    const dev = repos("ssh://git@github.com/o/r.git");
    ghAnswers("https://github.com/someone/else/pull/7");
    const resolved = await resolve(dev, "#7");
    expect(resolved.headSha).toBe(git(join(dev, "..", "upstream.git"), "rev-parse", "refs/pull/7/head"));
    expect(resolved.pullRequest).toBeNull();
  });

  it("passes no text when the fetched remote is not a github.com repository gh could name", async () => {
    const dev = repos(null);
    ghAnswers("https://github.com/o/r/pull/7");
    expect((await resolve(dev, "#7")).pullRequest).toBeNull();
    ghAnswers("https://ghe.example.com/o/r/pull/7");
    expect((await resolve(dev, "#7")).pullRequest).toBeNull();
  });
});

describe("pull request base from gh", () => {
  const resolveNoBase = (dev: string, spec: string) => resolveTarget({ repoRoot: dev, spec, offline: false, base: undefined, defaultBase: null });

  it("takes the base gh names for the pull request on the repository the head was fetched from", async () => {
    const dev = repos("ssh://git@github.com/o/r.git");
    ghAnswers("https://github.com/o/r/pull/7", "release");
    const resolved = await resolveNoBase(dev, "#7");
    expect(resolved.baseRef).toBe("origin/release");
    expect(resolved.baseSource).toBe("the pull request");
  });

  it("ignores the base gh names for a pull request on another repository and says so", async () => {
    const dev = repos("ssh://git@github.com/o/r.git");
    ghAnswers("https://github.com/someone/else/pull/7", "release");
    const resolved = await resolveNoBase(dev, "#7");
    expect(resolved.baseRef).toBe("origin/main");
    expect(resolved.baseSource).toBe("the remote's default branch");
    expect(resolved.notes.join("\n")).toMatch(/cannot match to the remote origin/);
  });
});
