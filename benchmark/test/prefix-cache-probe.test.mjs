import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { repoRoot } from "../lib/cases.mjs";
import {
  analyzeRunPrefixCache,
  commonPrefixBytes,
  renderPrefixCacheReport,
} from "../lib/prefix-cache-probe.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const SCRIPT = join(repoRoot, "benchmark/lib/prefix-cache-probe.mjs");

describe("benchmark/lib/prefix-cache-probe.mjs", () => {
  it("computes exact UTF-8 common prefix bytes across strings and adjacent pairs", () => {
    expect(commonPrefixBytes([])).toEqual({ sharedPrefixBytes: 0, pairwiseAdjacentBytes: [], meanAdjacentBytes: 0 });
    expect(commonPrefixBytes(["hello"])).toEqual({ sharedPrefixBytes: 5, pairwiseAdjacentBytes: [], meanAdjacentBytes: 5 });

    const res = commonPrefixBytes(["# Shared header\nUnit 1", "# Shared header\nUnit 2", "# Shared header\nOther"]);
    expect(res.sharedPrefixBytes).toBe(Buffer.byteLength("# Shared header\n", "utf8"));
    expect(res.pairwiseAdjacentBytes).toEqual([
      Buffer.byteLength("# Shared header\nUnit ", "utf8"),
      Buffer.byteLength("# Shared header\n", "utf8"),
    ]);

    // Multi-byte UTF-8 boundary check: "cafe\u00e9" vs "cafe\u00e8" share "cafe" (4 bytes), not a partial lead byte.
    const utf8 = commonPrefixBytes(["cafe\u00e9", "cafe\u00e8"]);
    expect(utf8.sharedPrefixBytes).toBe(4);
  });

  it("analyzes per-role tokens and brief prefix sharing and renders strictly tokens-only output", () => {
    const root = tempDir("oq-prefix-cache-");
    mkdirSync(join(root, "briefs"), { recursive: true });
    writeFileSync(
      join(root, "usage.json"),
      JSON.stringify(
        {
          calls: [
            { reviewer: "finder:u1:all", inputTokens: 10000, cacheWriteTokens: 8000, cacheReadTokens: 1000, outputTokens: 500, costUsd: 0.42 },
            { reviewer: "finder:u2:all", inputTokens: 10000, cacheWriteTokens: 1000, cacheReadTokens: 8000, outputTokens: 600, costUsd: 0.19 },
            { reviewer: "verifier:u1:1", inputTokens: 5000, cacheWriteTokens: 1000, cacheReadTokens: 3500, outputTokens: 300, costUsd: 0.11 },
            { reviewer: "verifier:u1:1:assembly1", inputTokens: 2000, cacheWriteTokens: 0, cacheReadTokens: 1800, outputTokens: 100 },
            { reviewer: "primary", inputTokens: 1000, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 100 },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    const header = "# OpenQodex review brief\nShared instructions block.\n";
    writeFileSync(join(root, "briefs", "finder-u1-all.md"), `${header}Unit 1 diff\n`, "utf8");
    writeFileSync(join(root, "briefs", "finder-u2-all.md"), `${header}Unit 2 diff\n`, "utf8");
    writeFileSync(join(root, "briefs", "verifier-u1-1.md"), `${header}Candidate k1\n`, "utf8");
    writeFileSync(join(root, "briefs", "verifier-u2-1.md"), `${header}Candidate k2\n`, "utf8");

    const analysis = analyzeRunPrefixCache(root);
    expect(analysis.usageFiles).toBe(1);
    expect(analysis.briefFiles).toBe(4);
    expect(analysis.roles.finder).toEqual({
      calls: 2,
      inputTokens: 20000,
      cacheWriteTokens: 9000,
      cacheReadTokens: 9000,
      outputTokens: 1100,
      totalTokens: 21100,
      cacheHitPct: 45,
    });
    expect(analysis.roles.verifier.cacheHitPct).toBe(70);
    expect(analysis.roles.assembly.cacheHitPct).toBe(90);
    expect(analysis.roles.other.calls).toBe(1);
    expect(analysis.totals.totalTokens).toBe(29600);
    expect(analysis.briefs.finder.count).toBe(2);
    expect(analysis.briefs.finder.sharedPrefixBytes).toBe(Buffer.byteLength(`${header}Unit `, "utf8"));
    expect(analysis.briefs.verifier.count).toBe(2);
    expect(analysis.briefs.verifier.sharedPrefixBytes).toBe(Buffer.byteLength(`${header}Candidate k`, "utf8"));

    const report = renderPrefixCacheReport(analysis);
    expect(report).toContain("# Prefix cache and token breakdown");
    expect(report).toContain("| finder |");
    expect(report).toContain("45.0%");
    // Tokens-only rule: never display currency symbols or USD or em dashes.
    expect(report).not.toContain("$");
    expect(report).not.toMatch(/\bUSD\b/i);
    expect(report).not.toContain("\u2014");

    // CLI invocation works in both markdown and --json modes.
    const mdOut = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
    expect(mdOut.status).toBe(0);
    expect(mdOut.stdout).toContain("| total |");
    expect(mdOut.stdout).not.toContain("$");
    expect(mdOut.stdout).not.toMatch(/\bUSD\b/i);

    const jsonOut = spawnSync(process.execPath, [SCRIPT, root, "--json"], { encoding: "utf8" });
    expect(jsonOut.status).toBe(0);
    expect(JSON.parse(jsonOut.stdout).totals.totalTokens).toBe(29600);
  });
});
