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
//     files left unread, and the callers are not marked a floor.
//  4. The time kept to resolve does not grow with the files read, so a
//     build that read many files has too little left to resolve them.
//  5. The test itself races real parsing against a wall clock, so it
//     passes or fails with the machine's speed.
//  6. Reading stops early to keep time to resolve, everything after it
//     finishes in time, and the reason still says the budget ran out.
//  7. The declaration files are read until the read deadline and the rest
//     dropped, while the build says it is whole.
//
// The build reads a clock the test gives it (5): each read moves it by a
// fixed step, so where reading stops depends only on how often the build
// asks the time, never on how fast this machine parses.
import { afterAll, describe, expect, it } from "vitest";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact } from "../src/index.js";
import type { Graph } from "../src/index.js";
import { RESOLVE_MS, RESOLVE_SHARE } from "../src/build.js";
import { MAX_SEARCH_MS, SEARCH_MS } from "../src/unread.js";
import { commitAll, makeRepo, writeFiles } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const BUDGET_MS = 1000;
// The stages that run before resolution: when they end, reading has stopped.
const READING = ["inventory", "projects", "predict", "facts", "base", "order"];

// A clock that moves `step` ms each time it is read.
function stepClock(step: number): () => number {
  let t = 0;
  return () => (t += step);
}

// `src/lib.ts` changes; `src/use.ts` calls it. The fillers come after both
// in git's order and hold one definition each.
async function cutBuild(fillers: number, step: number, extra: Record<string, string> = {}, filler = (i: number) => `export const v${i} = ${i};\n`, budget = BUDGET_MS) {
  const files: Record<string, string> = {
    ...extra,
    "src/lib.ts": "export function save(rows: number[]) {\n  return rows.length;\n}\n",
    "src/use.ts": 'import { save } from "./lib";\n\nexport function run() {\n  return save([1]);\n}\n',
  };
  for (let i = 0; i < fillers; i++) files[`src/z${String(i).padStart(3, "0")}.ts`] = filler(i);
  const root = makeRepo(files);
  commitAll(root);
  writeFiles(root, { "src/lib.ts": "export function save(rows: number[]) {\n  return rows.length + 1;\n}\n" });
  const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
  const graph = await buildGraph({ repoRoot: root, store: null, budgetMs: budget, now: stepClock(step), files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
  return { graph, impact: detectImpact(graph, change), step, budget };
}

// When reading stopped, in the build's own clock, from its start.
const readEnd = (graph: Graph) => READING.reduce((n, k) => n + (graph.status.stages?.[k] ?? 0), 0);
// The files whose reading the reserve counts: those read, and the changed file's base.
const counted = (graph: Graph) => graph.status.filesParsed + 1;

function expectCaughtAndSaid({ graph, impact, step, budget }: Awaited<ReturnType<typeof cutBuild>>) {
  // The case this test is about: the budget left files unread, and the graph says so (3).
  expect(graph.status.status).toBe("partial");
  expect(graph.status.notRead.some((n) => n.reason === "budget")).toBe(true);
  expect(graph.status.reasons.some((r) => /[\d,]+ files? not read/.test(r))).toBe(true);
  expect(impact.unknown.floor).toBe(true);
  // The caller in a file that was read is found (1).
  const sites = impact.callers.flatMap((p) => p.edges.flatMap((e) => e.sites.map((s) => `${s.file}:${s.line}`)));
  expect(sites).toContain("src/use.ts:4");
  // The bound holds: past its budget the build asks the time a few dozen
  // times more, to finish its stages, and does no more work (2).
  expect(graph.status.durationMs).toBeLessThan(budget + 50 * step);
}

describe("a build cut short while it reads files", () => {
  it("stops reading at the reserve's floor when few files were read, and still binds the calls read (1, 2, 3, 5)", async () => {
    const built = await cutBuild(300, 4);
    const { graph } = built;
    expectCaughtAndSaid(built);
    // Few files: the floor, a share of the budget, is the larger reserve.
    expect(counted(graph) * RESOLVE_MS).toBeLessThan(BUDGET_MS * RESOLVE_SHARE);
    const unreadReserve = Math.min(MAX_SEARCH_MS, BUDGET_MS * 0.1, SEARCH_MS * Math.max(0, graph.status.eligibleFiles - counted(graph)));
    const floorAt = BUDGET_MS * (1 - RESOLVE_SHARE) - unreadReserve;
    expect(readEnd(graph)).toBeGreaterThanOrEqual(floorAt);
    expect(readEnd(graph)).toBeLessThan(floorAt + 60);
  }, 60_000);

  it("keeps more time to resolve when more files were read (4, 5)", async () => {
    const built = await cutBuild(400, 1);
    const { graph } = built;
    expectCaughtAndSaid(built);
    // Many files: the time kept per file read is the larger reserve.
    const reserve = counted(graph) * RESOLVE_MS;
    const unreadReserve = Math.min(MAX_SEARCH_MS, BUDGET_MS * 0.1, SEARCH_MS * Math.max(0, graph.status.eligibleFiles - counted(graph)));
    expect(reserve).toBeGreaterThan(BUDGET_MS * RESOLVE_SHARE * 1.5);
    expect(readEnd(graph)).toBeGreaterThanOrEqual(BUDGET_MS - reserve - unreadReserve);
    expect(readEnd(graph)).toBeLessThan(BUDGET_MS - reserve - unreadReserve + 20);
  }, 60_000);

  it("says reading stopped early, not that the budget ran out, when the rest finished in time (6)", async () => {
    // Long to parse, quick to resolve: the floor of the reserve is enough to finish.
    const literal = (i: number) => `export default [\n${Array.from({ length: 400 }, (_, j) => `  { a: [${i}, ${j}, 3], b: "x" },\n`).join("")}];\n`;
    const built = await cutBuild(100, 1, {}, literal, 10_000);
    const { graph } = built;
    expectCaughtAndSaid(built);
    expect(graph.status.durationMs).toBeLessThanOrEqual(10_000);
    const said = graph.status.reasons.filter((r) => /not read/.test(r));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^reading stopped early to save budget for resolving, with [\d,]+ files not read$/);
    expect(said[0]?.split(" ").length).toBeLessThanOrEqual(20);
    expect(graph.status.reasons.some((r) => r.includes("budget ran out"))).toBe(false);
  }, 60_000);

  it("marks the build cut when the declaration files run past the read deadline (7)", async () => {
    // Plain declaration files, read after the source files and before resolution.
    const declarations = Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`types/d${String(i).padStart(3, "0")}.d.ts`, `declare const D${i}: string;\n`]));
    const { graph } = await cutBuild(0, 1, declarations);
    // Every source file was read: only the declaration files were cut.
    expect(graph.status.notRead).toEqual([]);
    expect(graph.status.status).toBe("partial");
    expect(graph.status.reasons.some((r) => /[\d,]+ declaration files not read/.test(r))).toBe(true);
    // Both kinds of file left unread fit one sentence of at most 20 words.
    for (const r of graph.status.reasons.filter((x) => x.includes("not read"))) expect(r.split(" ").length).toBeLessThanOrEqual(20);
  }, 60_000);
});
