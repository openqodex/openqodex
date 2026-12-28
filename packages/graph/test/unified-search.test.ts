// One text search for the whole build. The first round, before the files are
// read, looks for the files that name the change. The second, after them,
// looks for the names it has learnt since, in the files left unread, and
// keeps the first round's answers.
//
// Ways it could fail, written before the code:
//  1. A name the first round looked for in a file is looked for there again,
//     so every unread file is read from disk twice.
//  2. A name only the second round knows (a caller, a renamed export) is not
//     looked for, because the file was searched before for another one.
//  3. A file no search can read (a NUL byte, over 16 MB, no plain file)
//     passes for one that holds no match.
//  4. A round out of time says that the files it did not reach hold no
//     match, or forgets the ones it had found.
//  5. A name the first round looked for in every file is said not to have
//     been, because the second round ran out of time.
//  6. git, which proves most files free of a name, leaves out a file it
//     takes for binary (a NUL byte, UTF-16, a generated file marked `-diff`)
//     or one it ignores, and the file passes for searched.
//  7. git and this process disagree on what a whole name is (`$store`,
//     `a$b`, a name beside a letter outside ASCII).
//  8. A file behind a link that replaced its folder is looked at through the
//     link, and what lies outside the repository answers for it.
//  9. On a large repository the files the change is not about are not
//     covered: nothing says how many were searched, or one that uses the
//     changed code under a renamed export is not named.
// 10. A name in the text of an unread file becomes a caller.
// 11. A build of a list of files, with no git, gives other answers.
import { cpSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getChange, safeGitConfig } from "@openqodex/core";
import type { Change, ImpactSummary } from "@openqodex/core";
import { buildGraph, detectImpact } from "../src/index.js";
import type { BuildArgs, Graph } from "../src/index.js";
import { showBlob } from "../src/capture/git.js";
import { blobId } from "../src/capture/inventory.js";
import { RepoReader } from "../src/safe-fs.js";
import { TextHits, spelling } from "../src/text-hits.js";
import type { Spelling } from "../src/text-hits.js";
import { searchUnread } from "../src/unread.js";
import { callSites, commitAll, commitMany, git, makeRepo, symbol, writeFiles } from "./helpers.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const LONG = 60_000;
const pad = (i: number) => String(i).padStart(4, "0");
const filler = (n: number, dir = "src/a") => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir}${pad(i)}.ts`, `export const fill${i} = ${i};\n`]));
const fn = (name: string, value: number | string) => `export function ${name}(): number {\n  return ${value};\n}\n`;
const caller = (name: string, target = "uniqueTarget") => `import { ${target} } from "./target";\nexport function ${name}(): number {\n  return ${target}();\n}\n`;

// The real reader, with a count of the reads of each file.
class Counted extends RepoReader {
  readonly reads = new Map<string, number>();
  override readBytes(path: string, max: number): Buffer | null {
    this.reads.set(path, (this.reads.get(path) ?? 0) + 1);
    return super.readBytes(path, max);
  }
}

function stepClock(): () => number {
  let t = 0;
  return () => (t += 1);
}

type Built = { root: string; change: Change; graph: Graph; impact: ImpactSummary; reads: Map<string, number> };
async function review(root: string, args: Partial<BuildArgs> = {}): Promise<Built> {
  const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
  const reader = new Counted(root);
  const graph = await buildGraph({ repoRoot: root, store: null, budgetMs: LONG, maxOrderMs: LONG, maxSearchMs: LONG, reader, files: change.changedPaths, base: { sha: change.baseSha, files: change.files }, ...args });
  return { root, change, graph, impact: detectImpact(graph, change), reads: reader.reads };
}
function committed(before: Record<string, string>, after: Record<string, string>): string {
  const root = makeRepo(before);
  commitAll(root);
  writeFiles(root, after);
  return root;
}

// What the summary says of one symbol: its own reasons, the shared ones and the unread files that name it.
function said(impact: ImpactSummary, name: string) {
  const seed = impact.unknown.seeds.find((s) => s.seed.includes(`#${name}@`));
  if (!seed) throw new Error(`no seed ${name}`);
  return { own: seed.reasons.join("\n"), shared: (seed.general ?? []).map((i) => impact.unknown.general?.[i] ?? "").join("\n"), unread: seed.unread };
}

const asked = (name: string) => ({ id: `lib.ts#${name}@1:1`, name, kind: "function" as const, file: "lib.ts", lang: "typescript" as const, snapshot: "current" as const });
const words = (...names: string[]) => names.map((n) => spelling(n) as Spelling);

describe("the reads of the two rounds", () => {
  it("reads an unread file once for a name both rounds ask about, and once more for new names (1, 2)", async () => {
    const root = committed({ ...filler(60), "src/target.ts": fn("uniqueTarget", 1), "src/zz.ts": caller("useIt"), "src/zzz.ts": "export const later = useIt;\n" }, { "src/target.ts": fn("uniqueTarget", 2) });
    // The changed file and its base use up the parse cap: every other file is left unread.
    const none = await review(root, { maxFiles: 2 });
    expect(none.graph.status.filesParsed).toBe(1);
    for (const f of [...Object.keys(filler(60)), "src/zz.ts", "src/zzz.ts"]) expect(none.reads.get(f), f).toBe(1);
    expect(said(none.impact, "uniqueTarget").unread).toEqual({ files: ["src/zz.ts"], total: 1 });

    // The caller is read too, so its own name is new to the second round, which finds who uses it.
    const one = await review(root, { maxFiles: 3 });
    expect(callSites(one.graph, symbol(one.graph, "src/target.ts", "uniqueTarget"))).toEqual(["src/zz.ts:3"]);
    for (const f of [...Object.keys(filler(60)), "src/zzz.ts"]) expect(one.reads.get(f), f).toBe(2);
    expect([...(one.graph.unreadSearch?.found.get(symbol(one.graph, "src/zz.ts", "useIt"))?.keys() ?? [])]).toEqual(["src/zzz.ts"]);
    expect(said(one.impact, "uniqueTarget").shared).toContain("none of the 61 unread files searched contains the symbol's name");
  }, 60_000);

  it("reads no file that git proved free of every name (1)", async () => {
    const root = committed({ ...filler(260), "src/target.ts": fn("uniqueTarget", 1), "src/zz.ts": caller("useIt") }, { "src/target.ts": fn("uniqueTarget", 2) });
    const { impact, reads } = await review(root, { maxFiles: 3 });
    expect(Object.keys(filler(260)).filter((f) => reads.has(f))).toEqual([]);
    expect(said(impact, "uniqueTarget").shared).toContain("none of the 260 unread files searched contains the symbol's name");
  }, 60_000);

  it("looks for a new name only, and for a known one never again (1, 2)", () => {
    const files = { "a.ts": "first();\n", "b.ts": "second();\n", "c.ts": "first(second());\n" };
    const reader = new Counted(makeRepo(files));
    const hits = new TextHits(reader, () => 0);
    const list = Object.keys(files);
    expect(hits.search(list, words("first"), 1)).toBe(true);
    const search = () => searchUnread({ files: list, asked: [asked("first"), asked("second")], read: [], reader, now: () => 0, stopAt: 1, hits });
    for (const res of [search(), search()]) {
      expect([...(res.found.get(asked("first").id)?.keys() ?? [])]).toEqual(["a.ts", "c.ts"]);
      expect([...(res.found.get(asked("second").id)?.keys() ?? [])].sort()).toEqual(["b.ts", "c.ts"]);
      expect(res.skipped.size).toBe(0);
    }
    expect(Object.fromEntries(reader.reads)).toEqual({ "a.ts": 2, "b.ts": 2, "c.ts": 2 });
  });
});

describe("a round that runs out of time", () => {
  const files = { ...filler(60), "src/b.ts": caller("early"), ...filler(60, "src/c"), "src/target.ts": `${fn("uniqueTarget", 1)}function onlyHere(): number {\n  return 1;\n}\n`, "src/zz.ts": caller("late") };
  const after = { "src/target.ts": `${fn("uniqueTarget", 2)}function onlyHere(): number {\n  return 2;\n}\n` };

  it("still names what the first round had found, and never says the rest holds nothing (4)", async () => {
    const { impact, graph } = await review(committed(files, after), { maxFiles: 2, now: stepClock(), maxOrderMs: 80, maxSearchMs: 0 });
    expect(graph.status.filesParsed).toBe(1);
    const it = said(impact, "uniqueTarget");
    expect(it.unread).toEqual({ files: ["src/b.ts"], total: 1 });
    expect(it.own).toContain("src/b.ts");
    expect(it.shared).toContain("121 files were not read and not searched for the symbol's name (over the search's time limit)");
    expect(it.shared).not.toContain("none of the");
  }, 60_000);

  it("keeps the whole answer of the first round for the name it looked for (5)", async () => {
    // Time enough to prepare the second round and to read a few files, not all 122.
    const { impact } = await review(committed(files, after), { maxFiles: 2, now: stepClock(), maxSearchMs: 30 });
    const known = said(impact, "uniqueTarget");
    expect(known.unread).toEqual({ files: ["src/b.ts", "src/zz.ts"], total: 2 });
    expect(known.own).toContain("2 of the 122 unread files");
    expect(known.shared).not.toContain("time limit");
    // A name no other file can import is not looked for before the files are read.
    expect(said(impact, "onlyHere").shared).toMatch(/\d+ files were not read and not searched for the symbol's name \(over the search's time limit\)/);
  }, 60_000);

  it("goes on where it was cut (4)", () => {
    const root = makeRepo(files);
    const reader = new Counted(root);
    const list = Object.keys(files);
    const clock = stepClock();
    const hits = new TextHits(reader, clock);
    expect(hits.search(list, words("uniqueTarget"), 80)).toBe(false);
    expect([...hits.filesWith("uniqueTarget")]).toEqual(["src/b.ts"]);
    expect(hits.search(list, words("uniqueTarget"), LONG)).toBe(true);
    expect([...hits.filesWith("uniqueTarget")]).toEqual(["src/b.ts", "src/target.ts", "src/zz.ts"]);
    for (const f of list) expect(reader.reads.get(f), f).toBe(1);
  });
});

describe("what git can and cannot prove", () => {
  it("agrees with this process on what a whole name is (7)", async () => {
    const files: Record<string, string> = {
      ...filler(230),
      "n/dollar.ts": "$store.get();\n",
      "n/plain.ts": "store.get(); xstore; store2;\n",
      "n/joined.ts": "a$b(); foo$barbaz;\n",
      "n/longer.ts": "xa$b(); foo$barbazz; $$store;\n",
      "n/accent.ts": "caféstore; storeé;\n",
      "n/ask.rb": "active? ; save!\n",
      "n/noask.rb": "active ; save\n",
      "n/own.ts": "this.#secret();\n",
      "n/crlf.ts": "x\r\nstore\r\n",
      "n/last.ts": "x\nstore",
      "n/empty.ts": "",
    };
    const root = makeRepo(files);
    commitAll(root);
    const list = Object.keys(files);
    const wanted = words("$store", "store", "a$b", "foo$barbaz", "active?", "save!", "#secret");
    const alone = new TextHits(new RepoReader(root), () => 0);
    const reader = new Counted(root);
    const helped = new TextHits(reader, () => 0, { git: { root, config: await safeGitConfig(root) } });
    for (const hits of [alone, helped]) {
      expect(hits.search(list, wanted, LONG)).toBe(true);
      const found = Object.fromEntries(wanted.map((w) => [w.key, [...hits.filesWith(w.key)].sort()]));
      expect(found).toEqual({
        $store: ["n/dollar.ts", "n/longer.ts"],
        store: ["n/accent.ts", "n/crlf.ts", "n/dollar.ts", "n/last.ts", "n/longer.ts", "n/plain.ts"],
        a$b: ["n/joined.ts"],
        foo$barbaz: ["n/joined.ts"],
        "active?": ["n/ask.rb"],
        "save!": ["n/ask.rb"],
        "#secret": ["n/own.ts"],
      });
    }
    // The files with no word of any name were never opened here.
    expect([...reader.reads.keys()].filter((f) => !f.startsWith("n/"))).toEqual([]);
    expect(reader.reads.has("n/empty.ts")).toBe(false);
  }, 60_000);

  it("never looks through a link that replaced a folder (8)", async () => {
    const root = makeRepo({ ...filler(230), "src/target.ts": fn("uniqueTarget", 1), "src/linked/inner.ts": caller("inner") });
    commitAll(root);
    // Outside the repository, a file of that name holds nothing of the change.
    const outside = tempDir("oq-graph-outside-");
    writeFileSync(join(outside, "inner.ts"), "export const nothing = 1;\n");
    renameSync(join(root, "src/linked"), join(outside, "moved"));
    symlinkSync(outside, join(root, "src/linked"));
    const graph = await buildGraph({ repoRoot: root, store: null, maxOrderMs: LONG, maxSearchMs: LONG, maxFiles: 1, files: ["src/target.ts"] });
    expect(graph.unreadSearch?.skipped.get("src/linked/inner.ts")).toBe("unreadable");
  }, 60_000);
});

describe("a large repository of which a change reads a part", () => {
  const big = `// ${"x".repeat(1021)}\n`.repeat(16 * 1024 + 1);
  const target = (v: number) => `${fn("uniqueTarget", v)}${fn("lonelyTarget", v)}`;
  const files: Record<string, string> = {
    ...filler(1510, "lib/a"),
    ".gitignore": "src/ignored.ts\n",
    ".gitattributes": "src/generated.ts -diff\n",
    "src/target.ts": target(1),
    "src/zz.ts": caller("useIt"),
    "src/generated.ts": caller("made"),
    "src/ignored.ts": caller("kept"),
    // The changed code under another name: nothing in the user's file names it.
    "pkg/index.ts": 'export { uniqueTarget as publicName } from "../src/target";\n',
    "app/renamed.ts": 'import { publicName } from "../pkg";\nexport const viaName = publicName();\n',
    "odd/big.ts": `${big}uniqueTarget();\n`,
  };
  let built: Built;
  beforeAll(async () => {
    const root = makeRepo(files);
    writeFileSync(join(root, "odd/nul.ts"), Buffer.from("uniqueTarget();\0\n"));
    writeFileSync(join(root, "odd/wide.ts"), Buffer.from("\ufeffuniqueTarget();\n", "utf16le"));
    git(root, "add", "-f", "src/ignored.ts");
    commitMany(root);
    writeFiles(root, { "src/target.ts": target(2) });
    built = await review(root);
  }, 120_000);

  it("reads the callers git takes for binary or ignores (6)", () => {
    const { graph } = built;
    expect(callSites(graph, symbol(graph, "src/target.ts", "uniqueTarget"))).toEqual(["src/generated.ts:3", "src/ignored.ts:3", "src/zz.ts:3"]);
  });

  it("names a file that uses the changed code under a renamed export, and never as a caller (9, 10)", () => {
    const { graph, impact } = built;
    const id = symbol(graph, "src/target.ts", "uniqueTarget");
    expect(said(impact, "uniqueTarget").unread).toEqual({ files: ["app/renamed.ts"], total: 1 });
    expect(graph.unreadSearch?.found.get(id)?.get("app/renamed.ts")).toBe(false);
    expect([...impact.callers, ...(impact.possible ?? [])].flatMap((p) => p.edges.flatMap((e) => e.sites.map((s) => s.file)))).not.toContain("app/renamed.ts");
  });

  it("says how many unread files were searched, and which could not be (3, 9)", () => {
    const { graph, impact } = built;
    expect(new Set(graph.status.notRead.filter((n) => n.reason !== "not-selected").map((n) => n.file))).toEqual(new Set(["odd/big.ts"]));
    const it = said(impact, "lonelyTarget");
    // All but the changed file, its three callers and the index file; three of them no search can read.
    const left = 1510 + 4;
    expect(graph.status.notRead).toHaveLength(left);
    expect(it.shared).toContain(`none of the ${(left - 3).toLocaleString("en-US")} unread files searched contains the symbol's name`);
    expect(it.shared).toContain("2 files were not read and not searched for the symbol's name (not plain text)");
    expect(it.shared).toContain("1 file was not read and not searched for the symbol's name (over 16 MB)");
  });
});

describe("a build of a list of files, with no git", () => {
  it("gives the answers the same build through git gives (11)", async () => {
    const files: Record<string, string> = { ...filler(230), "src/target.ts": fn("uniqueTarget", 1), "src/zz.ts": caller("useIt"), "src/zzz.ts": "export const later = useIt;\n", "src/zzzz.ts": "uniqueTarget();\n" };
    const root = committed(files, { "src/target.ts": fn("uniqueTarget", 2) });
    const through = await review(root, { maxFiles: 3 });
    const copy = join(tempDir("oq-graph-list-"), "tree");
    mkdirSync(copy);
    cpSync(join(root, "src"), join(copy, "src"), { recursive: true });
    const inventory = Object.keys(files).sort().map((path) => ({ path, blob: blobId(readFileSync(join(copy, path))) }));
    const { change } = through;
    const graph = await buildGraph({ repoRoot: copy, store: null, budgetMs: LONG, maxOrderMs: LONG, maxSearchMs: LONG, inventory, maxFiles: 3, files: change.changedPaths, base: { sha: change.baseSha, files: change.files, read: (path, max) => showBlob(root, change.baseSha, path, max) } });
    const impact = detectImpact(graph, change);
    // Without git too, the caller is read before the files that come first in the list.
    expect(callSites(graph, symbol(graph, "src/target.ts", "uniqueTarget"))).toEqual(["src/zz.ts:3"]);
    expect(impact.unknown.seeds).toEqual(through.impact.unknown.seeds);
    expect(impact.unknown.general).toEqual(through.impact.unknown.general);
    expect(said(impact, "uniqueTarget").unread).toEqual({ files: ["src/zzzz.ts"], total: 1 });
  }, 60_000);

  it("says why a file cannot be searched, whichever round meets it (3)", () => {
    const root = makeRepo({ "big.ts": "x".repeat(200), "nul.ts": "", "link.ts": "", "gone.ts": "", "ok.ts": "first();\n" });
    writeFileSync(join(root, "nul.ts"), Buffer.from("first();\0"));
    unlinkSync(join(root, "gone.ts"));
    unlinkSync(join(root, "link.ts"));
    symlinkSync(join(root, "ok.ts"), join(root, "link.ts"));
    const list = ["big.ts", "nul.ts", "link.ts", "gone.ts", "ok.ts"];
    const reader = new RepoReader(root);
    const hits = new TextHits(reader, () => 0, { maxBytes: 100 });
    // Every file it can search was: the others are no reason to come back.
    expect(hits.search(list, words("first"), 1)).toBe(true);
    const res = searchUnread({ files: list, asked: [asked("first"), asked("second")], read: [], reader, now: () => 0, stopAt: 1, hits });
    expect(Object.fromEntries(res.skipped)).toEqual({ "big.ts": "size", "nul.ts": "encoding", "link.ts": "unreadable", "gone.ts": "unreadable" });
    expect([...(res.found.get(asked("first").id)?.keys() ?? [])]).toEqual(["ok.ts"]);
    expect(res.found.has(asked("second").id)).toBe(false);
  });
});
