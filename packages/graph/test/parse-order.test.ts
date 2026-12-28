// The order a capped build parses files in. On a large repository the
// parse cap leaves files out, and the callers of the changed code must not
// be among them.
//
// Ways it could fail, written before the code:
//  1. Past the changed files the build parses in git's order, so the only
//     caller of a changed function, last in that order, is left out by the
//     cap and the brief says the function has no caller.
//  2. The base versions of the changed files are parsed after every other
//     file, so on a capped build none is parsed: a removed function is not
//     known, and its surviving caller is not found.
//  3. A common name declared in the changed file (`get`) matches most
//     files, and those files take the room the caller of the changed
//     function needed.
//  4. A build from an inventory (a folder with no .git) fails or loses the
//     changed files when the cap is reached, because the new order asks git.
//  5. The cap is no longer reported once the order changes.
//  6. The order changes only when the parse cap will cut, so a mid-size
//     repository under the cap, cut by the time budget, still reads in
//     git's order and leaves the caller unread.
//  7. A second review reads kept facts for every file, nothing is left to
//     parse, and the order never changes: the time kept to resolve stops
//     reading early, before the caller.
//  8. The search for the callers' files reads every text file (docs, data,
//     lockfiles) and has no time limit, so on a large repository it uses
//     the budget before a file is read.
//  9. When the search runs out of time the build fails, or reads in some
//     order without saying the search did not finish.
//
// The tests whose order is the point give the search a long limit, so a
// busy machine cannot end it early.
import { cpSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getChange, safeGitConfig } from "@openqodex/core";
import { buildGraph, detectImpact } from "../src/index.js";
import { blobId, takeInventory } from "../src/capture/inventory.js";
import { showBlob } from "../src/capture/git.js";
import { RepoReader } from "../src/safe-fs.js";
import { openStore } from "../src/store/store.js";
import { TextHits, spelling } from "../src/text-hits.js";
import type { Spelling } from "../src/text-hits.js";
import { callSites, commitAll, makeHome, makeRepo, symbol, writeFiles } from "./helpers.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// Files that come before `src/zz.ts` in git's order and name nothing of the change.
const filler = (n: number, body = (i: number) => `export function fill${i}(): number {\n  return ${i};\n}\n`) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/a${String(i).padStart(3, "0")}.ts`, body(i)]));

async function changed(before: Record<string, string>, after: Record<string, string>, maxFiles: number) {
  const root = makeRepo(before);
  commitAll(root);
  writeFiles(root, after);
  const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
  const graph = await buildGraph({ repoRoot: root, store: null, maxFiles, maxOrderMs: 60_000, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
  return { root, change, graph, impact: detectImpact(graph, change) };
}

const TARGET_BEFORE = "export function uniqueTarget(): number {\n  return 1;\n}\n";
const TARGET_AFTER = "export function uniqueTarget(): number {\n  return 2;\n}\n";
const CALLER = 'import { uniqueTarget } from "./target";\nexport function useIt(): number {\n  return uniqueTarget();\n}\n';

// A clock that moves one ms each time it is read: where the budget cuts
// depends on how often the build asks the time, not on the machine.
function stepClock(): () => number {
  let t = 0;
  return () => (t += 1);
}

describe("the read order of a build the time budget cuts", () => {
  it("reads the caller first on a repository under the parse cap (6)", async () => {
    const root = makeRepo({ ...filler(300), "src/target.ts": TARGET_BEFORE, "src/zz.ts": CALLER });
    commitAll(root);
    writeFiles(root, { "src/target.ts": TARGET_AFTER });
    const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    const graph = await buildGraph({ repoRoot: root, store: null, budgetMs: 1000, now: stepClock(), maxOrderMs: 60_000, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
    expect(graph.status.notRead.filter((f) => f.reason === "budget").length).toBeGreaterThan(50);
    expect(graph.status.notRead.some((f) => f.reason === "parse-cap")).toBe(false);
    expect(callSites(graph, symbol(graph, "src/target.ts", "uniqueTarget"))).toEqual(["src/zz.ts:3"]);
  }, 60_000);

  it("reads the caller first on a second review from kept facts (7)", async () => {
    const root = makeRepo({ ...filler(400), "src/target.ts": TARGET_BEFORE, "src/zz.ts": CALLER });
    commitAll(root);
    const home = makeHome();
    const open = async () => {
      const o = await openStore(root, { home });
      if (!o.ok) throw new Error(o.reason);
      return o.store;
    };
    // The first build reads and keeps every file.
    const first = await buildGraph({ repoRoot: root, store: await open() });
    expect(first.status.status).toBe("ok");
    writeFiles(root, { "src/target.ts": TARGET_AFTER });
    const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    const graph = await buildGraph({ repoRoot: root, store: await open(), budgetMs: 500, now: stepClock(), maxOrderMs: 60_000, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
    // Only the changed file was parsed; reading stopped early to keep time to resolve.
    expect(graph.status.parses).toBeLessThanOrEqual(2);
    expect(graph.status.notRead.filter((f) => f.reason === "budget").length).toBeGreaterThan(50);
    expect(callSites(graph, symbol(graph, "src/target.ts", "uniqueTarget"))).toEqual(["src/zz.ts:3"]);
  }, 60_000);

  // Enough files that git does most of the search.
  it("searches only the source files the graph reads (8)", async () => {
    const root = makeRepo({ ...filler(230), "src/a.ts": "export const a = uniqueTarget;\n", "app/b.py": "uniqueTarget()\n", "README.md": "Call uniqueTarget.\n", "data/names.json": '["uniqueTarget"]\n', "src/c.ts": "export const c = 1;\n" });
    commitAll(root);
    writeFiles(root, { "src/new.go": "package src\n\nvar X = uniqueTarget\n" });
    const opened: string[] = [];
    class Listed extends RepoReader {
      override readBytes(path: string, max: number): Buffer | null {
        opened.push(path);
        return super.readBytes(path, max);
      }
    }
    const { entries } = await takeInventory(root, new RepoReader(root), { maxFileBytes: 1 << 20 });
    const hits = new TextHits(new Listed(root), () => 0, { git: { root, config: await safeGitConfig(root) } });
    expect(hits.search(entries.map((e) => e.path), [spelling("uniqueTarget") as Spelling], 60_000)).toBe(true);
    expect([...hits.filesWith("uniqueTarget")].sort()).toEqual(["app/b.py", "src/a.ts", "src/new.go"]);
    // The others that hold the name, no source of the graph, were never opened.
    expect(opened.sort()).toEqual(["app/b.py", "src/a.ts", "src/new.go"]);
  }, 60_000);

  it("reads in git's order and says so when the search runs out of time (9)", async () => {
    const root = makeRepo({ ...filler(300), "src/target.ts": TARGET_BEFORE, "src/zz.ts": CALLER });
    commitAll(root);
    writeFiles(root, { "src/target.ts": TARGET_AFTER });
    const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    expect(new TextHits(new RepoReader(root), () => 0).search(["src/zz.ts"], [spelling("uniqueTarget") as Spelling], 0)).toBe(false);
    const graph = await buildGraph({ repoRoot: root, store: null, budgetMs: 1000, now: stepClock(), maxOrderMs: 0, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
    expect(graph.status.reasons).toContain("the search for files naming the changed code passed its 0 ms limit, so files were read in git's order");
    expect(graph.status.status).toBe("partial");
    // Git's order: the fillers before the caller, which the budget left unread.
    expect(graph.status.notRead.some((f) => f.file === "src/zz.ts" && f.reason === "budget")).toBe(true);
    expect(graph.status.notRead.some((f) => f.file === "src/a000.ts")).toBe(false);
  }, 60_000);
});

describe("the parse order of a capped build", () => {
  it("parses the caller of a changed function before the rest, and still reports the cap (1, 5)", async () => {
    const { graph } = await changed({ ...filler(30), "src/target.ts": TARGET_BEFORE, "src/zz.ts": CALLER }, { "src/target.ts": TARGET_AFTER }, 4);
    expect(graph.status.notRead.some((f) => f.file === "src/zz.ts")).toBe(false);
    expect(callSites(graph, symbol(graph, "src/target.ts", "uniqueTarget"))).toEqual(["src/zz.ts:3"]);
    expect(graph.status.notRead.filter((f) => f.reason === "parse-cap").length).toBeGreaterThan(20);
    expect(graph.status.cuts.find((c) => c.by === "parse-cap")).toBeDefined();
  }, 60_000);

  it("parses the base of a changed file on a capped build, so a removed function keeps its caller (2)", async () => {
    const before = {
      ...filler(30),
      "src/target.ts": TARGET_BEFORE + "export function goneTarget(): number {\n  return 3;\n}\n",
      "src/zz.ts": 'import { goneTarget } from "./target";\nexport function useGone(): number {\n  return goneTarget();\n}\n',
    };
    const { graph, impact } = await changed(before, { "src/target.ts": TARGET_BEFORE }, 4);
    expect(graph.status.reasons.some((r) => r.includes("removed symbols were not checked"))).toBe(false);
    expect([...(graph.removed.get("src/target.ts") ?? [])].map((n) => n.name)).toEqual(["goneTarget"]);
    const gone = impact.removed.find((id) => id.includes("#goneTarget@"));
    expect(gone).toBeDefined();
    expect(impact.callers.some((p) => p.seed === gone && p.edges[0]?.sites.some((s) => s.file === "src/zz.ts"))).toBe(true);
  }, 60_000);

  it("does not let a common name take the room of the caller (3)", async () => {
    const common = (i: number) => `export function fill${i}(m: Map<string, number>): number | undefined {\n  return m.get("k");\n}\n`;
    const target = (v: number) => `export function get(): number {\n  return ${v};\n}\nexport function uniqueTarget(): number {\n  return ${v};\n}\n`;
    const { graph } = await changed({ ...filler(30, common), "src/target.ts": target(1), "src/zz.ts": CALLER }, { "src/target.ts": target(2) }, 4);
    expect(graph.status.notRead.some((f) => f.file === "src/zz.ts")).toBe(false);
  }, 60_000);

  it("builds from an inventory with no .git when the cap is reached (4)", async () => {
    const repo = makeRepo({ ...filler(30), "src/target.ts": TARGET_BEFORE, "src/zz.ts": CALLER });
    const base = commitAll(repo);
    writeFiles(repo, { "src/target.ts": TARGET_AFTER });
    commitAll(repo);
    const change = await getChange({ repoRoot: repo, scope: { base }, exclude: [] });
    const copy = join(tempDir("oq-graph-order-"), "tree");
    cpSync(repo, copy, { recursive: true, filter: (src) => !src.split("/").includes(".git") });
    const paths = [...Object.keys(filler(30)), "src/target.ts", "src/zz.ts"];
    const inventory = paths.map((path) => ({ path, blob: blobId(readFileSync(join(copy, path))) }));
    const read = (path: string, maxBytes: number) => showBlob(repo, change.baseSha, path, maxBytes);
    const graph = await buildGraph({ repoRoot: copy, store: null, inventory, maxFiles: 4, files: change.changedPaths, base: { sha: change.baseSha, files: change.files, read } });
    expect(graph.status.notRead.some((f) => f.file === "src/target.ts")).toBe(false);
    expect(graph.status.cuts.find((c) => c.by === "parse-cap")).toBeDefined();
  }, 60_000);
});
