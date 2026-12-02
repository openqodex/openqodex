// Ways writing a child's input to its stdin could fail, written before the fix:
// 1. git exits before it has read all of its input (it stops at the first
//    path it cannot open), the write fails with EPIPE, and with no listener on
//    the pipe that error is uncaught: it ends the whole process, so a server
//    running reviews loses every review it holds, not just this one.
// 2. The call that wrote the input never settles, or settles without git's
//    exit code and message, so the caller cannot say why git failed.
// 3. The change source's own git helper (change.ts) writes stdin without an
//    error listener, so an early exit crashes the process with EPIPE, or an
//    exit 0 that did not read all input reports success.
// 4. The change source's cat-file --batch helper (change.ts) writes stdin
//    without an error listener, so an early exit crashes the process with
//    EPIPE instead of failing that one call.
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { batchLineCounts, git } from "../src/change.js";
import { safeGit } from "../src/safe-git.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function repo(): string {
  const dir = tempDir("oq-child-input-");
  execFileSync("git", ["init", "--quiet", dir]);
  return dir;
}

describe("input written to a git that stops reading", () => {
  it("settles with git's exit code and message instead of ending the process (failures 1 and 2)", async () => {
    const dir = repo();
    // The first path does not exist, so git stops there. The rest is far
    // more than a pipe holds, so the write is still going when git exits.
    const paths = ["no-such-file.txt", ...Array.from({ length: 200_000 }, (_, i) => `also-missing-${i}.txt`)];
    const r = await safeGit(dir, ["hash-object", "--stdin-paths"], `${paths.join("\n")}\n`);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/no-such-file\.txt/);
  });

  it("change.ts git settles with git's failure instead of crashing when git exits before reading input (failure 3)", async () => {
    const dir = repo();
    const paths = ["no-such-file.txt", ...Array.from({ length: 200_000 }, (_, i) => `also-missing-${i}.txt`)];
    const r = await git(dir, ["hash-object", "--stdin-paths"], { input: `${paths.join("\n")}\n` });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/no-such-file\.txt/);
  });

  it("change.ts git rejects instead of succeeding when git exits 0 without reading its input (failure 3)", async () => {
    const dir = repo();
    const input = "x".repeat(8 * 1024 * 1024);
    await expect(git(dir, ["version"], { input })).rejects.toThrow(/did not read all of its input/);
  });

  it("change.ts batchLineCounts fails that one call instead of crashing when cat-file exits early (failure 4)", async () => {
    const notARepo = tempDir("oq-child-input-not-repo-");
    const sha = "0".repeat(40);
    const specs = Array.from({ length: 200_000 }, () => sha);
    await expect(batchLineCounts(notARepo, specs, process.env)).rejects.toThrow(/git cat-file failed/);
  });
});
