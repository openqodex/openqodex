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
import { cpSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact } from "../src/index.js";
import { blobId } from "../src/capture/inventory.js";
import { showBlob } from "../src/capture/git.js";
import { callSites, commitAll, makeRepo, symbol, writeFiles } from "./helpers.js";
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
  const graph = await buildGraph({ repoRoot: root, store: null, maxFiles, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
  return { root, change, graph, impact: detectImpact(graph, change) };
}

const TARGET_BEFORE = "export function uniqueTarget(): number {\n  return 1;\n}\n";
const TARGET_AFTER = "export function uniqueTarget(): number {\n  return 2;\n}\n";
const CALLER = 'import { uniqueTarget } from "./target";\nexport function useIt(): number {\n  return uniqueTarget();\n}\n';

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
