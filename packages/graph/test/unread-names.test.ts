import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact, floorOf, renderImpactBlock } from "../src/index.js";
import { PACKET_DIR, writePacket } from "../src/review/packet.js";
import { symbolKey } from "../src/render.js";
import { openStore } from "../src/store/store.js";
import { blobId } from "../src/capture/inventory.js";
import { RepoReader } from "../src/safe-fs.js";
import { searchUnread } from "../src/unread.js";
import { commitAll, makeRepo, writeFiles } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const buildChanged = async (
  files: Record<string, string>,
  edits: Record<string, string>,
  opts: Partial<Parameters<typeof buildGraph>[0]> = {},
) => {
  const root = makeRepo(files);
  commitAll(root);
  writeFiles(root, edits);
  const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
  const graph = await buildGraph({
    repoRoot: root,
    store: null,
    maxOrderMs: 0,
    files: change.changedPaths,
    base: { sha: change.baseSha, files: change.files },
    ...opts,
  });
  const impact = detectImpact(graph, change);
  return { root, change, graph, impact };
};

describe("per-symbol unread-file name search", () => {
  it("names an unread file that writes the changed symbol's name in reason, unread.files and gaps (1)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": "export function computeTax(x: number) { return x * 0.1; }\n",
        "src/caller.ts": 'import { computeTax } from "./lib";\nexport const out = computeTax(10);\n',
      },
      { "src/lib.ts": "export function computeTax(x: number) { return x * 0.2; }\n" },
      { maxFiles: 2 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toContain("src/caller.ts");
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#computeTax@"))!;
    expect(seed.floor).toBe(true);
    expect(seed.reasons[0]).toContain("contains the name `computeTax`");
    expect(seed.reasons[0]).toContain("src/caller.ts");
    expect(seed.unread).toEqual({ files: ["src/caller.ts"], total: 1 });
    const sym = impact.symbols.find((s) => s.id === seed.seed)!;
    const fl = floorOf(graph, { id: sym.id, name: sym.name, file: sym.file, kind: sym.kind }, new Set());
    expect(fl.gaps.some((g) => g.file === "src/caller.ts")).toBe(true);
  });

  it("drops per-symbol unread warning when unread file does not contain the symbol's name (2)", async () => {
    const { impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": "export function computeTax(x: number) { return x * 0.1; }\n",
        "src/other.ts": "export function unrelated() { return 42; }\n",
      },
      { "src/lib.ts": "export function computeTax(x: number) { return x * 0.2; }\n" },
      { maxFiles: 2 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#computeTax@"))!;
    expect(seed.floor).toBe(true);
    expect(seed.reasons).toEqual([]);
    expect(seed.unread).toBeUndefined();
    expect(impact.unknown.general?.some((g) => g.includes("does not contain the symbol's name"))).toBe(true);
    const md = renderImpactBlock(impact);
    expect(md).not.toContain("- The callers of `computeTax` are a floor:");
    expect(md).toContain("- General limits, each said once for every symbol it holds for:");
  });

  it("searches an oversize file even when nothing else was cut (3)", async () => {
    const pad = `// ${"x".repeat(3000)}\n`;
    const withName = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": "export function formatPrice(n: number) { return String(n); }\n",
        "src/big.ts": `${pad}export const a = formatPrice(1);\n`,
      },
      { "src/lib.ts": "export function formatPrice(n: number) { return `$${n}`; }\n" },
      { maxFileBytes: 2048 },
    );
    const s1 = withName.impact.unknown.seeds.find((s) => s.seed.includes("#formatPrice@"))!;
    expect(s1.reasons[0]).toContain("src/big.ts");
    expect(s1.unread).toEqual({ files: ["src/big.ts"], total: 1 });

    const withoutName = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": "export function formatPrice(n: number) { return String(n); }\n",
        "src/big.ts": `${pad}export const a = 123;\n`,
      },
      { "src/lib.ts": "export function formatPrice(n: number) { return `$${n}`; }\n" },
      { maxFileBytes: 2048 },
    );
    const s2 = withoutName.impact.unknown.seeds.find((s) => s.seed.includes("#formatPrice@"))!;
    expect(s2.floor).toBe(true);
    expect(s2.reasons).toEqual([]);
    expect(withoutName.impact.unknown.general?.some((g) => g.includes("does not contain the symbol's name"))).toBe(true);
  });

  it("marks unread files skipped by time when maxSearchMs is 0 or clock expires midway (4)", async () => {
    const zero = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": "export function calcScore(x: number) { return x; }\n",
        "src/a.ts": "export const x = calcScore(1);\n",
        "src/b.ts": "export const y = 2;\n",
      },
      { "src/lib.ts": "export function calcScore(x: number) { return x + 1; }\n" },
      { maxFiles: 2, maxSearchMs: 0 },
    );
    expect(zero.impact.unknown.general?.some((g) => g.includes("over the search's time limit"))).toBe(true);

    // Step clock stops midway after the first 64 files
    const many: Record<string, string> = { "package.json": '{"name":"app","type":"module"}\n', "src/lib.ts": "export function needleSym() { return 1; }\n" };
    for (let i = 0; i < 70; i++) {
      const name = `src/f_${String(i).padStart(3, "0")}.ts`;
      many[name] = i === 0 ? "export const hit = needleSym();\n" : `export const v${i} = ${i};\n`;
    }
    const root = makeRepo(many);
    commitAll(root);
    const reader = new RepoReader(root);
    let ticks = 0;
    const files = Array.from({ length: 70 }, (_, i) => `src/f_${String(i).padStart(3, "0")}.ts`);
    const res = searchUnread({
      files,
      asked: [{ id: "src/lib.ts#needleSym@1:1", name: "needleSym", kind: "function", file: "src/lib.ts", lang: "typescript", snapshot: "current" }],
      facts: [],
      defaultExports: new Map(),
      reader,
      now: () => {
        ticks++;
        return ticks <= 2 ? 0 : 100;
      },
      limitMs: 50,
    });
    expect(res.found.get("src/lib.ts#needleSym@1:1")).toEqual(["src/f_000.ts"]);
    expect(res.skipped.get("src/f_064.ts")).toBe("time");
    expect(res.skipped.size).toBe(6);
  });

  it("marks files over maxBytes, containing a NUL byte, or replaced by a symlink as skipped (5)", async () => {
    const root = makeRepo({
      "src/big.ts": "x".repeat(200),
      "src/bin.ts": "hello",
      "src/link.ts": "export const a = 1;\n",
      "src/target.ts": "export const target = 1;\n",
    });
    commitAll(root);
    writeFileSync(join(root, "src/bin.ts"), Buffer.from([0x61, 0x00, 0x62]));
    unlinkSync(join(root, "src/link.ts"));
    symlinkSync(join(root, "src/target.ts"), join(root, "src/link.ts"));
    const res = searchUnread({
      files: ["src/big.ts", "src/bin.ts", "src/link.ts"],
      asked: [{ id: "src/lib.ts#foo@1:1", name: "foo", kind: "function", file: "src/lib.ts", lang: "typescript", snapshot: "current" }],
      facts: [],
      defaultExports: new Map(),
      reader: new RepoReader(root),
      now: () => 0,
      limitMs: 1000,
      maxBytes: 100,
    });
    expect(res.skipped.get("src/big.ts")).toBe("size");
    expect(res.skipped.get("src/bin.ts")).toBe("encoding");
    expect(res.skipped.get("src/link.ts")).toBe("unreadable");
  });

  it("searches two-letter names, common names like save, and the 250th changed name (6)", async () => {
    const fns = [
      "export function ok() { return 1; }",
      "export function save() { return 2; }",
      ...Array.from({ length: 255 }, (_, i) => `export function fn_${i}() { return ${i}; }`),
    ].join("\n") + "\n";
    const edited = fns.replace("return 1;", "return 10;").replace("return 2;", "return 20;").replace("return 249;", "return 999;");
    const { impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": fns,
        "src/u1.ts": 'import { ok } from "./lib";\nexport const a = ok();\n',
        "src/u2.ts": 'import { save } from "./lib";\nexport const b = save();\n',
        "src/u3.ts": 'import { fn_249 } from "./lib";\nexport const c = fn_249();\n',
      },
      { "src/lib.ts": edited },
      { maxFiles: 2 },
    );
    expect(impact.unknown.seeds.find((s) => s.seed.includes("#ok@"))?.unread?.files).toContain("src/u1.ts");
    expect(impact.unknown.seeds.find((s) => s.seed.includes("#save@"))?.unread?.files).toContain("src/u2.ts");
    expect(impact.unknown.seeds.find((s) => s.seed.includes("#fn_249@"))?.unread?.files).toContain("src/u3.ts");
  });

  it("finds Ruby ?, !, = and JS #private names, while marking <=> and non-ASCII unsearchable (7)", async () => {
    const root = makeRepo({
      "app/a.rb": "def active?; true; end\ndef save!; true; end\ndef name=(v); @n = v; end\ndef <=>(o); 0; end\n",
      "app/u.rb": "puts active?\nsave!\nobj.name = 1\n",
      "src/b.ts": "export class Box { #secret() { return 1; } }\nexport function café() { return 2; }\n",
      "src/u.ts": "class X { run(b: any) { return b.#secret(); } }\n",
    });
    commitAll(root);
    const res = searchUnread({
      files: ["app/u.rb", "src/u.ts"],
      asked: [
        { id: "app/a.rb#active?@1:1", name: "active?", kind: "method", file: "app/a.rb", lang: "ruby", snapshot: "current" },
        { id: "app/a.rb#save!@2:1", name: "save!", kind: "method", file: "app/a.rb", lang: "ruby", snapshot: "current" },
        { id: "app/a.rb#name=@3:1", name: "name=", kind: "method", file: "app/a.rb", lang: "ruby", snapshot: "current" },
        { id: "src/b.ts#Box.#secret@1:20", name: "#secret", kind: "method", file: "src/b.ts", lang: "typescript", snapshot: "current" },
        { id: "app/a.rb#<=>@4:1", name: "<=>", kind: "method", file: "app/a.rb", lang: "ruby", snapshot: "current" },
        { id: "src/b.ts#café@2:1", name: "café", kind: "function", file: "src/b.ts", lang: "typescript", snapshot: "current" },
      ],
      facts: [],
      defaultExports: new Map(),
      reader: new RepoReader(root),
      now: () => 0,
      limitMs: 1000,
    });
    expect(res.asked.get("app/a.rb#active?@1:1")).toBeNull();
    expect(res.found.get("app/a.rb#active?@1:1")).toEqual(["app/u.rb"]);
    expect(res.asked.get("app/a.rb#save!@2:1")).toBeNull();
    expect(res.found.get("app/a.rb#save!@2:1")).toEqual(["app/u.rb"]);
    expect(res.asked.get("app/a.rb#name=@3:1")).toBeNull();
    expect(res.found.get("app/a.rb#name=@3:1")).toEqual(["app/u.rb"]);
    expect(res.asked.get("src/b.ts#Box.#secret@1:20")).toBeNull();
    expect(res.found.get("src/b.ts#Box.#secret@1:20")).toEqual(["src/u.ts"]);
    expect(res.asked.get("app/a.rb#<=>@4:1")).toContain("not one a text search can settle");
    expect(res.asked.get("src/b.ts#café@2:1")).toContain("not one a text search can settle");
  });

  it("keeps the cannot-settle warning for a JS/TS default export (8)", async () => {
    const { impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": "export default function greetUser() { return 1; }\n",
        "src/other.ts": 'import somethingElse from "./lib";\nexport const r = somethingElse();\n',
      },
      { "src/lib.ts": "export default function greetUser() { return 2; }\n" },
      { maxFiles: 2 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#greetUser@"))!;
    expect(seed.floor).toBe(true);
    expect(seed.reasons[0]).toContain("default export");
  });

  it("follows export { a as b } and import { a as b }; export { b } into unread callers (9)", async () => {
    const case1 = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/a.ts": "export function origAlpha() { return 1; }\n",
        "src/barrel.ts": 'export { origAlpha as aliasBeta } from "./a";\n',
        "src/z_unread.ts": 'import { aliasBeta } from "./barrel";\nexport const x = aliasBeta();\n',
      },
      { "src/a.ts": "export function origAlpha() { return 2; }\n" },
      { maxFiles: 3 },
    );
    const s1 = case1.impact.unknown.seeds.find((s) => s.seed.includes("#origAlpha@"))!;
    expect(s1.unread?.files).toContain("src/z_unread.ts");
    expect(s1.reasons[0]).toContain("or a name it is exported under");

    const case2 = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/a.ts": "export function origGamma() { return 1; }\n",
        "src/barrel.ts": 'import { origGamma as localDelta } from "./a";\nexport { localDelta };\n',
        "src/z_unread.ts": 'import { localDelta } from "./barrel";\nexport const x = localDelta();\n',
      },
      { "src/a.ts": "export function origGamma() { return 2; }\n" },
      { maxFiles: 3 },
    );
    const s2 = case2.impact.unknown.seeds.find((s) => s.seed.includes("#origGamma@"))!;
    expect(s2.unread?.files).toContain("src/z_unread.ts");
  });

  it("names an unread barrel that renames a to b (10)", async () => {
    const { impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/a.ts": "export function origSym() { return 1; }\n",
        "src/z_barrel.ts": 'export { origSym as renamedSym } from "./a";\n',
        "src/z_caller.ts": 'import { renamedSym } from "./z_barrel";\nexport const x = renamedSym();\n',
      },
      { "src/a.ts": "export function origSym() { return 2; }\n" },
      { maxFiles: 2 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#origSym@"))!;
    expect(seed.unread?.files).toContain("src/z_barrel.ts");
    expect(seed.reasons[0]).toContain("renamed export");
  });

  it("cannot settle constructors and language-implicit methods across languages (11)", async () => {
    const root = makeRepo({ "src/u.ts": "export const x = 1;\n" });
    commitAll(root);
    const res = searchUnread({
      files: ["src/u.ts"],
      asked: [
        { id: "src/a.ts#Box.constructor@2:3", name: "constructor", kind: "method", file: "src/a.ts", lang: "typescript", snapshot: "current" },
        { id: "pkg/a.py#Box.__eq__@2:5", name: "__eq__", kind: "method", file: "pkg/a.py", lang: "python", snapshot: "current" },
        { id: "app/a.rb#Box.to_s@2:3", name: "to_s", kind: "method", file: "app/a.rb", lang: "ruby", snapshot: "current" },
        { id: "src/A.java#A.close@2:3", name: "close", kind: "method", file: "src/A.java", lang: "java", snapshot: "current" },
        { id: "pkg/a.go#T.MarshalJSON@2:1", name: "MarshalJSON", kind: "method", file: "pkg/a.go", lang: "go", snapshot: "current" },
        { id: "src/A.java#A.A@2:3", name: "A", kind: "method", file: "src/A.java", lang: "java", snapshot: "current" },
      ],
      facts: [],
      defaultExports: new Map(),
      reader: new RepoReader(root),
      now: () => 0,
      limitMs: 1000,
    });
    expect(res.asked.get("src/a.ts#Box.constructor@2:3")).toContain("constructor");
    expect(res.asked.get("src/A.java#A.A@2:3")).toContain("constructor");
    expect(res.asked.get("pkg/a.py#Box.__eq__@2:5")).toContain("language can run it");
    expect(res.asked.get("app/a.rb#Box.to_s@2:3")).toContain("language can run it");
    expect(res.asked.get("src/A.java#A.close@2:3")).toContain("language can run it");
    expect(res.asked.get("pkg/a.go#T.MarshalJSON@2:1")).toContain("language can run it");
  });

  it("finds Python private __save called as _Repo__save in an unread file (12)", async () => {
    const { impact } = await buildChanged(
      {
        "pkg/repo.py": "class Repo:\n    def __save(self):\n        return 1\n",
        "pkg/z_use.py": "def run(r):\n    return r._Repo__save()\n",
      },
      { "pkg/repo.py": "class Repo:\n    def __save(self):\n        return 2\n" },
      { maxFiles: 2 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Repo.__save@"))!;
    expect(seed.unread?.files).toContain("pkg/z_use.py");
  });

  it("names an unread caller of a removed function under its base name (13)", async () => {
    const { impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": "export function goneHelper() { return 1; }\nexport function keepHelper() { return 2; }\n",
        "src/z_caller.ts": 'import { goneHelper } from "./lib";\nexport const x = goneHelper();\n',
      },
      { "src/lib.ts": "export function keepHelper() { return 2; }\n" },
      { maxFiles: 2 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("base:src/lib.ts#goneHelper@"))!;
    expect(seed.floor).toBe(true);
    expect(seed.unread?.files).toContain("src/z_caller.ts");
    expect(seed.reasons[0]).toContain("src/z_caller.ts");
  });

  it("names an unread caller of a first-hop caller in walked-through reasons without general text (14)", async () => {
    const { impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/leaf.ts": "export function leafWork() { return 1; }\n",
        "src/mid.ts": 'import { leafWork } from "./leaf";\nexport function midCaller() { return leafWork(); }\n',
        "src/z_top.ts": 'import { midCaller } from "./mid";\nexport const x = midCaller();\n',
      },
      { "src/leaf.ts": "export function leafWork() { return 2; }\n" },
      { maxFiles: 3 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#leafWork@"))!;
    expect(seed.reasons.some((r) => r.includes("callers of `midCaller`") && r.includes("src/z_top.ts"))).toBe(true);
    expect(seed.reasons.some((r) => r.includes("does not contain the symbol's name"))).toBe(false);
  });

  it("produces identical seeds and general texts in inventory mode without .git (15)", async () => {
    const files = {
      "package.json": '{"name":"app","type":"module"}\n',
      "src/lib.ts": "export function invHelper() { return 1; }\n",
      "src/z_use.ts": 'import { invHelper } from "./lib";\nexport const x = invHelper();\n',
      "src/z_other.ts": "export const y = 2;\n",
    };
    const { root, change, impact: gitImpact } = await buildChanged(
      files,
      { "src/lib.ts": "export function invHelper() { return 2; }\n" },
      { maxFiles: 2 },
    );
    // Without `base`, the changed file uses 1 parse instead of 2; cap at 1 so both builds leave the exact same 2 files unread.
    const invGraph = await buildGraph({
      repoRoot: root,
      store: null,
      maxFiles: 1,
      maxOrderMs: 0,
      files: change.changedPaths,
      inventory: Object.entries(files).map(([p, content]) => ({
        path: p,
        blob: blobId(Buffer.from(p === "src/lib.ts" ? "export function invHelper() { return 2; }\n" : content)),
      })),
    });
    const invImpact = detectImpact(invGraph, change);
    expect(invImpact.unknown.seeds).toEqual(gitImpact.unknown.seeds);
    expect(invImpact.unknown.general).toEqual(gitImpact.unknown.general);
  });

  it("never opens or names a file left out by only (16)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": "export function scopedFn() { return 1; }\n",
        "src/included_unread.ts": "export const y = 2;\n",
        "excluded/secret_use.ts": "export const x = scopedFn();\n",
      },
      { "src/lib.ts": "export function scopedFn() { return 2; }\n" },
      { only: ["package.json", "src/lib.ts", "src/included_unread.ts"], maxFiles: 2 },
    );
    expect(graph.unreadSearch?.found.get(impact.touched[0]!)).toBeUndefined();
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#scopedFn@"))!;
    expect(seed.unread).toBeUndefined();
    expect(JSON.stringify(impact)).not.toContain("secret_use.ts");
  });

  it("redacts a secret-shaped unread path in the review packet (17)", async () => {
    const secret = "sk_live_secretTokenValue123456";
    const secretPath = `src/${secret}.ts`;
    const { root, change, graph, impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/lib.ts": "export function secretCheckFn() { return 1; }\n",
        [secretPath]: 'import { secretCheckFn } from "./lib";\nexport const x = secretCheckFn();\n',
      },
      { "src/lib.ts": "export function secretCheckFn() { return 2; }\n" },
      { maxFiles: 2 },
    );
    const seed = impact.touched.find((id) => id.includes("secretCheckFn"))!;
    await writePacket({ root, repoRoot: root, graph, impact, baseSha: change.baseSha, secrets: [secret] });
    const raw = readFileSync(join(root, PACKET_DIR, `callers/${symbolKey(seed)}.json`), "utf8");
    expect(raw).not.toContain(secret);
  });

  it("skips unreadSearch on a build with no change and when loading a kept index (18)", async () => {
    const root = makeRepo({
      "package.json": '{"name":"app","type":"module"}\n',
      "src/a.ts": "export function alpha() { return 1; }\n",
      "src/b.ts": "export const b = 2;\n",
    });
    commitAll(root);
    const noChange = await buildGraph({ repoRoot: root, store: null, maxFiles: 1 });
    expect(noChange.unreadSearch).toBeUndefined();
    const fl = floorOf(noChange, { id: noChange.defsByFile.get("src/a.ts")![0]!.id, name: "alpha", file: "src/a.ts", kind: "function" }, new Set());
    expect(fl.reasons.some((r) => r.includes("of its project was not read"))).toBe(true);

    const opened = await openStore(root, { home: join(root, ".openqodex-test-home") });
    if (!opened.ok) throw new Error(opened.reason);
    await buildGraph({ repoRoot: root, store: opened.store });
    const loaded = await buildGraph({ repoRoot: root, store: opened.store });
    expect("load-index" in loaded.status.stages).toBe(true);
    expect(loaded.unreadSearch).toBeUndefined();
  });

  it("cannot settle structural interfaces (Go interface, TS interface, TS object type alias, Python Protocol) and Java interfaces (19)", async () => {
    const goCase = await buildChanged(
      {
        "go.mod": "module example.com/app\n\ngo 1.22\n",
        "pkg/log.go": "package pkg\n\ntype PrettyLogger interface {\n\tPrint(msg string)\n}\n",
        "pkg/z_impl.go": "package pkg\n\ntype Console struct{}\n\nfunc (Console) Print(msg string) {}\n",
      },
      { "pkg/log.go": "package pkg\n\ntype PrettyLogger interface { // changed\n\tPrint(msg string)\n}\n" },
      { maxFiles: 2 },
    );
    const goSeed = goCase.impact.unknown.seeds.find((s) => s.seed.includes("#PrettyLogger@"))!;
    expect(goSeed.floor).toBe(true);
    expect(goSeed.reasons[0]).toContain("structural interface");

    const pyCase = await buildChanged(
      {
        "pkg/proto.py": "from typing import Protocol\n\nclass Runner(Protocol):\n    def run(self) -> int: ...\n",
        "pkg/z_impl.py": "class Job:\n    def run(self) -> int:\n        return 1\n",
      },
      { "pkg/proto.py": "from typing import Protocol\n\nclass Runner(Protocol): # changed\n    def run(self) -> int: ...\n" },
      { maxFiles: 2 },
    );
    const pySeed = pyCase.impact.unknown.seeds.find((s) => s.seed.includes("#Runner@"))!;
    expect(pySeed.floor).toBe(true);
    expect(pySeed.reasons[0]).toContain("structural interface");

    const tsObjCase = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/types.ts": "export type LoggerShape = { log(msg: string): void };\n",
        "src/z_impl.ts": "export const impl = { log(msg: string) { return msg; } };\n",
      },
      { "src/types.ts": "export type LoggerShape = { log(msg: string): void; }; // changed\n" },
      { maxFiles: 2 },
    );
    const tsObjSeed = tsObjCase.impact.unknown.seeds.find((s) => s.seed.includes("#LoggerShape@"))!;
    expect(tsObjSeed.floor).toBe(true);
    expect(tsObjSeed.reasons[0]).toContain("structural interface");

    const javaCase = await buildChanged(
      {
        "src/Types.java": [
          "package app;",
          "public interface Greeter { String greet(String name); }",
          "public interface TwoMethods { void a(); void b(); }",
          "public interface Visitor { void visit(String a); void visit(Integer b); }",
          "public interface Printer<T> { String toString(T t); }",
          "public interface BaseDefault { default void run() {} }",
          "public interface ReAbstract extends BaseDefault { void run(); }",
          "public interface DiamX { void run(); }",
          "public interface DiamY extends DiamX { default void run() {} }",
          "public interface DiamJ extends DiamX, DiamY { void go(); }",
          "public interface LogBase { void log(String s); }",
          "public interface LogExt extends LogBase { default void log(Exception e) {} }",
          "public interface OrdX { default void step() {} }",
          "public interface OrdY extends OrdX { void step(); }",
          "public interface Ord1 extends OrdX, OrdY {}",
          "public interface Ord2 extends OrdY, OrdX {}",
          "public interface OverP { void handle(String s); }",
          "public interface OverQ extends OverP { void handle(Integer n); }",
          "public interface EqCustom { boolean equals(String s); }",
          "public interface Marker {}",
          "@Retention(RetentionPolicy.RUNTIME)",
          "public @interface Tag {",
          "  String value();",
          "}",
          "public interface ExtSub extends Runnable {}",
        ].join("\n") + "\n",
        "src/ZUse.java": "package app;\npublic class ZUse {\n  void run() {}\n}\n",
      },
      {
        "src/Types.java": [
          "package app;",
          "public interface Greeter { String greet(String name); } // 1",
          "public interface TwoMethods { void a(); void b(); } // 2",
          "public interface Visitor { void visit(String a); void visit(Integer b); } // 3",
          "public interface Printer<T> { String toString(T t); } // 4",
          "public interface BaseDefault { default void run() {} } // 5",
          "public interface ReAbstract extends BaseDefault { void run(); } // 6",
          "public interface DiamX { void run(); }",
          "public interface DiamY extends DiamX { default void run() {} }",
          "public interface DiamJ extends DiamX, DiamY { void go(); } // 7",
          "public interface LogBase { void log(String s); }",
          "public interface LogExt extends LogBase { default void log(Exception e) {} } // 8",
          "public interface OrdX { default void step() {} }",
          "public interface OrdY extends OrdX { void step(); }",
          "public interface Ord1 extends OrdX, OrdY {} // 9",
          "public interface Ord2 extends OrdY, OrdX {} // 10",
          "public interface OverP { void handle(String s); }",
          "public interface OverQ extends OverP { void handle(Integer n); } // 11",
          "public interface EqCustom { boolean equals(String s); } // 12",
          "public interface Marker {} // 13",
          "@Retention(RetentionPolicy.RUNTIME) // 14",
          "public @interface Tag {",
          "  String value();",
          "}",
          "public interface ExtSub extends Runnable {} // 15",
        ].join("\n") + "\n",
      },
      { maxFiles: 1 },
    );
    const seedOf = (name: string) => javaCase.impact.unknown.seeds.find((s) => s.seed.includes(`#${name}@`))!;
    expect(seedOf("Greeter").reasons[0]).toContain("Java functional interface");
    expect(seedOf("TwoMethods").reasons.some((r) => r.includes("lambda"))).toBe(false);
    expect(seedOf("Visitor").reasons.some((r) => r.includes("lambda"))).toBe(false);
    expect(seedOf("Printer").reasons[0]).toContain("Java functional interface");
    expect(seedOf("ReAbstract").reasons[0]).toContain("abstract method count could not be settled");
    expect(seedOf("DiamJ").reasons[0]).toContain("abstract method count could not be settled");
    expect(seedOf("LogExt").reasons[0]).toContain("abstract method count could not be settled");
    expect(seedOf("Ord1").reasons[0]).toContain("abstract method count could not be settled");
    expect(seedOf("Ord2").reasons[0]).toEqual(seedOf("Ord1").reasons[0]);
    expect(seedOf("OverQ").reasons[0]).toContain("abstract method count could not be settled");
    expect(seedOf("EqCustom").reasons[0]).toContain("abstract method count could not be settled");
    expect(seedOf("Marker").reasons.some((r) => r.includes("lambda"))).toBe(false);
    expect(seedOf("Tag").reasons.some((r) => r.includes("lambda"))).toBe(false);
    expect(seedOf("ExtSub").reasons[0]).toContain("super-interfaces could not all be checked");
  });

  it("searches non-JS methods named default instead of dropping them (20)", async () => {
    const { impact } = await buildChanged(
      {
        "pkg/enc.py": "class CustomEncoder:\n    def default(self, obj):\n        return str(obj)\n",
        "pkg/z_use.py": "def run(enc, x):\n    return enc.default(x)\n",
      },
      { "pkg/enc.py": "class CustomEncoder:\n    def default(self, obj):\n        return repr(obj)\n" },
      { maxFiles: 1 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#CustomEncoder.default@"))!;
    expect(seed.floor).toBe(true);
    expect(seed.unread?.files).toContain("pkg/z_use.py");
  });

  it("treats a symbol with an unsearchable renamed export as unsettled (21)", async () => {
    const { impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/a.ts": "export function queryItem() { return 1; }\n",
        "src/barrel.ts": 'export { queryItem as $ } from "./a";\n',
        "src/z_unread.ts": 'import { $ } from "./barrel";\nexport const x = $();\n',
      },
      { "src/a.ts": "export function queryItem() { return 2; }\n" },
      { maxFiles: 3 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#queryItem@"))!;
    expect(seed.floor).toBe(true);
    expect(seed.reasons[0]).toContain("cannot rule");
  });

  it("does not leak JS export aliases (default or renamed) onto same-named non-JS symbols (22)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "go.mod": "module example.com/app\n\ngo 1.22\n",
        "package.json": '{"name":"app","type":"module"}\n',
        "a/cfg.go": "package a\n\nfunc Config() int { return 1 }\n",
        "b_web/index.ts": "const Config = 1;\nexport { Config as default, Config as Settings };\n",
        "z/other.go": "package z\n\nfunc Pick(n int) int {\n\tSettings := n\n\tswitch Settings {\n\tdefault:\n\t\treturn 0\n\t}\n}\n",
      },
      { "a/cfg.go": "package a\n\nfunc Config() int { return 2 }\n" },
      { maxFiles: 3, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toEqual(["z/other.go"]);
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Config@"))!;
    expect(seed.floor).toBe(true);
    expect(seed.unread).toBeUndefined();
    const seedGen = (seed.general ?? []).map((i) => impact.unknown.general?.[i] ?? "");
    expect(seedGen.some((g) => g.includes("does not contain") || g.includes("none of the"))).toBe(true);
  });

  it("warns per symbol and in frameworks when a Rails routes file is unread (23)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
        "bin/rails": "#!/usr/bin/env ruby\n",
        "app/controllers/orders_controller.rb": "class OrdersController < ApplicationController\n  def index\n    @orders = []\n  end\nend\n",
        "config/routes.rb": "Rails.application.routes.draw do\n  resources :orders\nend\n",
      },
      {
        "app/controllers/orders_controller.rb": "class OrdersController < ApplicationController\n  def index\n    @orders = [1]\n  end\nend\n",
      },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toContain("config/routes.rb");
    expect(impact.frameworks?.unknown.some((u) => u.file === "config/routes.rb" && u.cause === "file-not-parsed")).toBe(true);
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#OrdersController.index@"))!;
    expect(seed.floor).toBe(true);
    expect(seed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(true);
    const md = renderImpactBlock(impact);
    expect(md).not.toContain("the graph found no place to check beyond the general limits below");
  });

  it("finds unread Python callers through an alias named default (24)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "pkg/a.py": "def save_item(x):\n    return x\n",
        "pkg/b.py": "from pkg.a import save_item as default\n",
        "pkg/z_unread.py": "from pkg.b import default\n\ndef run():\n    return default(1)\n",
      },
      { "pkg/a.py": "def save_item(x):\n    return x + 1\n" },
      { maxFiles: 3, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toEqual(["pkg/z_unread.py"]);
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#save_item@"))!;
    expect(seed.unread?.files).toContain("pkg/z_unread.py");
  });

  it("does not blame an unrelated JS symbol when another file re-exports a same-named symbol as default (25)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/a.ts": "export function save() { return 1; }\n",
        "src/b.ts": "export function save() { return 2; }\n",
        "src/c_reexport.ts": 'export { save as default } from "./b";\n',
        "src/z_unread.ts": "export const other = 1;\n",
      },
      {
        "src/a.ts": "export function save() { return 10; }\n",
        "src/b.ts": "export function save() { return 20; }\n",
      },
      { maxFiles: 5, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toEqual(["src/z_unread.ts"]);
    const seedA = impact.unknown.seeds.find((s) => s.seed.startsWith("src/a.ts#save@"))!;
    const seedB = impact.unknown.seeds.find((s) => s.seed.startsWith("src/b.ts#save@"))!;
    expect(seedB.reasons[0]).toContain("it is a default export");
    expect(seedA.reasons.some((r) => r.includes("default export"))).toBe(false);
  });

  it("requires exact punctuation for Ruby names like active? instead of matching plain active (26)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "lib/user.rb": "class User\n  def active?\n    true\n  end\nend\n",
        "lib/z_plain.rb": "def check\n  active = 1\n  active\nend\n",
        "lib/z_real.rb": "def check(u)\n  u.active?\nend\n",
      },
      { "lib/user.rb": "class User\n  def active?\n    false\n  end\nend\n" },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file).sort()).toEqual(["lib/z_plain.rb", "lib/z_real.rb"]);
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#User.active?@"))!;
    expect(seed.unread?.files).toEqual(["lib/z_real.rb"]);
    expect(seed.unread?.files).not.toContain("lib/z_plain.rb");
  });

  it("reports skipped files on unsettled symbols and scopes cross-language unread counts (27)", async () => {
    const { impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/a.ts": "export default function greetDef() { return 1; }\nexport function namedFn() { return 2; }\n",
        "src/z_hit.ts": "export const x = namedFn();\n",
        "py/pyproject.toml": '[project]\nname = "py"\n',
        "py/z_other.py": "def helper():\n    return 1\n",
      },
      { "src/a.ts": "export default function greetDef() { return 10; }\nexport function namedFn() { return 20; }\n" },
      { maxFiles: 2, maxOrderMs: 0, maxSearchMs: 0 },
    );
    const defSeed = impact.unknown.seeds.find((s) => s.seed.includes("#greetDef@"))!;
    const defGen = (defSeed.general ?? []).map((i) => impact.unknown.general?.[i] ?? "");
    expect(defSeed.reasons[0]).toContain("file that can reach it was not read");
    expect(defGen.some((g) => g.includes("not searched") && g.includes("over the search's time limit"))).toBe(true);

    const hitCase = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/a.ts": "export function namedFn() { return 2; }\n",
        "src/z_hit.ts": "export const x = namedFn();\n",
        "py/pyproject.toml": '[project]\nname = "py"\n',
        "py/z_other.py": "def helper():\n    return 1\n",
      },
      { "src/a.ts": "export function namedFn() { return 20; }\n" },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    const namedSeed = hitCase.impact.unknown.seeds.find((s) => s.seed.includes("#namedFn@"))!;
    expect(namedSeed.reasons[0]).toContain("unread file that can reach it");
  });

  it("keeps base-version barrel renames when the barrel changes or removes them in the same PR (28)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/a.ts": "export function origFoo() { return 1; }\n",
        "src/barrel.ts": 'export { origFoo as barAlias } from "./a";\n',
        "src/z_unread.ts": 'import { barAlias } from "./barrel";\nexport const x = barAlias();\n',
      },
      {
        "src/a.ts": "export function otherFn() { return 2; }\n",
        "src/barrel.ts": 'export { otherFn } from "./a";\n',
      },
      { maxFiles: 4, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toEqual(["src/z_unread.ts"]);
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#origFoo@"))!;
    expect(seed.unread?.files).toContain("src/z_unread.ts");
  });

  it("does not leak same-file default export to a JS class method or through shadowed export * (29)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "package.json": '{"name":"app","type":"module"}\n',
        "src/a.ts": "export default function save() { return 1; }\nexport class Store { save() { return 2; } }\n",
        "src/base.ts": "export function helper() { return 1; }\n",
        "src/mid.ts": 'export * from "./base";\nexport function helper() { return 2; }\nexport default helper;\n',
        "src/z_unread.ts": "export const x = 1;\n",
      },
      {
        "src/a.ts": "export default function save() { return 10; }\nexport class Store { save() { return 20; } }\n",
        "src/base.ts": "export function helper() { return 10; }\n",
      },
      { maxFiles: 5, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toEqual(["src/z_unread.ts"]);
    const fnSeed = impact.unknown.seeds.find((s) => s.seed.includes("src/a.ts#save@"))!;
    const methodSeed = impact.unknown.seeds.find((s) => s.seed.includes("src/a.ts#Store.save@"))!;
    const baseHelper = impact.unknown.seeds.find((s) => s.seed.includes("src/base.ts#helper@"))!;
    expect(fnSeed.reasons[0]).toContain("it is a default export");
    expect(methodSeed.reasons.some((r) => r.includes("default export"))).toBe(false);
    expect(baseHelper.reasons.some((r) => r.includes("default export"))).toBe(false);
  });

  it("matches Ruby setters on =, compound assignments, and multiple assignment, while rejecting == and => (30)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v\n  end\nend\n",
        "lib/z_eq.rb": "def f(u); u.total = 1; end\n",
        "lib/z_plus.rb": "def f(u); u.total += 1; end\n",
        "lib/z_or.rb": "def f(u); u.total ||= 0; end\n",
        "lib/z_multi.rb": "def f(u, o); u.total, o.x = 1, 2; end\n",
        "lib/z_cmp.rb": "def f(u); u.total == 1; end\n",
        "lib/z_hash.rb": "def f(total); { total => 1 }; end\n",
      },
      { "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v + 1\n  end\nend\n" },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.length).toBe(6);
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Account.total=@"))!;
    const files = [...(seed.unread?.files ?? [])].sort();
    expect(files).toEqual(["lib/z_eq.rb", "lib/z_multi.rb", "lib/z_or.rb", "lib/z_plus.rb"]);
  });

  it("keeps Rails engines detected as engines when config/routes.rb is unread and warns on Rails concerns (31)", async () => {
    // 31a: When engine.rb and config/routes.rb are both unread, fallback still warns on controller actions,
    // and an unrelated lib/search/engine.rb does NOT disable Rails detection.
    const unreadEng = await buildChanged(
      {
        "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
        "engines/billing/lib/billing/engine.rb": "module Billing\n  class Engine < ::Rails::Engine\n  end\nend\n",
        "engines/billing/app/controllers/billing/invoices_controller.rb": "class Billing::InvoicesController < ApplicationController\n  def index\n    []\n  end\nend\n",
        "engines/billing/config/routes.rb": "Billing::Engine.routes.draw do\n  resources :invoices\nend\n",
      },
      {
        "engines/billing/app/controllers/billing/invoices_controller.rb": "class Billing::InvoicesController < ApplicationController\n  def index\n    [1]\n  end\nend\n",
      },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    expect(unreadEng.graph.status.notRead.map((n) => n.file)).toContain("engines/billing/config/routes.rb");
    const invSeed = unreadEng.impact.unknown.seeds.find((s) => s.seed.includes("#Billing::InvoicesController.index@") || s.seed.includes("#InvoicesController.index@"))!;
    expect(invSeed.reasons.some((r) => r.includes("engines/billing/config/routes.rb"))).toBe(true);

    const plainEngineFile = await buildChanged(
      {
        "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
        "lib/search/engine.rb": "module Search\n  class Engine\n  end\nend\n",
        "app/controllers/posts_controller.rb": "class PostsController < ApplicationController\n  def index\n    []\n  end\nend\n",
        "config/routes.rb": "Rails.application.routes.draw do\n  resources :posts\nend\n",
      },
      {
        "app/controllers/posts_controller.rb": "class PostsController < ApplicationController\n  def index\n    [1]\n  end\nend\n",
      },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    expect(plainEngineFile.graph.status.notRead.map((n) => n.file)).toContain("config/routes.rb");
    const postSeed = plainEngineFile.impact.unknown.seeds.find((s) => s.seed.includes("#PostsController.index@"))!;
    expect(postSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(true);

    // 31b: When engine.rb is read (changed) and config/routes.rb is unread, Billing::Engine keeps its engine name (not "the Rails application").
    const readEng = await buildChanged(
      {
        "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
        "engines/billing/lib/billing/engine.rb": "module Billing\n  class Engine < ::Rails::Engine\n  end\nend\n",
        "engines/billing/config/routes.rb": "Billing::Engine.routes.draw do\n  resources :invoices\nend\n",
      },
      {
        "engines/billing/lib/billing/engine.rb": "module Billing\n  class Engine < ::Rails::Engine # changed\n  end\nend\n",
      },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    expect(readEng.graph.status.notRead.map((n) => n.file)).toContain("engines/billing/config/routes.rb");
    expect(readEng.graph.frameworks?.apps.find((a) => a.root === "engines/billing")?.name).toBe("Billing::Engine");

    // 31c: Rails concern included by a controller with NO own public methods still gets the unread config/routes.rb warning.
    const concernCase = await buildChanged(
      {
        "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
        "app/controllers/concerns/crud.rb": "module Crud\n  def show\n    1\n  end\nend\n",
        "app/controllers/orders_controller.rb": "class OrdersController < ApplicationController\n  include Crud\n  private\n  def helper_only\n    0\n  end\nend\n",
        "config/routes.rb": "Rails.application.routes.draw do\n  resources :orders\nend\n",
      },
      {
        "app/controllers/concerns/crud.rb": "module Crud\n  def show\n    2\n  end\nend\n",
      },
      { maxFiles: 3, maxOrderMs: 0 },
    );
    expect(concernCase.graph.status.notRead.map((n) => n.file)).toContain("config/routes.rb");
    const showSeed = concernCase.impact.unknown.seeds.find((s) => s.seed.includes("#Crud.show@"))!;
    expect(showSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(true);
  });

  it("warns Django subclass views, baseless mixins, and stacked @action methods when urls.py is unread without flagging plain classes or helper calls (32)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "requirements.txt": "django==5.0\ndjangorestframework==3.15\n",
        "proj/settings.py": 'INSTALLED_APPS = ["app"]\nROOT_URLCONF = "proj.urls"\n',
        "app/views.py": [
          "from rest_framework.decorators import action",
          "class Cache:",
          "    def get(self, key):",
          "        return key",
          "class BulkListMixin:",
          "    def list(self, request):",
          "        return []",
          "    @action(detail=False)",
          "    def bulk_export(self, request):",
          "        return []",
          "class OrderViewSet(BulkListMixin, BaseViewSet):",
          "    @extend_schema(summary='archive')",
          "    @action(detail=True)",
          "    def archive(self, request):",
          "        self.registry.action('x')",
          "        return None",
          "    def helper(self):",
          "        return 1",
        ].join("\n") + "\n",
        "proj/urls.py": "urlpatterns = []\n",
      },
      {
        "app/views.py": [
          "from rest_framework.decorators import action",
          "class Cache:",
          "    def get(self, key):",
          "        return str(key)",
          "class BulkListMixin:",
          "    def list(self, request):",
          "        return [1]",
          "    @action(detail=False)",
          "    def bulk_export(self, request):",
          "        return [1]",
          "class OrderViewSet(BulkListMixin, BaseViewSet):",
          "    @extend_schema(summary='archive')",
          "    @action(detail=True)",
          "    def archive(self, request):",
          "        self.registry.action('x')",
          "        return True",
          "    def helper(self):",
          "        return 2",
        ].join("\n") + "\n",
      },
      { maxFiles: 3, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toContain("proj/urls.py");
    const cacheSeed = impact.unknown.seeds.find((s) => s.seed.includes("#Cache.get@"))!;
    const mixinListSeed = impact.unknown.seeds.find((s) => s.seed.includes("#BulkListMixin.list@"))!;
    const mixinExportSeed = impact.unknown.seeds.find((s) => s.seed.includes("#BulkListMixin.bulk_export@"))!;
    const archiveSeed = impact.unknown.seeds.find((s) => s.seed.includes("#OrderViewSet.archive@"))!;
    const helperSeed = impact.unknown.seeds.find((s) => s.seed.includes("#OrderViewSet.helper@"))!;
    expect(cacheSeed.reasons.some((r) => r.includes("proj/urls.py"))).toBe(false);
    expect(helperSeed.reasons.some((r) => r.includes("proj/urls.py"))).toBe(false);
    expect(mixinListSeed.reasons[0]).toContain("proj/urls.py");
    expect(mixinExportSeed.reasons[0]).toContain("proj/urls.py");
    expect(archiveSeed.reasons[0]).toContain("proj/urls.py");
  });

  it("keeps deleted JS barrel aliases and shadows export * with export { default as helper } (33)", async () => {
    // 33a: Deleted barrel file still preserves renamed alias `barAlias` for changed `foo`.
    const delDir = makeRepo({
      "package.json": '{"name":"t"}\n',
      "src/a.ts": "export function foo() { return 1; }\n",
      "src/barrel.ts": 'export { foo as barAlias } from "./a";\n',
      "src/z_unread.ts": 'import { barAlias } from "./barrel";\nexport const v = barAlias();\n',
    });
    commitAll(delDir);
    writeFiles(delDir, { "src/a.ts": "export function foo() { return 2; }\n" });
    unlinkSync(join(delDir, "src/barrel.ts"));
    const change = await getChange({ repoRoot: delDir, scope: { uncommitted: true }, exclude: [] });
    const graph = await buildGraph({ repoRoot: delDir, store: null, files: change.changedPaths, base: { sha: change.baseSha, files: change.files }, maxFiles: 3, maxOrderMs: 0 });
    const impact = detectImpact(graph, change);
    expect(graph.status.notRead.map((n) => n.file)).toContain("src/z_unread.ts");
    const fooSeed = impact.unknown.seeds.find((s) => s.seed.includes("#foo@"))!;
    expect(fooSeed.unread?.files).toContain("src/z_unread.ts");

    // 33b: `export { default as helper } from "./other"` shadows `export * from "./a"` for `helper`.
    const shadow = await buildChanged(
      {
        "package.json": '{"name":"t"}\n',
        "src/a.ts": "export function helper() { return 1; }\n",
        "src/other.ts": "export default function otherFn() { return 9; }\n",
        "src/barrel.ts": 'export * from "./a";\nexport { default as helper } from "./other";\n',
        "src/re.ts": 'import { helper } from "./barrel";\nexport default helper;\n',
        "src/z_unread.ts": "export const x = 1;\n",
      },
      {
        "src/a.ts": "export function helper() { return 2; }\n",
      },
      { maxFiles: 4, maxOrderMs: 0 },
    );
    expect(shadow.graph.status.notRead.map((n) => n.file)).toContain("src/z_unread.ts");
    const helperSeed = shadow.impact.unknown.seeds.find((s) => s.seed.includes("#helper@"))!;
    expect(helperSeed.reasons.some((r) => r.includes("default export"))).toBe(false);
  });

  it("rejects Ruby regex match and call-argument assignments while keeping grouped multiple assignment (34)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v\n  end\nend\n",
        "lib/z_regex.rb": "def a(u)\n  u.total =~ /123/\nend\n",
        "lib/z_call.rb": "def b(u)\n  log(u.total, x = 1)\nend\n",
        "lib/z_puts.rb": "def c(u)\n  puts u.total, x = 1\nend\n",
        "lib/z_group.rb": "def d(u, o)\n  (u.total, o.x) = 1, 2\nend\n",
      },
      { "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v + 1\n  end\nend\n" },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.length).toBe(4);
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Account.total=@"))!;
    expect(seed.unread?.files).toEqual(["lib/z_group.rb"]);
  });

  it("does not emit a cross-file route-dispatch warning for unread Next.js route files (35)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "package.json": '{"name":"web","dependencies":{"next":"15.0.0"}}\n',
        "app/api/alpha/route.ts": "export async function GET() { return new Response('a'); }\n",
        "app/api/zeta/route.ts": "export async function POST() { return new Response('z'); }\n",
      },
      {
        "app/api/alpha/route.ts": "export async function GET() { return new Response('a2'); }\n",
      },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toContain("app/api/zeta/route.ts");
    const getSeed = impact.unknown.seeds.find((s) => s.seed.includes("#GET@"))!;
    expect(getSeed.reasons.some((r) => r.includes("framework route file"))).toBe(false);
    expect(getSeed.reasons.some((r) => r.includes("app/api/zeta/route.ts"))).toBe(false);
  });

  it("never leaks unread Django or Rails route warnings onto Next.js handlers in a mixed repo (36)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "package.json": '{"name":"web","dependencies":{"next":"15.0.0"}}\n',
        "requirements.txt": "django==5.0\n",
        "proj/settings.py": 'INSTALLED_APPS = ["app"]\nROOT_URLCONF = "proj.urls"\n',
        "app/api/alpha/route.ts": "export async function GET() { return new Response('a'); }\n",
        "proj/urls.py": "urlpatterns = []\n",
      },
      {
        "app/api/alpha/route.ts": "export async function GET() { return new Response('a2'); }\n",
      },
      { maxFiles: 3, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toContain("proj/urls.py");
    const getSeed = impact.unknown.seeds.find((s) => s.seed.includes("#GET@"))!;
    expect(getSeed.reasons.some((r) => r.includes("proj/urls.py"))).toBe(false);
  });

  it("excludes private Rails controller/concern methods while covering nested modules and deleted controllers (37)", async () => {
    // 37a: Nested concern `Api::Crud` (public `show` warns, private `load_it` does NOT) + removed private controller method does NOT warn.
    const nested = await buildChanged(
      {
        "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
        "app/controllers/concerns/crud.rb": [
          "module Api",
          "  module Crud",
          "    def show",
          "      1",
          "    end",
          "    private",
          "    def load_it",
          "      2",
          "    end",
          "  end",
          "end",
        ].join("\n") + "\n",
        "app/controllers/api/orders_controller.rb": [
          "module Api",
          "  class OrdersController < ApplicationController",
          "    include Api::Crud",
          "    private",
          "    def secret",
          "      9",
          "    end",
          "  end",
          "end",
        ].join("\n") + "\n",
        "config/routes.rb": "Rails.application.routes.draw do\n  resources :orders\nend\n",
      },
      {
        "app/controllers/concerns/crud.rb": [
          "module Api",
          "  module Crud",
          "    def show",
          "      10",
          "    end",
          "    private",
          "    def load_it",
          "      20",
          "    end",
          "  end",
          "end",
        ].join("\n") + "\n",
        "app/controllers/api/orders_controller.rb": [
          "module Api",
          "  class OrdersController < ApplicationController",
          "    include Api::Crud",
          "  end",
          "end",
        ].join("\n") + "\n",
      },
      { maxFiles: 4, maxOrderMs: 0 },
    );
    expect(nested.graph.status.notRead.map((n) => n.file)).toContain("config/routes.rb");
    const showSeed = nested.impact.unknown.seeds.find((s) => s.seed.includes("Crud.show@"))!;
    const loadSeed = nested.impact.unknown.seeds.find((s) => s.seed.includes("Crud.load_it@"))!;
    const secretSeed = nested.impact.unknown.seeds.find((s) => s.seed.includes("OrdersController.secret@"))!;
    expect(showSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(true);
    expect(loadSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(false);
    expect(secretSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(false);

    // 37b: Deleting an entire Rails controller file still warns on its removed public action.
    const delCtrl = makeRepo({
      "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
      "app/controllers/orders_controller.rb": "class OrdersController < ApplicationController\n  def index\n    []\n  end\n  private\n  def hidden\n    0\n  end\nend\n",
      "config/routes.rb": "Rails.application.routes.draw do\n  resources :orders\nend\n",
    });
    commitAll(delCtrl);
    unlinkSync(join(delCtrl, "app/controllers/orders_controller.rb"));
    const change = await getChange({ repoRoot: delCtrl, scope: { uncommitted: true }, exclude: [] });
    const graph = await buildGraph({ repoRoot: delCtrl, store: null, files: change.changedPaths, base: { sha: change.baseSha, files: change.files }, maxFiles: 1, maxOrderMs: 0 });
    const impact = detectImpact(graph, change);
    expect(graph.status.notRead.map((n) => n.file)).toContain("config/routes.rb");
    const idxSeed = impact.unknown.seeds.find((s) => s.seed.includes("OrdersController.index@"))!;
    const hidSeed = impact.unknown.seeds.find((s) => s.seed.includes("OrdersController.hidden@"))!;
    expect(idxSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(true);
    expect(hidSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(false);
  });

  it("follows unchanged export * intermediaries to a deleted JS target file (38)", async () => {
    const dir = makeRepo({
      "package.json": '{"name":"t"}\n',
      "src/a.ts": "export function foo() { return 1; }\n",
      "src/mid.ts": 'export * from "./a";\n',
      "src/barrel.ts": 'export { foo as barAlias } from "./mid";\n',
      "src/z_unread.ts": 'import { barAlias } from "./barrel";\nexport const v = barAlias();\n',
    });
    commitAll(dir);
    unlinkSync(join(dir, "src/a.ts"));
    const change = await getChange({ repoRoot: dir, scope: { uncommitted: true }, exclude: [] });
    const graph = await buildGraph({ repoRoot: dir, store: null, files: change.changedPaths, base: { sha: change.baseSha, files: change.files }, maxFiles: 3, maxOrderMs: 0 });
    const impact = detectImpact(graph, change);
    expect(graph.status.notRead.map((n) => n.file)).toContain("src/z_unread.ts");
    const fooSeed = impact.unknown.seeds.find((s) => s.seed.includes("#foo@"))!;
    expect(fooSeed.unread?.files).toContain("src/z_unread.ts");
  });

  it("matches all valid Ruby multi-assignment forms (quoted keys, arithmetic index, blocks, calls on receiver) while rejecting non-setters (39)", async () => {
    const { graph, impact } = await buildChanged(
      {
        "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v\n  end\nend\n",
        "lib/z_q1.rb": 'def f(u, h); u.total, h["k"] = 1, 2; end\n',
        "lib/z_q2.rb": "def f(u, h); u.total, h['k'] = 1, 2; end\n",
        "lib/z_idx.rb": "def f(u, a, i); u.total, a[i + 1] = 1, 2; end\n",
        "lib/z_neg.rb": "def f(u, a); u.total, a[-1] = 1, 2; end\n",
        "lib/z_blk.rb": "def f(xs, u); xs.each { |a, b| u.total, b = 1, 2 }; end\n",
        "lib/z_then.rb": "def f(ok, u); if ok then u.total, y = 1, 2 end; end\n",
        "lib/z_do.rb": "def f(xs, u); xs.each do |a, b| u.total, y = 1, 2 end; end\n",
        "lib/z_recv1.rb": "def f(); user(1).total, y = 1, 2; end\n",
        "lib/z_recv2.rb": 'def f(users); users["a"].total, y = 1, 2; end\n',
        "lib/z_bang.rb": "def f(a); a.b!.total, y = 1, 2; end\n",
        "lib/z_puts_ivar.rb": "def f(); puts @u.total, x = 1; end\n",
        "lib/z_bang_cmd.rb": "def f(u); log! u.total, x = 1; end\n",
        "lib/z_call_arg.rb": "def f(u); log(u.total, x = 1); end\n",
        "lib/z_regex.rb": "def f(u); u.total =~ /123/; end\n",
      },
      { "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v + 1\n  end\nend\n" },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    expect(graph.status.notRead.length).toBe(14);
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Account.total=@"))!;
    expect([...(seed.unread?.files ?? [])].sort()).toEqual([
      "lib/z_bang.rb",
      "lib/z_blk.rb",
      "lib/z_do.rb",
      "lib/z_idx.rb",
      "lib/z_neg.rb",
      "lib/z_q1.rb",
      "lib/z_q2.rb",
      "lib/z_recv1.rb",
      "lib/z_recv2.rb",
      "lib/z_then.rb",
    ]);
  });

  it("stays linear on minified one-line files, skips FastAPI subclass methods, excludes Rails static methods, and warns on deleted controller + concern (40)", async () => {
    // 40a: 256 KB single-line minified file AND 2 MB many-line file without `=` stay linear O(n).
    const bigMinified = "var a=1;total,b==1;".repeat(13500) + "\n";
    const bigNoEq = "call(u.total, other)\n".repeat(100000);
    const t0 = Date.now();
    const perf = await buildChanged(
      {
        "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v\n  end\nend\n",
        "public/z_min.js": bigMinified,
        "public/z_noeq.rb": bigNoEq,
      },
      { "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v + 1\n  end\nend\n" },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    const elapsed = Date.now() - t0;
    expect(perf.graph.status.stages.unread ?? 0).toBeLessThan(150);
    expect(elapsed).toBeLessThan(3000);

    // 40a2: Sound on `;` inside string, `%q{#}`, >512 chars after/before call, while rejecting unclosed string/comment quotes like `log("sum(total)")`.
    const longPad = "x".repeat(600);
    const soundLong = await buildChanged(
      {
        "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v\n  end\nend\n",
        "lib/z_semi_str.rb": "def f(cfg, y); cfg['a; b = c'].total, y = 1, 2; end\n",
        "lib/z_pct_hash.rb": "def f(u, y); mark = %q{#}; u.total, y = 1, 2; end\n",
        "lib/z_long_after.rb": `def f(u, h); u.total, h["${longPad}"] = 1, 2; end\n`,
        "lib/z_long_before.rb": `def f(u, y); s = "${longPad}"; (u.total, y) = 1, 2; end\n`,
        "lib/z_str_false.rb": `def f(); log("sum(total)")\n# ${longPad}\nother = 1\nend\n`,
      },
      { "lib/acc.rb": "class Account\n  def total=(v)\n    @t = v + 1\n  end\nend\n" },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    const longSeed = soundLong.impact.unknown.seeds.find((s) => s.seed.includes("#Account.total=@"))!;
    expect([...(longSeed.unread?.files ?? [])].sort()).toEqual([
      "lib/z_long_after.rb",
      "lib/z_long_before.rb",
      "lib/z_pct_hash.rb",
      "lib/z_semi_str.rb",
    ]);

    // 40b: FastAPI route-handler method named `get` on a subclass does NOT receive a Django urls.py warning.
    const mixed = await buildChanged(
      {
        "requirements.txt": "django==5.0\nfastapi==0.115\n",
        "proj/settings.py": 'INSTALLED_APPS = ["app"]\nROOT_URLCONF = "proj.urls"\n',
        "api/cbv.py": [
          "from fastapi import FastAPI",
          "app = FastAPI()",
          "class Base:",
          "    pass",
          "class ItemView(Base):",
          "    @app.get('/items')",
          "    def get(self):",
          "        return []",
        ].join("\n") + "\n",
        "proj/urls.py": "urlpatterns = []\n",
      },
      {
        "api/cbv.py": [
          "from fastapi import FastAPI",
          "app = FastAPI()",
          "class Base:",
          "    pass",
          "class ItemView(Base):",
          "    @app.get('/items')",
          "    def get(self):",
          "        return [1]",
        ].join("\n") + "\n",
      },
      { maxFiles: 3, maxOrderMs: 0 },
    );
    expect(mixed.graph.status.notRead.map((n) => n.file)).toContain("proj/urls.py");
    const faSeed = mixed.impact.unknown.seeds.find((s) => s.seed.includes("#ItemView.get@"))!;
    expect(faSeed.reasons.some((r) => r.includes("proj/urls.py"))).toBe(false);

    // 40c: Deleting a Rails controller + included concern together still warns on public concern actions,
    // excludes static singleton `def self.helper`, and NEVER matches an unrelated namespaced `Reports::Crud`.
    const delBoth = makeRepo({
      "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
      "app/controllers/concerns/crud.rb": "module Crud\n  def show\n    1\n  end\n  private\n  def hide\n    0\n  end\nend\n",
      "lib/reports/crud.rb": "module Reports\n  module Crud\n    def show\n      99\n    end\n  end\nend\n",
      "app/controllers/orders_controller.rb": "class OrdersController < ApplicationController\n  include Crud\n  def self.helper\n    42\n  end\nend\n",
      "config/routes.rb": "Rails.application.routes.draw do\n  resources :orders\nend\n",
    });
    commitAll(delBoth);
    unlinkSync(join(delBoth, "app/controllers/concerns/crud.rb"));
    unlinkSync(join(delBoth, "app/controllers/orders_controller.rb"));
    writeFiles(delBoth, { "lib/reports/crud.rb": "module Reports\n  module Crud\n    def show\n      100\n    end\n  end\nend\n" });
    const change = await getChange({ repoRoot: delBoth, scope: { uncommitted: true }, exclude: [] });
    const graph = await buildGraph({ repoRoot: delBoth, store: null, files: change.changedPaths, base: { sha: change.baseSha, files: change.files }, maxFiles: 4, maxOrderMs: 0 });
    const impact = detectImpact(graph, change);
    expect(graph.status.notRead.map((n) => n.file)).toContain("config/routes.rb");
    const showSeed = impact.unknown.seeds.find((s) => s.seed.includes("app/controllers/concerns/crud.rb#Crud.show@"))!;
    const hideSeed = impact.unknown.seeds.find((s) => s.seed.includes("app/controllers/concerns/crud.rb#Crud.hide@"))!;
    const staticSeed = impact.unknown.seeds.find((s) => s.seed.includes("OrdersController.helper@"))!;
    const unrelatedSeed = impact.unknown.seeds.find((s) => s.seed.includes("lib/reports/crud.rb#Reports::Crud.show@"))!;
    expect(showSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(true);
    expect(hideSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(false);
    expect(staticSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(false);
    expect(unrelatedSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(false);
  });

  it("handles compact Rails controller namespaces, superclass-nested concerns, and superclass qualifier scope (41)", async () => {
    // 41a: Compact `class Api::OrdersController; include Crud` with both root `Crud` and `Api::Crud`
    // still warns on deleted root `Crud#show`.
    const compact = makeRepo({
      "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
      "app/controllers/concerns/crud.rb": "module Crud\n  def show\n    1\n  end\nend\n",
      "app/controllers/concerns/api/crud.rb": "module Api\n  module Crud\n    def show\n      2\n    end\n  end\nend\n",
      "app/controllers/api/orders_controller.rb": "class Api::OrdersController < ApplicationController\n  include Crud\nend\n",
      "config/routes.rb": "Rails.application.routes.draw do\n  resources :orders\nend\n",
    });
    commitAll(compact);
    unlinkSync(join(compact, "app/controllers/concerns/crud.rb"));
    const c1 = await getChange({ repoRoot: compact, scope: { uncommitted: true }, exclude: [] });
    const g1 = await buildGraph({ repoRoot: compact, store: null, files: c1.changedPaths, base: { sha: c1.baseSha, files: c1.files }, maxFiles: 3, maxOrderMs: 0 });
    const i1 = detectImpact(g1, c1);
    expect(g1.status.notRead.map((n) => n.file)).toContain("config/routes.rb");
    const rootCrudSeed = i1.unknown.seeds.find((s) => s.seed.includes("app/controllers/concerns/crud.rb#Crud.show@"))!;
    expect(rootCrudSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(true);

    // 41b: Superclass-nested concern `Admin::BaseController::Auth` included by `OrdersController < Admin::BaseController` warns when deleted.
    const supNested = makeRepo({
      "Gemfile": 'source "https://rubygems.org"\ngem "rails"\n',
      "app/controllers/admin/base_controller.rb": "module Admin\n  class BaseController < ApplicationController\n  end\nend\n",
      "app/controllers/concerns/admin_auth.rb": "module Admin\n  class BaseController\n    module Auth\n      def show\n        1\n      end\n    end\n  end\nend\n",
      "app/controllers/orders_controller.rb": "class OrdersController < Admin::BaseController\n  include Auth\nend\n",
      "config/routes.rb": "Rails.application.routes.draw do\n  resources :orders\nend\n",
    });
    commitAll(supNested);
    unlinkSync(join(supNested, "app/controllers/concerns/admin_auth.rb"));
    const c2 = await getChange({ repoRoot: supNested, scope: { uncommitted: true }, exclude: [] });
    const g2 = await buildGraph({ repoRoot: supNested, store: null, files: c2.changedPaths, base: { sha: c2.baseSha, files: c2.files }, maxFiles: 3, maxOrderMs: 0 });
    const i2 = detectImpact(g2, c2);
    expect(g2.status.notRead.map((n) => n.file)).toContain("config/routes.rb");
    const authSeed = i2.unknown.seeds.find((s) => s.seed.includes("admin_auth.rb#") && s.seed.includes(".show@"))!;
    expect(authSeed.reasons.some((r) => r.includes("config/routes.rb"))).toBe(true);
  });
});
