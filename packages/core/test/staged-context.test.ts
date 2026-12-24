// Ways the unchanged lines around a staged hunk could fail, written before the code:
// 1. A staged hunk drops the guard line just above an edit, so the reviewer
//    reports a bug that line rules out (issue 302).
// 2. The @@ header counts disagree with the rows shown once context is added,
//    or the coverage credit of the hunk changes.
// 3. Two runs of one hunk a few lines apart repeat the shared context rows,
//    or only the outer edges of the hunk gain context.
// 4. The first or last line of a file reads past the hunk; a context row over
//    400 bytes is shown; a pure deletion shows more than three context rows on
//    a side because the walk starts at its anchors.
// 5. A patch read from disk or over 400 KB loses the context, takes it only
//    from inside one 64 KB page, pulls in another edit's added line, or loses
//    every context row to one long context line.
// 6. The unit cutter's rows change, so unit and part boundaries move.
// 7. Context pushes a hunk past the 200 KB a brief carries and the whole hunk
//    is dropped instead of shown without context.
// 8. A secret on a context row reaches the brief.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildFindBrief, buildVerifyBrief, hunkRows, stagedDiffCache } from "../src/brief-staged.js";
import type { StagedBriefArgs } from "../src/brief-staged.js";
import { makeChange, makeConfig, makeScan, SECRET } from "../src/test-fixtures.js";
import type { DiffEntry, HunkRef, ReviewUnit } from "../src/types.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const HEAD = ["diff --git a/app/pay.py b/app/pay.py", "--- a/app/pay.py", "+++ b/app/pay.py"];
const file = (rows: string[]) => `${[...HEAD, ...rows].join("\n")}\n`;
function brief(diffs: DiffEntry[], hunks: HunkRef[], over: Partial<StagedBriefArgs> = {}) {
  const change = makeChange({ diffs, files: [{ path: "app/pay.py", status: "modified", oldPath: null, binary: false }], changedPaths: ["app/pay.py"] });
  const unit: ReviewUnit = { id: "u1", files: ["app/pay.py"], hunks, diffBytes: 1 };
  return buildFindBrief({ change, scan: makeScan(), lenses: [], config: makeConfig(), secrets: [], ...over }, unit, "local");
}
const ref = (start: number, end = start, more: Partial<HunkRef> = {}): HunkRef => ({ id: "h1", path: "app/pay.py", start, end, deletion: false, ...more });
// The diff rows of one hunk block, without the file header lines.
const block = (text: string, id = "h1") => {
  const at = text.indexOf(`### ${id} `);
  const fence = text.indexOf("```diff\n", at);
  const body = text.slice(fence + 8, text.indexOf("\n```", fence + 8));
  // The file header lines come first; the rows start at the first @@ line.
  return body.slice(body.indexOf("@@ "));
};

// Issue 302's shape: a guard on the line above a two line edit.
const guarded = file([
  "@@ -8,8 +8,8 @@ def pay(order):",
  " def pay(order):",
  "     total = order.total",
  "     if order.total is None: return 0",
  "-    fee = total * 0.1",
  "-    return total + fee",
  "+    fee = order.total * 0.1",
  "+    return order.total + fee",
  " ",
  " def refund(order):",
  "     pass",
]);

describe("context rows in a staged hunk", () => {
  it("1. shows the guard line above a two line edit, in the finder and the verifier brief", () => {
    const shown = brief([{ path: "app/pay.py", text: guarded }], [ref(11, 12)]);
    expect(block(shown.text)).toContain("     if order.total is None: return 0\n-    fee = total * 0.1");
    const change = makeChange({ diffs: [{ path: "app/pay.py", text: guarded }] });
    const verify = buildVerifyBrief({ change, scan: makeScan(), lenses: [], config: makeConfig(), secrets: [] }, { file: "app/pay.py", hunks: [ref(11, 12)], candidates: [], shown: ["h1"] });
    expect(verify.text).toContain("     if order.total is None: return 0\n-    fee = total * 0.1");
  });

  it("2. counts the shown rows in the header and keeps the hunk's coverage credit", () => {
    const shown = brief([{ path: "app/pay.py", text: guarded }], [ref(11, 12)]);
    expect(block(shown.text)).toBe([
      "@@ -8,8 +8,8 @@",
      " def pay(order):",
      "     total = order.total",
      "     if order.total is None: return 0",
      "-    fee = total * 0.1",
      "-    return total + fee",
      "+    fee = order.total * 0.1",
      "+    return order.total + fee",
      " ",
      " def refund(order):",
      "     pass",
    ].join("\n"));
    expect(shown.carried.map((h) => [h.start, h.end])).toEqual([[11, 12]]);
  });

  it("3. gives each run of one hunk its context and shows a shared row once", () => {
    // A deletion part whose old range holds two removed runs three lines apart.
    const diff = file(["@@ -1,9 +1,7 @@", " a", " b", " c", "-gone_one", " e", " f", " g", "-gone_two", " h"]);
    const change = makeChange({ diffs: [{ path: "app/pay.py", text: diff }], deletionPoints: new Map([["app/pay.py", [{ after: 3, lines: 1, anchors: [3, 4] }]]]) });
    const unit: ReviewUnit = { id: "u1", files: ["app/pay.py"], hunks: [{ id: "h1", path: "app/pay.py", start: 3, end: 4, deletion: true, old: [4, 8], point: 0 }], diffBytes: 1 };
    const { text } = buildFindBrief({ change, scan: makeScan(), lenses: [], config: makeConfig(), secrets: [] }, unit, "local");
    expect(block(text)).toBe(["@@ -1,9 +1,7 @@", " a", " b", " c", "-gone_one", " e", " f", " g", "-gone_two", " h"].join("\n"));
  });

  it("4a. stops at the first and last line of a file", () => {
    const diff = file(["@@ -1,2 +1,2 @@", "-first", "+first_new", " last"]);
    expect(block(brief([{ path: "app/pay.py", text: diff }], [ref(1)]).text)).toBe("@@ -1,2 +1,2 @@\n-first\n+first_new\n last");
    const tail = file(["@@ -1,2 +1,2 @@", " first", "-last", "+last_new"]);
    expect(block(brief([{ path: "app/pay.py", text: tail }], [ref(2)]).text)).toBe("@@ -1,2 +1,2 @@\n first\n-last\n+last_new");
  });

  it("4b. leaves out a context row over 400 bytes and every row beyond it", () => {
    const at400 = "x".repeat(400);
    const at401 = "y".repeat(401);
    const diff = file(["@@ -1,5 +1,5 @@", " far", ` ${at401}`, ` ${at400}`, "-old", "+new", " after"]);
    const rows = block(brief([{ path: "app/pay.py", text: diff }], [ref(4)]).text);
    expect(rows).toBe(`@@ -3,3 +3,3 @@\n ${at400}\n-old\n+new\n after`);
  });

  it("4c. gives a pure deletion three context rows a side, counting its anchors", () => {
    const diff = file(["@@ -1,10 +1,8 @@", " z", " y", " x", " before", "-removed_guard", "-removed_return", " after", " w", " v", " u"]);
    const change = makeChange({ diffs: [{ path: "app/pay.py", text: diff }], deletionPoints: new Map([["app/pay.py", [{ after: 4, lines: 2, anchors: [4, 5] }]]]) });
    const unit: ReviewUnit = { id: "u1", files: ["app/pay.py"], hunks: [{ id: "h1", path: "app/pay.py", start: 4, end: 5, deletion: true }], diffBytes: 1 };
    const { text } = buildFindBrief({ change, scan: makeScan(), lenses: [], config: makeConfig(), secrets: [] }, unit, "local");
    expect(block(text)).toBe("@@ -2,8 +2,6 @@\n y\n x\n before\n-removed_guard\n-removed_return\n after\n w\n v");
  });

  it("6. keeps the cutter's rows free of context", () => {
    const change = makeChange({ diffs: [{ path: "app/pay.py", text: guarded }] });
    expect(hunkRows(change, ref(11, 12))).toEqual([
      ...HEAD,
      "@@ -11,2 +11,2 @@",
      "-    fee = total * 0.1",
      "-    return total + fee",
      "+    fee = order.total * 0.1",
      "+    return order.total + fee",
    ]);
  });

  it("7. shows a hunk that context would push past 200 KB without its context", () => {
    const wide = Array.from({ length: 199 }, (_, i) => `+${"w".repeat(1020)}${String(i).padStart(3, "0")}`);
    const diff = file(["@@ -1,3 +1,202 @@", ` ${"c".repeat(400)}`, ` ${"d".repeat(400)}`, ` ${"e".repeat(400)}`, ...wide]);
    const shown = brief([{ path: "app/pay.py", text: diff }], [ref(4, 202)]);
    expect(shown.text).toContain(wide.at(-1));
    expect(shown.text).not.toContain("e".repeat(400));
    expect(shown.diffFiles.has("app/pay.py")).toBe(true);
  });

  it("8. redacts a secret on a context row", () => {
    const diff = file(["@@ -1,3 +1,3 @@", ` token = "${SECRET}"`, "-old", "+new", " after"]);
    const shown = brief([{ path: "app/pay.py", text: diff }], [ref(2)], { secrets: [SECRET] });
    expect(block(shown.text)).toContain(" token = ");
    expect(shown.text).not.toContain(SECRET);
  });
});

describe("context rows in a patch read in bounds", () => {
  // 653 added rows of 100 bytes fill the first 64 KB page of the hunk, so the
  // three context rows above the second edit end that page and the edit starts the next.
  const filler = Array.from({ length: 653 }, (_, i) => `+${"f".repeat(94)}${String(i).padStart(4, "0")}`);
  const rows = ["@@ -1,7 +1,661 @@", ...filler, ` ${"a".repeat(98)}`, ` ${"b".repeat(98)}`, ` ${"c".repeat(98)}`, "-old", "+new", " after_one", " after_two", "+other_edit", " tail"];
  const expected = ["@@ -1,6 +654,6 @@", ` ${"a".repeat(98)}`, ` ${"b".repeat(98)}`, ` ${"c".repeat(98)}`, "-old", "+new", " after_one", " after_two"].join("\n");
  const target = ref(657, 657, { old: [4, 4] });

  it("5a. shows context across a page edge of an on-disk patch, without another edit's added line", () => {
    const path = join(tempDir("oq-staged-context-"), "pay.patch");
    writeFileSync(path, file(rows));
    expect(block(brief([{ path: "app/pay.py", file: path }], [target]).text)).toBe(expected);
  });

  it("5b. shows context in a patch over 400 KB held in memory", () => {
    // A first hunk of 450 KB makes the patch one the cache reads in bounds.
    const big = ["@@ -1000,0 +2000,4500 @@", ...Array.from({ length: 4500 }, (_, i) => `+${"g".repeat(94)}${String(i).padStart(4, "0")}`)];
    const text = `${[...HEAD, ...rows, ...big].join("\n")}\n`;
    expect(Buffer.byteLength(text)).toBeGreaterThan(400 * 1024);
    expect(block(brief([{ path: "app/pay.py", text }], [target]).text)).toBe(expected);
  });

  it("5c. keeps the short context rows when a context row beyond them is too long to read", () => {
    const path = join(tempDir("oq-staged-context-"), "long.patch");
    writeFileSync(path, file(["@@ -1,5 +1,5 @@", " short_far", ` ${"m".repeat(500 * 1024)}`, " short_near", "-old", "+new", " after"]));
    expect(block(brief([{ path: "app/pay.py", file: path }], [ref(4, 4, { old: [4, 4] })]).text)).toBe("@@ -3,3 +3,3 @@\n short_near\n-old\n+new\n after");
  });

  it("6b. keeps the cutter's rows of an on-disk patch free of context", () => {
    const path = join(tempDir("oq-staged-context-"), "rows.patch");
    writeFileSync(path, file(rows));
    const change = makeChange({ diffs: [{ path: "app/pay.py", file: path }] });
    expect(hunkRows(change, target)).toEqual([...HEAD, "@@ -4,1 +657,1 @@", "-old", "+new"]);
  });

  it("7b. reads again without context when the context overflows the cache's budget", () => {
    // The edit's own rows fit 400 KB; with the three context rows they do not.
    const edit = Array.from({ length: 401 }, (_, i) => `+${"q".repeat(1015)}${String(i).padStart(4, "0")}`);
    const path = join(tempDir("oq-staged-context-"), "budget.patch");
    writeFileSync(path, file(["@@ -1,3 +1,404 @@", ` ${"c".repeat(399)}`, ` ${"d".repeat(399)}`, ` ${"e".repeat(399)}`, ...edit]));
    const change = makeChange({ diffs: [{ path: "app/pay.py", file: path }] });
    const read = stagedDiffCache(change).file("app/pay.py", ref(4, 404), 3);
    expect(read.overflow).toBe(false);
    expect(read.diff.hunks.flatMap((h) => h.rows).some((r) => r.text.startsWith(" "))).toBe(false);
  });
});
