// What gitleaks's adapter makes of a report it cannot look at. A missing
// report is a clean scan (an older gitleaks writes none when it finds
// nothing); any other failure to read it is an error, never a clean scan,
// since a stated intent read as clean reaches the reviewer unredacted.
//
// Ways it could fail, written before the code:
//  1. A report the adapter may not read (EACCES) passes as a scan that found
//     no secret.
//  2. The fix also turns a missing report, which an older gitleaks leaves
//     when it finds nothing, into an error.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { runGitleaks } from "../src/adapters/gitleaks.js";
import { scratchAt } from "../src/scratch.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

const fail = vi.hoisted(() => ({ stat: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  // The report's stat fails as a folder this process may not enter would.
  const stat = (async (...args: Parameters<typeof real.stat>) => {
    if (fail.stat && String(args[0]).endsWith("report.json")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return real.stat(...args);
  }) as typeof real.stat;
  return { ...real, stat, default: { ...real, stat } };
});

afterAll(removeTempDirs);
afterEach(() => {
  fail.stat = false;
});

// A stand-in gitleaks that writes no report.
function run() {
  const bin = join(tempDir("oq-gitleaks-report-"), "gitleaks");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const repo = tempDir("oq-gitleaks-repo-");
  writeFileSync(join(repo, "intent.txt"), "Fix the count\n");
  return runGitleaks({ repoDir: repo, changedPaths: ["intent.txt"], tool: { path: bin, version: "0.0.0", env: {} }, scratch: scratchAt(tempDir("oq-gitleaks-scratch-")) });
}

describe("a gitleaks report the adapter cannot look at", () => {
  it("is an error, never a clean scan (1)", async () => {
    fail.stat = true;
    const result = await run();
    expect(result.error).toMatch(/read report: EACCES/);
    expect(result.secrets).toBeUndefined();
  });

  it("is a clean scan when it is only missing (2)", async () => {
    expect(await run()).toMatchObject({ findings: [], error: null, secrets: [] });
  });
});
