// What gitleaks's adapter answers when it scanned nothing, or cannot look at
// its report. A stated intent counts as scanned and clean only when the
// answer carries a secret list (review's textSecrets), so only a real scan
// may carry one. The tool is the adapter's own `tool` argument: a script
// that writes no report, or one whose folder it then locks.
//
// Ways it could fail, written before the code:
//  1. A report folder the adapter may not enter (EACCES) passes as a scan
//     that found no secret.
//  2. A missing report, which an older gitleaks leaves when it finds
//     nothing, is taken as an error, or as a scan with no secret list.
//  3. A run that staged no file (every changed path a link) answers with a
//     secret list, as if it had scanned.
import { chmodSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { gitleaksBudgetMs, runGitleaks } from "../src/adapters/gitleaks.js";
import { scratchAt } from "../src/scratch.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

// Folders a script locked, opened again so they can be removed.
const locked: string[] = [];
afterAll(() => {
  for (const dir of locked) if (existsSync(dir)) chmodSync(dir, 0o700);
  return removeTempDirs();
});

// A gitleaks script that exits 0 after `body`, which sees the report path as $report.
function tool(body: string) {
  const bin = join(tempDir("oq-gitleaks-report-"), "gitleaks");
  writeFileSync(bin, `#!/bin/sh\nreport=""\nwhile [ $# -gt 0 ]; do [ "$1" = "--report-path" ] && report="$2"; shift; done\n${body}\nexit 0\n`);
  chmodSync(bin, 0o755);
  return { path: bin, version: "0.0.0", env: {} };
}

function run(t: ReturnType<typeof tool>, link = false, timeoutMs?: number) {
  const repo = tempDir("oq-gitleaks-repo-");
  // A link is never staged: gitleaks would scan whatever it points at.
  if (link) symlinkSync(join(repo, "elsewhere.txt"), join(repo, "intent.txt"));
  else writeFileSync(join(repo, "intent.txt"), "Fix the count\n");
  return runGitleaks({ repoDir: repo, changedPaths: ["intent.txt"], tool: t, scratch: scratchAt(tempDir("oq-gitleaks-scratch-")), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
}

const root = typeof process.getuid === "function" && process.getuid() === 0;

describe("gitleaks's answer when it scanned nothing or cannot look at its report", () => {
  it.skipIf(root)("is an error when the report's folder cannot be entered, never a clean scan (1)", async () => {
    const mark = join(tempDir("oq-gitleaks-mark-"), "dir");
    // Writes an empty report, then locks its folder, as a folder this user may not enter.
    const result = await run(tool(`printf '[]' > "$report"\nd=$(dirname "$report")\nprintf '%s' "$d" > '${mark}'\nchmod 000 "$d"`));
    locked.push(readFileSync(mark, "utf8"));
    expect(result.error ?? "").toMatch(/^read report: EACCES/);
    expect(result.secrets).toBeUndefined();
  });

  it("is a clean scan with an empty secret list when the report is only missing (2)", async () => {
    expect(await run(tool(":"))).toEqual({ findings: [], error: null, secrets: [] });
  });

  it("carries no secret list when it staged no file (3)", async () => {
    const result = await run(tool(":"), true);
    expect(result).toEqual({ findings: [], error: null });
  });

  it("stops without running gitleaks when timeoutMs is zero or negative", async () => {
    const ran = join(tempDir("oq-gitleaks-ran-"), "marker");
    const t = tool(`touch '${ran}'`);
    for (const ms of [0, -50]) {
      const result = await run(t, false, ms);
      expect(result.error).toBe("gitleaks timed out after 0s");
      expect(result.secrets).toBeUndefined();
      expect(existsSync(ran)).toBe(false);
    }
  });

  it("caps a slow run at timeoutMs and leaves secrets undefined", async () => {
    const started = Date.now();
    const result = await run(tool("exec sleep 10"), false, 250);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.error ?? "").toMatch(/^gitleaks timed out after /);
    expect(result.secrets).toBeUndefined();
  });

  it("scales its timeout budget with file count up to 15 minutes (issue 684)", () => {
    expect(gitleaksBudgetMs(1)).toBeLessThan(65_000);
    expect(gitleaksBudgetMs(8_400)).toBeGreaterThan(60_000);
    expect(gitleaksBudgetMs(100_000)).toBe(900_000);
  });

  it("reports the total timeout budget rather than leftover time after staging (issue 684)", async () => {
    const repo = tempDir("oq-gitleaks-budget-repo-");
    const existing = Array.from({ length: 100 }, (_, i) => {
      const name = `f${i}.txt`;
      writeFileSync(join(repo, name), "clean\n");
      return name;
    });
    const ran = join(tempDir("oq-gitleaks-budget-ran-"), "marker");
    // 3500 ms rounds to 4s; once staging takes >= 1 ms, leftover time is <= 3499 ms and rounds to 3s.
    const result = await runGitleaks({
      repoDir: repo,
      changedPaths: existing,
      tool: tool(`touch '${ran}'\nexec sleep 10`),
      scratch: scratchAt(tempDir("oq-gitleaks-budget-scratch-")),
      timeoutMs: 3_500,
    });
    expect(existsSync(ran)).toBe(true);
    expect(result.error).toBe("gitleaks timed out after 4s");
    expect(result.secrets).toBeUndefined();
  });
});
