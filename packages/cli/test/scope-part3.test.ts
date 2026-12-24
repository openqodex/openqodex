// Part 3 scope tests:
// 1. Unchanged untracked files are scanned by deterministic scanners on repeat
//    runs, skipped from LLM finder units / briefs, preserved in the new
//    receipt's reviewed_entries, and never marked unread/missing.
// 2. Changing 1 byte, config/policy, or OpenQodex version re-sends the
//    untracked file to the LLM.
// 3. The untracked-file scope notice prints BEFORE scanning starts and includes
//    all exclusion/scope tips.
// 4. --committed reviews only base..HEAD, ignoring uncommitted edits and 20
//    untracked scratch files, and matches push-check identity/entries.
// 5. --committed refuses --all, <target>, --uncommitted, and --finalize.
// 6. intent.ts respects --tracked-only and --committed.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  checkPush,
  gateReceipt,
  getChange,
  getTreeChange,
  reviewPolicyHash,
  unchangedUntrackedPaths,
} from "@openqodex/core";
import type { ResolveTool } from "@openqodex/core";
import { runReviewCore } from "@openqodex/review";
import type { ReviewerDriver } from "@openqodex/review";
import { laptopSnapshots } from "../src/checkout.js";
import { statedIntent } from "../src/intent.js";
import { readHomeReceipt, readHomeReceipts, writeHomeReceipt } from "../src/receipts.js";
import { cli, git, sandbox } from "./init-helpers.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const standInGitleaks = (() => {
  const bin = join(tempDir("oq-scope-p3-scanner-"), "gitleaks");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return bin;
})();

function makeFakeDriver(briefs: string[]): ReviewerDriver {
  return {
    name: "claude",
    traced: true,
    detect: async () => ({ ok: true, version: "2.1.289", bin: "/bin/true" }),
    start: () => ({
      pid: 12345,
      send: async (prompt: string) => {
        briefs.push(prompt);
        const match = /`change_id`: `([0-9a-f]{12})`/.exec(prompt);
        const changeId = match?.[1] ?? "000000000000";
        return {
          finalText: JSON.stringify({
            version: 2,
            change_id: changeId,
            summary: "Reviewed cleanly.",
            findings: [],
            dropped: [],
          }),
          calls: [],
          usage: { turns: 1, input_tokens: 1_000, output_tokens: 200, cost_usd: null },
          sessionId: "fake-session",
          failure: null,
        };
      },
      close: async () => {},
    }),
  };
}

describe("Part 3: unchanged untracked skip, early scope notice, --committed, and intent", () => {
  it("skips unchanged untracked files from LLM while scanning them, and re-sends on 1-byte, policy, or version change", async () => {
    const s = sandbox({ "app.ts": "export const a = 1;\n" });
    writeFileSync(join(s.repo, "app.ts"), "export const a = 2;\n");
    writeFileSync(join(s.repo, "scratch.ts"), "export const note = 'first';\n");

    const scannedFiles: string[][] = [];
    const events: string[] = [];
    const briefs: string[] = [];
    const config = { ...DEFAULT_CONFIG, stages: false };
    const resolveTool: ResolveTool = async () => ({ ok: false, status: "not_installed", reason: "test" });

    const runOnce = async (toolVersion: string, cfg = config) => {
      const runBriefs: string[] = [];
      const runEvents: string[] = [];
      let scannedPaths: string[] = [];
      const res = await runReviewCore(
        {
          repoRoot: s.repo,
          config: cfg,
          scope: {},
          noGraph: true,
          reviewer: "claude",
          web: false,
          timeoutMs: 60_000,
          runtimeVersion: toolVersion,
        },
        {
          drivers: [makeFakeDriver(runBriefs)],
          snapshots: laptopSnapshots(true),
          resolveTool,
          resolveTarget: async () => { throw new Error("unused"); },
          instructions: () => ({ text: "", hash: null }),
          now: Date.now,
          unchangedUntracked: ({ change, instructionsHash }) => {
            const policyHash = reviewPolicyHash(cfg, { instructionsHash });
            const receipts = readHomeReceipts(s.oqHome, s.repo, 20);
            return unchangedUntrackedPaths({ change, receipts, policyHash, toolVersion });
          },
          onEvent: (e) => {
            if (e.type === "progress") runEvents.push(e.line);
            if (e.type === "prepared") scannedPaths = [...e.change.changedPaths];
          },
        },
      );
      briefs.push(...runBriefs);
      events.push(...runEvents);
      scannedFiles.push(scannedPaths);
      if (res.ended === "reviewed" && res.completion.status === "complete") {
        writeHomeReceipt(
          s.oqHome,
          s.repo,
          gateReceipt(res.report, "complete", ".openqodex/reviews/r1", "/r/report.html", cfg, {
            change: res.change,
            policyInstructions: { instructionsHash: null },
            toolVersion,
          }),
        );
      }
      return { res, runBriefs, runEvents };
    };

    // Run 1: both app.ts and scratch.ts are sent to the LLM.
    const r1 = await runOnce("0.30.0");
    expect(r1.res.ended).toBe("reviewed");
    if (r1.res.ended !== "reviewed") throw new Error("expected reviewed");
    expect(r1.res.completion.status).toBe("complete");
    expect(r1.runBriefs).toHaveLength(1);
    expect(r1.runBriefs[0]).toContain("app.ts");
    expect(r1.runBriefs[0]).toContain("scratch.ts");
    // Pre-scan count notice must appear BEFORE any Scanners: line without printing raw file paths,
    // and the full redacted path notice must appear AFTER scanning finishes.
    const countIdx = r1.runEvents.findIndex((l) => l.startsWith("Reviewing the change against ") && l.includes("Includes 1 new untracked file"));
    const scannerIdx = r1.runEvents.findIndex((l) => l.startsWith("Scanners:"));
    const pathIdx = r1.runEvents.findIndex((l) => l.startsWith("Reviewing the change against ") && l.includes("1 new file: scratch.ts."));
    expect(countIdx).toBeGreaterThanOrEqual(0);
    if (scannerIdx !== -1) {
      expect(countIdx).toBeLessThan(scannerIdx);
      expect(pathIdx).toBeGreaterThan(scannerIdx);
    }
    expect(r1.runEvents[countIdx]).not.toContain("scratch.ts");
    expect(r1.runEvents[countIdx]).toContain("--tracked-only");
    expect(r1.runEvents[countIdx]).toContain("--committed");
    expect(pathIdx).toBeGreaterThanOrEqual(0);
    expect(r1.runEvents[pathIdx]).toContain("1 new file: scratch.ts.");
    expect(r1.runEvents[pathIdx]).toContain("--tracked-only");
    expect(r1.runEvents[pathIdx]).toContain("--committed");
    expect(r1.runEvents[pathIdx]).toContain(".gitignore");
    expect(r1.runEvents[pathIdx]).toContain(".git/info/exclude");
    expect(r1.runEvents[pathIdx]).toContain("review.paths.exclude");

    const savedReceipt = readHomeReceipt(s.oqHome, s.repo, "latest");
    expect(savedReceipt?.tool_version).toBe("0.30.0");
    expect(savedReceipt?.reviewed_entries?.some((e) => e.path === "scratch.ts" && e.untracked === true)).toBe(true);

    // Run 2: edit tracked app.ts, leave untracked scratch.ts unchanged.
    // scratch.ts MUST be skipped from LLM brief while still scanned & preserved in receipt.
    writeFileSync(join(s.repo, "app.ts"), "export const a = 3;\n");
    const r2 = await runOnce("0.30.0");
    expect(r2.res.ended).toBe("reviewed");
    if (r2.res.ended !== "reviewed") throw new Error("expected reviewed");
    expect(r2.res.completion.status).toBe("complete");
    expect(r2.res.completion.missing).toEqual([]);
    expect(r2.res.completion.coverage.unread).toEqual([]);
    expect(r2.runEvents.some((l) => l.includes("1 unchanged untracked file scanned only (already reviewed)"))).toBe(true);
    expect(r2.runBriefs).toHaveLength(1);
    expect(r2.runBriefs[0]).toContain("app.ts");
    expect(r2.runBriefs[0]).not.toContain("scratch.ts");
    // Full change preserved in new receipt so scratch.ts stays recorded.
    expect(r2.res.change.entries?.some((e) => e.path === "scratch.ts" && e.untracked === true)).toBe(true);
    expect(scannedFiles[1]).toContain("scratch.ts");

    // Run 3: change 1 byte in scratch.ts -> MUST be sent to LLM again.
    writeFileSync(join(s.repo, "scratch.ts"), "export const note = 'first!';\n");
    const r3 = await runOnce("0.30.0");
    expect(r3.res.ended).toBe("reviewed");
    expect(r3.runBriefs[0]).toContain("scratch.ts");

    // Run 4: change toolVersion -> MUST be sent to LLM again even though scratch.ts is unchanged.
    const r4 = await runOnce("0.31.0");
    expect(r4.res.ended).toBe("reviewed");
    expect(r4.runBriefs[0]).toContain("scratch.ts");

    // Run 5: change config/policy -> MUST be sent to LLM again even under 0.31.0.
    const r5 = await runOnce("0.31.0", { ...config, disabledRules: ["ruff:F401"] });
    expect(r5.res.ended).toBe("reviewed");
    expect(r5.runBriefs[0]).toContain("scratch.ts");

    // Run 6: revert tracked edit so ONLY unchanged scratch.ts remains -> 0 LLM calls.
    writeFileSync(join(s.repo, "app.ts"), "export const a = 1;\n");
    const r6 = await runOnce("0.31.0", { ...config, disabledRules: ["ruff:F401"] });
    expect(r6.res.ended).toBe("nothing");
    expect(r6.runBriefs).toHaveLength(0);
    expect(r6.runEvents.some((l) => l.includes("1 unchanged untracked file scanned only (already reviewed)"))).toBe(true);
  });

  it("--committed reviews only committed base..HEAD files, ignoring 20 scratch files and uncommitted edits, and matches push check", async () => {
    const s = sandbox({ "committed1.ts": "export const x = 1;\n", "committed2.ts": "export const y = 1;\n", "other.ts": "export const z = 1;\n" });
    git(s.repo, "checkout", "-q", "-b", "feat/committed-test");
    writeFileSync(join(s.repo, "committed1.ts"), "export const x = 2;\n");
    writeFileSync(join(s.repo, "committed2.ts"), "export const y = 2;\n");
    git(s.repo, "add", "committed1.ts", "committed2.ts");
    git(s.repo, "commit", "-q", "-m", "Update two committed files");

    // Add 20 untracked scratch files and 1 uncommitted tracked edit.
    for (let i = 1; i <= 20; i++) {
      writeFileSync(join(s.repo, `scratch-${i}.ts`), `export const s${i} = ${i};\n`);
    }
    writeFileSync(join(s.repo, "other.ts"), "export const z = 999;\n");

    const baseSha = git(s.repo, "rev-parse", "main").trim();
    const headSha = git(s.repo, "rev-parse", "HEAD").trim();

    const committedChange = await getChange({ repoRoot: s.repo, scope: { base: "main", committed: true }, exclude: [] });
    const treeChange = await getTreeChange({ repoRoot: s.repo, baseRef: "main", baseSha, headSha, exclude: [] });

    expect(committedChange.files.map((f) => f.path).sort()).toEqual(["committed1.ts", "committed2.ts"]);
    expect(committedChange.untrackedPaths).toBeUndefined();
    expect(committedChange.id).toBe(treeChange.id);
    expect(committedChange.entries).toEqual(treeChange.entries);

    // Push check accepts a receipt written from the --committed change.
    const cfg = { ...DEFAULT_CONFIG, blockOnSeverity: "major" as const };
    const receipt = gateReceipt(
      {
        version: 1,
        kind: "review",
        change_id: committedChange.id,
        base: { ref: "main", sha: baseSha },
        generated_at: new Date().toISOString(),
        verdict: "passed",
        block_on_severity: "major",
        summary: "Clean.",
        findings: [],
        possible: [],
        below_threshold: 0,
        outside_change: [],
        low_confidence: [],
        not_reviewed: [],
        dropped: [],
        scanners: [],
        impact: null,
        not_reviewed_paths: [],
        stats: committedChange.stats,
      },
      "complete",
      ".openqodex/reviews/c1",
      "/r/report.html",
      cfg,
      { change: committedChange, toolVersion: "0.30.0" },
    );
    const push = checkPush({
      currentChangeId: treeChange.id,
      receipt,
      config: cfg,
      pushedBaseSha: baseSha,
      pushedEntries: treeChange.entries?.map((e) => ({ path: e.path, mode: e.mode, blob: e.blob })),
    });
    expect(push.decision).toBe("abstain");
    expect(push.reason).toBe("reviewed");

    // Verify CLI flag conflict errors for --committed.
    for (const bad of [
      ["review", "--committed", "--all"],
      ["review", "--committed", "main"],
      ["review", "--committed", "--uncommitted"],
      ["review", "--committed", "--finalize"],
    ]) {
      const r = cli(s, bad);
      expect(r.status, bad.join(" ")).toBe(2);
      expect(r.stderr, bad.join(" ")).toContain("--committed");
    }
  });

  it("intent respects --tracked-only, --committed, .openqodex/ exclusions, and ignores commits made during the scan (issue 523)", async () => {
    const s = sandbox({ "a.ts": "export const a = 1;\n" });
    const baseSha = git(s.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s.repo, "a.ts"), "export const a = 2;\n");
    git(s.repo, "add", "a.ts");
    git(s.repo, "commit", "-q", "-m", "First change");

    const config = { ...DEFAULT_CONFIG, stages: false };
    const resolveTool: ResolveTool = async () => ({ ok: true, tool: { path: standInGitleaks, version: "0.0.0", env: {} } });

    const runBrief = async (scope: { trackedOnly?: boolean; committed?: boolean }, toolResolver: ResolveTool = resolveTool) => {
      const briefs: string[] = [];
      const res = await runReviewCore(
        { repoRoot: s.repo, config, scope: { base: baseSha, ...scope }, only: ["gitleaks"], noGraph: true, reviewer: "claude", web: false, timeoutMs: 60_000, runtimeVersion: "test" },
        {
          drivers: [makeFakeDriver(briefs)],
          snapshots: laptopSnapshots(true),
          resolveTool: toolResolver,
          resolveTarget: async () => { throw new Error("unused"); },
          intent: statedIntent({ resolveTool }),
          instructions: () => ({ text: "", hash: null }),
          now: Date.now,
          onEvent: () => {},
        },
      );
      expect(res.ended).toBe("reviewed");
      return briefs[0]!;
    };

    // Uncommitted files inside .openqodex/ do not mark uncommitted edits.
    mkdirSync(join(s.repo, ".openqodex"), { recursive: true });
    writeFileSync(join(s.repo, ".openqodex/config.yaml"), "review:\n  stages: false\n");
    const withStateDir = await runBrief({});
    expect(withStateDir).toContain("First change");
    expect(withStateDir).not.toContain("Uncommitted changes are also in this review.");

    // A commit and uncommitted edit created during the scan must not leak into stated intent.
    let mutated = false;
    const racingResolver: ResolveTool = async (name) => {
      if (!mutated) {
        mutated = true;
        writeFileSync(join(s.repo, "later.ts"), "export const later = 1;\n");
        git(s.repo, "add", "later.ts");
        git(s.repo, "commit", "-q", "-m", "Made during the review");
        writeFileSync(join(s.repo, "dirty.ts"), "export const dirty = 1;\n");
      }
      return resolveTool(name);
    };
    const raced = await runBrief({}, racingResolver);
    expect(raced).toContain("First change");
    expect(raced).not.toContain("Made during the review");
    expect(raced).not.toContain("Uncommitted changes are also in this review.");

    // Untracked scratch file triggers the uncommitted note by default, but not with --tracked-only or --committed.
    const defaultRes = await runBrief({});
    expect(defaultRes).toContain("Uncommitted changes are also in this review.");

    const trackedRes = await runBrief({ trackedOnly: true });
    expect(trackedRes).not.toContain("Uncommitted changes are also in this review.");

    // Uncommitted tracked edit triggers the note with --tracked-only, but not with --committed.
    writeFileSync(join(s.repo, "a.ts"), "export const a = 3;\n");
    const trackedWithEdit = await runBrief({ trackedOnly: true });
    expect(trackedWithEdit).toContain("Uncommitted changes are also in this review.");

    const committedRes = await runBrief({ committed: true });
    expect(committedRes).not.toContain("Uncommitted changes are also in this review.");
  });

  it("refuses combining --committed with --agent", async () => {
    const s = sandbox({ "a.ts": "export const a = 1;\n" });
    const r = cli(s, ["review", "--agent", "--committed"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("--committed cannot be used with --agent");
  });
});
