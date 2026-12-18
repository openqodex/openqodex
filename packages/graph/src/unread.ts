// Per-symbol text search of files the graph left unread (PLAN.md section 3).
// Runs in process through RepoReader after the graph's incoming edges and
// removed symbols exist, so every changed, removed and first-hop caller symbol
// gets an honest per-symbol answer: which unread files contain a name of it,
// whether none does, whether its name cannot settle it, or which unread files
// were not searched.
import type { ImpactKind } from "@openqodex/core";
import type { RepoReader } from "./safe-fs.js";
import type { Family, FileFacts, GraphEdge, GraphNode, Lang, Miss, UnreadSearch, UnreadSkipReason } from "./types.js";
import { familyOf } from "./types.js";

export const SEARCH_MS = 0.1; // ms kept per unread file
export const MAX_SEARCH_MS = 1500;
export const SEARCH_FILE_BYTES = 16 * 1024 * 1024;

export type Asked = {
  id: string;
  name: string;
  kind: ImpactKind;
  file: string;
  lang: Lang | null;
  snapshot: "current" | "base";
};

const IMPLICIT: Record<string, ReadonlySet<string>> = {
  js: new Set(["toString", "valueOf", "toJSON", "then", "next", "return", "throw"]),
  ruby: new Set([
    "to_s", "to_str", "to_a", "to_ary", "to_h", "to_hash", "to_proc",
    "inspect", "each", "call", "coerce", "hash", "eql?",
    "method_missing", "respond_to_missing?", "const_missing",
    "inherited", "included", "extended", "prepended", "method_added",
  ]),
  java: new Set(["toString", "equals", "hashCode", "compareTo", "compare", "close", "iterator", "hasNext", "next", "run"]),
  go: new Set(["init", "main", "String", "GoString", "Error", "Format", "MarshalJSON", "UnmarshalJSON", "MarshalText", "UnmarshalText", "Len", "Less", "Swap"]),
};

const JAVA_SYNTH = /\$\d/;
const WORD_PART = /[A-Za-z0-9_]+/g;

function hasNonAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return true;
  return false;
}

function ownerLeafOf(id: string): string {
  const hash = id.indexOf("#");
  const at = id.lastIndexOf("@");
  if (hash < 0 || at <= hash) return "";
  const qual = id.slice(hash + 1, at);
  const dot = qual.lastIndexOf(".");
  if (dot < 0) return "";
  const owner = qual.slice(0, dot);
  const last = owner.lastIndexOf(".");
  return last < 0 ? owner : owner.slice(last + 1);
}

function asAsked(n: GraphNode): Asked {
  return { id: n.id, name: n.name, kind: n.kind, file: n.file, lang: n.lang ?? null, snapshot: n.snapshot };
}

// Changed definitions, removed symbols, and their first-hop callers (excluding file nodes).
export function symbolsToAsk(
  changedFiles: ReadonlySet<string>,
  resolved: { nodes: ReadonlyMap<string, GraphNode>; defsByFile: ReadonlyMap<string, GraphNode[]>; misses: readonly Miss[] },
  removed: ReadonlyMap<string, GraphNode[]>,
  graphIn: ReadonlyMap<string, GraphEdge[]>,
): Asked[] {
  const out = new Map<string, Asked>();
  const add = (n: GraphNode | undefined) => {
    if (!n || n.kind === "file" || out.has(n.id)) return;
    out.set(n.id, asAsked(n));
  };

  const seedIds: string[] = [];
  for (const file of changedFiles) {
    for (const n of resolved.defsByFile.get(file) ?? []) {
      if (n.kind === "file") continue;
      if (!out.has(n.id)) {
        out.set(n.id, asAsked(n));
        seedIds.push(n.id);
      }
    }
  }

  const removedNames = new Set<string>();
  for (const nodes of removed.values()) {
    for (const n of nodes) {
      if (n.kind === "file") continue;
      add(n);
      removedNames.add(n.name);
    }
  }

  for (const id of seedIds) {
    for (const e of graphIn.get(id) ?? []) add(resolved.nodes.get(e.from));
  }
  if (removedNames.size > 0) {
    for (const m of resolved.misses) {
      if (removedNames.has(m.name)) add(resolved.nodes.get(m.from));
    }
  }

  return [...out.values()];
}

// Name-to-renamed-names map across every read file and base version, partitioned by language family.
export function renamesOf(facts: Iterable<FileFacts>): Map<Family, Map<string, Set<string>>> {
  const byFamily = new Map<Family, Map<string, Set<string>>>();
  const link = (family: Family, from: string, to: string) => {
    if (from === "" || to === "" || from === to || from === "default") return;
    let map = byFamily.get(family);
    if (!map) {
      map = new Map<string, Set<string>>();
      byFamily.set(family, map);
    }
    let set = map.get(from);
    if (!set) {
      set = new Set();
      map.set(from, set);
    }
    set.add(to);
  };

  for (const f of facts) {
    const family = familyOf(f.lang);
    const exportedLocals = new Set<string>();
    for (const e of f.exportsLocal) {
      exportedLocals.add(e.local);
      link(family, e.local, e.exported);
    }
    const importedLocals = new Set<string>();
    for (const imp of f.imports) {
      for (const pair of imp.names) {
        if (pair.imported === "default") continue;
        importedLocals.add(pair.local);
        if (pair.imported !== pair.local && (imp.reexport || f.lang === "python" || exportedLocals.has(pair.local) || f.defaultExport === pair.local)) {
          link(family, pair.imported, pair.local);
        }
      }
    }
    // An imported name re-exported as the file's default export reaches `default`.
    if (f.defaultExport && importedLocals.has(f.defaultExport)) {
      link(family, f.defaultExport, "default");
    }
  }
  return byFamily;
}

// Every name a symbol can be referenced under in read files, including Python private name mangling.
export function namesOf(s: Asked, renames: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const out = new Set<string>();
  const queue: string[] = [s.name];
  if (s.lang === "python" && s.name.startsWith("__") && !s.name.endsWith("__")) {
    const cls = ownerLeafOf(s.id).replace(/^_+/, "");
    if (cls.length > 0) queue.push(`_${cls}${s.name}`);
  }
  while (queue.length > 0) {
    const cur = queue.shift() as string;
    if (out.has(cur)) continue;
    out.add(cur);
    for (const next of renames.get(cur) ?? []) {
      if (!out.has(next)) queue.push(next);
    }
  }
  return out;
}

export function defaultExportKey(file: string, snapshot: "current" | "base"): string {
  return snapshot === "base" ? `base:${file}` : file;
}

// Why a text search cannot rule out unread files for `s`, or null when it can.
export function cannotSettle(
  s: Asked,
  names: ReadonlySet<string>,
  defaultExports: ReadonlyMap<string, string>,
  structuralReasons?: ReadonlyMap<string, string>,
): string | null {
  const structural = structuralReasons?.get(s.id);
  if (structural) return structural;
  const family = s.lang ? familyOf(s.lang) : null;
  if (family === "js" && (defaultExports.get(defaultExportKey(s.file, s.snapshot)) === s.name || (s.name !== "default" && names.has("default")))) {
    return "it is a default export, so a file can import it under any name";
  }
  const ownerLeaf = ownerLeafOf(s.id);
  const isCtor =
    (family === "js" && s.name === "constructor") ||
    (s.lang === "python" && (s.name === "__init__" || s.name === "__new__")) ||
    (s.lang === "ruby" && s.name === "initialize") ||
    (s.lang === "java" && s.kind === "method" && ownerLeaf !== "" && s.name === ownerLeaf);
  if (isCtor) {
    return "it is a constructor, so code runs it without writing its name";
  }
  if ((family && IMPLICIT[family]?.has(s.name)) || (s.lang === "python" && /^__.+__$/.test(s.name))) {
    return "the language can run it without writing its name";
  }
  if ([...names].some((n) => hasNonAscii(n) || (n.match(WORD_PART)?.length ?? 0) === 0) || (s.lang === "java" && JAVA_SYNTH.test(s.name))) {
    return "its name is not one a text search can settle";
  }
  return null;
}

function wordParts(name: string, skipDefault: boolean): string[] | null {
  if ((skipDefault && name === "default") || hasNonAscii(name)) return null;
  const parts = name.match(WORD_PART);
  return parts && parts.length > 0 ? [...new Set(parts)] : null;
}

export function searchUnread(args: {
  files: readonly string[];
  asked: readonly Asked[];
  facts: Iterable<FileFacts>;
  defaultExports: ReadonlyMap<string, string>;
  structuralReasons?: ReadonlyMap<string, string>;
  reader: RepoReader;
  now: () => number;
  limitMs: number;
  maxBytes?: number;
}): UnreadSearch {
  const maxBytes = args.maxBytes ?? SEARCH_FILE_BYTES;
  const renames = renamesOf(args.facts);
  const asked = new Map<string, string | null>();
  const found = new Map<string, string[]>();
  const skipped = new Map<string, UnreadSkipReason>();

  // Per asked symbol: the list of searchable name patterns (each pattern is an array of word parts).
  const wantedWords = new Set<string>();
  const wordToPatterns = new Map<string, { symId: string; parts: string[] }[]>();

  const emptyRenames: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  for (const s of args.asked) {
    const famRenames = s.lang ? (renames.get(familyOf(s.lang)) ?? emptyRenames) : emptyRenames;
    const names = namesOf(s, famRenames);
    const reason = cannotSettle(s, names, args.defaultExports, args.structuralReasons);
    asked.set(s.id, reason);
    for (const n of names) {
      // Never search the alias "default" (from JS `export { X as default }`) unless the symbol itself is named "default".
      const parts = wordParts(n, n !== s.name);
      if (!parts) continue;
      const pattern = { symId: s.id, parts };
      for (const w of parts) {
        wantedWords.add(w);
        let list = wordToPatterns.get(w);
        if (!list) {
          list = [];
          wordToPatterns.set(w, list);
        }
        list.push(pattern);
      }
    }
  }

  if (args.files.length === 0) return { asked, found, skipped };

  if (!(args.limitMs > 0)) {
    for (const f of args.files) skipped.set(f, "time");
    return { asked, found, skipped };
  }

  const stopAt = args.now() + args.limitMs;
  const markRemainingTime = (from: number) => {
    for (let j = from; j < args.files.length; j++) skipped.set(args.files[j] as string, "time");
  };

  let bytesSinceCheck = 0;
  for (let i = 0; i < args.files.length; i++) {
    if (i % 64 === 0 || bytesSinceCheck >= 1024 * 1024) {
      bytesSinceCheck = 0;
      if (args.now() >= stopAt) {
        markRemainingTime(i);
        break;
      }
    }
    const file = args.files[i] as string;
    const ent = args.reader.entry(file);
    if (!ent.ok || !ent.stat.isFile()) {
      skipped.set(file, "unreadable");
      continue;
    }
    if (ent.stat.size > BigInt(maxBytes)) {
      skipped.set(file, "size");
      continue;
    }
    const buf = args.reader.readBytes(file, maxBytes);
    if (buf === null) {
      skipped.set(file, "unreadable");
      continue;
    }
    bytesSinceCheck += buf.length;
    if (buf.includes(0)) {
      skipped.set(file, "encoding");
      continue;
    }
    if (wantedWords.size > 0) {
      const text = buf.toString("latin1");
      const hitWords = new Set<string>();
      WORD_PART.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = WORD_PART.exec(text)) !== null) {
        const w = m[0];
        if (wantedWords.has(w)) hitWords.add(w);
      }
      if (hitWords.size > 0) {
        const matchedSyms = new Set<string>();
        for (const w of hitWords) {
          for (const pat of wordToPatterns.get(w) ?? []) {
            if (matchedSyms.has(pat.symId)) continue;
            if (pat.parts.every((p) => hitWords.has(p))) matchedSyms.add(pat.symId);
          }
        }
        for (const symId of matchedSyms) {
          let list = found.get(symId);
          if (!list) {
            list = [];
            found.set(symId, list);
          }
          list.push(file);
        }
      }
    }
  }

  return { asked, found, skipped };
}
