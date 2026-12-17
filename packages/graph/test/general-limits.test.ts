import { afterAll, describe, expect, it } from "vitest";
import { LineSet } from "@openqodex/core";
import type { ImpactSummary } from "@openqodex/core";
import { buildGraph, detectImpact, floorOf, renderImpactBlock } from "../src/index.js";
import type { Graph } from "../src/index.js";
import { query } from "../src/query/engine.js";
import type { Answer, Request, Session } from "../src/query/engine.js";
import { commitAll, makeRepo } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const session = (graph: Graph): Session => ({ graph, generation: "g1", treeSha: null, builtAt: null, laterEditsKnown: false });

const changeFor = (entries: [string, number[]][]) => ({
  files: entries.map(([path]) => ({ path, status: "modified" as const, oldPath: null, binary: false })),
  coverage: new Map(
    entries.map(([path, lines]) => {
      const set = new LineSet();
      for (const l of lines) set.add(l);
      return [path, set];
    }),
  ),
});

describe("general limits said once", () => {
  it("prints a repo-wide Python value-call limit once for ten touched functions (1)", async () => {
    const fns = Array.from({ length: 10 }, (_, i) => `def fn_${i}(x):\n    return x + ${i}\n`).join("\n");
    const root = makeRepo({
      "pkg/mods.py": fns,
      "pkg/run.py": "def invoke(cb, x):\n    return cb(x)\n",
    });
    commitAll(root);
    const graph = await buildGraph({ repoRoot: root, store: null });
    const lines = Array.from({ length: 10 }, (_, i) => i * 3 + 2);
    const impact = detectImpact(graph, changeFor([["pkg/mods.py", lines]]));
    expect(impact.touched).toHaveLength(10);
    expect(impact.unknown.floor).toBe(true);
    expect(impact.unknown.general?.length).toBe(1);
    for (const s of impact.unknown.seeds) {
      expect(s.floor).toBe(true);
      expect(s.reasons).toEqual([]);
      expect(s.general).toEqual([0]);
    }
    const md = renderImpactBlock(impact);
    expect(md).toContain("- For the 10 symbols the graph found no place to check beyond the general limits below.");
    expect(md).toContain("- General limits, each said once for every symbol it holds for:");
    expect(md).toContain("  - 10 of 10 symbols: 1 call goes through a value \\(a callback or a computed member\\)");
    expect(md).not.toContain("- The callers of `fn_");
    expect(md.split("What the graph could not see:").length - 1).toBe(1);
  });

  it("keeps a symbol-specific floor line when a symbol also has an unbound call of its name (2)", async () => {
    const fns = Array.from({ length: 5 }, (_, i) => `def fn_${i}(x):\n    return x + ${i}\n`).join("\n");
    const root = makeRepo({
      "pkg/mods.py": fns,
      "pkg/run.py": "def invoke(cb, x):\n    return cb(x)\n\ndef call_unknown(obj):\n    return obj.fn_0(1)\n",
    });
    commitAll(root);
    const graph = await buildGraph({ repoRoot: root, store: null });
    const lines = Array.from({ length: 5 }, (_, i) => i * 3 + 2);
    const impact = detectImpact(graph, changeFor([["pkg/mods.py", lines]]));
    const fn0 = impact.unknown.seeds.find((s) => s.seed.includes("#fn_0@"));
    expect(fn0?.reasons.some((r) => r.includes("calls named `fn_0`") || r.includes("call named `fn_0`"))).toBe(true);
    const md = renderImpactBlock(impact);
    expect(md).toContain("- The callers of `fn_0` are a floor:");
    expect(md).toContain("- For the other 4 symbols the graph found no place to check beyond the general limits below.");
    expect(md).toContain("  - 5 of 5 symbols: 1 call goes through a value");
  });

  it("never repeats general limits through walked-through callers while keeping the seed on a floor (3)", async () => {
    const callers = Array.from({ length: 30 }, (_, i) => `def caller_${i}():\n    return target()\n`).join("\n");
    const root = makeRepo({
      "pkg/a.py": "def target():\n    return 1\n",
      "pkg/b.py": `from pkg.a import target\n\n${callers}\n`,
      "pkg/c.py": "def invoke(cb):\n    return cb()\n",
    });
    commitAll(root);
    const graph = await buildGraph({ repoRoot: root, store: null });
    const impact = detectImpact(graph, changeFor([["pkg/a.py", [2]]]));
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#target@"));
    expect(seed?.floor).toBe(true);
    expect(seed?.reasons).toEqual([]);
    expect((seed?.general ?? []).length).toBeGreaterThan(0);
    const md = renderImpactBlock(impact);
    expect(md).not.toContain("which this answer walks through");
  });

  it("scopes general limit counts to the rendered files and drops other projects' limits (4)", async () => {
    const root = makeRepo({
      "package.json": '{"name":"root","private":true}\n',
      "a/package.json": '{"name":"a"}\n',
      "a/mod.py": "def alpha(x):\n    return x\n\ndef run_a(cb):\n    return cb()\n",
      "b/package.json": '{"name":"b"}\n',
      "b/mod.py": "def beta(x):\n    return x\n\ndef run_b(cb1, cb2):\n    cb1()\n    return cb2()\n",
    });
    commitAll(root);
    const graph = await buildGraph({ repoRoot: root, store: null });
    const impact = detectImpact(graph, changeFor([["a/mod.py", [2]], ["b/mod.py", [2]]]));
    expect(impact.unknown.general?.length).toBe(2);
    const scopedA = renderImpactBlock(impact, { files: ["a/mod.py"] });
    expect(scopedA).toContain("1 of 1 symbol:");
    expect(scopedA).toContain("in a, and could reach it");
    expect(scopedA).not.toContain("in b, and could reach it");
  });

  it("preserves general limits in graph impact and depth-2 graph callers answers (5)", async () => {
    const root = makeRepo({
      "pkg/a.py": "def leaf():\n    return 1\n",
      "pkg/b.py": "from pkg.a import leaf\n\ndef mid():\n    return leaf()\n",
      "pkg/c.py": "def invoke(cb):\n    return cb()\n",
    });
    commitAll(root);
    const graph = await buildGraph({ repoRoot: root, store: null });
    const s = session(graph);
    const imp = query(s, { apiVersion: 1, kind: "impact", limit: 500 } as Request, { change: changeFor([["pkg/a.py", [2]]]) }) as Answer;
    expect(imp.unknown.floor).toBe(true);
    expect(imp.unknown.reasons.some((r) => r.includes("calls go through a value") || r.includes("call goes through a value"))).toBe(true);

    const callers = query(s, { apiVersion: 1, kind: "callers", target: { file: "pkg/a.py", name: "leaf" }, depth: 2, limit: 500 } as Request) as Answer;
    expect(callers.unknown.floor).toBe(true);
    expect(callers.unknown.reasons.some((r) => r.includes("call goes through a value"))).toBe(true);
    expect(callers.unknown.reasons.some((r) => r.includes("this answer walks through"))).toBe(false);
  });

  it("renders a saved summary without unknown.general exactly as before (6)", () => {
    const legacy: ImpactSummary = {
      version: 2,
      status: "complete",
      reasons: [],
      risk: "low",
      build: { durationMs: 100, cacheHits: 0, parses: 2, eligibleFiles: 2, parsedFiles: 2, omittedFiles: 0, unresolvedSites: 1, externalSites: 0, mode: "fresh", generation: "g1" },
      symbols: [{ id: "src/a.ts#foo@1:1", file: "src/a.ts", name: "foo", kind: "function", startLine: 1, endLine: 3, snapshot: "current" }],
      touched: ["src/a.ts#foo@1:1"],
      removed: [],
      callers: [],
      possible: [],
      references: [],
      callees: [],
      importers: [],
      hubs: [],
      exports: [],
      unknown: {
        floor: true,
        seeds: [{ seed: "src/a.ts#foo@1:1", floor: true, reasons: ["1 call named `foo` could not be bound"] }],
        causes: {},
        near: [],
        nearTotal: 0,
        notRead: [],
        notReadTotal: 0,
      },
      cuts: [],
      truncated: { walk: false, inline: false, omittedSites: null },
      packet: null,
    };
    const md = renderImpactBlock(legacy);
    expect(md).toContain("- The callers of `foo` are a floor: 1 call named \\`foo\\` could not be bound.");
    expect(md).not.toContain("General limits");
    expect(md).not.toContain("beyond the general limits");
  });

  it("classifies general vs symbol reasons consistently for two sibling symbols (7)", async () => {
    const root = makeRepo({
      "package.json": '{"name":"app","type":"module"}\n',
      "src/a.ts": [
        "export function alpha(x: number) { return x + 1; }",
        "export function beta(x: number) { return x + 2; }",
        "export function loader(p: string) { return import(p); }",
        "export const ref = alpha;",
      ].join("\n") + "\n",
      "src/use.ts": "export function dyn(obj: Record<string, unknown>, k: string) { return (obj as any)[k]; }\n",
    });
    commitAll(root);
    const graph = await buildGraph({ repoRoot: root, store: null });
    const aNode = graph.defsByFile.get("src/a.ts")?.find((d) => d.name === "alpha");
    const bNode = graph.defsByFile.get("src/a.ts")?.find((d) => d.name === "beta");
    expect(aNode && bNode).toBeTruthy();
    const fa = floorOf(graph, { id: aNode!.id, name: aNode!.name, file: aNode!.file, kind: aNode!.kind }, new Set());
    const fb = floorOf(graph, { id: bNode!.id, name: bNode!.name, file: bNode!.file, kind: bNode!.kind }, new Set());
    // loadAny is general and identical across both exported functions
    const loadA = fa.reasons.find((r) => r.includes("module loaded by a computed path"));
    const loadB = fb.reasons.find((r) => r.includes("module loaded by a computed path"));
    expect(loadA).toBeTruthy();
    expect(loadA).toBe(loadB);
    expect(fa.general.has(loadA!)).toBe(true);
    expect(fb.general.has(loadB!)).toBe(true);
    // value use of alpha is symbol-specific
    const useA = fa.reasons.find((r) => r.includes("used as a value"));
    expect(useA).toBeTruthy();
    expect(fa.general.has(useA!)).toBe(false);
    expect(fb.reasons.some((r) => r.includes("used as a value"))).toBe(false);
  });

  it("prefixes a caller's general limit on a seed instead of contradicting the seed's own unread hits (8)", async () => {
    const root = makeRepo({
      "package.json": '{"name":"app","type":"module"}\n',
      "src/a.ts": "export function saveRecord(x: number) { return x + 1; }\n",
      "src/mid.ts": 'import { saveRecord } from "./a";\nexport function runMid(x: number) { return saveRecord(x); }\n',
      "src/z_unread.ts": "export function other() { return saveRecord(99); }\n",
    });
    commitAll(root);
    const graph = await buildGraph({ repoRoot: root, store: null, files: ["src/a.ts"], maxFiles: 2, maxOrderMs: 0 });
    const imp = detectImpact(graph, changeFor([["src/a.ts", [1]]]));
    const seed = imp.unknown.seeds.find((s) => s.seed.includes("#saveRecord@"))!;
    expect(seed.unread?.files).toContain("src/z_unread.ts");
    const seedGen = (seed.general ?? []).map((i) => imp.unknown.general?.[i] ?? "");
    // Must not claim saveRecord itself is absent from unread files
    expect(seedGen.some((g) => g.startsWith("the 1 unread file searched does not contain") || g.startsWith("none of the"))).toBe(false);
    // Caller runMid's absent-from-unread limit must carry the caller-through prefix
    expect(seedGen.some((g) => g.startsWith("callers of a caller this answer walks through may be missing:") && g.includes("does not contain"))).toBe(true);
  });
});
