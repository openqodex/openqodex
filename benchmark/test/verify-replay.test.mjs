import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { repoRoot } from "../lib/cases.mjs";
import { loadSavedVerifyBatches, replayVerifyBatches, summarizeVerifyBatches } from "../lib/verify-replay.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const SCRIPT = join(repoRoot, "benchmark/lib/verify-replay.mjs");

function makeSample(dir, briefs, verdicts) {
  mkdirSync(join(dir, "briefs"), { recursive: true });
  for (const [name, content] of Object.entries(briefs)) {
    writeFileSync(join(dir, "briefs", name), content, "utf8");
  }
  writeFileSync(join(dir, "verdicts.json"), JSON.stringify(verdicts, null, 2), "utf8");
}

describe("benchmark/lib/verify-replay.mjs", () => {
  it("loads saved verifier briefs across nested run folders and summarizes bytes, hunks, and occupancy", () => {
    const root = tempDir("oq-verify-replay-");
    makeSample(
      join(root, "case-a"),
      {
        "finder-u1-all.md": "# OpenQodex review brief: find pass\n",
        "verifier-u1-1.md": [
          "# OpenQodex review brief: verify pass",
          "## The file",
          "src/a.ts",
          "### h1 src/a.ts:10-20",
          "```diff",
          "+bad()",
          "```",
          "other changed ranges in this file, not shown: 200-210, 350-360, and 2 more; read with your tools",
          "",
          "## Candidates to verify",
          "",
          "### k1 (finder)",
          "- Title: Bug 1",
          "### k2 (finder)",
          "- Title: Bug 2",
        ].join("\n"),
      },
      [
        { id: "k1", by: "verifier:u1:1", verdict: "confirmed" },
        { id: "k2", by: "verifier:u1:1", verdict: "refuted" },
      ],
    );
    makeSample(
      join(root, "case-b"),
      {
        "verifier-scan-1.md": [
          "# OpenQodex review brief: verify pass",
          "### h1 src/b.ts:1-5",
          "### h2 src/b.ts:30-35 (part 2, lines 30 to 35, not shown; read with your tools)",
          "",
          "## Candidates to verify",
          "",
          "### c1 (scanner)",
          "- Message: Alert",
        ].join("\n"),
      },
      [{ id: "c1", by: "verifier:scan:1", verdict: "unresolved" }],
    );

    const batches = loadSavedVerifyBatches(root);
    expect(batches).toHaveLength(2);
    expect(batches[0].role).toBe("verifier:u1:1");
    expect(batches[0].shownHunks).toBe(1);
    expect(batches[0].omittedHunks).toBe(4);
    expect(batches[0].candidateCount).toBe(2);
    expect(batches[1].role).toBe("verifier:scan:1");
    expect(batches[1].shownHunks).toBe(2);
    expect(batches[1].omittedHunks).toBe(1);
    expect(batches[1].candidateCount).toBe(1);

    const summary = summarizeVerifyBatches(batches);
    expect(summary.batchCount).toBe(2);
    expect(summary.totalBriefBytes).toBe(batches[0].briefBytes + batches[1].briefBytes);
    expect(summary.p95BriefBytes).toBe(Math.max(batches[0].briefBytes, batches[1].briefBytes));
    expect(summary.totalOmittedHunks).toBe(5);
    expect(summary.totalCandidates).toBe(3);
    expect(summary.occupancyDistribution).toEqual({ "1": 1, "2": 1 });

    // Standalone CLI works with --json.
    const cliOut = spawnSync(process.execPath, [SCRIPT, root, "--json"], { encoding: "utf8" });
    expect(cliOut.status).toBe(0);
    expect(JSON.parse(cliOut.stdout).batchCount).toBe(2);
  });

  it("replays verifier batches deterministically and reports paired verdict diffs and errors", async () => {
    const root = tempDir("oq-verify-replay-run-");
    makeSample(
      root,
      {
        "verifier-u1-1.md": "## Candidates to verify\n### k1 (finder)\n### k2 (finder)\n### k3 (finder)\n",
        "verifier-u2-1.md": "## Candidates to verify\n### k4 (finder)\n",
      },
      [
        { id: "k1", by: "verifier:u1:1", verdict: "confirmed" },
        { id: "k2", by: "verifier:u1:1", verdict: "confirmed" },
        { id: "k3", by: "verifier:u1:1", verdict: "refuted" },
        { id: "k4", by: "verifier:u2:1", verdict: "confirmed" },
      ],
    );

    const batches = loadSavedVerifyBatches(root);
    const replay = await replayVerifyBatches(batches, async (batch) => {
      if (batch.role === "verifier:u2:1") throw new Error("offline runner error");
      return {
        verdicts: [
          { id: "k1", verdict: "confirmed" },
          { id: "k2", verdict: "refuted" },
          { id: "k3", verdict: "confirmed" },
        ],
      };
    });

    expect(replay.totalCompared).toBe(3);
    expect(replay.same).toBe(1);
    expect(replay.flippedToConfirmed).toBe(1);
    expect(replay.flippedToRefuted).toBe(1);
    expect(replay.flippedToUnresolved).toBe(0);
    expect(replay.errors).toHaveLength(1);
    expect(replay.errors[0].message).toContain("offline runner error");
  });
});
