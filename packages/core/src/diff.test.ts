// Ways the diff parser could fail:
// 1. A C-quoted header path (non-ASCII, quote, backslash) is kept with its
//    quotes and escapes, so the path names no real file.
// 2. An unquoted path is altered.
// 3. An added source line that starts with "++" is read as a "+++" file
//    header, sending later coverage to a path built from source text.
// 4. A deleted file gets coverage.
// 5. In a zero-context diff, deleted lines advance the new-side counter, so
//    the wrong lines count as changed.
// 6. A second hunk in the same file keeps the first hunk's counter.
// 7. A file name ending in a space loses the space (git ends such a header
//    path with a tab).
// 8. Reconstructing old text fails on disk-spilled >5 MB patches, multi-page
//    >64 KB hunks, pure deletions at line 0 or mid-file, pure additions, or
//    missing final newlines.
// 9. Reconstructing old text reads oversized removed rows or '+' rows before
//    enforcing maxBytes, or accepts multi-section, empty, or mismatched diffs.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createCoverageParser, parseDiffCoverage, unquoteDiffPath } from "./diff.js";
import { patchIndex, reconstructOldText } from "./diff-index.js";
import { DiffStore, cleanupDiffs } from "./diff-store.js";
import type { DiffEntry } from "./types.js";

// The temp folders this file made, removed when it ends: a source-package
// test cannot import tests/temp-dirs.mjs, so it keeps its own list.
const made: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// `"src/caf\303\251 menu.ts"` as git prints it, and the path it means.
const QUOTED = 'src/caf\\303\\251 menu.ts"';
const PATH = "src/café menu.ts";
const DIFF =
  `diff --git "a/${QUOTED} "b/${QUOTED}\n` +
  `--- "a/${QUOTED}\n` +
  `+++ "b/${QUOTED}\n` +
  "@@ -1,2 +1,3 @@\n a\n+b\n c\n";

describe("unquoteDiffPath", () => {
  it("decodes octal UTF-8 bytes and C escapes", () => {
    expect(unquoteDiffPath('"b/caf\\303\\251.ts"')).toBe("b/café.ts");
    expect(unquoteDiffPath('"a/say \\"hi\\".md"')).toBe('a/say "hi".md');
    expect(unquoteDiffPath('"a/tab\\there.md"')).toBe("a/tab\there.md");
  });
});

describe("parseDiffCoverage", () => {
  it("anchors coverage on the decoded path", () => {
    expect([...parseDiffCoverage(DIFF).keys()]).toEqual([PATH]);
    expect(Array.from(parseDiffCoverage(DIFF).get(PATH) ?? [])).toEqual(Array.from([1, 2, 3]));
  });

  it("reads an added '++ x' line as content, not as a file header", () => {
    const diff =
      "diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n" +
      "@@ -1,1 +1,3 @@\n a\n+++ added comment\n+b\n";
    const coverage = parseDiffCoverage(diff);
    expect([...coverage.keys()]).toEqual(["q.sql"]);
    expect(Array.from(coverage.get("q.sql") ?? [])).toEqual(Array.from([1, 2, 3]));
  });

  it("gives a deleted file no coverage", () => {
    const diff =
      "diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n" +
      "@@ -1,2 +0,0 @@\n-a\n-b\n";
    expect(parseDiffCoverage(diff).get("gone.ts")).toBeUndefined();
    expect(parseDiffCoverage(diff).size).toBe(0);
  });

  it("counts only added lines in a zero-context diff, across hunks", () => {
    const diff =
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n" +
      "@@ -2 +2 @@\n-old\n+new\n" +
      "@@ -10,2 +9,0 @@\n-x\n-y\n" +
      "@@ -20,0 +20,2 @@\n+p\n+q\n" +
      "\\ No newline at end of file\n";
    expect(Array.from(parseDiffCoverage(diff).get("a.ts") ?? [])).toEqual(Array.from([2, 20, 21]));
  });

  it("keeps a trailing space in a file name", () => {
    // Real git output for a file named "sp " (git adds a tab after the path).
    const diff = "diff --git a/sp  b/sp \nindex 7898192..422c2b7 100644\n--- a/sp \t\n+++ b/sp \t\n@@ -1,0 +2 @@ a\n+b\n";
    expect([...parseDiffCoverage(diff).keys()]).toEqual(["sp "]);
    expect(Array.from(parseDiffCoverage(diff).get("sp ") ?? [])).toEqual(Array.from([2]));
  });

  it("captures oldStart on pure deletion points in createCoverageParser", () => {
    const diff =
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n" +
      "@@ -1,2 +0,0 @@\n-top1\n-top2\n" +
      "@@ -6 +4,0 @@\n-single\n" +
      "@@ -12,3 +9,0 @@\n-x\n-y\n-z\n" +
      "@@ -20,2 +17,2 @@\n-old1\n-old2\n+new1\n+new2\n";
    const parser = createCoverageParser();
    for (const line of diff.split("\n")) parser.push(line);
    expect(parser.deletionPoints().get("a.ts")).toEqual([
      { after: 0, lines: 2, oldStart: 1 },
      { after: 4, lines: 1, oldStart: 6 },
      { after: 9, lines: 3, oldStart: 12 },
    ]);
  });
});

describe("patchIndex removed runs", () => {
  it("tracks multiple pure deletions in one -U3 hunk and excludes replacements", () => {
    const entry: DiffEntry = {
      path: "a.ts",
      text:
        "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n" +
        "@@ -1,10 +1,6 @@\n" +
        " line1\n" +
        "-del1\n" +
        "-del2\n" +
        " line4\n" +
        "-old5\n" +
        "+new5\n" +
        " line6\n" +
        "-del7\n" +
        "-del8\n" +
        " line9\n" +
        " line10\n",
    };
    const index = patchIndex(entry);
    expect(index.removed).toEqual([
      { after: 1, oldStart: 2, count: 2 },
      { after: 4, oldStart: 7, count: 2 },
    ]);
    expect(index.replacements).toEqual([
      { start: 3, end: 3, oldStart: 5, oldEnd: 5 },
    ]);
  });
});

function spillPatch(path: string, patch: string): { entry: DiffEntry; dispose: () => void } {
  const root = tempDir("oq-diff-reconstruct-");
  const store = new DiffStore("reconstruct", root);
  // Push a 5 MB dummy file first when the patch itself is under 5 MB, or push the patch directly when over 5 MB.
  if (Buffer.byteLength(patch, "utf8") <= 5 * 1024 * 1024) {
    store.push("pad.txt", Buffer.alloc(5 * 1024 * 1024 + 1, 97));
  }
  store.push(path, Buffer.from(patch, "utf8"));
  const entries = store.finish();
  const entry = entries.find((e) => e.path === path)!;
  expect(entry.file).toBeTruthy();
  expect(entry.text).toBeUndefined();
  return { entry, dispose: () => { cleanupDiffs({ diffs: entries }); store.dispose(); } };
}

describe("reconstructOldText", () => {
  it("rebuilds old text from a disk-spilled patch over 5 MB", () => {
    const oldLines = Array.from({ length: 300 }, (_, i) => `old-${i}-${"a".repeat(11_000)}`);
    const newLines = Array.from({ length: 298 }, (_, i) => `new-${i}-${"b".repeat(11_000)}`);
    const patch =
      "diff --git a/data.json b/data.json\n--- a/data.json\n+++ b/data.json\n" +
      `@@ -1,${oldLines.length} +1,${newLines.length} @@\n` +
      oldLines.map((l) => `-${l}\n`).join("") +
      newLines.map((l) => `+${l}\n`).join("");
    expect(Buffer.byteLength(patch, "utf8")).toBeGreaterThan(6 * 1024 * 1024);
    const { entry, dispose } = spillPatch("data.json", patch);
    try {
      const rebuilt = reconstructOldText(entry, newLines.join("\n") + "\n", 5 * 1024 * 1024);
      expect(rebuilt).toBe(oldLines.join("\n"));
    } finally {
      dispose();
    }
  });

  it("rebuilds across multi-page >64 KB hunks with context, additions, and deletions", () => {
    const oldLines = [
      "head",
      ...Array.from({ length: 80 }, (_, i) => `old-body-${i}-${"x".repeat(1000)}`),
      "middle",
      ...Array.from({ length: 80 }, (_, i) => `old-tail-${i}-${"y".repeat(1000)}`),
      "foot",
    ];
    const newLines = [
      "head",
      ...Array.from({ length: 80 }, (_, i) => `new-body-${i}-${"z".repeat(1000)}`),
      "middle",
      "foot",
    ];
    const patch =
      "diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n" +
      `@@ -1,${oldLines.length} +1,${newLines.length} @@\n` +
      " head\n" +
      oldLines.slice(1, 81).map((l) => `-${l}\n`).join("") +
      newLines.slice(1, 81).map((l) => `+${l}\n`).join("") +
      " middle\n" +
      oldLines.slice(82, 162).map((l) => `-${l}\n`).join("") +
      " foot\n";
    const { entry, dispose } = spillPatch("big.txt", patch);
    try {
      expect(patchIndex(entry).hunks.length).toBeGreaterThan(2);
      const rebuilt = reconstructOldText(entry, newLines.join("\n") + "\n", 5 * 1024 * 1024);
      expect(rebuilt).toBe(oldLines.join("\n"));
    } finally {
      dispose();
    }
  });

  it("rebuilds pure deletions at line 0 and mid-file, pure additions, and missing final newlines", () => {
    // Pure deletion at line 0 into an empty file
    const delEmpty: DiffEntry = { path: "a.txt", text: "@@ -1,2 +0,0 @@\n-alpha\n-beta\n" };
    expect(reconstructOldText(delEmpty, "", 1024)).toBe("alpha\nbeta");

    // Pure deletion at line 0 before surviving lines
    const delTop: DiffEntry = { path: "a.txt", text: "@@ -1,2 +0,0 @@\n-alpha\n-beta\n" };
    expect(reconstructOldText(delTop, "gamma\n", 1024)).toBe("alpha\nbeta\ngamma");

    // Pure deletion mid-file
    const delMid: DiffEntry = { path: "a.txt", text: "@@ -2,2 +1,0 @@\n-b\n-c\n" };
    expect(reconstructOldText(delMid, "a\nd\n", 1024)).toBe("a\nb\nc\nd");

    // Pure addition mid-file and from empty
    const addMid: DiffEntry = { path: "a.txt", text: "@@ -1,0 +2,2 @@\n+b\n+c\n" };
    expect(reconstructOldText(addMid, "a\nb\nc\nd\n", 1024)).toBe("a\nd");
    const addAll: DiffEntry = { path: "a.txt", text: "@@ -0,0 +1,2 @@\n+x\n+y\n" };
    expect(reconstructOldText(addAll, "x\ny\n", 1024)).toBe("");

    // "\ No newline at end of file" on both sides
    const noNewline: DiffEntry = {
      path: "a.txt",
      text: "@@ -1,2 +1,2 @@\n keep\n-old-end\n\\ No newline at end of file\n+new-end\n\\ No newline at end of file\n",
    };
    expect(reconstructOldText(noNewline, "keep\nnew-end", 1024)).toBe("keep\nold-end");

    // Patch itself missing a trailing LF on the last '-' row
    const openPatch: DiffEntry = { path: "a.txt", text: "@@ -1,2 +0,0 @@\n-first\n-last" };
    expect(reconstructOldText(openPatch, "", 1024)).toBe("first\nlast");
  });

  it("aborts over maxBytes before reading oversized removed payload or '+' rows", () => {
    const bigRemoved = "r".repeat(200_000);
    const bigAdded = "a".repeat(200_000);
    const patch =
      "diff --git a/x.json b/x.json\n--- a/x.json\n+++ b/x.json\n" +
      "@@ -1,2 +1,2 @@\n" +
      "-small\n" +
      `-${bigRemoved}\n` +
      `+${bigAdded}\n` +
      "+tail\n";
    const { entry, dispose } = spillPatch("x.json", patch);
    try {
      const index = patchIndex(entry);
      const beforeReads = index.readBytes;
      expect(reconstructOldText(entry, `${bigAdded}\ntail\n`, 1024)).toBeNull();
      // Only "small" (5 bytes) was read before the 200 KB removed row aborted; neither 200 KB row was read.
      expect(index.readBytes - beforeReads).toBe(5);
    } finally {
      dispose();
    }

    // Pure addition patch over disk reads zero payload bytes for '+' rows.
    const addOnlyPatch =
      "diff --git a/y.json b/y.json\n--- a/y.json\n+++ b/y.json\n" +
      `@@ -1,0 +2,1 @@\n+${bigAdded}\n`;
    const addSpill = spillPatch("y.json", addOnlyPatch);
    try {
      const index = patchIndex(addSpill.entry);
      const beforeReads = index.readBytes;
      expect(reconstructOldText(addSpill.entry, `keep\n${bigAdded}\n`, 1024)).toBe("keep");
      expect(index.readBytes - beforeReads).toBe(0);
    } finally {
      addSpill.dispose();
    }
  });

  it("returns null on multi-section, empty, and mismatched diffs", () => {
    // Multi-section typechange patch (deletion section + addition section)
    const multiSection: DiffEntry = {
      path: "t.json",
      text:
        "diff --git a/t.json b/t.json\ndeleted file mode 120000\n--- a/t.json\n+++ /dev/null\n@@ -1 +0,0 @@\n-target.json\n" +
        "diff --git a/t.json b/t.json\nnew file mode 100644\n--- /dev/null\n+++ b/t.json\n@@ -0,0 +1 @@\n+{}\n",
    };
    expect(reconstructOldText(multiSection, "{}\n", 1024)).toBeNull();

    // Empty diff (no hunks)
    const noHunks: DiffEntry = { path: "e.json", text: "diff --git a/e.json b/e.json\nrename from a.json\nrename to e.json\n" };
    expect(reconstructOldText(noHunks, "{}\n", 1024)).toBeNull();

    // Mismatched diff: hunk starts past next.length
    const pastEnd: DiffEntry = { path: "m.json", text: "@@ -10,1 +10,1 @@\n-old\n+new\n" };
    expect(reconstructOldText(pastEnd, "only-one-line\n", 1024)).toBeNull();

    // Mismatched diff: '+' row advances past next.length
    const extraPlus: DiffEntry = { path: "m.json", text: "@@ -1,1 +1,3 @@\n-old\n+a\n+b\n+c\n" };
    expect(reconstructOldText(extraPlus, "a\nb\n", 1024)).toBeNull();

    // Mismatched diff: context row past next.length
    const extraContext: DiffEntry = { path: "m.json", text: "@@ -1,2 +1,2 @@\n a\n b\n" };
    expect(reconstructOldText(extraContext, "a\n", 1024)).toBeNull();
  });
});
