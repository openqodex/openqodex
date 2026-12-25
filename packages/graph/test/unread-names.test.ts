import { randomBytes } from "node:crypto";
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
import { type ReadFile, searchUnread } from "../src/unread.js";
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

const pkg = { "package.json": '{"name":"app","type":"module"}\n' };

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

    // The clock passes the limit midway through the files.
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
      read: [],
      reader,
      now: () => (ticks++ < 40 ? 0 : 100),
      stopAt: 50,
    });
    expect([...(res.found.get("src/lib.ts#needleSym@1:1")?.keys() ?? [])]).toEqual(["src/f_000.ts"]);
    expect(res.skipped.has("src/f_001.ts")).toBe(false);
    expect(res.skipped.get("src/f_069.ts")).toBe("time");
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
      read: [],
      reader: new RepoReader(root),
      now: () => 0,
      stopAt: 1000,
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

  it("finds Ruby ?, ! and JS #private names, and says a setter, an operator and a non-ASCII name cannot be settled (7)", async () => {
    const root = makeRepo({
      "app/a.rb": "def active?; true; end\ndef save!; true; end\ndef name=(v); @n = v; end\ndef <=>(o); 0; end\n",
      "app/u.rb": "puts active?\nsave!\nobj.name = 1\n",
      "src/b.ts": "export class Box { #secret() { return 1; } }\nexport function café() { return 2; }\n",
      "src/u.ts": "class X { run(b: any) { return b.#secret(); } }\n",
    });
    commitAll(root);
    const ask = (id: string, name: string, lang: "ruby" | "typescript") => ({ id, name, kind: "method" as const, file: id.split("#")[0] as string, lang, snapshot: "current" as const });
    const res = searchUnread({
      files: ["app/u.rb", "src/u.ts"],
      asked: [
        ask("app/a.rb#active?@1:1", "active?", "ruby"),
        ask("app/a.rb#save!@2:1", "save!", "ruby"),
        ask("app/a.rb#name=@3:1", "name=", "ruby"),
        ask("app/a.rb#<=>@4:1", "<=>", "ruby"),
        ask("src/b.ts#Box.#secret@1:20", "#secret", "typescript"),
        ask("src/b.ts#café@2:1", "café", "typescript"),
      ],
      read: [],
      reader: new RepoReader(root),
      now: () => 0,
      stopAt: 1000,
    });
    const answer = (id: string) => ({ cannot: res.asked.get(id), files: [...(res.found.get(id)?.keys() ?? [])] });
    const unsearchable = "its name is not one a text search can settle";
    expect(answer("app/a.rb#active?@1:1")).toEqual({ cannot: null, files: ["app/u.rb"] });
    expect(answer("app/a.rb#save!@2:1")).toEqual({ cannot: null, files: ["app/u.rb"] });
    expect(answer("src/b.ts#Box.#secret@1:20")).toEqual({ cannot: null, files: ["src/u.ts"] });
    expect(answer("app/a.rb#name=@3:1")).toEqual({ cannot: unsearchable, files: ["app/u.rb"] });
    expect(answer("app/a.rb#<=>@4:1").cannot).toBe(unsearchable);
    expect(answer("src/b.ts#café@2:1").cannot).toBe(unsearchable);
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
      ],
      read: [],
      reader: new RepoReader(root),
      now: () => 0,
      stopAt: 1000,
    });
    expect(res.asked.get("src/a.ts#Box.constructor@2:3")).toContain("language can run it");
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
    const secret = `sk_live_${randomBytes(12).toString("hex")}`;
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

  it("cannot settle a type code can implement without naming it: a Go interface, a Python Protocol, a TypeScript type (19)", async () => {
    const shape = "code can use it without writing its name";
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
    expect(goSeed.reasons[0]).toContain(shape);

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
    expect(pySeed.reasons[0]).toContain(shape);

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
    expect(tsObjSeed.reasons[0]).toContain(shape);

    const tsUnionCase = await buildChanged(
      { "package.json": '{"name":"app","type":"module"}\n', "src/types.ts": "export type Id = string | number;\n", "src/z_impl.ts": "export const id = 1;\n" },
      { "src/types.ts": "export type Id = string;\n" },
      { maxFiles: 2 },
    );
    expect(tsUnionCase.impact.unknown.seeds.find((s) => s.seed.includes("#Id@"))!.reasons[0]).toContain(shape);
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

  it("does not send the reader to files that only write a constructor of their own (23)", async () => {
    const { impact } = await buildChanged(
      {
        "pyproject.toml": '[project]\nname = "app"\n',
        "pkg/box.py": "class Box:\n    def __init__(self):\n        self.n = 1\n",
        "pkg/other.py": "class Other:\n    def __init__(self):\n        self.n = 1\n",
      },
      { "pkg/box.py": "class Box:\n    def __init__(self):\n        self.n = 2\n" },
      { maxFiles: 2 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Box.__init__@"))!;
    expect(seed.reasons[0]).toContain("the language can run it without writing its name");
    expect(seed.reasons[0]).not.toContain("pkg/other.py");
    expect(seed.unread).toBeUndefined();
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

  it("says a default export of the same name cannot be settled, for every symbol with that name (25)", async () => {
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
    for (const file of ["src/a.ts", "src/b.ts"]) {
      const seed = impact.unknown.seeds.find((s) => s.seed.startsWith(`${file}#save@`))!;
      expect(seed.reasons[0]).toContain("its name is a default export");
    }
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
        "src/z_hit.ts": "export const x = namedFn();\0\n",
        "py/pyproject.toml": '[project]\nname = "py"\n',
        "py/z_other.py": "def helper():\n    return 1\n",
      },
      { "src/a.ts": "export default function greetDef() { return 10; }\nexport function namedFn() { return 20; }\n" },
      { maxFiles: 2, maxOrderMs: 0 },
    );
    const defSeed = impact.unknown.seeds.find((s) => s.seed.includes("#greetDef@"))!;
    const defGen = (defSeed.general ?? []).map((i) => impact.unknown.general?.[i] ?? "");
    expect(defSeed.reasons[0]).toContain("1 unread file can reach it");
    expect(defGen.some((g) => g.includes("not searched") && g.includes("not plain text"))).toBe(true);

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
    expect(fnSeed.reasons[0]).toContain("default export");
    expect(methodSeed.reasons.some((r) => r.includes("default export"))).toBe(false);
    expect(baseHelper.reasons.some((r) => r.includes("default export"))).toBe(false);
  });

  it("keeps the aliases of a deleted JS barrel (33)", async () => {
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
    expect(JSON.stringify([getSeed.reasons, impact.unknown.general])).not.toContain("app/api/zeta/route.ts");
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
    expect(JSON.stringify([getSeed.reasons, impact.unknown.general])).not.toContain("proj/urls.py");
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

  it.each([
    ["export type { Money as Cash } from", 'export type { Money as Cash } from "./lib";\n'],
    ["import type, then export type", 'import type { Money } from "./lib";\nexport type { Money as Cash };\n'],
  ])("follows a type renamed by %s into an unread file (30)", async (_name, barrel) => {
    const { graph, impact } = await buildChanged(
      { ...pkg, "src/lib.ts": "export class Money { v = 1; }\n", "src/index.ts": barrel, "src/z_use.ts": 'import type { Cash } from "./index";\nexport const c = (x: Cash) => x.v;\n' },
      { "src/lib.ts": "export class Money { v = 2; }\n" },
      { maxFiles: 3 },
    );
    expect(graph.status.notRead.map((n) => n.file)).toEqual(["src/z_use.ts"]);
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Money@"))!;
    expect(seed.unread?.files).toEqual(["src/z_use.ts"]);
  });

  it.each([
    ["a keyword argument", "Order.create(total: 5)\n"],
    ["a rescue target", "o = Order.new\nbegin\n  work\nrescue StandardError => o.total\nend\n"],
    ["a multiple assignment over two lines", "o = Order.new\no.total,\n  b = 1, 2\n"],
  ])("says a Ruby setter used by %s cannot be settled, and names the file (31)", async (_name, use) => {
    const { impact } = await buildChanged(
      { "lib/order.rb": "class Order\n  def total=(v)\n    @t = v\n  end\nend\n", "lib/z_use.rb": use },
      { "lib/order.rb": "class Order\n  def total=(v)\n    @t = v + 1\n  end\nend\n" },
      { maxFiles: 2 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Order.total=@"))!;
    expect(seed.reasons[0]).toContain("a text search cannot rule it out");
    expect(seed.reasons[0]).toContain("lib/z_use.rb");
  });

  it("names the files that write the symbol's own name before nearer ones that write only an alias (32)", async () => {
    const { impact } = await buildChanged(
      {
        ...pkg,
        "src/lib.ts": "export function loadConfig() { return 1; }\n",
        "src/index.ts": 'export { loadConfig as Settings } from "./lib";\n',
        "src/near.ts": "export const label = 'Settings';\n",
        "tools/deep/z_use.ts": 'import { loadConfig } from "../../src/lib";\nexport const x = loadConfig();\n',
      },
      { "src/lib.ts": "export function loadConfig() { return 2; }\n" },
      { maxFiles: 3 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#loadConfig@"))!;
    expect(seed.unread?.files).toEqual(["tools/deep/z_use.ts", "src/near.ts"]);
  });

  it("prints the file that names a default export (34)", async () => {
    const { impact } = await buildChanged(
      { ...pkg, "src/Button.tsx": "export default function Button() { return 1; }\n", "src/z_page.tsx": 'import Button from "./Button";\nexport const p = Button();\n' },
      { "src/Button.tsx": "export default function Button() { return 2; }\n" },
      { maxFiles: 2 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Button@"))!;
    expect(seed.reasons[0]).toContain("default export");
    expect(seed.reasons[0]).toContain("src/z_page.tsx");
  });

  it("shows the reviewer a symbol with files to open before eight that have none (41)", async () => {
    const lib = (tax: string) => `${Array.from({ length: 8 }, (_, i) => `export type T${i} = ${tax === "0.1" ? "string" : "number"};`).join("\n")}\nexport function computeTax(x: number) { return x * ${tax}; }\n`;
    const { impact } = await buildChanged(
      { ...pkg, "src/lib.ts": lib("0.1"), "src/zuse.ts": 'import { computeTax } from "./lib";\ncomputeTax(1);\n' },
      { "src/lib.ts": lib("0.2") },
      { maxFiles: 2 },
    );
    expect(impact.unknown.seeds.filter((s) => s.reasons.length > 0)).toHaveLength(9);
    expect(renderImpactBlock(impact)).toMatch(/callers of `computeTax` are a floor: .*src\/zuse\.ts/);
  });

  it("says a Java interface's method cannot be settled, since a lambda implements it unnamed (37)", async () => {
    const { impact } = await buildChanged(
      { "src/app/Handler.java": "package app;\n\npublic interface Handler {\n  void handle(String s);\n}\n", "src/app/ZUse.java": "package app;\n\npublic class ZUse {\n  Handler h = s -> System.out.println(s);\n}\n" },
      { "src/app/Handler.java": "package app;\n\npublic interface Handler {\n  void handle(String s, int n);\n}\n" },
      { maxFiles: 2 },
    );
    const seed = impact.unknown.seeds.find((s) => s.seed.includes("#Handler.handle@"))!;
    expect(seed.reasons[0] ?? "no reason of its own").toContain("a text search cannot rule it out");
  });

  it("counts what the search prepares against its time limit (39)", () => {
    const root = makeRepo({ "src/use.ts": "needle();\n" });
    let clock = 0;
    let prepared = 0;
    const slowSetup = function* () {
      for (const file of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
        prepared++;
        clock = 100;
        yield { file, snapshot: "current", facts: { lang: "typescript", imports: [], exportsLocal: [], defs: [] } } as unknown as ReadFile;
      }
    };
    const res = searchUnread({
      files: ["src/use.ts"],
      asked: [{ id: "src/lib.ts#needle@1:1", name: "needle", kind: "function", file: "src/lib.ts", lang: "typescript", snapshot: "current" }],
      read: slowSetup(),
      reader: new RepoReader(root),
      now: () => clock,
      stopAt: 50,
    });
    expect(res.skipped.get("src/use.ts")).toBe("time");
    expect(prepared).toBe(1);
  });

  it.each([
    ["config/routes.rb", 2, { Gemfile: 'source "https://rubygems.org"\ngem "rails"\n', "bin/rails": "#!/usr/bin/env ruby\n", "app/controllers/orders_controller.rb": "class OrdersController < ApplicationController\n  def index\n    1\n  end\nend\n", "config/routes.rb": "Rails.application.routes.draw do\n  resources :orders\nend\n" }, { "app/controllers/orders_controller.rb": "class OrdersController < ApplicationController\n  def index\n    2\n  end\nend\n" }],
    ["proj/urls.py", 3, { "requirements.txt": "django==5.0\n", "proj/settings.py": 'INSTALLED_APPS = ["app"]\nROOT_URLCONF = "proj.urls"\n', "app/views.py": "class OrderView(BaseView):\n    def get(self, request):\n        return 1\n", "proj/urls.py": "urlpatterns = []\n" }, { "app/views.py": "class OrderView(BaseView):\n    def get(self, request):\n        return 2\n" }],
  ] as [string, number, Record<string, string>, Record<string, string>][])("names the unread route file %s in one shared line (40)", async (routes, maxFiles, files, edits) => {
    const { graph, impact } = await buildChanged(files, edits, { maxFiles });
    expect(graph.status.notRead.map((n) => n.file)).toEqual([routes]);
    const shared = (impact.unknown.general ?? []).filter((g) => g.includes(routes));
    expect(shared).toEqual([`1 route file was not read (${routes}), and a route there can run a handler without writing its name`]);
    expect(renderImpactBlock(impact).split("a route there can run a handler").length - 1).toBe(1);
  });
});
