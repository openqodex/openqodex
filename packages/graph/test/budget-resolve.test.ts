// A build whose time budget runs out while it reads files, on a large
// repository's first review: the callers of the changed code must still
// reach the reviewer.
//
// Ways it could fail, written before the code:
//  1. Reading the files uses the whole budget, so resolution starts with
//     no time left and binds no call: every caller list is empty, though
//     the changed file and its caller were both read.
//  2. Resolution is given time past the budget with no bound, so a
//     review waits on the graph far past the budget it was promised.
//  3. The graph is cut short but does not say so: no reason names the
//     files left unread.
import { afterAll, describe, expect, it } from "vitest";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact } from "../src/index.js";
import { commitAll, makeRepo, writeFiles } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// Many ordinary files that together outlast the budget: each takes tens of
// milliseconds to parse on a laptop and holds no call and no definition.
const filler = (i: number) => `export default [\n${Array.from({ length: 1500 }, (_, j) => `  { a: [${i}, ${j}, 3], b: "x" },\n`).join("")}];\n`;
const FILLERS = 120;
const BUDGET_MS = 2000;

describe("a build cut short while it reads files", () => {
  it("still binds the calls of the files it read, within its budget (1, 2, 3)", async () => {
    const files: Record<string, string> = {
      "src/lib.ts": "export function save(rows: number[]) {\n  return rows.length;\n}\n",
      "src/use.ts": 'import { save } from "./lib";\n\nexport function run() {\n  return save([1]);\n}\n',
    };
    // Named after src/use.ts, so git lists them after it.
    for (let i = 0; i < FILLERS; i++) files[`src/z${String(i).padStart(3, "0")}.ts`] = filler(i);
    const root = makeRepo(files);
    commitAll(root);
    writeFiles(root, { "src/lib.ts": "export function save(rows: number[]) {\n  return rows.length + 1;\n}\n" });
    const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });

    const graph = await buildGraph({ repoRoot: root, store: null, budgetMs: BUDGET_MS, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });

    // The case this test is about: the budget left files unread, and the graph says so (3).
    expect(graph.status.status).toBe("partial");
    expect(graph.status.notRead.some((n) => n.reason === "budget")).toBe(true);
    expect(graph.status.reasons.some((r) => /budget ran out with [\d,]+ files? not read/.test(r))).toBe(true);
    // The caller in a file that was read is found (1).
    const impact = detectImpact(graph, change);
    const sites = impact.callers.flatMap((p) => p.edges.flatMap((e) => e.sites.map((s) => `${s.file}:${s.line}`)));
    expect(sites).toContain("src/use.ts:4");
    // The bound holds: the build ends near its budget, not long past it (2).
    expect(graph.status.durationMs).toBeLessThan(BUDGET_MS + 1000);
  }, 60_000);
});
