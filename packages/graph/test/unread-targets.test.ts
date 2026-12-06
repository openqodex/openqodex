// Calls into files a build cut by its budget did not read. The file is
// there; the graph only did not read it. It must say so, never that the
// definition does not exist, and never bind a name certainly while a file
// that may bring the same name went unread.
//
// Ways it could fail, written before the code:
//  1. A call into an unread file is recorded as a call to a definition
//     that does not exist now, and the brief lists it as one: the reviewer
//     is told a working call is broken.
//  2. `export * from` an unread module is skipped as if it brought
//     nothing, so the one name a read module brings is bound as certain.
//  3. The same for Python's `from x import *` of an unread module.
//  4. A Go call to a function of its own package, defined in an unread
//     file of that package, is recorded as a missing definition.
//  5. A Ruby call to a global method defined only in an unread file is
//     recorded as a missing definition, at the top level or as a bare call
//     inside a class, where it is first looked up as the class's own method.
//  6. The fix hides real misses too: a call to a name a read file does not
//     define is no longer reported.
import { afterAll, describe, expect, it } from "vitest";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact, renderImpactBlock } from "../src/index.js";
import { commitAll, makeRepo, symbol, writeFiles } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// A clock that moves one ms each time it is read: where reading stops
// depends on how often the build asks the time, not on the machine.
function stepClock(): () => number {
  let t = 0;
  return () => (t += 1);
}

const LIB_TS = (n: number) =>
  `import { helper } from "./zz_helper";\nimport { shared } from "./barrel";\nimport { gone } from "./a";\n\nexport function keep(): number {\n  return helper() + shared() + gone() + ${n};\n}\n`;
const LIB_PY = (n: number) =>
  `from app.a import *\nfrom zapp.zz_b import *\nfrom zapp import zz_helper\n\n\ndef keep():\n    return shared() + zz_helper.helper() + ${n}\n`;
const LIB_GO = (n: number) => `package zgo\n\nfunc Keep() int {\n\treturn Zhelper() + ${n}\n}\n`;
const LIB_RB = (n: number) => `def keep_rb\n  zz_rb_helper(1) + ${n}\nend\n\nclass KeepRb\n  def run\n    zz_rb_helper(${n})\n  end\nend\n`;

async function cutBuild() {
  const files: Record<string, string> = {
    "src/lib.ts": LIB_TS(1),
    "src/a.ts": "export function shared(): number {\n  return 1;\n}\n",
    "src/barrel.ts": 'export * from "./a";\nexport * from "./zz_b";\n',
    "src/zz_b.ts": "export function shared(): number {\n  return 2;\n}\n",
    "src/zz_helper.ts": "export function helper(): number {\n  return 3;\n}\n",
    "app/__init__.py": "",
    "app/lib.py": LIB_PY(1),
    "app/a.py": "def shared():\n    return 1\n",
    "zapp/__init__.py": "",
    "zapp/zz_b.py": "def shared():\n    return 2\n",
    "zapp/zz_helper.py": "def helper():\n    return 3\n",
    "go.mod": "module example.com/m\n\ngo 1.21\n",
    "zgo/a.go": LIB_GO(1),
    "zgo/zz.go": "package zgo\n\nfunc Zhelper() int {\n\treturn 1\n}\n",
    "lib/keep.rb": LIB_RB(1),
    "zrb/zz.rb": "def zz_rb_helper\n  3\nend\n",
  };
  // Between the read modules and the unread ones in git's order.
  for (let i = 0; i < 300; i++) files[`src/m${String(i).padStart(3, "0")}.ts`] = `export const v${i} = ${i};\n`;
  const root = makeRepo(files);
  commitAll(root);
  writeFiles(root, { "src/lib.ts": LIB_TS(2), "app/lib.py": LIB_PY(2), "zgo/a.go": LIB_GO(2), "lib/keep.rb": LIB_RB(2) });
  const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
  const graph = await buildGraph({ repoRoot: root, store: null, budgetMs: 1000, now: stepClock(), files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
  const impact = detectImpact(graph, change);
  return { graph, impact, block: renderImpactBlock({ ...impact, packet: ".openqodex-review/graph/" }) };
}

describe("calls into files the budget left unread", async () => {
  const { graph, block } = await cutBuild();
  const unread = new Set(graph.status.notRead.filter((n) => n.reason === "budget").map((n) => n.file));
  const at = (file: string, name: string) => graph.unknowns.filter((u) => u.file === file && u.name === name);

  it("is a build where the target files exist and were not read", () => {
    for (const f of ["src/zz_b.ts", "src/zz_helper.ts", "zapp/zz_b.py", "zapp/zz_helper.py", "zgo/zz.go", "zrb/zz.rb"]) expect(unread.has(f)).toBe(true);
    for (const f of ["src/lib.ts", "src/a.ts", "src/barrel.ts", "app/lib.py", "app/a.py", "zgo/a.go"]) expect(unread.has(f)).toBe(false);
  });

  it("records a call into an unread file as a read gap, never a missing definition (1, 4, 5)", () => {
    for (const [file, name] of [
      ["src/lib.ts", "helper"],
      ["app/lib.py", "helper"],
      ["zgo/a.go", "Zhelper"],
      ["lib/keep.rb", "zz_rb_helper"],
    ] as const) {
      const sites = at(file, name);
      expect(sites.length, `${file} ${name}`).toBeGreaterThan(file === "lib/keep.rb" ? 1 : 0);
      for (const u of sites) expect(u.cause, `${file} ${name}`).toBe("file-not-parsed");
    }
    expect(graph.misses.filter((m) => ["helper", "Zhelper", "zz_rb_helper"].includes(m.name))).toEqual([]);
  });

  it("binds a name an unread star module may also bring as possible, never certain (2, 3)", () => {
    for (const [from, to] of [
      ["src/lib.ts", "src/a.ts"],
      ["app/lib.py", "app/a.py"],
    ] as const) {
      const target = symbol(graph, to, "shared");
      const edges = (graph.in.get(target) ?? []).filter((e) => e.kind === "calls" && e.sites.some((s) => s.file === from));
      expect(edges.length, from).toBeGreaterThan(0);
      for (const e of edges) for (const s of e.sites) expect(s.tier, from).not.toBe("certain");
    }
  });

  it("keeps a real missing definition, and lists only it in the brief (1, 6)", () => {
    expect(at("src/lib.ts", "gone").map((u) => u.cause)).toEqual(["miss"]);
    const section = block.slice(block.indexOf("What the graph could not see:"));
    const rows = section.split("\n").filter((l) => l.startsWith("  - "));
    expect(section).toContain("1 call names a definition that does not exist now:");
    expect(rows.some((l) => l.includes("`gone`"))).toBe(true);
    expect(rows.some((l) => /helper/i.test(l))).toBe(false);
  });
});
