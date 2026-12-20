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
    if (from === "" || to === "" || from === to || (family === "js" && from === "default")) return;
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
        if (family === "js" && pair.imported === "default") continue;
        importedLocals.add(pair.local);
        if (pair.imported !== pair.local && (imp.reexport || f.lang === "python" || exportedLocals.has(pair.local) || f.defaultExport === pair.local)) {
          link(family, pair.imported, pair.local);
        }
      }
    }
    // An imported name re-exported as the file's default export reaches `default`.
    if (family === "js" && f.defaultExport && importedLocals.has(f.defaultExport)) {
      link(family, f.defaultExport, "default");
    }
  }
  return byFamily;
}

export type FileFactsEntry = { file: string; snapshot: "current" | "base"; facts: FileFacts };

type JsAliasInfo = {
  // Proven file-scoped export edges: `(file\0name)` -> list of `{ file, name }`.
  proven: Map<string, { file: string; name: string }[]>;
  // `export * from "./target"`: targetFile -> set of re-exporting files.
  stars: Map<string, Set<string>>;
  // Explicit exported names per file, so local exports shadow `export *` (matching resolve.ts).
  explicitExports: Map<string, Set<string>>;
  // Ambiguous re-exports from unread or unresolved modules: name -> set of aliases.
  unresolved: Map<string, Set<string>>;
  // Names re-exported as `default` from an unread or unresolved module.
  unresolvedDefault: Set<string>;
};

function buildJsAliasInfo(
  entries: readonly FileFactsEntry[],
  resolveModule?: (file: string, spec: string, isBase?: boolean) => string | null,
): JsAliasInfo {
  const proven = new Map<string, { file: string; name: string }[]>();
  const stars = new Map<string, Set<string>>();
  const explicitExports = new Map<string, Set<string>>();
  const unresolved = new Map<string, Set<string>>();
  const unresolvedDefault = new Set<string>();

  const parsedCurrent = new Set<string>();
  const parsedBase = new Set<string>();
  for (const e of entries) {
    if (familyOf(e.facts.lang) !== "js") continue;
    if (e.snapshot === "current") parsedCurrent.add(e.file);
    else parsedBase.add(e.file);
  }
  const noteExplicit = (keyFile: string, name: string) => {
    if (!name) return;
    let set = explicitExports.get(keyFile);
    if (!set) {
      set = new Set();
      explicitExports.set(keyFile, set);
    }
    set.add(name);
  };
  const addProven = (fromFile: string, fromName: string, toFile: string, toName: string) => {
    if (!fromName || !toName || fromName === "default") return;
    if (fromFile === toFile && fromName === toName) return;
    const k = `${fromFile}\0${fromName}`;
    let list = proven.get(k);
    if (!list) {
      list = [];
      proven.set(k, list);
    }
    list.push({ file: toFile, name: toName });
  };
  const addUnresolved = (fromName: string, toName: string) => {
    if (!fromName || !toName || fromName === "default" || fromName === toName) return;
    if (toName === "default") {
      unresolvedDefault.add(fromName);
      return;
    }
    let set = unresolved.get(fromName);
    if (!set) {
      set = new Set();
      unresolved.set(fromName, set);
    }
    set.add(toName);
  };

  for (const { file, snapshot, facts } of entries) {
    if (familyOf(facts.lang) !== "js") continue;
    const isBase = snapshot === "base";
    const selfKey = isBase ? `base:${file}` : file;
    for (const d of facts.defs) {
      if (d.exported && d.topLevel && d.kind !== "method") noteExplicit(selfKey, d.name);
    }
    const resolveTarget = (spec: string): string | null => {
      const raw = resolveModule ? resolveModule(file, spec, isBase) : null;
      if (raw !== null) {
        if (isBase) {
          if (parsedBase.has(raw)) return `base:${raw}`;
          if (parsedCurrent.has(raw)) return raw;
          return null;
        }
        if (parsedCurrent.has(raw)) return raw;
      }
      // If a current file re-exports from a deleted file (present only in parsedBase), follow into base.
      if (!isBase && parsedBase.size > 0 && resolveModule) {
        const baseRaw = resolveModule(file, spec, true);
        if (baseRaw !== null && parsedBase.has(baseRaw)) return `base:${baseRaw}`;
      }
      return null;
    };
    const localImport = new Map<string, { target: string | null; imported: string }>();
    for (const imp of facts.imports) {
      if (imp.reexport || imp.typeOnly) continue;
      const target = resolveTarget(imp.spec);
      for (const pair of imp.names) {
        if (pair.imported === "default") continue;
        localImport.set(pair.local, { target, imported: pair.imported });
      }
    }
    for (const e of facts.exportsLocal) {
      noteExplicit(selfKey, e.exported);
      const imp = localImport.get(e.local);
      if (imp) {
        if (imp.target !== null) addProven(imp.target, imp.imported, selfKey, e.exported);
        else if (!isBase) addUnresolved(imp.imported, e.exported);
      } else {
        addProven(selfKey, e.local, selfKey, e.exported);
      }
    }
    for (const imp of facts.imports) {
      if (!imp.reexport || imp.typeOnly) continue;
      const target = resolveTarget(imp.spec);
      if (imp.star && target !== null) {
        let set = stars.get(target);
        if (!set) {
          set = new Set();
          stars.set(target, set);
        }
        set.add(selfKey);
      }
      for (const pair of imp.names) {
        noteExplicit(selfKey, pair.local);
        if (pair.imported === "default") continue;
        if (target !== null) addProven(target, pair.imported, selfKey, pair.local);
        else if (!isBase) addUnresolved(pair.imported, pair.local);
      }
    }
    if (facts.defaultExport) {
      noteExplicit(selfKey, "default");
      const imp = localImport.get(facts.defaultExport);
      if (imp) {
        if (imp.target !== null) addProven(imp.target, imp.imported, selfKey, "default");
        else if (!isBase) unresolvedDefault.add(imp.imported);
      } else {
        addProven(selfKey, facts.defaultExport, selfKey, "default");
      }
    }
  }
  return { proven, stars, explicitExports, unresolved, unresolvedDefault };
}

function jsNamesFor(
  s: Asked,
  info: JsAliasInfo,
): { proven: Set<string>; leads: Set<string>; provenDefault: boolean; maybeDefault: boolean } {
  // Methods belong to a class/object, never to a module's export surface.
  if (s.kind === "method") {
    return { proven: new Set([s.name]), leads: new Set([s.name]), provenDefault: false, maybeDefault: false };
  }
  const walkFrom = (starts: { file: string; name: string }[], checkDefault: boolean) => {
    const names = new Set<string>([s.name]);
    const visited = new Set<string>();
    const queue = [...starts];
    let hitDefault = false;
    while (queue.length > 0 && visited.size < 256) {
      const cur = queue.shift() as { file: string; name: string };
      const k = `${cur.file}\0${cur.name}`;
      if (visited.has(k)) continue;
      visited.add(k);
      if (cur.name === "default") {
        if (checkDefault && s.name !== "default") hitDefault = true;
        continue;
      }
      names.add(cur.name);
      for (const next of info.proven.get(k) ?? []) {
        if (!visited.has(`${next.file}\0${next.name}`)) queue.push(next);
      }
      for (const reFile of info.stars.get(cur.file) ?? []) {
        // Explicit exports in `reFile` shadow `export *`.
        if (info.explicitExports.get(reFile)?.has(cur.name)) continue;
        if (!visited.has(`${reFile}\0${cur.name}`)) queue.push({ file: reFile, name: cur.name });
      }
    }
    return { names, hitDefault };
  };

  const primaryStarts = s.snapshot === "base" ? [{ file: `base:${s.file}`, name: s.name }, { file: s.file, name: s.name }] : [{ file: s.file, name: s.name }];
  const primary = walkFrom(primaryStarts, true);
  const proven = new Set<string>(primary.names);
  const provenDefault = primary.hitDefault;

  // For a changed current-tree symbol, also include aliases from base-version barrels (e.g. a barrel renamed in the same PR) as search leads without asserting default ownership.
  const leads = new Set<string>(proven);
  if (s.snapshot === "current") {
    const baseWalk = walkFrom([{ file: `base:${s.file}`, name: s.name }], false);
    for (const n of baseWalk.names) leads.add(n);
  }
  // Ambiguous aliases from unread/unresolved modules: keep as search leads without asserting default ownership.
  const leadQueue = [...proven];
  let maybeDefault = false;
  while (leadQueue.length > 0 && leads.size < 64) {
    const cur = leadQueue.shift() as string;
    if (s.name !== "default" && info.unresolvedDefault.has(cur)) maybeDefault = true;
    for (const next of info.unresolved.get(cur) ?? []) {
      if (!leads.has(next)) {
        leads.add(next);
        leadQueue.push(next);
      }
    }
  }
  return { proven, leads, provenDefault, maybeDefault };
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
  jsDefaultState?: { provenDefault: boolean; maybeDefault: boolean },
): string | null {
  const structural = structuralReasons?.get(s.id);
  if (structural) return structural;
  const family = s.lang ? familyOf(s.lang) : null;
  if (family === "js" && s.kind !== "method") {
    const ownDefault = defaultExports.get(defaultExportKey(s.file, s.snapshot)) === s.name;
    const provenDefault = jsDefaultState ? ownDefault || jsDefaultState.provenDefault : ownDefault || (s.name !== "default" && names.has("default"));
    if (provenDefault) {
      return "it is a default export, so a file can import it under any name";
    }
    if (jsDefaultState?.maybeDefault) {
      return "another file re-exports a symbol of this name from an unread or unresolved module as a default export, so a file may import it under any name";
    }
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

const isWordChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

const RUBY_STMT_PREFIX = new Set(["then", "else", "ensure", "do", "begin", "rescue", "when", "in", "and", "or"]);

// Exact boundary match for names that include punctuation (such as Ruby `active?` or `save!`)
// or multiple word parts, so `active` alone never reports a match for `active?`.
function isRubySetterOp(text: string, idx: number, pos: number, lastEqPos: number): boolean {
  const c0 = text.charCodeAt(pos);
  // Plain `=` (not `==`, `===`, `=>`, `=~`)
  if (c0 === 61) {
    const c1 = text.charCodeAt(pos + 1);
    return c1 !== 61 && c1 !== 62 && c1 !== 126;
  }
  const c1 = text.charCodeAt(pos + 1);
  // Single-char compound assignment: +=, -=, *=, /=, %=, |=, &=, ^=
  if (c1 === 61 && (c0 === 43 || c0 === 45 || c0 === 42 || c0 === 47 || c0 === 37 || c0 === 124 || c0 === 38 || c0 === 94)) return true;
  const c2 = text.charCodeAt(pos + 2);
  // Two-char compound assignment: ||=, &&=, **=, <<=, >>=
  if (c2 === 61 && ((c0 === 124 && c1 === 124) || (c0 === 38 && c1 === 38) || (c0 === 42 && c1 === 42) || (c0 === 60 && c1 === 60) || (c0 === 62 && c1 === 62))) return true;
  // Multiple assignment on the same line: `u.total, o.x = 1, 2`, `(u.total, o.x) = 1, 2`, `u.total, h["k"] = 1, 2`, etc.
  if (c0 === 44 || c0 === 41) {
    // O(1) bailout when no `=` exists anywhere later in the file.
    if (pos > lastEqPos) return false;
    const skipString = (start: number, end: number): number => {
      const quote = text.charCodeAt(start);
      let k = start + 1;
      while (k < end) {
        const ch = text.charCodeAt(k);
        if (ch === 10 || ch === 13) return -1;
        if (ch === 92 && (quote === 34 || text.charCodeAt(k + 1) === 39 || text.charCodeAt(k + 1) === 92)) {
          k += 2;
          continue;
        }
        if (ch === quote) return k;
        k++;
      }
      return end;
    };
    // Forward scan FIRST (bounded to 512 chars): bail immediately if no plain `=` on this statement,
    // and treat a truncated long line with an `=` ahead as a sound match.
    const scanEnd = Math.min(text.length, pos + 512);
    let pDelta = 0;
    let minPDelta = 0;
    let bDepth = 0;
    let foundEq = false;
    let f = pos;
    while (f < scanEnd) {
      const ch = text.charCodeAt(f);
      if (ch === 10 || ch === 13 || ch === 59 || ch === 35) return false;
      if (ch === 34 || ch === 39) {
        const close = skipString(f, scanEnd);
        // Unclosed quote before end of line means the name was inside a string or comment, not a setter.
        if (close === -1) return false;
        f = close + 1;
        continue;
      }
      if (ch === 40) {
        pDelta++;
        f++;
        continue;
      }
      if (ch === 41) {
        pDelta--;
        if (pDelta < minPDelta) minPDelta = pDelta;
        f++;
        continue;
      }
      if (ch === 91) {
        bDepth++;
        f++;
        continue;
      }
      if (ch === 93) {
        bDepth--;
        if (bDepth < 0) return false;
        f++;
        continue;
      }
      if (ch === 61 && bDepth === 0 && pDelta <= 0) {
        const prev = text.charCodeAt(f - 1);
        const next = text.charCodeAt(f + 1);
        if (next !== 61 && next !== 62 && next !== 126 && prev !== 33 && prev !== 60 && prev !== 62 && prev !== 61) {
          foundEq = true;
          break;
        }
        return false;
      }
      f++;
    }
    if (!foundEq) {
      // Truncated before reaching line/statement end while an `=` exists later: stay sound.
      return f >= scanEnd && lastEqPos >= scanEnd;
    }
    const neededParens = -pDelta;
    // Backward scan (bounded to 512 chars, stopping at line breaks only so `;` inside strings stays intact).
    const minStart = Math.max(0, idx - 512);
    let lineStart = idx;
    let hitWindowCap = false;
    while (lineStart > minStart) {
      const ch = text.charCodeAt(lineStart - 1);
      if (ch === 10 || ch === 13) break;
      lineStart--;
    }
    if (lineStart === minStart && minStart > 0) {
      const prevCh = text.charCodeAt(minStart - 1);
      if (prevCh !== 10 && prevCh !== 13) hitWindowCap = true;
    }
    if (hitWindowCap) return true;
    const parens: ("call" | "group")[] = [];
    let brack = 0;
    let prevSig = 0;
    let prevWord = "";
    let hadSpace = false;
    let parenlessCall = false;
    let sawAssign = false;
    let k = lineStart;
    while (k < idx) {
      const ch = text.charCodeAt(k);
      if (ch === 34 || ch === 39) {
        const close = skipString(k, idx);
        k = close === -1 ? k + 1 : close + 1;
        prevSig = ch;
        prevWord = "";
        hadSpace = false;
        continue;
      }
      if (ch === 32 || ch === 9) {
        hadSpace = true;
        k++;
        continue;
      }
      // Statement / block-body boundary resets statement context.
      if (ch === 59 || ch === 123 || ch === 124) {
        parens.length = 0;
        brack = 0;
        prevSig = 0;
        prevWord = "";
        hadSpace = false;
        parenlessCall = false;
        sawAssign = false;
        k++;
        continue;
      }
      if (ch === 40) {
        const isCall = !hadSpace && (isWordChar(prevSig) || prevSig === 33 || prevSig === 63 || prevSig === 41 || prevSig === 93);
        if (parens.length === 0 && brack === 0 && hadSpace && prevWord !== "" && !RUBY_STMT_PREFIX.has(prevWord)) parenlessCall = true;
        parens.push(isCall ? "call" : "group");
        prevSig = ch;
        prevWord = "";
        hadSpace = false;
        k++;
        continue;
      }
      if (ch === 41) {
        if (parens.length > 0) parens.pop();
        prevSig = ch;
        prevWord = "";
        hadSpace = false;
        k++;
        continue;
      }
      if (ch === 91) {
        brack++;
        prevSig = ch;
        prevWord = "";
        hadSpace = false;
        k++;
        continue;
      }
      if (ch === 93) {
        if (brack > 0) brack--;
        prevSig = ch;
        prevWord = "";
        hadSpace = false;
        k++;
        continue;
      }
      if (isWordChar(ch)) {
        let wEnd = k;
        while (wEnd < idx && isWordChar(text.charCodeAt(wEnd))) wEnd++;
        const word = text.slice(k, wEnd);
        if (parens.length === 0 && brack === 0) {
          if (RUBY_STMT_PREFIX.has(word) && prevSig !== 46 && prevSig !== 58) {
            parenlessCall = false;
            sawAssign = false;
            prevSig = 0;
            prevWord = "";
            hadSpace = false;
            k = wEnd;
            continue;
          }
          if (hadSpace && prevWord !== "" && !RUBY_STMT_PREFIX.has(prevWord)) parenlessCall = true;
        }
        prevSig = text.charCodeAt(wEnd - 1);
        prevWord = word;
        hadSpace = false;
        k = wEnd;
        continue;
      }
      // Preserve Ruby command suffix `!` or `?` on identifiers (e.g. `log! u.total, x = 1`).
      if ((ch === 33 || ch === 63) && !hadSpace && prevWord !== "") {
        prevSig = ch;
        prevWord = `${prevWord}${text[k]}`;
        k++;
        continue;
      }
      if (parens.length === 0 && brack === 0) {
        if (hadSpace && prevWord !== "" && !RUBY_STMT_PREFIX.has(prevWord) && (ch === 64 || ch === 36 || ch === 42)) {
          parenlessCall = true;
        }
        if (ch === 61) {
          const prev = text.charCodeAt(k - 1);
          const next = text.charCodeAt(k + 1);
          if (next !== 61 && next !== 62 && next !== 126 && prev !== 33 && prev !== 60 && prev !== 62 && prev !== 61) sawAssign = true;
        }
      }
      prevSig = ch;
      prevWord = "";
      hadSpace = false;
      k++;
    }
    if (parens.length === 0 && brack === 0 && hadSpace && prevWord !== "" && !RUBY_STMT_PREFIX.has(prevWord)) {
      parenlessCall = true;
    }
    if (parenlessCall || sawAssign || brack !== 0 || parens.includes("call")) return false;
    if (c0 === 41 && parens.length === 0) return false;
    return parens.length === neededParens && parens.length + minPDelta >= 0;
  }
  return false;
}

function hasExactName(text: string, raw: string, getLastEqPos?: () => number): boolean {
  if (raw.length === 0) return false;
  // Ruby setter `name=` is called via `=`, compound assignment (`+=`, `||=`, ...), or multiple assignment (`a.name, b = 1, 2`).
  if (raw.length > 1 && raw.endsWith("=") && isWordChar(raw.charCodeAt(raw.length - 2))) {
    const lastEqPos = getLastEqPos ? getLastEqPos() : text.lastIndexOf("=");
    if (lastEqPos === -1) return false;
    const base = raw.slice(0, -1);
    const leftWord = isWordChar(base.charCodeAt(0));
    let idx = text.indexOf(base);
    while (idx !== -1) {
      const okLeft = !leftWord || idx === 0 || !isWordChar(text.charCodeAt(idx - 1));
      if (okLeft) {
        let j = idx + base.length;
        // Direct symbol/string reference `:name=` or `"name="`
        if (text.charCodeAt(j) === 61 && idx > 0 && (text.charCodeAt(idx - 1) === 58 || text.charCodeAt(idx - 1) === 34 || text.charCodeAt(idx - 1) === 39)) return true;
        while (j < text.length && (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9)) j++;
        if (j < text.length && isRubySetterOp(text, idx, j, lastEqPos)) return true;
      }
      idx = text.indexOf(base, idx + 1);
    }
    return false;
  }
  const leftWord = isWordChar(raw.charCodeAt(0));
  const rightWord = isWordChar(raw.charCodeAt(raw.length - 1));
  let idx = text.indexOf(raw);
  while (idx !== -1) {
    const okLeft = !leftWord || idx === 0 || !isWordChar(text.charCodeAt(idx - 1));
    const end = idx + raw.length;
    const okRight = !rightWord || end === text.length || !isWordChar(text.charCodeAt(end));
    if (okLeft && okRight) return true;
    idx = text.indexOf(raw, idx + 1);
  }
  return false;
}

export function searchUnread(args: {
  files: readonly string[];
  asked: readonly Asked[];
  facts: Iterable<FileFacts>;
  fileFacts?: readonly FileFactsEntry[];
  resolveModule?: (file: string, spec: string, isBase?: boolean) => string | null;
  defaultExports: ReadonlyMap<string, string>;
  structuralReasons?: ReadonlyMap<string, string>;
  reader: RepoReader;
  now: () => number;
  limitMs: number;
  maxBytes?: number;
}): UnreadSearch {
  const maxBytes = args.maxBytes ?? SEARCH_FILE_BYTES;
  const renames = renamesOf(args.facts);
  const jsAliases = args.fileFacts ? buildJsAliasInfo(args.fileFacts, args.resolveModule) : null;
  const asked = new Map<string, string | null>();
  const found = new Map<string, string[]>();
  const skipped = new Map<string, UnreadSkipReason>();

  // Per asked symbol: the list of searchable name patterns (each pattern is an array of word parts plus exact spelling when punctuated).
  const wantedWords = new Set<string>();
  const wordToPatterns = new Map<string, { symId: string; parts: string[]; exact: string | null }[]>();

  const emptyRenames: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  for (const s of args.asked) {
    const family = s.lang ? familyOf(s.lang) : null;
    const isJs = family === "js";
    let names: Set<string>;
    let jsDefaultState: { provenDefault: boolean; maybeDefault: boolean } | undefined;
    if (isJs && jsAliases) {
      const info = jsNamesFor(s, jsAliases);
      names = info.leads;
      jsDefaultState = { provenDefault: info.provenDefault, maybeDefault: info.maybeDefault };
    } else {
      const famRenames = family ? (renames.get(family) ?? emptyRenames) : emptyRenames;
      names = namesOf(s, famRenames);
    }
    const reason = cannotSettle(s, names, args.defaultExports, args.structuralReasons, jsDefaultState);
    asked.set(s.id, reason);
    for (const n of names) {
      // Never search the JS alias "default" (from `export { X as default }`) unless the symbol itself is named "default".
      const parts = wordParts(n, isJs && n !== s.name);
      if (!parts) continue;
      const exact = parts.length === 1 && parts[0] === n ? null : n;
      const pattern = { symId: s.id, parts, exact };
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
        let cachedLastEqPos: number | undefined;
        const getLastEqPos = () => (cachedLastEqPos ??= text.lastIndexOf("="));
        const matchedSyms = new Set<string>();
        for (const w of hitWords) {
          for (const pat of wordToPatterns.get(w) ?? []) {
            if (matchedSyms.has(pat.symId)) continue;
            if (pat.parts.every((p) => hitWords.has(p)) && (pat.exact === null || hasExactName(text, pat.exact, getLastEqPos))) {
              matchedSyms.add(pat.symId);
            }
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
