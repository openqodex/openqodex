// Which files a review of a change reads in a large repository: the changed
// ones, what they import, the files that name a changed symbol or import a
// changed file (the build's text search finds those, text-hits.ts), and the
// index files between them. The rest are left unread and said to be
// ("not-selected"); the search of unread files covers them (unread.ts).
//
// The choice rests on the files' text and git's order alone, so two builds
// of one commit read the same files. Only a time limit that cuts the search
// or the reading can end one of them sooner.
import { posix } from "node:path";
import type { InventoryEntry } from "./capture/inventory.js";
import { isTestPath } from "./impact.js";
import { underscore } from "./frameworks/rails/inflect.js";
import type { FileInput, World } from "./resolve.js";
import type { Spelling, TextHits } from "./text-hits.js";
import type { Family, FileFacts, ImportFact, Lang } from "./types.js";
import { familyOf } from "./types.js";

// A repository of more files than this is not read whole for a change.
export const TARGETED_OVER = 1500;
// The most files read besides the changed ones.
export const MAX_SELECTED = 1200;
// Of those, the places the files that name the change leave to the index
// files they import it through, and how many of those in a row are followed.
const INDEX_ROOM = 100;
const HOPS = 4;

// The file that stands for its folder in an import of the folder.
const FOLDER_FILE: Partial<Record<Family, string>> = { js: "index", python: "__init__" };
const stemOf = (path: string) => posix.basename(path, posix.extname(path));

// The word an import of a file is written with: the file's own name, or its
// folder's for a Go file (the package) and a file that stands for its folder
// (`index.ts`, `__init__.py`). Null for a test, which nothing imports, and
// for a file with no such word.
export function moduleWord(path: string, lang: Lang): string | null {
  if (isTestPath(path)) return null;
  const stem = stemOf(path);
  const word = lang === "go" || stem === FOLDER_FILE[familyOf(lang)] ? posix.basename(posix.dirname(path)) : stem;
  return word.length > 1 ? word : null;
}

// The import statements of a text: a line that starts with the keyword, up
// to a comment, and what the parentheses it opens hold. One pass finds them
// all, each past the end of the last, so a file that opens many and closes
// none costs its length.
const IMPORTS = /^[ \t]*(?:from|import|require|require_relative)\b[^\n#(]*(?:\([^)]*)?/gm;

// An import of a module, as the text search looks for it: the end of a
// quoted path (`"../lib/store.js"`), or the word in an import statement. The
// search reads one character a byte, so the word is taken that way too.
export function importOf(module: string): Spelling | null {
  const name = Buffer.from(module, "utf8").toString("latin1");
  const [word] = (name.match(/\w+/g) ?? []).sort((a, b) => b.length - a.length);
  if (word === undefined) return null;
  const re = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const path = new RegExp(`/${re}(?:/index)?(?:\\.\\w+)*["'\`]`);
  const bare = new RegExp(`(?<!\\w)${re}(?!\\w)`);
  return { key: `\0import ${module}`, word, whole: { test: (text) => path.test(text) || (text.match(IMPORTS) ?? []).some((s) => bare.test(s)) } };
}

// An import of a changed index file by its own name, as the files in its
// folder and below write it (`./index.js`, `../index`). No folder is named
// there, so where the path leads from the file tells which index is meant.
// An import by dots alone (`from "."`) has no word a search could find.
// Null when no index file changed.
const INDEX_PATH = /["'`]((?:\.\.?\/)+index)(?:\.\w+)*["'`]/g;
export function indexImport(changed: readonly { path: string; lang: Lang }[]): Spelling | null {
  const index = changed.filter((f) => familyOf(f.lang) === "js" && stemOf(f.path) === "index" && !isTestPath(f.path));
  if (index.length === 0) return null;
  const at = (from: string, path: string) => posix.join(posix.dirname(from), path);
  const paths = new Set(index.map((f) => at(f.path, "index")));
  return { key: "\0import ./index", word: "index", whole: { test: (text, file) => [...text.matchAll(INDEX_PATH)].some((m) => paths.has(at(file, m[1] as string))) } };
}

// The files of several lists as one, one from each list in turn, the
// shortest list first: a name few files write keeps its place beside one
// that half the repository writes. Files already `chosen` are passed over,
// and the turn that fills `room` is the last.
export function takeTurns(lists: readonly (readonly InventoryEntry[])[], chosen: ReadonlySet<InventoryEntry>, room: number): InventoryEntry[] {
  const queues = [...lists].sort((a, b) => a.length - b.length);
  const out = new Set<InventoryEntry>();
  for (let i = 0; out.size < room && i < (queues.at(-1)?.length ?? 0); i++) {
    for (const q of queues) {
      const e = q[i];
      if (e && !chosen.has(e)) out.add(e);
    }
  }
  return [...out];
}

type Lookup = World["moduleLookup"];

// Where an import leads: a file, or a Go package's folder. A Java import
// names no file: its class, or the package of an `import a.b.*`, is given as
// the end of a path, after "*/". The class may be nested (`a.b.Outer.Inner`,
// `a.b.Outer.*`): the file is then named after one around it, so each part
// of the name is given as a class too.
function placesOf(file: FileInput, imp: ImportFact, lookup: Lookup): string[] {
  const { lang } = file.facts;
  if (lang === "java") {
    const parts = imp.spec.split(".");
    const folder = `*/${parts.join("/")}`;
    return [...(imp.star && !imp.staticStar ? [folder] : imp.names.map((n) => `${folder}/${n.imported}.java`)), ...parts.map((_, i) => `*/${parts.slice(0, i + 1).join("/")}.java`)];
  }
  const specs = [imp.relative ? posix.join(posix.dirname(file.path), imp.spec) : imp.spec];
  // `from shop import keeper`: keeper may be a module of its own.
  if (lang === "python") specs.push(...imp.names.map((n) => `${imp.spec}${imp.spec.endsWith(".") ? "" : "."}${n.imported}`));
  return specs.flatMap((spec) => {
    const at = lookup(file.path, spec);
    return at.kind === "module" ? [at.file] : [];
  });
}

// The files at these places, a Go or a Java package's tests left out.
function filesAt(files: readonly InventoryEntry[], places: ReadonlySet<string>): InventoryEntry[] {
  const ends = (path: string) => path.split("/").some((_, i, parts) => places.has(`*/${parts.slice(i).join("/")}`));
  return files.filter(({ path, lang }) => {
    if (places.has(path) || ((lang === "java" || lang === "ruby") && ends(path))) return true;
    if ((lang !== "go" && lang !== "java") || isTestPath(path)) return false;
    const folder = path.includes("/") ? posix.dirname(path) : "";
    return places.has(folder) || (lang === "java" && ends(folder));
  });
}

// The classes and modules a Ruby file builds on or calls.
function constantsOf({ defs, calls }: FileFacts): string[] {
  const called = calls.flatMap(({ recv }) => (recv.kind === "name" ? [recv.name] : recv.kind === "type" ? [recv.type.name] : []));
  return [...defs.flatMap((d) => d.bases.map((b) => b.name)), ...called].filter((n) => /^(::)?[A-Z]/.test(n));
}

// What the changed files import. A Go or a Java file sees the rest of its
// own folder with no import, so that is one of the places. Ruby loads a
// class nothing requires from the file named after it (`Admin::Item` from
// `admin/item.rb`), given as the end of a path too.
function importedBy(changed: readonly FileInput[], lookup: Lookup): Set<string> {
  const out = new Set<string>();
  for (const f of changed) {
    if (f.facts.lang === "go" || f.facts.lang === "java") out.add(f.path.includes("/") ? posix.dirname(f.path) : "");
    if (f.facts.lang === "ruby") for (const name of constantsOf(f.facts)) out.add(`*/${underscore(name)}.rb`);
    for (const imp of f.facts.imports) for (const place of placesOf(f, imp, lookup)) out.add(place);
  }
  return out;
}

const named = (names: ImportFact["names"]) => names.flatMap((n) => [n.imported, n.local]).filter((n) => n !== "default" && n !== "*");

// Where a followed name may come from on its way to these files: an import
// of it, one it is called on (`all.total()`), and one that names nothing
// (`export *`, `export { default }`). The names such an import gives it on
// the way are followed from then on.
function through(files: readonly FileInput[], follow: Set<string>, lookup: Lookup): Set<string> {
  const out = new Set<string>();
  for (const f of files) {
    const calledOn = new Set(f.facts.calls.flatMap((c) => (c.recv.kind === "name" && follow.has(c.name) ? [c.recv.name] : [])));
    for (const imp of f.facts.imports) {
      const names = imp.names.filter((n) => follow.has(n.imported) || follow.has(n.local) || calledOn.has(n.local) || (imp.reexport && n.local === "default"));
      if (!imp.star && names.length === 0 && !(imp.namespace !== null && calledOn.has(imp.namespace))) continue;
      for (const n of named(names)) follow.add(n);
      for (const place of placesOf(f, imp, lookup)) out.add(place);
    }
  }
  return out;
}

// Reads the files of `rest` (every file that can be read but the changed
// ones, in git's order) the change is about, through `read`, which says when
// the build has to stop. `left`: the files it did not choose. `found`: how
// many files the search had found, and `foundRead` how many were read.
export async function readTargeted(args: {
  rest: readonly InventoryEntry[];
  changed: readonly FileInput[];
  families: ReadonlySet<Family>; // of the changed files: no other language calls them
  follow: Iterable<string>; // the changed names, and the words of the changed modules
  wanted: readonly Spelling[]; // what `hits` was searched for
  hits: TextHits;
  read: (list: InventoryEntry[]) => Promise<{ got: FileInput[]; stopped: boolean }>;
  lookupFrom: (files: readonly FileInput[]) => Lookup;
}): Promise<{ left: InventoryEntry[]; found: number; foundRead: number }> {
  const { rest, changed, lookupFrom } = args;
  // Code before tests, each in git's order.
  const near = rest.filter((e) => args.families.has(familyOf(e.lang)));
  const order = [...near.filter((e) => !isTestPath(e.path)), ...near.filter((e) => isTestPath(e.path))];
  const rank = new Map(order.map((e, i) => [e.path, i]));
  const lists = args.wanted.map((w) =>
    [...args.hits.filesWith(w.key)]
      .flatMap((f) => rank.get(f) ?? [])
      .sort((a, b) => a - b)
      .map((i) => order[i] as InventoryEntry),
  );

  const chosen = new Set<InventoryEntry>();
  const parsed = new Set<string>();
  let stopped = false;
  const take = async (list: readonly InventoryEntry[], room: number): Promise<FileInput[]> => {
    const next = list.filter((e) => !chosen.has(e)).slice(0, Math.max(0, room - chosen.size));
    if (stopped || next.length === 0) return [];
    for (const e of next) chosen.add(e);
    const res = await args.read(next);
    stopped = res.stopped;
    for (const f of res.got) parsed.add(f.path);
    return res.got;
  };

  const imported = filesAt(order, importedBy(changed, lookupFrom(changed)));
  const first = MAX_SELECTED - INDEX_ROOM;
  let from = [...changed, ...(await take(takeTurns([...lists, imported], chosen, first), first))];
  // What a changed file imports is followed to where it is defined, as a changed name is to the changed file.
  const follow = new Set(args.follow);
  for (const { facts } of changed) {
    const spaces = new Set(facts.imports.map((imp) => imp.namespace));
    for (const imp of facts.imports) for (const n of named(imp.names)) follow.add(n);
    for (const c of facts.calls) if (c.recv.kind === "name" && spaces.has(c.recv.name)) follow.add(c.name);
  }
  for (let hop = 0; hop < HOPS && from.length > 0; hop++) from = await take(filesAt(order, through(from, follow, lookupFrom(from))), MAX_SELECTED);
  await take(takeTurns(lists, chosen, MAX_SELECTED - chosen.size), MAX_SELECTED);
  const found = new Set(lists.flat());
  return { left: rest.filter((e) => !chosen.has(e)), found: found.size, foundRead: [...found].filter((e) => parsed.has(e.path)).length };
}
