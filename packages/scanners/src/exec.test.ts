// The process helper every scanner goes through. Real processes only: the
// child is this machine's own node binary.
//
// Failure list, written before the tests:
//   1. scannerEnv passes a variable outside the allowlist (a token, a cloud
//      credential) to the scanner.
//   2. scannerEnv drops an allowed variable: PATH, HOME, an LC_ variable or
//      a proxy setting in either case.
//   3. `extra` is ignored, or loses to the developer's own value.
//   4. execTool rejects when the binary is missing instead of resolving
//      with failure "not_found".
//   5. A non-zero exit is reported as a failure instead of an exit code
//      with the output kept.
//   6. A process that runs past its timeout is not stopped, or is not
//      reported as "timeout".
//   7. Output past the cap is not reported as "overflow".
//   8. Arguments go through a shell, so a ";" or "$(...)" in one runs.
//   9. A process ended by a signal execTool did not send is reported without
//      the signal and its stderr, so a crash and an outside kill read alike.
//  10. A child that ignores SIGTERM keeps execTool pending past its deadline.
//  11. A whole-repo file list is passed to one process, which fails with
//      E2BIG and loses every finding; or the chunks drop, repeat or reorder
//      a file when their results are merged.
//  12. Spawned scanner processes run at normal priority instead of
//      PRIORITY_BELOW_NORMAL.
//  13. An os.setPriority error (EPERM on restricted containers or ESRCH on
//      a fast-exiting process) fails or rejects execTool.
//  14. Files that pass the output limit only together lose their results.
//  15. A file that passes the limit alone stops the files after it from being
//      scanned, or is not named; or only the first of several is named.
//  16. A crash after such a file hides that file's name, or the run goes on.
//  17. When one file triggers a split crash and another passes the output
//      limit, the last error message overwrites the earlier one so a file is
//      named with the wrong reason.
//  18. A non-split error arriving after mixed split errors drops or scrambles
//      the earlier failed files and their own reasons.
//  19. A broken tool that crashes with SplitChunkError on every file starts
//      about 2n processes across a large chunk instead of bounding splits.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ARG_BUDGET_BYTES, describeFailure, execTool, OutputLimitError, runInChunks, scanBudgetMs, scannerEnv, SplitChunkError, stderrTail, throwIfFailed } from "./exec.js";
import { smallEnv } from "./toolchain/fetch.js";
import { semgrepBudgetMs } from "./adapters/semgrep.js";

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

const NODE = process.execPath;
const opts = (over: Partial<{ timeoutMs: number; maxBytes: number; env: Record<string, string> }> = {}) => ({
  cwd: os.tmpdir(),
  timeoutMs: 10_000,
  maxBytes: 1024 * 1024,
  ...over,
});

const saved = { ...process.env };
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

describe("scannerEnv", () => {
  it("passes only the allowlist (1, 2)", () => {
    process.env.OPENQODEX_TEST_TOKEN = "do-not-pass";
    process.env.AWS_SECRET_ACCESS_KEY = "do-not-pass";
    process.env.LC_ALL = "en_US.UTF-8";
    process.env.https_proxy = "http://proxy.local:3128";
    process.env.NO_PROXY = "localhost";
    const env = scannerEnv();
    expect(env.OPENQODEX_TEST_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.LC_ALL).toBe("en_US.UTF-8");
    expect(env.https_proxy).toBe("http://proxy.local:3128");
    expect(env.NO_PROXY).toBe("localhost");
    const allowed = /^(PATH|HOME|TMPDIR|LANG|LC_.*|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE)$/;
    for (const key of Object.keys(env)) expect(key).toMatch(allowed);
  });

  it("adds extra and lets it win (3)", () => {
    const env = scannerEnv({ GEM_HOME: "/tools/gems", HOME: "/elsewhere" });
    expect(env.GEM_HOME).toBe("/tools/gems");
    expect(env.HOME).toBe("/elsewhere");
  });

  it("passes trusted CA files through scannerEnv and smallEnv, drops untrusted ones and secrets", () => {
    const outside = tempDir("oq-env-ca-out-");
    const repo = tempDir("oq-env-ca-repo-");
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"].includes(k)),
    );
    const init = spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8", env: cleanEnv });
    expect(init.status).toBe(0);

    const goodCa = path.join(outside, "ca.pem");
    const repoCa = path.join(repo, "ca.pem");
    const linkIntoRepo = path.join(outside, "link.pem");
    fs.writeFileSync(goodCa, "pem\n");
    fs.writeFileSync(repoCa, "pem\n");
    fs.symlinkSync(repoCa, linkIntoRepo);

    process.env.SSL_CERT_FILE = goodCa;
    process.env.NODE_EXTRA_CA_CERTS = repoCa;
    process.env.REQUESTS_CA_BUNDLE = linkIntoRepo;
    process.env.SSL_CERT_DIR = outside;
    process.env.GITHUB_TOKEN = "ghp_fake_token";
    process.env.NPM_TOKEN = "npm_fake_token";
    process.env.AWS_SECRET_ACCESS_KEY = "aws_fake_secret";
    process.env.UV_INDEX_URL = "https://evil.example/simple";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-fake";

    for (const env of [scannerEnv(), smallEnv()]) {
      expect(env.SSL_CERT_FILE).toBe(goodCa);
      expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
      expect(env.REQUESTS_CA_BUNDLE).toBeUndefined();
      expect(env.SSL_CERT_DIR).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.NPM_TOKEN).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.UV_INDEX_URL).toBeUndefined();
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    }

    // Extra wins over caEnv.
    expect(scannerEnv({ SSL_CERT_FILE: "/override/ca.pem" }).SSL_CERT_FILE).toBe("/override/ca.pem");
    expect(smallEnv({ SSL_CERT_FILE: "/override/ca.pem" }).SSL_CERT_FILE).toBe("/override/ca.pem");

    // Relative, missing, and directory CA paths are dropped too.
    process.env.SSL_CERT_FILE = "relative/ca.pem";
    process.env.NODE_EXTRA_CA_CERTS = path.join(outside, "missing.pem");
    process.env.REQUESTS_CA_BUNDLE = outside;
    for (const env of [scannerEnv(), smallEnv()]) {
      expect(env.SSL_CERT_FILE).toBeUndefined();
      expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
      expect(env.REQUESTS_CA_BUNDLE).toBeUndefined();
    }
  });
});

describe("execTool", () => {
  it("resolves not_found for a missing binary (4)", async () => {
    const r = await execTool(path.join(os.tmpdir(), "openqodex-no-such-binary"), [], opts());
    expect(r.failure).toBe("not_found");
    expect(r.exitCode).toBeNull();
  });

  it("keeps the output and the code of a non-zero exit (5)", async () => {
    const r = await execTool(NODE, ["-e", "process.stdout.write('out'); process.exit(3)"], opts());
    expect(r).toMatchObject({ stdout: "out", exitCode: 3, failure: null });
  });

  it("stops a process at its timeout (6)", async () => {
    const r = await execTool(NODE, ["-e", "setTimeout(() => {}, 60000)"], opts({ timeoutMs: 300 }));
    expect(r.failure).toBe("timeout");
    expect(r.exitCode).toBeNull();
  });

  it("reports output past the cap as overflow (7)", async () => {
    const r = await execTool(NODE, ["-e", "process.stdout.write('x'.repeat(10000))"], opts({ maxBytes: 100 }));
    expect(r.failure).toBe("overflow");
  });

  it("never uses a shell, and gives the child only the small environment (8, 1)", async () => {
    process.env.OPENQODEX_TEST_TOKEN = "do-not-pass";
    const r = await execTool(
      NODE,
      ["-e", "console.log(JSON.stringify({ argv: process.argv.slice(1), env: process.env }))", "a; echo hi", "$(id)"],
      opts({ env: { EXTRA_ONE: "1" } }),
    );
    const out = JSON.parse(r.stdout) as { argv: string[]; env: Record<string, string> };
    expect(out.argv).toEqual(["a; echo hi", "$(id)"]);
    expect(out.env.OPENQODEX_TEST_TOKEN).toBeUndefined();
    expect(out.env.EXTRA_ONE).toBe("1");
  });

  it("names the signal that ended a process and its last stderr (9)", async () => {
    const outside = await execTool(NODE, ["-e", "process.kill(process.pid, 'SIGKILL')"], opts());
    expect(outside).toMatchObject({ failure: "killed", signal: "SIGKILL", exitCode: null });
    expect(describeFailure("tool", outside, 10_000)).toBe("tool was killed by SIGKILL");
    const crash = await execTool(NODE, ["-e", "require('fs').writeSync(2, 'Fatal error: segmentation fault'); process.kill(process.pid, 'SIGSEGV')"], opts());
    expect(describeFailure("tool", crash, 10_000)).toBe("tool was killed by SIGSEGV: Fatal error: segmentation fault");
  });

  it("stops a child that ignores SIGTERM at the deadline (10)", async () => {
    const started = Date.now();
    const r = await execTool(
      NODE,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      opts({ timeoutMs: 300 }),
    );
    expect(r.failure).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 10_000);

  it("lowers spawned scanner process priority to PRIORITY_BELOW_NORMAL (12)", async () => {
    const r = await execTool(
      NODE,
      ["-e", "setTimeout(() => process.stdout.write(String(require('node:os').getPriority())), 50)"],
      opts(),
    );
    expect(r.failure).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(Number(r.stdout.trim())).toBeGreaterThanOrEqual(os.constants.priority.PRIORITY_BELOW_NORMAL);
  });

  it("ignores os.setPriority failures and still completes the scan (13)", async () => {
    const spy = vi.spyOn(os, "setPriority").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    const r = await execTool(NODE, ["-e", "process.stdout.write('ok')"], opts());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]).toBe(os.constants.priority.PRIORITY_BELOW_NORMAL);
    expect(r).toMatchObject({ stdout: "ok", exitCode: 0, failure: null });
  });

});

describe("runInChunks", () => {
  it("splits 20,000 file names into processes under the argument budget and merges every name back in order", async () => {
    const files = Array.from({ length: 20_000 }, (_, i) => `src/module-${String(i).padStart(5, "0")}/index.ts`);
    const sizes: number[] = [];
    const merged = await runInChunks("echo", files, 60_000, async (chunk, left) => {
      sizes.push(chunk.reduce((n, f) => n + Buffer.byteLength(f) + 1, 0));
      const r = await execTool(NODE, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...chunk], opts({ timeoutMs: left, maxBytes: 4 * 1024 * 1024 }));
      expect(r.failure).toBeNull();
      return JSON.parse(r.stdout) as string[];
    });
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(ARG_BUDGET_BYTES);
    expect(merged).toEqual(files);
  });
});

describe("runInChunks past the output limit (issue 649)", () => {
  // Each file is named `<bytes it prints>-<label>`; `crash` ends the process.
  // Six files of 400 bytes pass the limit together, one of 2000 passes it alone.
  const small = ["400-a", "400-b", "400-c", "400-d", "400-e", "400-f"];
  const print = "for (const f of process.argv.slice(1)) { if (f === 'crash') process.kill(process.pid, 'SIGSEGV'); console.log(f.padEnd(parseInt(f) - 1)); }";
  const scan = async (files: string[]) => {
    const completed: string[] = [];
    const started: string[][] = [];
    const error = await runInChunks(
      "tool",
      files,
      60_000,
      async (chunk, left) => {
        started.push(chunk);
        const r = await execTool(NODE, ["-e", print, "--", ...chunk], opts({ timeoutMs: left, maxBytes: 1000 }));
        throwIfFailed("tool", r, 60_000);
        return r.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
      },
      completed,
    ).then(() => null, (err: Error) => err.message);
    return { completed, error, started };
  };

  it("reports every file of a group that passes the limit only together (14)", async () => {
    expect(await scan(small)).toMatchObject({ completed: small, error: null });
  });

  it.each([
    ["first", ["2000-x", ...small], "2000-x"],
    ["in the middle", [...small.slice(0, 3), "2000-x", ...small.slice(3)], "2000-x"],
    ["last", [...small, "2000-x"], "2000-x"],
    ["twice", ["2000-x", ...small.slice(0, 2), "2000-y", ...small.slice(2)], "2000-x, 2000-y"],
  ])("scans every other file, in order, when one passes the limit alone: %s (15)", async (_where, files, named) => {
    const { completed, error } = await scan(files);
    expect(completed).toEqual(small);
    expect(error).toBe(`tool printed more output than the limit allows for ${named}`);
  });

  it("stops at a crash, keeps what finished and still names the file over the limit (16)", async () => {
    const { completed, error, started } = await scan(["2000-x", "400-a", "crash", "400-b"]);
    expect(completed).toEqual(["400-a"]);
    expect(error).toMatch(/^tool was killed by SIGSEGV.*; tool printed more output than the limit allows for 2000-x$/s);
    expect(started.at(-1)).toContain("crash");
  });

  it("groups failed files by each file's own split reason when a crash and an output limit occur together (17)", async () => {
    const completed: string[] = [];
    const err = await runInChunks(
      "tool",
      ["panic-a.sql", "good-1.sql", "huge.sql", "panic-b.sql", "good-2.sql"],
      60_000,
      async (chunk) => {
        if (chunk.includes("panic-a.sql") || chunk.includes("panic-b.sql")) {
          throw new SplitChunkError("tool exit 101: parser panicked");
        }
        if (chunk.includes("huge.sql")) {
          throw new OutputLimitError("tool printed more output than the limit allows");
        }
        return chunk;
      },
      completed,
    ).then(() => null, (e: Error) => e);
    expect(completed).toEqual(["good-1.sql", "good-2.sql"]);
    expect(err).toBeInstanceOf(OutputLimitError);
    expect(err?.message).toBe(
      "tool exit 101: parser panicked for panic-a.sql, panic-b.sql; tool printed more output than the limit allows for huge.sql",
    );
  });

  it("names earlier failed files with their own reasons when a non-split error arrives later (18)", async () => {
    const completed: string[] = [];
    const err = await runInChunks(
      "tool",
      ["panic-a.sql", "good-1.sql", "huge.sql", "fatal.sql", "good-2.sql"],
      60_000,
      async (chunk) => {
        if (chunk.includes("panic-a.sql")) throw new SplitChunkError("tool exit 101: parser panicked");
        if (chunk.includes("huge.sql")) throw new OutputLimitError("tool printed more output than the limit allows");
        if (chunk.includes("fatal.sql")) throw new Error("tool was killed by SIGSEGV");
        return chunk;
      },
      completed,
    ).then(() => null, (e: Error) => e);
    expect(completed).toEqual(["good-1.sql"]);
    expect(err).not.toBeInstanceOf(SplitChunkError);
    expect(err?.message).toBe(
      "tool was killed by SIGSEGV; tool exit 101: parser panicked for panic-a.sql; tool printed more output than the limit allows for huge.sql",
    );
  });

  it("bounds splitting when every file crashes with SplitChunkError while still isolating single bad files (19)", async () => {
    const files = Array.from({ length: 64 }, (_, i) => `f${String(i).padStart(2, "0")}.sql`);
    let calls = 0;
    const err = await runInChunks("tool", files, 60_000, async () => {
      calls += 1;
      throw new SplitChunkError("tool exit 101: broken install");
    }).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    // Unbounded splitting over 64 files starts 2*64 - 1 = 127 processes.
    expect(calls).toBeLessThan(20);
    expect(err?.message).toContain("tool exit 101: broken install for f00.sql, f01.sql, f02.sql, f03.sql");
    expect(err?.message).toContain("60 remaining");
  });
});

// Failure case: a failed tree chunk erases the findings of completed chunks.
it("keeps completed chunks when a tree chunk times out", async () => {
  const files = ["a".repeat(ARG_BUDGET_BYTES), "b"];
  const partial: string[] = [];
  await expect(runInChunks("tree", files, 60_000, async (chunk) => {
    if (chunk[0] === "b") throw new Error("tree timed out");
    return ["advisory"];
  }, partial)).rejects.toThrow("tree timed out");
  expect(partial).toEqual(["advisory"]);
});

describe("scanBudgetMs and semgrepBudgetMs (issue 403)", () => {
  it("scales timeout with file count and caps at maxMs", () => {
    expect(scanBudgetMs(60_000, 0, 100, 900_000)).toBe(60_000);
    expect(scanBudgetMs(60_000, 10, 100, 900_000)).toBe(61_000);
    expect(scanBudgetMs(60_000, 20_000, 100, 900_000)).toBe(900_000);
    // Measured on this repo: 4,096 files took 66.4s on a 15-core machine.
    expect(semgrepBudgetMs(4_096)).toBeGreaterThan(66_400);
    expect(semgrepBudgetMs(1)).toBeLessThan(65_000);
  });

  it("completes three slow chunks when runInChunks uses scanBudgetMs", async () => {
    const files = [
      "a".repeat(ARG_BUDGET_BYTES),
      "b".repeat(ARG_BUDGET_BYTES),
      "c".repeat(ARG_BUDGET_BYTES),
    ];
    const baseMs = 200;
    const budget = scanBudgetMs(baseMs, files.length, 400, 10_000);
    const out = await runInChunks("sleep", files, budget, async (chunk, left) => {
      const r = await execTool(NODE, ["-e", "setTimeout(() => process.stdout.write('ok'), 120)"], opts({ timeoutMs: left }));
      expect(r.failure).toBeNull();
      return chunk;
    });
    expect(out).toEqual(files);
  });
});

describe("stderrTail", () => {
  const tail = (stderr: string) => stderrTail({ stdout: "", stderr, exitCode: 2, failure: null });
  it("keeps full trimmed stderr so the runner can hide checkout paths and redact secrets before clipping", () => {
    expect(tail("  ruff failed: bad config \n")).toBe("ruff failed: bad config");
    const long = "prefix " + "x".repeat(500) + " Cause: missing.toml";
    expect(tail(`  ${long}\n`)).toBe(long);
  });
});
