// Regression tests for Bundle 4 graph fixes:
// - #376: package-typed TS receiver calls (annotations, fields, results, chains)
// - #261: local JS/TS classes, interfaces, type aliases and enums scoped by position
// - #360: computed-name class methods keep `this` and static/instance distinction
// - #406: Go type assertion receivers and local value assignments
// - #375: retained builds never cache an index when a file changed mid-build, and recompute digest
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph, openStore } from "../src/index.js";
import { workTreeDigest } from "../src/build.js";
import { query } from "../src/query/engine.js";
import type { Request } from "../src/query/engine.js";
import type { Graph } from "../src/types.js";

const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "oq-b4-"));
  dirs.push(root);
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), content);
  }
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "test");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

const ask = (graph: Graph, req: Omit<Request, "apiVersion">) =>
  query({ graph, generation: "g", treeSha: null, builtAt: null, laterEditsKnown: false }, { apiVersion: 1, ...req } as Request);

const callerLines = (graph: Graph, symbolId: string): number[] => {
  const res = ask(graph, { kind: "callers", target: { id: symbolId }, limit: 100 });
  return ((res.items ?? []) as { site: { line: number } }[]).map((x) => x.site.line).sort((a, b) => a - b);
};

describe("package-typed TS receivers (issue 376)", () => {
  it("reports unknowns for package-typed params, fields, results and chains when a repo subclass adds the method, keeping new and promises external", async () => {
    const root = makeRepo({
      "package.json": JSON.stringify({ name: "app", private: true, dependencies: { pino: "^9.0.0" } }),
      "src/logger.ts": [
        'import { Logger } from "pino";',
        "export class Row { save() {} }",
        "export class FileLogger extends Logger {",
        "  flush() {}",
        "  child(): Row { return new Row(); }",
        "}",
        "declare function mk(): Logger;",
        "export class Runner {",
        "  constructor(private log: Logger) {}",
        "  run(x: Logger, p: Promise<Logger>) {",
        "    x.flush();",
        "    this.log.flush();",
        "    mk().flush();",
        "    x.child().save();",
        "    new Logger().flush();",
        "    x.level();",
        "    p.then(() => {});",
        "  }",
        "}",
      ].join("\n"),
    });
    const g = await buildGraph({ repoRoot: root, store: null });
    const unk = (line: number, name: string) =>
      g.unknowns.filter((u) => u.file === "src/logger.ts" && u.line === line && u.cause === "no-receiver-type" && u.name === name);

    // Line 11: x.flush(), Line 12: this.log.flush(), Line 13: mk().flush()
    expect(unk(11, "flush").length).toBe(1);
    expect(unk(12, "flush").length).toBe(1);
    expect(unk(13, "flush").length).toBe(1);
    // Line 14: x.child().save() -> both child and save are unknown
    expect(unk(14, "child").length).toBe(1);
    expect(unk(14, "save").length).toBe(1);
    // Controls: new Logger().flush() (15), x.level() (16), p.then(...) (17) stay external
    expect(unk(15, "flush")).toEqual([]);
    expect(unk(16, "level")).toEqual([]);
    expect(unk(17, "then")).toEqual([]);

    // FileLogger.flush caller list carries a floor reason.
    const flushNode = [...g.nodes.values()].find((n) => n.name === "flush" && n.startLine === 4)!;
    const flushCallers = ask(g, { kind: "callers", target: { id: flushNode.id }, limit: 50 });
    expect(flushCallers.unknown.reasons.length).toBeGreaterThan(0);
  });
});

describe("local JS/TS classes and types (issue 261)", () => {
  it("keeps local classes and local interfaces apart from file-scope definitions of the same name", async () => {
    const root = makeRepo({
      "package.json": JSON.stringify({ name: "app", private: true }),
      "src/service.ts": [
        "export class Other { find() { return 1; } }",
        "export class Service { find() { return 2; } }",
        "export interface Port { ping(): void; }",
        "export function useTop(s: Service) { return s.find(); }",
        "function suiteA() {",
        "  class Service extends Other {",
        "    run() { return this.find(); }",
        "  }",
        "  new Service().run();",
        "}",
        "function suiteB() {",
        "  class Service {",
        "    find() { return 3; }",
        "    run() { return this.find(); }",
        "  }",
        "  new Service().run();",
        "  interface Port { pong(): void; }",
        "  class Impl implements Port { pong() {} }",
        "  const p: Port = new Impl();",
        "  p.pong();",
        "}",
      ].join("\n"),
    });
    const g = await buildGraph({ repoRoot: root, store: null });
    const topFind = [...g.nodes.values()].find((n) => n.name === "find" && n.startLine === 2)!;
    expect(topFind).toBeDefined();
    // Only line 4 (useTop) calls file-scope Service.find; neither suiteA nor suiteB reaches it.
    expect(callerLines(g, topFind.id)).toEqual([4]);
    // File-scope Service.find has no override edge to Other.find.
    const overrides = g.edges.filter((e) => e.kind === "overrides" && e.from === topFind.id);
    expect(overrides).toEqual([]);
    // File-scope Port has no implementer from suiteB's Impl.
    const topPort = [...g.nodes.values()].find((n) => n.name === "Port" && n.startLine === 3)!;
    const impls = g.edges.filter((e) => e.kind === "implements" && e.to === topPort.id);
    expect(impls).toEqual([]);
  });
});

describe("computed-name class methods (issue 360)", () => {
  it("binds this inside instance and static computed methods, leaving object literals and class expressions alone", async () => {
    const root = makeRepo({
      "package.json": JSON.stringify({ name: "app", private: true }),
      "src/iter.ts": [
        "const k = 'iter';",
        "export class A {",
        "  x() { return 1; }",
        "  static x() { return 2; }",
        "  [k]() {",
        "    this.x();",
        "    [1].map(() => this.x());",
        "  }",
        "  static [Symbol.iterator]() {",
        "    this.x();",
        "  }",
        "  obj() {",
        "    return { [k]() { this.x(); } };",
        "  }",
        "  innerExpr() {",
        "    return class { [k]() { this.x(); } };",
        "  }",
        "}",
      ].join("\n"),
    });
    const g = await buildGraph({ repoRoot: root, store: null });
    const instX = [...g.nodes.values()].find((n) => n.name === "x" && n.startLine === 3)!;
    const statX = [...g.nodes.values()].find((n) => n.name === "x" && n.startLine === 4)!;
    // Instance x called on lines 6 and 7 (never from obj line 13 or innerExpr line 16).
    expect(callerLines(g, instX.id)).toEqual([6, 7]);
    // Static x called on line 10.
    expect(callerLines(g, statX.id)).toEqual([10]);
    // Object literal method on line 13 stays no-receiver-type.
    expect(g.unknowns.some((u) => u.line === 13 && u.cause === "no-receiver-type")).toBe(true);
  });

  it("reads no instance field through this in a static computed method", async () => {
    const root = makeRepo({
      "package.json": JSON.stringify({ name: "app", private: true }),
      "src/iter.ts": [
        "class Row { run() { return 1; } }",
        "export class A {",
        "  rows: Row[] = [];",
        "  first: Row = new Row();",
        "  [Symbol.iterator]() {",
        "    for (const r of this.rows) r.run();",
        "    const { first } = this; const f = this.first; f.run();",
        "  }",
        "  static [Symbol.asyncIterator]() {",
        "    for (const r of this.rows) r.run();",
        "    const f = this.first; f.run();",
        "  }",
        "}",
      ].join("\n"),
    });
    const g = await buildGraph({ repoRoot: root, store: null });
    const run = [...g.nodes.values()].find((n) => n.name === "run")!;
    expect(callerLines(g, run.id)).toEqual([6, 7]);
  });
});

describe("Go type assertions (issue 406)", () => {
  it("resolves direct, parenthesized, local, comma-ok, cross-package, field-chain and interface type assertions", async () => {
    const root = makeRepo({
      "go.mod": "module example.com/app\n\ngo 1.22\n",
      "store/bar.go": [
        "package store",
        "type Bar struct{}",
        "func (*Bar) Run() {}",
      ].join("\n"),
      "main.go": [
        'package main',
        'import "example.com/app/store"',
        "type Inner struct{}",
        "func (Inner) Run() {}",
        "type Bar struct { In Inner }",
        "func (Bar) Run() {}",
        "type Runner interface { Run() }",
        "func use(v any) {",
        "  v.(Bar).Run()",
        "  (v.(Bar)).Run()",
        "  x := v.(Bar)",
        "  x.Run()",
        "  if y, ok := v.(*Bar); ok {",
        "    y.Run()",
        "  }",
        "  v.(*store.Bar).Run()",
        "  v.(Bar).In.Run()",
        "  v.(Runner).Run()",
        "  v.(interface{ Run() }).Run()",
        "  v.([]Bar)[0].Run()",
        "}",
      ].join("\n"),
    });
    const g = await buildGraph({ repoRoot: root, store: null });
    const barRun = [...g.nodes.values()].find((n) => n.file === "main.go" && n.name === "Run" && n.startLine === 6)!;
    const innerRun = [...g.nodes.values()].find((n) => n.file === "main.go" && n.name === "Run" && n.startLine === 4)!;
    const storeRun = [...g.nodes.values()].find((n) => n.file === "store/bar.go" && n.name === "Run")!;
    const ifaceRun = [...g.nodes.values()].find((n) => n.file === "main.go" && n.name === "Run" && n.startLine === 7)!;

    expect(callerLines(g, barRun.id)).toEqual([9, 10, 12, 14, 18]);
    // Line 18 (v.(Runner).Run()) also dispatches to store.Bar and Inner by Go method-set satisfaction.
    expect(callerLines(g, storeRun.id)).toEqual([16, 18]);
    expect(callerLines(g, innerRun.id)).toEqual([17, 18]);
    expect(callerLines(g, ifaceRun.id)).toEqual([18]);
    // Anonymous interface and slice element assertions stay no-receiver-type.
    expect(g.unknowns.some((u) => u.line === 19 && u.cause === "no-receiver-type")).toBe(true);
    expect(g.unknowns.some((u) => u.line === 20 && u.cause === "no-receiver-type")).toBe(true);
  });
});

describe("mid-build file change digest and retained index safety (issue 375)", () => {
  it("never caches a retained index when a file changes mid-build, and recomputes the graph digest", async () => {
    const fSrc = "export function f() { return 1; }\nexport function g() { return 2; }\n";
    const useF = 'import { f } from "./lib.js";\nexport function use() { return f(); }\n';
    const useG = 'import { g } from "./lib.js";\nexport function use() { return g(); }\n';
    const root = makeRepo({
      "package.json": JSON.stringify({ name: "app", private: true }),
      "src/lib.ts": fSrc,
      "src/use.ts": useF,
    });
    const home = mkdtempSync(join(tmpdir(), "oq-b4-home-"));
    dirs.push(home);
    const opened = await openStore(root, { home });
    if (!opened.ok) throw new Error(opened.reason);

    // Mutate src/use.ts during the file-read phase via heapUsed hook.
    let mutated = false;
    const g1 = await buildGraph({
      repoRoot: root,
      store: opened.store,
      mode: "retained",
      heapUsed: () => {
        if (!mutated) {
          mutated = true;
          writeFileSync(join(root, "src/use.ts"), useG);
        }
        return 1024 * 1024;
      },
    });
    expect(g1.status.reasons.some((r) => r.includes("changed while the graph was built"))).toBe(true);
    // Retained build must NOT be marked complete or keep an index under the stale digest.
    expect(opened.store.list().every((m) => !m.complete && !m.hasIndex)).toBe(true);
    // Recomputed digest matches current work tree (useG), NOT reverted work tree (useF).
    expect(g1.digest).toBe(await workTreeDigest(root, 512 * 1024));

    // Revert src/use.ts back to calling f(); next build must NOT load a stale index and must see f().
    writeFileSync(join(root, "src/use.ts"), useF);
    expect(g1.digest).not.toBe(await workTreeDigest(root, 512 * 1024));

    const g2 = await buildGraph({ repoRoot: root, store: opened.store, mode: "retained" });
    expect(g2.status.stages["load-index"]).toBeUndefined();
    const fNode = [...g2.nodes.values()].find((n) => n.name === "f")!;
    expect(callerLines(g2, fNode.id)).toEqual([2]);
  });
});
