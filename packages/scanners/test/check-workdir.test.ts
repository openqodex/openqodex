// Where the strict scanner check (checkScanners) runs its check cases, and
// how TFLint measures its plugin socket folder (issue 305). No scanner runs
// here: the folders are made in real temporary folders and measured.
//
// Ways it could fail, written before the code:
// 1. The check's work folder is not under a short temporary folder, so a
//    check case runs where the install root is, which may be long or
//    read-only.
// 2. With a temporary folder too long for TFLint's socket folder
//    (<work>/s/tmp over 80 bytes), the work folder stays there and the
//    TFLint check is refused; it should go under /tmp instead.
// 3. A temporary folder is measured in characters, not bytes: one with
//    multibyte names fits by characters and not by bytes, and is kept.
// 5. A short temporary folder that does not exist makes the check throw,
//    where /tmp would have worked.
// 4. A server run whose temporary folder fits TFLint's socket by characters
//    but not by bytes starts TFLint, which then cannot bind its socket; it
//    should be refused before TFLint starts, with the length in bytes.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runTflint } from "../src/adapters/tflint.js";
import { scratchAt } from "../src/scratch.js";
import { makeCheckWorkDir } from "../src/toolchain/preinstall.js";
import { adoptTempDir, removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// A parent folder with a short, known path, so each case sets the length of
// the temporary folder it hands the code, whatever the system's one is.
function shortParent(): string {
  const dir = mkdtempSync("/tmp/oq-cw-");
  adoptTempDir(dir);
  return dir;
}

const bytes = (path: string): number => Buffer.byteLength(path, "utf8");

// The work folder makeCheckWorkDir picks with TMPDIR set to `temp`, removed
// before it returns.
function workDirWith(temp: string): string {
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  let work: string;
  try {
    work = makeCheckWorkDir();
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
  try {
    expect(readdirSync(work)).toEqual([]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return work;
}

describe.skipIf(process.platform === "win32")("the strict check's work folder", () => {
  it("1. is under a short temporary folder, with room for TFLint's socket folder", () => {
    const temp = shortParent();
    const work = workDirWith(temp);
    expect(dirname(work)).toBe(temp);
    expect(bytes(join(work, "s", "tmp"))).toBeLessThanOrEqual(80);
  });

  it("2. is under /tmp when the temporary folder is too long for TFLint's socket folder", () => {
    const temp = join(shortParent(), "x".repeat(50));
    mkdirSync(temp);
    expect(bytes(temp)).toBeGreaterThan(62);
    const work = workDirWith(temp);
    expect(dirname(work)).toBe("/tmp");
    expect(bytes(join(work, "s", "tmp"))).toBeLessThanOrEqual(80);
  });

  it("3. is under /tmp when the temporary folder fits by characters but not by bytes", () => {
    const temp = join(shortParent(), "é".repeat(25));
    mkdirSync(temp);
    expect(temp.length).toBeLessThanOrEqual(62);
    expect(bytes(temp)).toBeGreaterThan(62);
    const work = workDirWith(temp);
    expect(dirname(work)).toBe("/tmp");
  });

  it("5. is under /tmp when the temporary folder is short but missing", () => {
    const temp = join(shortParent(), "missing");
    expect(existsSync(temp)).toBe(false);
    const work = workDirWith(temp);
    expect(dirname(work)).toBe("/tmp");
    expect(existsSync(temp)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("TFLint's socket folder in a server run", () => {
  it("4. is refused before TFLint starts when it fits by characters but not by bytes", async () => {
    const parent = shortParent();
    const scratch = scratchAt(join(parent, "é".repeat(40)));
    expect(scratch.temp.length).toBeLessThanOrEqual(80);
    expect(bytes(scratch.temp)).toBeGreaterThan(80);
    const repo = join(parent, "repo");
    mkdirSync(repo);
    // Never run: the refusal comes before TFLint would start.
    const tool = { path: join(parent, "tflint"), version: "0.64.0", env: {} };
    const result = await runTflint({ repoDir: repo, changedPaths: ["main.tf"], tool, scratch });
    expect(result).toEqual({
      findings: [],
      error: `the run's temporary folder is ${bytes(scratch.temp)} bytes long, and TFLint's plugin socket needs one of 80 or fewer; give a shorter scratch root`,
    });
    expect(readdirSync(scratch.temp)).toEqual([]);
  });
});
