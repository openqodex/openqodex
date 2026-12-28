// Regression tests for deletion-coordinate mismatches between -U0 and -U3 diffs.
// Failure cases guarded:
// 1. When git places a pure deletion at different `after` and `oldStart` lines
//    under -U0 vs -U3, `getChange` keeps deletionPoints aligned with the -U3
//    retained diff (`diffIndex(change, path).removed`) including exact `oldStart`.
// 2. `obligations` and `unitsOf` produce the exact `oldStart..oldEnd` interval
//    (never silently falling back to `1..N`), and `hunkRows` renders the deleted lines.
// 3. `deliverRanges` (`removedBlock`) and `converse` deliver the removed lines
//    instead of returning null and leaving the review incomplete.
// 4. Multiple pure deletions sharing the same anchor `[1]` on a 1-line surviving
//    file each deliver only their own removed lines.
// 5. Hand-built changes with `oldStart` on a DeletionPoint resolve by `oldStart`
//    even when `after` differs, and preserve `oldStart` when diffs are absent.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  cleanupDiffs,
  diffIndex,
  getChange,
  hunkRows,
  readCoverage,
} from "@openqodex/core";
import type { Change, Report } from "@openqodex/core";
import { converse, deliverRanges } from "../src/conversation.js";
import { fragmentSnapshotText } from "../src/line-fragments.js";
import { obligations } from "../src/units.js";
import { unitsOf } from "./units-of.js";
import { git } from "./repos.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

describe("deletion coordinate alignment between -U0 and -U3", () => {
  it("keeps deletionPoints, obligations, hunkRows, deliverRanges, and converse aligned when git shifts -U0 vs -U3", async () => {
    const dir = tempDir("oq-del-coord-repo-");
    git(dir, "init", "-q", "-b", "main");

    // Repeated closing delimiter `  });` plus blank line and surrounding payload
    // causes git diff -U0 and git diff -U3 to place the pure deletion at
    // different `after` and `oldStart` lines.
    const pre = [
      'describe("auth", () => {',
      `  const banner = "${"a".repeat(7400)}";`,
      '  it("keeps first", () => {',
      "    expect(banner.length).toBeGreaterThan(0);",
      "  });",
    ];
    const deleted = [
      "",
      '  it("removed auth check", () => {',
      "    const token = getToken();",
      '    if (!token) throw new Error("unauthorized");',
      "    expect(token).toBeTruthy();",
      "  });",
    ];
    const post = [
      '  it("keeps next", () => {',
      "    expect(true).toBe(true);",
      "  });",
      `  const footer = "${"b".repeat(4000)}";`,
      "});",
      "",
    ];

    const filePath = "src/auth.test.ts";
    write(dir, filePath, [...pre, ...deleted, ...post].join("\n"));
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD");
    write(dir, filePath, [...pre, ...post].join("\n"));

    // Prove in the test itself that git diff -U0 and git diff -U3 actually disagree.
    const u0 = git(dir, "diff", "--inter-hunk-context=0", "-U0", "--", filePath);
    const u0Match = /^@@ -(\d+)(?:,(\d+))? \+(\d+),0 @@/m.exec(u0);
    expect(u0Match).not.toBeNull();
    const u0OldStart = Number(u0Match![1]);
    const u0After = Number(u0Match![3]);

    const change = await getChange({ repoRoot: dir, scope: { base }, exclude: [] });
    try {
      const idx = diffIndex(change, filePath);
      expect(idx).not.toBeNull();
      expect(idx!.removed).toHaveLength(1);
      const u3Run = idx!.removed[0]!;

      // Confirm -U0 and -U3 placed the deletion at different coordinates.
      expect(u3Run.after).not.toBe(u0After);
      expect(u3Run.oldStart).not.toBe(u0OldStart);
      expect(u3Run.oldStart).toBeGreaterThan(1);

      // 1. deletionPoints must match patchIndex(entry).removed with exact oldStart.
      const points = change.deletionPoints.get(filePath);
      expect(points).toEqual([
        {
          after: u3Run.after,
          lines: u3Run.count,
          oldStart: u3Run.oldStart,
          anchors: [u3Run.after, u3Run.after + 1],
        },
      ]);

      // 2. obligations + unitsOf must produce exact oldStart..oldEnd (NOT 1..N).
      const refs = obligations(change, fragmentSnapshotText(dir));
      expect(refs).toHaveLength(1);
      const ref = refs[0]!;
      expect(ref.old).toEqual([u3Run.oldStart, u3Run.oldStart + u3Run.count - 1]);
      expect(ref.deletion).toEqual({
        id: `${filePath}#0`,
        oldStart: u3Run.oldStart,
        oldEnd: u3Run.oldStart + u3Run.count - 1,
      });

      const units = unitsOf(change, refs);
      expect(units).toHaveLength(1);
      expect(units[0]!.hunks[0]!.old).toEqual([u3Run.oldStart, u3Run.oldStart + u3Run.count - 1]);

      // hunkRows must render the removed lines from the retained diff.
      const rows = hunkRows(change, ref);
      expect(rows.join("\n")).toContain('if (!token) throw new Error("unauthorized");');

      // 3. deliverRanges (removedBlock) must render the deleted lines instead of returning null.
      const delivered = deliverRanges({
        snapshotDir: dir,
        unread: [ref],
        secrets: [],
        change,
      });
      expect(delivered.leak).toBe(false);
      expect(delivered.left).toEqual([]);
      expect(delivered.delivered).toEqual([ref]);
      expect(delivered.text).toContain(`old lines ${u3Run.oldStart} to ${u3Run.oldStart + u3Run.count - 1}`);
      expect(delivered.text).toContain('-\t    if (!token) throw new Error("unauthorized");');

      // 4. End-to-end converse correction round delivers the deletion and completes.
      const seenPrompts: string[] = [];
      let round = 0;
      const fakeReport = { verdict: "pass", findings: [] } as unknown as Report;
      const conv = await converse({
        session: {
          async send(prompt) {
            seenPrompts.push(prompt);
            round++;
            return {
              finalText: JSON.stringify({ round }),
              calls: [],
              usage: { turns: round, input_tokens: 10, output_tokens: 10, cost_usd: 0 },
              sessionId: "s1",
              failure: null,
            };
          },
        },
        snapshotDir: dir,
        brief: "Initial brief without carried deletion.",
        deadline: Date.now() + 30_000,
        traced: true,
        check: (_sub, trace, alreadyDelivered) => {
          const cov = readCoverage({
            change,
            obligations: refs,
            trace,
            delivered: alreadyDelivered,
          });
          return {
            report: cov.unread.length === 0 ? fakeReport : null,
            errors: [],
            unread: cov.unread,
            required: 0,
            disposed: 0,
          };
        },
        deliver: (unread, earlier) => deliverRanges({ snapshotDir: dir, unread, earlier, secrets: [], change }),
        say: () => {},
        now: () => Date.now(),
        heartbeat: false,
      });

      expect(conv.failure).toBeNull();
      expect(conv.rounds).toBe(2);
      expect(conv.report).toBe(fakeReport);
      expect(conv.delivered).toEqual([ref]);
      expect(seenPrompts[1]).toContain('if (!token) throw new Error("unauthorized");');
    } finally {
      cleanupDiffs(change);
    }
  });

  it("delivers only the targeted deletion when multiple deletions share anchor [1]", async () => {
    const dir = tempDir("oq-del-shared-anchor-");
    git(dir, "init", "-q", "-b", "main");
    write(dir, "one.ts", "topRemovedA\ntopRemovedB\nkeptOnlyLine\nbottomRemovedC\nbottomRemovedD\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD");
    write(dir, "one.ts", "keptOnlyLine\n");

    const change = await getChange({ repoRoot: dir, scope: { base }, exclude: [] });
    try {
      expect(change.deletionPoints.get("one.ts")).toEqual([
        { after: 0, lines: 2, oldStart: 1, anchors: [1] },
        { after: 1, lines: 2, oldStart: 4, anchors: [1] },
      ]);

      const refs = obligations(change, fragmentSnapshotText(dir));
      expect(refs).toHaveLength(2);
      expect(refs[0]!.old).toEqual([1, 2]);
      expect(refs[1]!.old).toEqual([4, 5]);

      const secondPage = deliverRanges({
        snapshotDir: dir,
        unread: [refs[1]!],
        secrets: [],
        change,
      });
      expect(secondPage.delivered).toEqual([refs[1]!]);
      expect(secondPage.left).toEqual([]);
      expect(secondPage.text).toContain("bottomRemovedC");
      expect(secondPage.text).toContain("bottomRemovedD");
      expect(secondPage.text).not.toContain("topRemovedA");
      expect(secondPage.text).not.toContain("topRemovedB");
    } finally {
      cleanupDiffs(change);
    }
  });

  it("resolves by oldStart when a hand-built DeletionPoint has shifted after, and never defaults to 1 when diffs are absent", () => {
    const dir = tempDir("oq-del-fallback-");
    write(dir, "mod.ts", "line1\nline2\nline3\nline4\nline5\n");

    const patch =
      "diff --git a/mod.ts b/mod.ts\n--- a/mod.ts\n+++ b/mod.ts\n" +
      "@@ -1,7 +1,5 @@\n" +
      " line1\n" +
      " line2\n" +
      " line3\n" +
      "-removedA\n" +
      "-removedB\n" +
      " line4\n" +
      " line5\n";

    // Hand-built Change where DeletionPoint has oldStart=4 matching the diff,
    // even though `after` was shifted to 2 instead of 3.
    const change: Change = {
      repoRoot: dir,
      baseRef: "main",
      baseSha: "a".repeat(40),
      id: "b".repeat(64),
      shortId: "b".repeat(12),
      files: [{ path: "mod.ts", status: "modified", oldPath: null, binary: false }],
      changedPaths: ["mod.ts"],
      coverage: new Map(),
      deletionPoints: new Map([["mod.ts", [{ after: 2, lines: 2, oldStart: 4, anchors: [2, 3] }]]]),
      diff: patch,
      diffs: [{ path: "mod.ts", text: patch }],
      notReviewed: [],
      stats: { files: 1, additions: 0, deletions: 2 },
    };

    const refs = obligations(change, fragmentSnapshotText(dir));
    expect(refs).toHaveLength(1);
    expect(refs[0]!.old).toEqual([4, 5]);
    expect(refs[0]!.deletion).toEqual({ id: "mod.ts#0", oldStart: 4, oldEnd: 5 });

    const page = deliverRanges({ snapshotDir: dir, unread: refs, secrets: [], change });
    expect(page.delivered).toEqual(refs);
    expect(page.left).toEqual([]);
    expect(page.text).toContain("-\tremovedA");
    expect(page.text).toContain("-\tremovedB");

    // When diffs are stripped, obligations still preserves known oldStart=4 (never 1).
    const noDiffChange: Change = { ...change, diff: "", diffs: [] };
    const noDiffRefs = obligations(noDiffChange, fragmentSnapshotText(dir));
    expect(noDiffRefs[0]!.old).toEqual([4, 5]);
    expect(noDiffRefs[0]!.deletion).toEqual({ id: "mod.ts#0", oldStart: 4, oldEnd: 5 });
    expect(noDiffRefs[0]!.exempt).toBeUndefined();
  });
});
