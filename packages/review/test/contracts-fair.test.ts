// Which callers of a changed declaration the callers block shows when more
// exist than fit, on real snapshot folders.
//
// Ways it could fail, written before the code:
//  1. Callers are taken in file name order, so test files that sort first
//     fill the per-declaration cap and a production caller is never shown.
//  2. A caller in a file the change also touched is cut while callers in
//     untouched files that sort first are kept.
//  3. The block fills its byte budget declaration by declaration, so the
//     first declaration with many long callers uses all of it and a later
//     changed declaration gets no caller, or no place at all.
//  4. The fair share pushes the block past its byte budget.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import type { Change } from "@openqodex/core";
import { makeChange } from "../../core/src/test-fixtures.js";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { CONTRACTS_BLOCK_BYTES, buildNeighbourhood, renderContractsBlock } from "../src/neighbourhood.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function snapshot(files: Record<string, string>): string {
  const dir = tempDir("oq-contracts-");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function change(dir: string, lines: Record<string, number[]>): Change {
  return makeChange({
    repoRoot: dir,
    files: Object.keys(lines).map((path) => ({ path, status: "modified", oldPath: null, binary: false })),
    changedPaths: Object.keys(lines),
    coverage: new Map(Object.entries(lines).map(([path, numbers]) => [path, makeLineSet(numbers)])),
    deletionPoints: new Map(),
    diffs: [],
    diff: "",
  });
}

// The `path:line` of each caller the block shows for `name`.
function shown(block: string, name: string): string[] {
  const at = block.indexOf(`### ${name},`);
  if (at < 0) return [];
  const next = block.indexOf("\n### ", at + 1);
  return [...block.slice(at, next < 0 ? undefined : next).matchAll(/^(?:caller|use) at (\S+):(\d+) /gm)].map((m) => `${m[1]}:${m[2]}`);
}

const calls = (name: string, n: number) => Array.from({ length: n }, (_, i) => `${name}(${i});`).join("\n") + "\n";

it("1. shows a production caller before test callers that sort first", () => {
  const dir = snapshot({
    "changed.ts": "export function reprice(amount: number) {\n  return amount;\n}\n",
    "a/tests/pricing.test.ts": calls("reprice", 12),
    "src/checkout.ts": "export const total = reprice(4);\n",
  });
  const block = renderContractsBlock(buildNeighbourhood({ snapshotDir: dir, change: change(dir, { "changed.ts": [1] }), impact: null, secrets: [] }), ["changed.ts"]);
  const callers = shown(block, "reprice");
  expect(callers[0]).toBe("src/checkout.ts:1");
  expect(callers.length).toBeGreaterThan(1);
});

it("2. shows a caller in a file the change touched before callers in untouched files that sort first", () => {
  const dir = snapshot({
    "changed.ts": "export function reprice(amount: number) {\n  return amount;\n}\n",
    "b/orders.ts": calls("reprice", 12),
    "z/cart.ts": "// cart\nexport const cart = reprice(2);\n",
  });
  const block = renderContractsBlock(buildNeighbourhood({ snapshotDir: dir, change: change(dir, { "changed.ts": [1], "z/cart.ts": [1] }), impact: null, secrets: [] }), ["changed.ts", "z/cart.ts"]);
  expect(shown(block, "reprice")[0]).toBe("z/cart.ts:2");
});

it("3, 4. gives every changed declaration a caller before any gets a second, within the budget", () => {
  // Each line about 300 bytes, so eight callers of alpha alone pass 12 KB.
  const long = (name: string, i: number) => `${name}(${i}); // ${"x".repeat(290)}`;
  const alphaUse = Array.from({ length: 12 }, (_, i) => long("alpha", i)).join("\n") + "\n";
  const dir = snapshot({
    "changed.ts": "export function alpha(n: number) {\n  return n;\n}\nexport function bravo(n: number) {\n  return n;\n}\nexport function charlie(n: number) {\n  return n;\n}\n",
    "a1.ts": alphaUse,
    "a2.ts": alphaUse,
    "b.ts": `${long("bravo", 1)}\n`,
    "c.ts": `${long("charlie", 1)}\n${long("charlie", 2)}\n`,
  });
  const packet = buildNeighbourhood({ snapshotDir: dir, change: change(dir, { "changed.ts": [1, 4, 7] }), impact: null, secrets: [] });
  const block = renderContractsBlock(packet, ["changed.ts"]);
  expect(Buffer.byteLength(block)).toBeLessThanOrEqual(CONTRACTS_BLOCK_BYTES);
  const counts = ["alpha", "bravo", "charlie"].map((name) => shown(block, name).length);
  // Every declaration has at least one caller shown.
  for (const n of counts) expect(n).toBeGreaterThanOrEqual(1);
  // Charlie got its second caller: alpha did not take the budget first.
  expect(counts[2]).toBe(2);
  // Smaller budgets still hold, and never show a second caller before every declaration has one.
  for (let max = 1500; max <= CONTRACTS_BLOCK_BYTES; max += 97) {
    const b = renderContractsBlock(packet, ["changed.ts"], max);
    expect(Buffer.byteLength(b), String(max)).toBeLessThanOrEqual(max);
    const n = ["alpha", "bravo", "charlie"].filter((name) => b.includes(`### ${name},`)).map((name) => shown(b, name).length);
    if (Math.max(...n) > 1) expect(Math.min(...n), String(max)).toBeGreaterThanOrEqual(1);
  }
});
