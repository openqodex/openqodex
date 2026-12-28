// Which files the graph did not read write the name of a changed symbol.
// The build's text search (text-hits.ts), inside one time limit, for the
// changed symbols, the removed ones and their direct callers: only for the
// names it has not looked for already. A symbol gets one of three answers:
// the files that write a name of it, that none does, or that its name can
// be used without being written, so no text search settles it. The last one
// is a plain test of the symbol, never a reading of how a language gets
// there: one more "cannot settle" costs little, and a caller said to be
// absent that is there costs a bug.
import { symbolId } from "./resolve.js";
import type { RepoReader } from "./safe-fs.js";
import { TextHits, spelling } from "./text-hits.js";
import type { Spelling } from "./text-hits.js";
import type { DefFact, Family, FileFacts, GraphEdge, GraphNode, Lang, Miss, UnreadSearch, UnreadSkipReason } from "./types.js";
import { familyOf } from "./types.js";

export const SEARCH_MS = 0.1; // ms kept per unread file
export const MAX_SEARCH_MS = 1500;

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

export function runByLanguage(name: string, lang: Lang): boolean {
  return IMPLICIT[familyOf(lang)]?.has(name) === true || (lang === "python" && /^__.+__$/.test(name));
}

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
  if (s.lang && runByLanguage(s.name, s.lang)) return RUN_BY_LANGUAGE;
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
  // What the build's text search has found so far; a search of its own when not given.
  hits?: TextHits;
}): UnreadSearch {
  const hits = args.hits ?? new TextHits(args.reader, args.now, args.maxBytes === undefined ? {} : { maxBytes: args.maxBytes });
  const late = () => args.now() >= args.stopAt;

  const aliases: Aliases = new Map();
  const defs = new Map<string, Definition>();
  const askedFiles = new Set(args.asked.map((s) => s.file));
  let prepared = true;
  for (const r of args.read) {
    if (late()) {
      prepared = false;
      break;
    }
    addAliases(aliases, r);
    if (askedFiles.has(r.file)) for (const d of r.facts.defs) defs.set(`${r.snapshot === "base" ? "base:" : ""}${symbolId(r.file, d)}`, { d, facts: r.facts });
  }
  prepared &&= !late();

  // Each symbol with the names to look for: whether each is its own name.
  const asked = new Map<string, string | null>();
  const wanted = new Map<string, Spelling>();
  const namesOf = new Map<string, Map<string, boolean>>();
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
    // Out of time before every file read was looked at, a name it is exported under may be missing: nothing is claimed.
    asked.set(s.id, prepared ? reason : null);
    const keys = new Map<string, boolean>();
    namesOf.set(s.id, keys);
    if (reason === RUN_BY_LANGUAGE) continue;
    for (const n of names) {
      // The word `default` stands in most JavaScript files and names nothing there.
      if (n === "default" && reason !== null) continue;
      const w = spelling(n);
      if (w === null) continue;
      wanted.set(w.key, w);
      keys.set(w.key, n === s.name || keys.get(w.key) === true);
    }
  }

  const list = [...wanted.values()];
  const whole = prepared && hits.search(args.files, list, args.stopAt);

  // The files found, in the order of `files`; an earlier round's too when this one had no time.
  const at = new Map(args.files.map((f, i) => [f, i]));
  const found = new Map<string, Map<string, boolean>>();
  for (const [id, keys] of namesOf) {
    const files = new Map<string, boolean>();
    for (const [key, own] of keys) for (const f of hits.filesWith(key)) if (at.has(f)) files.set(f, own || files.get(f) === true);
    if (files.size > 0) found.set(id, new Map([...files].sort(([a], [b]) => (at.get(a) as number) - (at.get(b) as number))));
  }
  if (!prepared) return { asked, found, skipped: new Map<string, UnreadSkipReason>(args.files.map((f) => [f, "time"])) };
  const skipped = list.length > 0 ? hits.unanswered(args.files, list) : new Map<string, UnreadSkipReason>();
  if (whole) return { asked, found, skipped };
  const everywhere = hits.everywhere(args.files);
  const settled = new Set([...namesOf].flatMap(([id, keys]) => (keys.size > 0 && [...keys.keys()].every((key) => everywhere.has(key)) ? [id] : [])));
  return { asked, found, skipped, settled };
}
