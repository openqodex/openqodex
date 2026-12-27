// Which files the graph did not read write the name of a changed symbol.
// One pass over their text, in this process and inside one time limit, for
// the changed symbols, the removed ones and their direct callers. A symbol
// gets one of three answers: the files that write a name of it, that none
// does, or that its name can be used without being written, so no text
// search settles it. The last one is a plain test of the symbol, never a
// reading of how a language gets there: one more "cannot settle" costs
// little, and a caller said to be absent that is there costs a bug.
import { symbolId } from "./resolve.js";
import type { RepoReader } from "./safe-fs.js";
import type { DefFact, Family, FileFacts, GraphEdge, GraphNode, Miss, UnreadSearch, UnreadSkipReason } from "./types.js";
import { familyOf } from "./types.js";

export const SEARCH_MS = 0.1; // ms kept per unread file
export const MAX_SEARCH_MS = 1500;
const SEARCH_FILE_BYTES = 16 * 1024 * 1024;

export type Asked = Pick<GraphNode, "id" | "name" | "kind" | "file" | "lang" | "snapshot">;
// One version of a file the graph read.
export type ReadFile = { file: string; snapshot: "current" | "base"; facts: FileFacts };

// The definitions of the changed files, the removed ones, and the direct callers of both.
export function symbolsToAsk(
  changedFiles: Iterable<string>,
  resolved: { nodes: ReadonlyMap<string, GraphNode>; defsByFile: ReadonlyMap<string, GraphNode[]>; misses: readonly Miss[] },
  removed: ReadonlyMap<string, GraphNode[]>,
  graphIn: ReadonlyMap<string, GraphEdge[]>,
): GraphNode[] {
  const out = new Map<string, GraphNode>();
  const add = (n: GraphNode | undefined) => {
    if (n && n.kind !== "file") out.set(n.id, n);
  };
  const changed = [...changedFiles].flatMap((f) => resolved.defsByFile.get(f) ?? []).filter((n) => n.kind !== "file");
  const gone = [...removed.values()].flat();
  for (const n of [...changed, ...gone]) add(n);
  for (const n of changed) for (const e of graphIn.get(n.id) ?? []) add(resolved.nodes.get(e.from));
  const goneNames = new Set(gone.map((n) => n.name));
  for (const m of resolved.misses) if (goneNames.has(m.name)) add(resolved.nodes.get(m.from));
  return [...out.values()];
}

// The names each name is exported under, by language family. `only`: the
// file whose own definition is renamed; null when an import is, since the
// definition it names may be in any file.
type Aliases = Map<string, { to: string; only: string | null }[]>;
function addAliases(out: Aliases, { file, facts: f }: ReadFile): void {
  const family = familyOf(f.lang);
  const add = (from: string, to: string, only: string | null) => {
    if (from === to || (family === "js" && from === "default")) return;
    const key = `${family}\0${from}`;
    const list = out.get(key);
    if (list) list.push({ to, only });
    else out.set(key, [{ to, only }]);
  };
  const imported = new Map<string, string>();
  for (const imp of f.imports) {
    for (const n of imp.names) {
      if (!imp.reexport) imported.set(n.local, n.imported);
      // A Python module exports every name it imports.
      if (imp.reexport || f.lang === "python") add(n.imported, n.local, null);
    }
  }
  const exported = (local: string, to: string) => add(imported.get(local) ?? local, to, imported.has(local) ? null : file);
  for (const e of f.exportsLocal) exported(e.local, e.exported);
  if (f.defaultExport) exported(f.defaultExport, "default");
}

// Names a language runs by itself. Python's are every `__name__`. Files full
// of classes write them for their own, so a file that does is no lead.
const IMPLICIT: Partial<Record<Family, ReadonlySet<string>>> = {
  js: new Set(["constructor", "toString", "valueOf", "toJSON", "then", "next", "return", "throw"]),
  ruby: new Set([
    "initialize", "to_s", "to_str", "to_a", "to_ary", "to_h", "to_hash", "to_proc",
    "inspect", "each", "call", "coerce", "hash", "eql?",
    "method_missing", "respond_to_missing?", "const_missing",
    "inherited", "included", "extended", "prepended", "method_added",
  ]),
  java: new Set(["toString", "equals", "hashCode", "compareTo", "compare", "close", "iterator", "hasNext", "next", "run"]),
  go: new Set(["init", "main", "String", "GoString", "Error", "Format", "MarshalJSON", "UnmarshalJSON", "MarshalText", "UnmarshalText", "Len", "Less", "Swap"]),
};

const RUN_BY_LANGUAGE = "the language can run it without writing its name";

// A name code has to write to use it. A Ruby setter (`total=`, run by
// `new(total: 5)`), an operator, a computed member, a class with no name
// and a name with letters outside ASCII are none.
const PLAIN_NAME = /^#?\$*[A-Za-z_][\w$]*[?!]?$/;

type Definition = { d: DefFact; facts: FileFacts };

// A type matched by its members, or a method of a Java interface, which a lambda implements.
function fitsUnnamed({ d, facts }: Definition): boolean {
  if (d.iface || (d.kind === "type" && familyOf(facts.lang) === "js")) return true;
  if (facts.lang === "python") return [...d.bases, ...(d.dynamicBases ?? []).map((b) => b.head)].some((b) => b?.name === "Protocol");
  return facts.lang === "java" && facts.defs.some((o) => o.iface && d.owner === (o.owner ? `${o.owner}.${o.name}` : o.name));
}

// Why no text search settles a symbol, or null when one does.
function cannotSettle(s: Asked, names: ReadonlySet<string>, def: Definition | undefined): string | null {
  const family = s.lang ? familyOf(s.lang) : null;
  if (family === "js" && s.kind !== "method" && names.has("default")) return "its name is a default export, so a file can import it under any name";
  if ((family && IMPLICIT[family]?.has(s.name)) || (s.lang === "python" && /^__.+__$/.test(s.name))) return RUN_BY_LANGUAGE;
  if (def && fitsUnnamed(def)) return "code can use it without writing its name";
  if ([...names].some((n) => !PLAIN_NAME.test(n))) return "its name is not one a text search can settle";
  return null;
}

export function searchUnread(args: {
  files: readonly string[];
  asked: readonly Asked[];
  read: Iterable<ReadFile>;
  reader: RepoReader;
  now: () => number;
  stopAt: number; // on `now`'s clock; what the search prepares counts too
  maxBytes?: number;
}): UnreadSearch {
  const maxBytes = args.maxBytes ?? SEARCH_FILE_BYTES;
  const late = () => args.now() >= args.stopAt;
  const asked = new Map<string, string | null>(args.asked.map((s) => [s.id, null]));
  const found = new Map<string, Map<string, boolean>>();
  const skipped = new Map<string, UnreadSkipReason>();

  const outOfTime = (from: number) => {
    for (const file of args.files.slice(from)) skipped.set(file, "time");
    return { asked, found, skipped };
  };

  const aliases: Aliases = new Map();
  const defs = new Map<string, Definition>();
  const askedFiles = new Set(args.asked.map((s) => s.file));
  for (const r of args.read) {
    if (late()) break;
    addAliases(aliases, r);
    if (askedFiles.has(r.file)) for (const d of r.facts.defs) defs.set(`${r.snapshot === "base" ? "base:" : ""}${symbolId(r.file, d)}`, { d, facts: r.facts });
  }
  if (late()) return outOfTime(0);

  // The first word of each name to look for, with the whole name when it is more than that word.
  const byWord = new Map<string, { id: string; own: boolean; whole: RegExp | null }[]>();
  for (const s of args.asked) {
    const def = defs.get(s.id);
    const names = new Set([s.name]);
    // Outside its class C, Python writes a private member as `_C__name`.
    if (s.lang === "python" && def?.d.owner && s.name.startsWith("__")) names.add(`_${(def.d.owner.split(".").pop() as string).replace(/^_+/, "")}${s.name}`);
    if (s.lang && s.kind !== "method") {
      const family = familyOf(s.lang);
      for (const n of names) for (const a of aliases.get(`${family}\0${n}`) ?? []) if (a.only === null || a.only === s.file) names.add(a.to);
    }
    const reason = cannotSettle(s, names, def);
    asked.set(s.id, reason);
    if (reason === RUN_BY_LANGUAGE) continue;
    for (const n of names) {
      // The word `default` stands in most JavaScript files and names nothing there.
      if (n === "default" && reason !== null) continue;
      // Most uses of a Ruby setter write its name without the `=`.
      const text = n.replace(/(\w)=$/, "$1");
      const word = /\w+/.exec(text)?.[0];
      if (word === undefined) continue;
      const whole = word === text ? null : new RegExp(`${/^\w/.test(text) ? "\\b" : ""}${text.replace(/\W/g, "\\$&")}${/\w$/.test(text) ? "\\b" : ""}`);
      const list = byWord.get(word);
      if (list) list.push({ id: s.id, own: n === s.name, whole });
      else byWord.set(word, [{ id: s.id, own: n === s.name, whole }]);
    }
  }

  for (const [i, file] of (byWord.size > 0 ? args.files : []).entries()) {
    if (late()) return outOfTime(i);
    const bytes = args.reader.readBytes(file, maxBytes);
    if (bytes === null || bytes.includes(0)) {
      const entry = args.reader.entry(file);
      const big = entry.ok && entry.stat.isFile() && entry.stat.size > BigInt(maxBytes);
      skipped.set(file, bytes !== null ? "encoding" : big ? "size" : "unreadable");
      continue;
    }
    const text = bytes.toString("latin1");
    const seen = new Set<string>();
    for (const [word] of text.matchAll(/\w+/g)) {
      const names = byWord.get(word);
      if (!names || seen.has(word)) continue;
      seen.add(word);
      for (const n of names) {
        if (n.whole && !n.whole.test(text)) continue;
        const files = found.get(n.id) ?? new Map<string, boolean>();
        files.set(file, n.own || files.get(file) === true);
        found.set(n.id, files);
      }
    }
  }
  return { asked, found, skipped };
}
