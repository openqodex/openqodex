// Which files a build reads when it cannot read them all: the ones the
// change is about, the same ones on every run.
//
// Ways it could fail, written before the code:
//  1. The search for the files that name the change runs out of time and
//     throws away the files it had found, so the caller it found is read
//     after everything else, and the cap leaves it out. Or it keeps them and
//     says nothing of the callers it did not get to.
//  2. A changed name that half the repository uses fills the room, and the
//     only caller of another changed function is left out.
//  3. The test files that name a changed function are read before the
//     production file that calls it, and fill the room.
//  4. On a large repository a review reads whatever the time allows, so two
//     reviews of one commit read different files.
//  5. The files left out are not said, or counted wrong, or such a build is
//     kept as whole.
//  6. A caller that imports the changed function through two index files is
//     read, but the index files are not, so its call is not bound.
//  7. What the changed file imports is not read, or is read only up to an
//     index file that exports it under another name, so what it calls is not
//     known.
//  8. A changed function has a name most code uses (`create`, `save`), so no
//     file is looked for: its caller is left out, above all one that calls it
//     through an interface and names neither its class nor its module.
//  9. A repository of ordinary size, a build with no change to aim at, or a
//     build of a list of files the caller gave, loses files too.
// 10. After `openqodex graph build` kept every file, a review still reads
//     only a part, though nothing is left to parse.
// 11. A change to a manifest only has nothing to search for, so nothing but
//     the changed file is read.
// 12. A Go or a Java import names a package or a class and no file, and Ruby
//     loads a class by its name with no import at all, so what such a changed
//     file builds on or calls is not read.
// 13. The change edits a name its module keeps to itself (`Props`), and the
//     files that have their own of that name fill the set; or a name exported
//     further down (`export { a as b }`) is taken for such a one.
// 14. More files name the change than there is room for: the changed files
//     take some of the room, or the callers take all of it and the index
//     file every one of them imports through is left out.
// 15. The change deletes a file, so no changed file is left to aim at, and
//     the callers it broke are not looked for.
// 16. A build that read a few files on purpose teaches the time predictor
//     that a file costs next to nothing, so the next whole build is
//     promised in a time it cannot keep.
// 17. A changed constructor has every file with a class of its own read,
//     though no caller writes `constructor`; or a Ruby method whose name
//     ends in `!` is not looked for at all.
// 18. A file opens one import after another and closes none, and the search
//     for the files that import a changed one reads the rest of it again
//     from each: seconds on one file, past every limit.
// 19. The change renames the name a function is exported under, drops its
//     `export`, or takes the name out of an index file, and leaves the
//     function as it was: no declaration changed, so the file that still
//     imports the name through another index file is left out, and the review
//     says that nothing used it, or nothing at all.
// 20. A file in the same folder imports a changed index file as
//     `./index.js`, which holds no folder name, so it is not found.
// 21. A Java import of a nested class (`import a.Outer.Inner`) is taken for a
//     file of that name, and the file of the outer class is not read.
// 22. A name in 10,000 files is gone through to its end, though the room is
//     full after the first thousand.
// 23. A Python module called `index.py` is taken for the file that stands for
//     its folder, as in JavaScript, and what imports it is not looked for.
// 24. The change edits only a comment inside a function. The review lists the
//     function as touched, but its body reads the same without comments, so
//     its callers are not looked for and none is shown.
// 25. The change edits only a comment in 200 functions, and after them a body
//     and an export: the 200 take every place in the list of names searched
//     for, and the callers the other two can break are not looked for.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact, openStore } from "../src/index.js";
import type { BuildArgs, Graph } from "../src/index.js";
import { blobId } from "../src/capture/inventory.js";
import type { InventoryEntry } from "../src/capture/inventory.js";
import { importOf, moduleWord, takeTurns } from "../src/targeted.js";
import { expectLinearRepeated, growthTests, repeatedCpuMs } from "../src/test-timing.js";
import { callSites, commitAll, commitMany, git, makeHome, makeRepo, symbol, writeFiles } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const LONG = 60_000;
const pad = (i: number) => String(i).padStart(4, "0");
const many = (n: number, path: (i: number) => string, body: (i: number) => string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [path(i), body(i)]));
// Files that name nothing of any change here, before `src/` in git's order.
const filler = (n: number) => many(n, (i) => `lib/a${pad(i)}.ts`, (i) => `export const fill${i} = ${i};\n`);
const fn = (name: string, value: number | string) => `export function ${name}(): number {\n  return ${value};\n}\n`;
const read = (g: Graph) => [...g.nodes.values()].filter((n) => n.kind === "file").map((n) => n.file).sort();
const reasonOf = (g: Graph, file: string) => g.status.notRead.find((n) => n.file === file)?.reason;

// A clock that moves one ms each time it is read, so where a limit falls
// depends on how often the build asks the time, not on the machine.
function stepClock(): () => number {
  let t = 0;
  return () => (t += 1);
}

async function build(root: string, args: Partial<BuildArgs> = {}): Promise<Graph> {
  const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
  return buildGraph({ repoRoot: root, store: null, maxOrderMs: LONG, budgetMs: LONG, files: change.changedPaths, base: { sha: change.baseSha, files: change.files, coverage: change.coverage }, ...args });
}

describe("the order of a build the parse cap cuts", () => {
  it("reads first what the search had found when its time ran out, and names the caller it did not get to (1)", async () => {
    const caller = (name: string) => `import { uniqueTarget } from "./target";\nexport function ${name}(): number {\n  return uniqueTarget();\n}\n`;
    const root = makeRepo({
      ...many(30, (i) => `src/a${pad(i)}.ts`, (i) => `export const fill${i} = ${i};\n`),
      "src/b.ts": caller("early"),
      ...many(90, (i) => `src/c${pad(i)}.ts`, (i) => `export const more${i} = ${i};\n`),
      "src/d.ts": caller("late"),
      "src/target.ts": fn("uniqueTarget", 1),
    });
    commitAll(root);
    writeFiles(root, { "src/target.ts": fn("uniqueTarget", 2) });
    const g = await build(root, { maxFiles: 4, now: stepClock(), maxOrderMs: 70 });
    const target = symbol(g, "src/target.ts", "uniqueTarget");
    expect(callSites(g, target)).toEqual(["src/b.ts:3"]);
    expect(reasonOf(g, "src/d.ts")).toBe("parse-cap");
    expect(g.status.reasons.find((r) => r.includes("passed its 70 ms limit"))).toMatch(/1 file it had found was read first/);
    // The search of the unread files goes on where the first one stopped.
    expect([...(g.unreadSearch?.found.get(target)?.keys() ?? [])]).toEqual(["src/d.ts"]);
  }, 60_000);

  it("keeps room for the only caller of one changed function, and reads code before tests, when another name is everywhere (2, 3)", async () => {
    const root = makeRepo({
      ...filler(200),
      ...many(1300, (i) => `src/a${pad(i)}.test.ts`, (i) => `import { everywhere } from "./target";\nexport const x${i} = everywhere();\n`),
      "src/target.ts": fn("everywhere", 1) + fn("rareTarget", 1),
      "src/zy.ts": 'import { everywhere } from "./target";\nexport function useIt(): number {\n  return everywhere();\n}\n',
      "src/zz.ts": 'import { rareTarget } from "./target";\nexport function useRare(): number {\n  return rareTarget();\n}\n',
    });
    commitMany(root);
    writeFiles(root, { "src/target.ts": fn("everywhere", 2) + fn("rareTarget", 2) });
    const g = await build(root);
    expect(callSites(g, symbol(g, "src/target.ts", "rareTarget"))).toEqual(["src/zz.ts:3"]);
    const common = callSites(g, symbol(g, "src/target.ts", "everywhere"));
    expect(common).toContain("src/zy.ts:3");
    // The common name keeps its share of the room, and its tests do not all fit.
    expect(common.length).toBeGreaterThan(1000);
    expect(g.status.notRead.some((n) => n.file.endsWith(".test.ts"))).toBe(true);
  }, 120_000);

  it("looks for the callers of a changed body and a changed export before those of functions with only a comment changed (25)", async () => {
    const target = (note: string, value: number, outer: string) =>
      Array.from({ length: 205 }, (_, i) => `export function noted${pad(i)}(): number {\n  // ${note}\n  return ${i};\n}\n`).join("") +
      `${fn("bodyTarget", value)}function insideName(): number {\n  return 7;\n}\nexport { insideName as ${outer} };\n`;
    const root = makeRepo({
      ...filler(30),
      "src/target.ts": target("Before.", 1, "oldOutside"),
      "src/x-noted.ts": 'import { noted0000 } from "./target";\nexport const x = (): number => noted0000();\n',
      "src/y-body.ts": 'import { bodyTarget } from "./target";\nexport const y = (): number => bodyTarget();\n',
      "src/z-export.ts": 'import { oldOutside } from "./target";\nexport const z = (): number => oldOutside();\n',
    });
    commitAll(root);
    writeFiles(root, { "src/target.ts": target("After.", 2, "newOutside") });
    // Five parses: the changed file now and as it was, and the three callers.
    const g = await build(root, { maxFiles: 5 });
    // The names with only a comment changed keep the places that are left.
    expect(read(g)).toEqual(["src/target.ts", "src/x-noted.ts", "src/y-body.ts", "src/z-export.ts"]);
    expect(callSites(g, symbol(g, "src/target.ts", "bodyTarget"))).toEqual(["src/y-body.ts:2"]);
  }, 60_000);
});

describe("a review of a large repository", () => {
  const ledger = (v: number) => `package com.x.store;\n\nimport com.x.dep.Needed;\nimport com.x.all.*;\n\npublic class Ledger {\n  public static int balanceOf() {\n    return Needed.amount() + Wide.width() + ${v};\n  }\n}\n`;
  const nested = (v: number) => `package com.x;\n\nimport com.x.kit.Outer.Inner;\nimport com.x.kit.Shapes.*;\n\npublic class Nested {\n  static int both() {\n    return Inner.size() + Round.area() + ${v};\n  }\n}\n`;
  const late = (v: number) => `function lateTarget(): number {\n  return ${v};\n}\nexport { lateTarget };\n`;
  const renamed = (v: number) => `function insideName(): number {\n  return ${v};\n}\nexport { insideName as outsideName };\n`;
  const goStore = (v: number) => `package vault\n\nimport "example.com/m/dep"\n\nfunc OpenLedger() int {\n\treturn helper() + dep.Needed() + ${v}\n}\n`;
  const pyStore = (v: number) => `def save():\n    return ${v}\n`;
  const diskStore = (v: number, made = 1) => `import type { StoreApi } from "./store-api";\nexport class DiskStore implements StoreApi {\n  constructor() {\n    void ${made};\n  }\n  save(): number {\n    return ${v};\n  }\n}\n`;
  const item = (v: number) => `class Item < ApplicationRecord\n  def publish!\n    Admin::StockList.total + ${v}\n  end\nend\n`;
  const files: Record<string, string> = {
    ...filler(1510),
    "package.json": '{ "name": "large", "private": true }\n',
    "src/dep.ts": fn("needed", 1),
    "src/target.ts": `import { needed } from "./dep";\n${fn("uniqueTarget", "needed()")}`,
    "src/zz.ts": 'import { uniqueTarget } from "./target";\nexport function useIt(): number {\n  return uniqueTarget();\n}\n',
    // Through two index files, neither of which names the function.
    "pkg/index.ts": 'export * from "./sub";\n',
    "pkg/sub/index.ts": 'export * from "./deep";\n',
    "pkg/sub/deep.ts": fn("deepTarget", 1),
    "src/deep-user.ts": 'import { deepTarget } from "../pkg";\nexport function useDeep(): number {\n  return deepTarget();\n}\n',
    // What a changed file calls, behind an index file that renames it.
    "tools/index.ts": 'export { realHelper as helperOf } from "./real";\n',
    "tools/real.ts": fn("realHelper", 1),
    "src/helped.ts": `import { helperOf } from "../tools";\n${fn("helpedTarget", "helperOf()")}`,
    "src/all-tools.ts": 'export * from "../tools";\n',
    "src/far-user.ts": 'import { helperOf } from "./all-tools";\nexport function useFar(): number {\n  return helperOf();\n}\n',
    // A name most code uses.
    "src/widget-factory.ts": fn("create", 1),
    "src/maker.ts": 'import { create } from "./widget-factory";\nexport function make(): number {\n  return create();\n}\n',
    // Called through an interface, by a file that names neither the class nor its module.
    "src/store-api.ts": "export interface StoreApi {\n  save(): number;\n}\n",
    "src/disk-store.ts": diskStore(1),
    "src/saver.ts": 'import type { StoreApi } from "./store-api";\nexport function keep(store: StoreApi): number {\n  return store.save();\n}\n',
    "src/other-class.ts": "export class Other {\n  constructor() {\n    void 0;\n  }\n}\n",
    // It names the module in prose and imports nothing of it.
    "src/prose.ts": "// Unlike widget-factory, this file makes nothing.\nexport const prose = 1;\n",
    // Its own `PanelProps`, and names another file exports late, one renamed.
    "src/own-props.ts": "interface PanelProps {\n  size: number;\n}\nexport const area = (p: PanelProps) => p.size;\n",
    "src/late.ts": late(1),
    "src/late-user.ts": 'import * as all from "./late";\nexport function useLate(): number {\n  return all.lateTarget();\n}\n',
    "src/renamed.ts": renamed(1),
    "src/all.ts": 'export * from "./renamed";\n',
    "src/renamed-user.ts": 'import { outsideName } from "./all";\nexport function useRenamed(): number {\n  return outsideName();\n}\n',
    // An index file, imported from beside it and from below by its own name.
    "kit/index.ts": fn("mixTarget", 1),
    "kit/near.ts": 'import * as all from "./index.js";\nexport const near = () => all;\n',
    "kit/parts/lid.ts": 'import * as all from "../index";\nexport const lid = () => all;\n',
    "kit/parts/index.ts": "export const parts = 1;\n",
    "kit/parts/side.ts": 'import { parts } from "./index";\nexport const side = parts;\n',
    "java/com/x/store/Ledger.java": ledger(1),
    "java/com/x/dep/Needed.java": "package com.x.dep;\n\npublic class Needed {\n  public static int amount() {\n    return 1;\n  }\n}\n",
    "java/com/x/all/Wide.java": "package com.x.all;\n\npublic class Wide {\n  public static int width() {\n    return 1;\n  }\n}\n",
    "java/com/x/kit/Outer.java": "package com.x.kit;\n\npublic class Outer {\n  public static class Inner {\n    public static int size() {\n      return 1;\n    }\n  }\n}\n",
    "java/com/x/kit/Shapes.java": "package com.x.kit;\n\npublic class Shapes {\n  public static class Round {\n    public static int area() {\n      return 1;\n    }\n  }\n}\n",
    "java/com/x/Nested.java": nested(1),
    "java/com/x/App.java": "package com.x;\n\nimport com.x.store.Ledger;\n\npublic class App {\n  int run() {\n    return Ledger.balanceOf();\n  }\n}\n",
    "go.mod": "module example.com/m\n\ngo 1.22\n",
    "vault/vault.go": goStore(1),
    "vault/helper.go": "package vault\n\nfunc helper() int { return 1 }\n",
    "dep/dep.go": "package dep\n\nfunc Needed() int { return 1 }\n",
    "cmd/main.go": 'package main\n\nimport "example.com/m/vault"\n\nfunc main() {\n\tvault.OpenLedger()\n}\n',
    "pyproject.toml": '[project]\nname = "shop"\n',
    "shop/__init__.py": "",
    "shop/keeper.py": pyStore(1),
    "shop/desk.py": "from shop import keeper\n\n\ndef sell():\n    return keeper.save()\n",
    // Ruby classes, loaded by name: nothing requires them.
    "app/models/application_record.rb": "class ApplicationRecord\nend\n",
    "app/models/item.rb": item(1),
    "app/models/admin/stock_list.rb": "module Admin\n  class StockList\n    def self.total\n      1\n    end\n  end\nend\n",
    "lib/nightly.rb": "class Nightly\n  def run(thing)\n    thing.publish!\n  end\nend\n",
  };
  const eligible = Object.keys(files).filter((f) => /\.(ts|java|go|py|rb)$/.test(f)).length;
  let root = "";
  beforeAll(() => {
    root = makeRepo(files);
    commitMany(root);
  }, 120_000);
  const change = (after: Record<string, string>) => {
    git(root, "checkout", "-q", "--", ".");
    writeFiles(root, after);
  };
  // A store that holds nothing yet: these tests share one repository.
  const emptyStore = async (home = makeHome()) => {
    rmSync(join(root, ".openqodex"), { recursive: true, force: true });
    return openedStore(home);
  };
  const openedStore = async (home: string) => {
    const opened = await openStore(root, { home });
    if (!opened.ok) throw new Error(opened.reason);
    return opened.store;
  };
  const changedTarget = { "src/target.ts": `import { needed } from "./dep";\n${fn("uniqueTarget", "needed() + 1")}` };

  it("reads the changed file, what it imports and what names it, whatever the machine's speed (4, 7)", async () => {
    change(changedTarget);
    const expected = ["src/dep.ts", "src/target.ts", "src/zz.ts"];
    // A clock that stands still, one that a hundred reads of it take a tenth
    // of the budget, and the real one twice.
    let t = 0;
    const still = await build(root, { now: () => 0 });
    const slow = await build(root, { budgetMs: 10_000, now: () => (t += 10) });
    for (const g of [still, slow, await build(root), await build(root)]) expect(read(g)).toEqual(expected);
    expect(callSites(still, symbol(still, "src/target.ts", "uniqueTarget"))).toEqual(["src/zz.ts:3"]);
    expect(callSites(still, symbol(still, "src/dep.ts", "needed"))).toEqual(["src/target.ts:3"]);
  }, 120_000);

  it("says how many files it read and left out, and is never kept as whole (5)", async () => {
    change(changedTarget);
    const store = await emptyStore();
    const g = await build(root, { store });
    expect(g.status.status).toBe("partial");
    expect(g.status.eligibleFiles).toBe(eligible);
    expect(g.status.notRead).toHaveLength(eligible - 3);
    expect(new Set(g.status.notRead.map((n) => n.reason))).toEqual(new Set(["not-selected"]));
    expect(g.status.cuts.find((c) => c.by === "not-selected")).toMatchObject({ omitted: eligible - 3, exact: true, unit: "files" });
    expect(g.status.reasons[0]).toContain(`the repository has ${eligible.toLocaleString("en-US")} eligible files`);
    expect(g.status.reasons[0]).toMatch(/\b3 were read\b/);
    expect(store.open({ id: g.status.generation as string })?.manifest.complete).toBe(false);
  }, 120_000);

  it("binds the call of a caller that imports through two index files (6)", async () => {
    change({ "pkg/sub/deep.ts": fn("deepTarget", 2) });
    const g = await build(root);
    const id = symbol(g, "pkg/sub/deep.ts", "deepTarget");
    expect(callSites(g, id)).toEqual(["src/deep-user.ts:3"]);
    expect(g.in.get(id)?.[0]?.tier).toBe("certain");
    expect(g.status.filesParsed).toBeLessThan(10);
  }, 120_000);

  it("reads what a changed file calls through an index file that renames it (7)", async () => {
    change({ "src/helped.ts": `import { helperOf } from "../tools";\n${fn("helpedTarget", "helperOf() + 1")}` });
    const g = await build(root);
    expect(read(g)).toEqual(["src/helped.ts", "tools/index.ts", "tools/real.ts"]);
    expect(callSites(g, symbol(g, "tools/real.ts", "realHelper"))).toEqual(["src/helped.ts:3"]);
  }, 120_000);

  it("finds the caller of a function with a common name by its import (8)", async () => {
    change({ "src/widget-factory.ts": fn("create", 2) });
    const g = await build(root);
    expect(callSites(g, symbol(g, "src/widget-factory.ts", "create"))).toEqual(["src/maker.ts:3"]);
    expect(read(g)).toEqual(["src/maker.ts", "src/widget-factory.ts"]);
    change({ "shop/keeper.py": pyStore(2) });
    const py = await build(root);
    expect(callSites(py, symbol(py, "shop/keeper.py", "save"))).toEqual(["shop/desk.py:5"]);
    expect(read(py)).toEqual(["shop/__init__.py", "shop/desk.py", "shop/keeper.py"]);
  }, 120_000);

  it("finds the caller of a method with a common name that calls it through an interface (8)", async () => {
    change({ "src/disk-store.ts": diskStore(2) });
    const g = await build(root);
    expect(read(g)).toEqual(["src/disk-store.ts", "src/saver.ts", "src/store-api.ts"]);
    const now = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    const possible = detectImpact(g, now).possible?.flatMap((p) => p.edges[0].sites.map((s) => `${s.file}:${s.line}`));
    expect(possible).toEqual(["src/saver.ts:3"]);
  }, 120_000);

  it("looks for no name the language runs unwritten (17)", async () => {
    change({ "src/disk-store.ts": diskStore(1, 2) });
    expect(read(await build(root))).toEqual(["src/disk-store.ts", "src/store-api.ts"]);
  }, 120_000);

  it("reads the classes a changed Ruby file names, and the caller of a method that ends in a mark (12, 17)", async () => {
    change({ "app/models/item.rb": item(2) });
    const g = await build(root);
    expect(read(g)).toEqual(["app/models/admin/stock_list.rb", "app/models/application_record.rb", "app/models/item.rb", "lib/nightly.rb"]);
    expect(callSites(g, symbol(g, "app/models/admin/stock_list.rb", "total", "Admin::StockList"))).toEqual(["app/models/item.rb:3"]);
  }, 120_000);

  it("looks for a changed name only where another file can use it (13)", async () => {
    change({ "src/target.ts": `import { needed } from "./dep";\ninterface PanelProps {\n  width: number;\n}\nexport const wide = (p: PanelProps) => p.width;\n${fn("uniqueTarget", "needed()")}` });
    expect(read(await build(root))).not.toContain("src/own-props.ts");
    change({ "src/late.ts": late(2) });
    const g = await build(root);
    expect(callSites(g, symbol(g, "src/late.ts", "lateTarget"))).toEqual(["src/late-user.ts:3"]);
    // The caller writes only the name the function is exported under.
    change({ "src/renamed.ts": renamed(2) });
    const r = await build(root);
    expect(callSites(r, symbol(r, "src/renamed.ts", "insideName"))).toEqual(["src/renamed-user.ts:3"]);
  }, 120_000);

  it("finds the caller of a function when only a comment inside it changed (24)", async () => {
    // Its caller imports it through two index files, so only the name leads there.
    const deep = (above: string, inside: string) => ({ "pkg/sub/deep.ts": `${above}export function deepTarget(): number {\n${inside}  return 1;\n}\n` });
    change(deep("", "  // Counts from one.\n"));
    const g = await build(root);
    const id = symbol(g, "pkg/sub/deep.ts", "deepTarget");
    const now = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    expect(g.status.cuts.map((c) => c.by)).toContain("not-selected");
    expect(detectImpact(g, now).touched).toEqual([id]);
    expect(callSites(g, id)).toEqual(["src/deep-user.ts:3"]);
    // A comment above the function touches no function, so no caller is looked for.
    change(deep("// Counts from one.\n\n", ""));
    expect(read(await build(root))).not.toContain("src/deep-user.ts");
  }, 120_000);

  it("reads what a changed Java or Go file imports, and its caller (12)", async () => {
    change({ "java/com/x/store/Ledger.java": ledger(2) });
    const java = await build(root);
    expect(read(java)).toEqual(["java/com/x/App.java", "java/com/x/all/Wide.java", "java/com/x/dep/Needed.java", "java/com/x/store/Ledger.java"]);
    expect(callSites(java, symbol(java, "java/com/x/dep/Needed.java", "amount", "Needed"))).toEqual(["java/com/x/store/Ledger.java:8"]);
    change({ "vault/vault.go": goStore(2) });
    const go = await build(root);
    expect(read(go)).toEqual(["cmd/main.go", "dep/dep.go", "vault/helper.go", "vault/vault.go"]);
    expect(callSites(go, symbol(go, "vault/vault.go", "OpenLedger"))).toEqual(["cmd/main.go:6"]);
  }, 120_000);

  it("reads the file of the class around a nested one a Java file imports (21)", async () => {
    change({ "java/com/x/Nested.java": nested(2) });
    const g = await build(root);
    expect(read(g)).toEqual(expect.arrayContaining(["java/com/x/kit/Outer.java", "java/com/x/kit/Shapes.java"]));
    expect(callSites(g, symbol(g, "java/com/x/kit/Outer.java", "size", "Outer.Inner"))).toEqual(["java/com/x/Nested.java:8"]);
    expect(callSites(g, symbol(g, "java/com/x/kit/Shapes.java", "area", "Shapes.Round"))).toEqual(["java/com/x/Nested.java:8"]);
  }, 120_000);

  it("reads what imports a changed index file by its own name (20)", async () => {
    change({ "kit/index.ts": fn("mixTarget", 2) });
    // Not `kit/parts/side.ts`, whose `./index` is another file.
    expect(read(await build(root))).toEqual(["kit/index.ts", "kit/near.ts", "kit/parts/lid.ts"]);
  }, 120_000);

  it.each([
    ["is renamed", { "src/renamed.ts": "function insideName(): number {\n  return 1;\n}\nexport { insideName as newName };\n" }, "outsideName", ["src/renamed-user.ts"]],
    ["is dropped", { "pkg/sub/deep.ts": "function deepTarget(): number {\n  return 1;\n}\n" }, "deepTarget", ["src/deep-user.ts"]],
    ["an index file no longer passes on", { "tools/index.ts": "export {};\n" }, "helperOf", ["src/far-user.ts", "src/helped.ts"]],
  ])("reads what still imports an exported name that %s, the function as it was (19)", async (_, after, name, users) => {
    change(after);
    const g = await build(root);
    const now = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    const lost = detectImpact(g, now).exports.filter((e) => e.name === name && e.file === Object.keys(after)[0]);
    expect(lost.map((e) => [e.change, ...new Set(e.consumers.map((c) => c.file))])).toEqual([["removed", ...users]]);
  }, 120_000);

  it("reads the callers a deleted file leaves broken (15)", async () => {
    change({});
    rmSync(join(root, "src/dep.ts"));
    const now = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    const g = await build(root);
    expect(read(g)).toEqual(["src/target.ts"]);
    const impact = detectImpact(g, now);
    expect(impact.callers.map((p) => p.edges[0].from)).toEqual([symbol(g, "src/target.ts", "uniqueTarget")]);
  }, 120_000);

  it("reads every file when no change is given, and when the change is a manifest only (9, 11)", async () => {
    change({});
    expect((await buildGraph({ repoRoot: root, store: null, budgetMs: LONG })).status.filesParsed).toBe(eligible);
    change({ "package.json": '{ "name": "large", "private": true, "version": "1.0.1" }\n' });
    expect((await build(root)).status.filesParsed).toBe(eligible);
  }, 120_000);

  it("reads every file of a list the caller gave (9)", async () => {
    change(changedTarget);
    const now = { ...files, ...changedTarget };
    expect((await build(root, { only: Object.keys(files) })).status.filesParsed).toBe(eligible);
    const inventory = Object.entries(now).map(([path, text]) => ({ path, blob: blobId(Buffer.from(text)) }));
    expect((await build(root, { inventory })).status.filesParsed).toBe(eligible);
  }, 120_000);

  it("reads every file when a whole build kept their facts (10)", async () => {
    change({});
    const home = makeHome();
    await buildGraph({ repoRoot: root, store: await emptyStore(home), budgetMs: LONG });
    change(changedTarget);
    const g = await build(root, { store: await openedStore(home) });
    expect(g.status.status).toBe("ok");
    expect(g.status.filesSkipped).toBe(0);
  }, 120_000);

  it("leaves the predictor's cost of a whole build as it was (16)", async () => {
    change(changedTarget);
    const store = await emptyStore();
    // The clock moves a second at every reading, so what the build measures is far from the default.
    let t = 0;
    await build(root, { store, budgetMs: 1e9, now: () => (t += 1000) });
    const predict = store.readMeta()?.predict as { rates: { otherMsPerFile: number }; last: { eligible: number }[] };
    expect(predict.last.at(-1)?.eligible).toBe(eligible);
    expect(predict.rates.otherMsPerFile).toBe(0.25);
  }, 120_000);

  it("reads every file of a repository of ordinary size (9)", async () => {
    const small = makeRepo({ ...filler(200), "src/target.ts": fn("uniqueTarget", 1) });
    commitAll(small);
    writeFiles(small, { "src/target.ts": fn("uniqueTarget", 2) });
    const g = await build(small);
    expect(g.status.status).toBe("ok");
    expect(g.status.filesParsed).toBe(201);
  }, 60_000);
});

describe("a change more files name than there is room for", () => {
  it("reads 1,200 files besides the changed one, the index files they import through among them (14)", async () => {
    const root = makeRepo({
      // Only the second index file imports the changed one: nothing in the first names the change.
      "pkg/index.ts": 'export * from "./inner";\n',
      "pkg/inner/index.ts": 'export * from "./impl";\n',
      "pkg/inner/impl.ts": fn("popularTarget", 1),
      ...many(1520, (i) => `src/a${pad(i)}.ts`, (i) => `import { popularTarget } from "../pkg";\nexport const x${i} = popularTarget();\n`),
    });
    commitMany(root);
    writeFiles(root, { "pkg/inner/impl.ts": fn("popularTarget", 2) });
    const g = await build(root);
    expect(g.status.filesParsed).toBe(1201);
    expect(read(g)).toContain("pkg/index.ts");
    const id = symbol(g, "pkg/inner/impl.ts", "popularTarget");
    expect(callSites(g, id)).toHaveLength(1198);
    expect(g.in.get(id)?.every((e) => e.tier === "certain")).toBe(true);
    // The callers left out are still named, as files to open.
    expect(g.unreadSearch?.found.get(id)?.size).toBe(1520 - 1198);
    // Stopped by the parse cap, it counts the files it read, not the ones it chose.
    const cut = await build(root, { maxFiles: 50 });
    // Every caller names the change, and the index file beside it imports it.
    const naming = read(cut).filter((f) => f !== "pkg/index.ts" && f !== "pkg/inner/impl.ts").length;
    expect(naming).toBeGreaterThan(0);
    expect(cut.status.reasons[0]).toContain(`so ${cut.status.filesParsed} were read: the changed files, what they import and ${naming} of the 1,521 files that name them`);
  }, 120_000);
});

describe("the files of several lists taken by turns", () => {
  const entries = (name: string, n: number): InventoryEntry[] => Array.from({ length: n }, (_, i) => ({ path: `${name}${i}.ts`, lang: "typescript", blob: "", bytes: 0 }));

  it("stop once there is no room for more, those already chosen not counted (22)", () => {
    const [few, all] = [entries("few", 3), entries("all", 10_000)];
    let looked = 0;
    const counted = new Proxy(all, { get: (list, at) => (/^\d+$/.test(String(at)) && looked++, Reflect.get(list, at)) });
    const chosen = new Set([...few.slice(0, 1), ...all.slice(0, 2)]);
    expect(takeTurns([counted, few], chosen, 5).map((e) => e.path)).toEqual(["few1.ts", "few2.ts", "all2.ts", "all3.ts", "all4.ts"]);
    expect(looked).toBeLessThan(10);
    expect(takeTurns([all, few], chosen, 0)).toEqual([]);
    expect(takeTurns([few], chosen, 100)).toHaveLength(2);
  });
});

describe("what the search takes for an import of a changed file", () => {
  const imports = (text: string) => importOf("store")?.whole?.test(text, "src/a.ts");

  it("is a quoted path that ends in its name, or its name in an import statement", () => {
    for (const text of [
      'import { a } from "../lib/store.js";\n',
      "export * from './store/index';\n",
      "const s = require(`./store`);\n",
      "import shop.store\n",
      "from shop import (\n    desk,\n    store,\n)\n",
      'package main\n\nimport (\n\t"fmt"\n\n\t"example.com/m/store"\n)\n',
      "import com.x.store;\n",
      '  require "store"\n',
      "from a import (b)\nimport c\nfrom shop import store\n",
    ])
      expect(imports(text), text).toBe(true);
    for (const text of ["// the store\nexport const store = 1;\n", 'import { a } from "./bookstore";\n', "import shop.stores\n", "import desk  # not the store\n", "from a import (b)\nstore = 1\n"]) expect(imports(text), text).toBe(false);
  });

  it("is its folder's name only for the file that stands for the folder in its language (23)", () => {
    expect([moduleWord("kit/index.ts", "typescript"), moduleWord("shop/__init__.py", "python"), moduleWord("shop/index.py", "python")]).toEqual(["kit", "shop", "index"]);
  });

  growthTests("on a file of imports that never close", () => {
    it("costs the length of the file (18)", async () => {
      const file = (lines: number) => `store\n${"import (\n".repeat(lines)}`;
      const [small, large] = [file(4_000), file(16_000)];
      expect(imports(small)).toBe(false);
      await expectLinearRepeated("the search for an import", repeatedCpuMs(() => imports(small)), repeatedCpuMs(() => imports(large)));
    }, 120_000);
  });
});
