// Builds the graph of a folder: list what git knows (the inventory, with
// content ids), read each file's facts from the store or a parse, model the
// projects from their manifests, then resolve. The five-second rule
// (runtime/predict.ts) decides the mode: under the line the graph is built
// fresh from facts; over it the retained index of the same capture is
// loaded when one exists, else the build runs under the budget and keeps an
// index for next time. Before either, a question on a work tree the folder
// already holds a complete build of, with its index, loads that index.
//
// Every stage checks the budget between files, so a 1 ms budget stops a
// cached vscode build within moments, partial and saying so. Reading files
// stops early enough to leave time to resolve the files read (RESOLVE_MS).
// Facts come in changed files first, so a cut never loses them. A review of
// a change to a large repository reads only the files the change is about
// (targeted.ts), the same ones on every run. The parse cap counts parses,
// never cached facts. The heap bound holds in every stage and marks the
// graph partial when passed.
//
// One text search serves the build (text-hits.ts): before the files are
// read it finds the ones that name the change, and after resolution it
// covers the ones left unread (unread.ts), each name once per file.
//
// A generation is published to the store (store/types.ts) with its
// inventory, its project model and what it could not read; the capture's
// tree is written into the repository's objects so its bytes stay readable.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { safeGitConfig } from "@openqodex/core";
import type { DiffCoverage, ImpactExportChange } from "@openqodex/core";
import type { Node as SyntaxNode, Parser, Tree } from "web-tree-sitter";
import { captureSnapshot, captureWorkingTree } from "./capture/capture.js";
import { showBlob } from "./capture/git.js";
import { blobId, inventoryDigest, langOf, listInventory, takeInventory, unreadList } from "./capture/inventory.js";
import type { Inventory, InventoryEntry, ListedFile } from "./capture/inventory.js";
import { exportChanges } from "./changes/exports.js";
import type { ChangedFile } from "./changes/exports.js";
import { goModule, LOCKFILE_BYTES, MANIFEST_BYTES } from "./discovery/manifests.js";
import { discoverProjects } from "./discovery/projects.js";
import { traceReads } from "./discovery/trace.js";
import { keptName, keysAt } from "./frameworks/shared/kept.js";
import type { ProjectModel } from "./discovery/projects.js";
import { EXTRACTOR_VERSION, extract } from "./extract.js";
import { ambientOf, familyOf } from "./types.js";
import { frameworkReaders } from "./frameworks/facts.js";
import { contextFingerprint, runFrameworks } from "./frameworks/stage.js";
import { pluginsKey } from "./frameworks/registry.js";
import { foldInline } from "./inline-fold.js";
import type { FrameworkCall } from "./frameworks/plugin.js";
import { MODEL_VERSION, TIER_RANK } from "./model/records.js";
import type { Cut } from "./model/records.js";
import { grammarVersion, parserFor } from "./parser.js";
import { RESOLVER_VERSION, createWorld, projectFolder, stableKey, symbolId } from "./resolve.js";
import type { FileInput, Resolved, World } from "./resolve.js";
import { DEFAULT_RATES, asPredictMeta, decideMode, predictMs, recordBuild } from "./runtime/predict.js";
import type { Mode } from "./runtime/predict.js";
import { RepoReader } from "./safe-fs.js";
import { NEXT, gap, namesReached } from "./gap.js";
import { INDEX_FORMAT, readIndex, serializeModel, writeIndex } from "./store/graph-files.js";
import type { GraphStore } from "./store/types.js";
import { MAX_SELECTED, TARGETED_OVER, importOf, indexImport, moduleWord, readTargeted } from "./targeted.js";
import { TextHits, spelling } from "./text-hits.js";
import type { DefFact, FileFacts, Graph, GraphEdge, GraphNode, Lang, NotRead, UnknownSite, UnreadSearch } from "./types.js";
import { MAX_SEARCH_MS, SEARCH_MS, runByLanguage, searchUnread, symbolsToAsk } from "./unread.js";

export { langOf };

export const DEFAULT_BUDGET_MS = 10_000;
export const DEFAULT_MAX_FILES = 4000; // a cap on parses per build; cached facts are not counted
export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
// Measured: a whole vscode build (14,300 files) from cached facts needs about
// 1 GB of heap (it fails under 900 MB) and 1.7 GB resident. The bound holds
// across every build stage.
export const DEFAULT_MAX_HEAP_MB = 1536;
// The time kept per file read for the stages after reading, so a build cut
// short while it reads still binds the calls of the files it read: those
// come first (the change, then the files that name it). Reading stops when
// what is left of the budget falls under this times the files read, and
// never later than RESOLVE_SHARE of the budget from its end: resolution has
// a cost of its own before its first file. Measured on an 11,000-file
// repository: the resolution, plugins and comparison of 4,091 files took
// 1.3 s, 0.32 ms a file; RESOLVE_MS is about twice that.
export const RESOLVE_MS = 0.6;
export const RESOLVE_SHARE = 0.05;
// After the files are read, the stages ask whether to stop many times a
// file: the heap is read at most this often there.
const HEAP_CHECK_MS = 10;
export const POLICY_VERSION = 1;


export type BuildArgs = {
  // The folder the files are read from: the repository, or the review's snapshot.
  repoRoot: string;
  // Paths to read first (the change), so a cut never loses them.
  files?: string[];
  // When set, the only paths the graph may read: anything else is left out
  // as if it were not in the repo (a whole-repo review passes its inventory,
  // so an excluded file never reaches the brief).
  only?: string[];
  budgetMs?: number;
  // The longest one file's parse may take, MAX_PARSE_MS when not set. A
  // test lifts it so a loaded machine does not leave a file unread.
  maxParseMs?: number;
  // The longest the search for the files that name the change may take, in
  // ms: a third of the time left to read, at most MAX_ORDER_MS, when not
  // set. A test sets it, so where the search ends does not depend on the
  // machine.
  maxOrderMs?: number;
  // The longest the per-symbol text search of unread files may take, in ms.
  maxSearchMs?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxHeapMb?: number;
  // How the heap in use is read, in bytes: process.memoryUsage().heapUsed
  // when not set. A test gives its own so it need not fill the heap.
  heapUsed?: () => number;
  // How time is read, in ms: performance.now when not set. Every deadline
  // of the build reads it. A test gives its own, so where a build is cut
  // does not depend on the machine's speed.
  now?: () => number;
  // Where facts and generations are kept: the owning repository's
  // .openqodex/graph/. Null keeps nothing (the GitHub Action's
  // --report-dir runs write nothing under .openqodex/).
  store?: GraphStore | null;
  // Why the graph folder was refused when it was opened (openStore's
  // reason); the build, kept in memory, says so first among its reasons.
  storeRefused?: string;
  // What tree the generation's capture is written as: the review snapshot,
  // or the work tree for the graph commands. Null writes no tree.
  capture?: "snapshot" | "working-tree" | null;
  onProgress?: (line: string) => void;
  // The change's base: each changed file's base version is parsed too, so a
  // symbol the change removed is known with its surviving callers, and the
  // export surface is compared in two worlds. `read`: how a base version is
  // read, when not from git in repoRoot (the server review's scope-checking
  // reader over its private clone): the bytes of `path` at the base, or null
  // when it is refused, missing or larger than `maxBytes`. `coverage`: the
  // changed lines, which detectImpact takes the touched symbols from.
  base?: { sha: string; files: ChangedFile[]; coverage?: DiffCoverage; read?: (path: string, maxBytes: number) => Promise<Buffer | null> };
  // In place of git's listing of repoRoot: the files to build from, each
  // with git's id of the bytes it holds now (the server review's
  // materialised snapshot, a folder with no .git). Only these paths exist
  // for the graph and nothing runs git. Such a build keeps nothing: `store`
  // and `capture` must be left out.
  inventory?: ListedFile[];
  // What reads the files of repoRoot, a RepoReader of its own when not set.
  // A test gives one that counts the reads.
  reader?: RepoReader;
  // Forces the mode (tests and `graph build --full`); otherwise the
  // five-second rule decides.
  mode?: Mode;
};

// The key of a file's facts: the extractor, the grammar and the content.
// The framework plugins are part of it: a plugin added or bumped re-reads
// every file (frameworks/registry.ts).
export function factsKey(lang: Lang, blob: string): string {
  return createHash("sha1").update(`${EXTRACTOR_VERSION}\0${lang}\0${grammarVersion(lang)}\0${pluginsKey()}\0${blob}`).digest("hex");
}

// The graph input digest of a capture (PLAN.md 3.2.0): the eligible files
// and their content ids, the graph's versions and index format, every file
// the project model read or looked for (tsconfig chains, manifests,
// workspace files, lockfiles, go.mod files) with its content or its
// absence, what the model made of the work tree, the files left out and
// why, the size cap that decides which are left out, and the framework
// plugins with the paths their output depends on (templates, view files,
// marker files), which no source entry names. The same digest means the
// same graph. The build keys its kept index by it, and the query layer
// compares it to say whether files changed since a build.
export function captureDigest(args: { inv: Inventory; only: string[] | null; maxFileBytes: number; reads: [string, string][]; model: ProjectModel }): string {
  const { inv } = args;
  return inventoryDigest(inv.entries, {
    versions: { model: MODEL_VERSION, extractor: EXTRACTOR_VERSION, resolver: RESOLVER_VERSION, policy: POLICY_VERSION },
    index: INDEX_FORMAT,
    only: args.only,
    maxFileBytes: args.maxFileBytes,
    projects: args.reads,
    // And what the model made of the work tree beyond the files it read:
    // where each file: dependency leads (a folder walked by identity, which
    // may become a link while no listed file changes) and why a file could
    // not be read.
    model: createHash("sha256").update(JSON.stringify(serializeModel(args.model))).digest("hex"),
    tooBig: [...inv.tooBig].sort(),
    unreadable: [...inv.unreadable].sort(),
    // Only when there is one, so a repository with none keeps its digest.
    ...(Object.keys(inv.unread).length > 0 ? { unread: unreadList(inv.unread) } : {}),
    frameworks: contextFingerprint(inv.all),
  });
}

// The digest of the work tree of `root` as a build of it now would compute
// it, with no file read but the ones the build's capture and project model
// read.
export async function workTreeDigest(root: string, maxFileBytes: number): Promise<string> {
  const reader = new RepoReader(root);
  const inv = await takeInventory(root, reader, { maxFileBytes });
  const traced = traceReads(reader);
  const model = discoverProjects(inv.all, traced.reader, traced.look);
  readGoModules(traced.reader, inv.all);
  readDeclarations(traced.reader, inv.all);
  return captureDigest({ inv, only: null, maxFileBytes, reads: traced.entries(), model });
}

function readGoModules(reader: RepoReader, all: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (const f of all) {
    if (f !== "go.mod" && !f.endsWith("/go.mod")) continue;
    if (f.split("/").some((part) => part === "node_modules" || part === "vendor")) continue;
    try {
      const mod = goModule(reader.read(f, MANIFEST_BYTES) ?? "");
      if (mod) out.push([mod, posix.dirname(f) === "." ? "" : posix.dirname(f)]);
    } catch {
      // unreadable go.mod: its imports stay outside the repo
    }
  }
  return out;
}

// Declaration files (`.d.ts`), which the graph does not read as source, are
// read for one fact: the global names they declare as plain data
// (`declare const V: string`). Read through the traced reader, so their
// contents are part of the capture's digest. Past the cap the rest are not
// read, and the names they declare stay unknown. The cap counts every
// file read, one that declares nothing too.
const DECLARATION = /\.d\.[cm]?ts$/;
const DECLARATION_FILES = 500;
function readDeclarations(reader: RepoReader, all: string[]): [string, string][] {
  const out: [string, string][] = [];
  let read = 0;
  for (const f of all) {
    if (read >= DECLARATION_FILES) break;
    if (!DECLARATION.test(f) || langOf(f.replace(DECLARATION, ".ts")) === null) continue;
    read++;
    const text = reader.read(f, MANIFEST_BYTES);
    if (text !== null && text.includes("declare")) out.push([f, text]);
  }
  return out;
}

// The global names each declaration file declares as plain data, parsed and
// extracted as a source file is, with the same limit on one parse, and how
// many files the deadline or `stop` left unread.
export async function declaredPlain(files: [string, string][], deadline: number, parseMs = MAX_PARSE_MS, stop?: () => boolean, now: () => number = () => performance.now()): Promise<{ declared: { file: string; names: string[] }[]; notRead: number }> {
  if (files.length === 0) return { declared: [], notRead: 0 };
  if (now() > deadline || stop?.()) return { declared: [], notRead: files.length };
  const out: { file: string; names: string[] }[] = [];
  let read = 0;
  const parser = await parserFor("typescript");
  try {
    for (const [file, text] of files) {
      // Past the build's budget or memory bound no parse starts: the names stay unknown, a floor.
      if (now() > deadline || stop?.()) break;
      const limit = Math.min(now() + parseMs, deadline);
      const tree = parser.parse(text, null, { progressCallback: (() => now() > limit) as unknown as (state: unknown) => void });
      // A parse the limit cut read nothing: the file stays among the unread.
      if (!tree) continue;
      read++;
      try {
        const names = ambientOf(file, extract(tree, "typescript"));
        if (names.length > 0) out.push({ file, names });
      } finally {
        tree.delete();
      }
    }
  } finally {
    parser.delete();
  }
  return { declared: out, notRead: files.length - read };
}


function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

// Parsers, one per language, closed after the build.
// The longest one file's parse may take: tree-sitter's error recovery is
// slow on some broken input (an unclosed comment of half a megabyte takes
// minutes), so a parse past this, or past the build's budget, is stopped
// and the file is listed as not read.
export const MAX_PARSE_MS = 2000;

class Parsers {
  constructor(
    private readonly parseMs = MAX_PARSE_MS,
    private readonly now: () => number = () => performance.now(),
  ) {}
  private map = new Map<Lang, Parser>();
  count = 0; // parses started: what the parse cap counts
  // "slow" when the last parse was stopped at MAX_PARSE_MS, "budget" when at the build's deadline.
  stopped: "slow" | "budget" | null = null;
  async facts(lang: Lang, content: string, deadline: number): Promise<FileFacts | null> {
    let parser = this.map.get(lang);
    if (!parser) {
      parser = await parserFor(lang);
      this.map.set(lang, parser);
    }
    this.count++;
    this.stopped = null;
    const started = this.now();
    const limit = Math.min(started + this.parseMs, deadline);
    // Returning true from the progress callback cancels the parse.
    const progressCallback = (() => this.now() > limit) as unknown as (state: unknown) => void;
    const tree = parser.parse(content, null, { progressCallback });
    if (!tree) {
      this.stopped = limit === deadline && deadline < started + this.parseMs ? "budget" : "slow";
      return null;
    }
    try {
      // The plugins' readers ride on the extractor's walk: one walk of the tree for everything.
      const reading = frameworkReaders(tree.rootNode, lang, content);
      const facts = extract(tree, lang, reading.visitors);
      const frameworks = reading.finish();
      if (frameworks) facts.frameworks = frameworks;
      if (facts.unread && facts.unread.length > 0) {
        const spans = errorLineSpans(tree);
        const keys = keysAt(content, (line) => lineInSpans(line, spans));
        if (keys.size > 0) dropNames(facts, spans, keys);
        return scrubUnreadFacts(facts, spans, keys, false) as FileFacts;
      }
      return facts;
    } finally {
      tree.delete();
    }
  }
  close(): void {
    for (const p of this.map.values()) p.delete();
  }
}

function errorLineSpans(tree: Tree): [number, number][] {
  if (!tree.rootNode.hasError) return [];
  const spans: [number, number][] = [];
  const stack: SyntaxNode[] = [tree.rootNode];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.type === "ERROR" || cur.isMissing) {
      spans.push([cur.startPosition.row + 1, cur.endPosition.row + 1]);
      continue;
    }
    if (cur.hasError) {
      for (let i = 0; i < cur.childCount; i++) {
        const c = cur.child(i);
        if (c && c.hasError) stack.push(c);
      }
    }
  }
  return spans;
}

function lineInSpans(line: number, spans: readonly [number, number][]): boolean {
  for (const [lo, hi] of spans) {
    if (line >= lo && line <= hi) return true;
  }
  return false;
}

// Take out of `keys` each word the code outside the unread regions uses as a
// name: a fact on a line of its own there holds it (a definition, a call).
function dropNames(value: unknown, spans: readonly [number, number][], keys: Set<string>): void {
  if (value === null || typeof value !== "object") return;
  const rec = value as Record<string, unknown>;
  const clean = typeof rec.line === "number" && !lineInSpans(rec.line, spans);
  for (const v of Object.values(rec)) {
    if (typeof v !== "string") dropNames(v, spans, keys);
    else if (clean) keys.delete(v);
  }
}

// Replace key-shaped runs in strings and object keys of facts created inside
// unread syntax regions (e.g. an unclosed string containing an API key), while
// keeping clean identifiers outside those error spans intact and leaving
// bodyHash untouched because 16 hex digits look key-shaped. A run written
// inside those regions (`only`) goes from every fact: a file's list of names
// has no line, and a definition's field or parameter has the line it starts on.
function scrubUnreadFacts(value: unknown, spans: readonly [number, number][], only: ReadonlySet<string>, inError: boolean): unknown {
  if (typeof value === "string") return keptName(value, inError ? undefined : only);
  if (Array.isArray(value)) return value.map((item) => scrubUnreadFacts(item, spans, only, inError));
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const nextInError = inError || (typeof rec.line === "number" && lineInSpans(rec.line, spans));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k === "bodyHash") out[k] = v;
      else out[keptName(k, nextInError ? undefined : only)] = scrubUnreadFacts(v, spans, only, nextInError);
    }
    return out;
  }
  return value;
}

// One file's local facts from its text, parsed and extracted exactly as a
// build does it, with the same limit on one parse. Null when the parse was
// stopped at MAX_PARSE_MS. The parser and the tree are freed before it returns.
export async function extractFacts(lang: Lang, content: string): Promise<FileFacts | null> {
  const parsers = new Parsers();
  try {
    return await parsers.facts(lang, content, Number.POSITIVE_INFINITY);
  } finally {
    parsers.close();
  }
}

const MANIFESTS = /(^|\/)(package\.json|tsconfig\.json|jsconfig\.json|pnpm-workspace\.yaml|pyproject\.toml|setup\.cfg|go\.mod|go\.work|Gemfile|pom\.xml|build\.gradle|build\.gradle\.kts|settings\.gradle|settings\.gradle\.kts)$/;
export function isManifest(path: string): boolean {
  return MANIFESTS.test(path);
}

// What a JavaScript or TypeScript file exports: each name another file
// imports it by, and what that name stands for.
function exportTable({ defs, exportsLocal, imports, defaultExport }: FileFacts): Map<string, string> {
  return new Map([
    ...defs.filter((d) => d.topLevel && d.exported).map((d) => [d.name, d.name] as const),
    ...exportsLocal.map((e) => [e.exported, e.local] as const),
    ...imports.filter((i) => i.reexport).flatMap((i) => i.names.map((n) => [n.local, `${i.spec} ${n.imported}`] as const)),
    ...(defaultExport === null ? [] : [["default", defaultExport] as const]),
  ]);
}

// The names the files that name a change are found by: the declarations the
// change added, changed or removed (a body that differs from the base, a
// changed line inside it, which may be a comment the body's hash leaves out,
// or a name on one side only), or every declaration of a changed file whose base
// was not read, and each name such a one is exported under. Then each name a
// changed file exports on one side only or for something else there: with
// `export { a as b }` turned into `as c`, or an `export` dropped, no
// declaration changed, and its importers still write it. Left out: a name
// shorter than three characters, which prose is full of, and one a JavaScript
// or TypeScript module keeps to itself (`Props`), which no other file can use.
// A name most files of a repository use would pull most files ahead and
// order nothing, so it is left out too, unless the build reads only the files
// the change is about (`aimed`). There the names take turns (targeted.ts), so
// a common one cannot crowd out the rest; but no caller writes a name the
// language runs by itself (`constructor`). At most MAX_ORDER_NAMES: a
// declaration with only a changed line inside it, its body the same, comes
// after every other, and among each of the two the telling names come first.
export const MAX_ORDER_NAMES = 200;
const COMMON_NAMES = new Set(["get", "set", "run", "new", "init", "close", "open", "call", "apply", "main", "test", "setUp", "tearDown", "toString", "equals", "hashCode", "valueOf", "render", "constructor", "__init__", "String", "Error", "value", "name", "type", "data", "id", "key", "size", "length", "start", "stop", "update", "create", "delete", "remove", "add", "build", "handle", "execute", "process", "load", "save", "read", "write", "reset", "clear", "list", "map", "filter", "find", "parse", "format", "validate", "next", "default", "index", "props", "self", "this", "super"]);
const ORDER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*[?!=]?$/; // a Ruby method may end in a mark

export function changedNames(inputs: FileInput[], changed: ReadonlySet<string>, baseFacts: ReadonlyMap<string, { facts: FileFacts }>, aimed = false, coverage?: DiffCoverage): string[] {
  const out: string[] = [];
  const rebound: string[] = [];
  const sameBody: string[] = [];
  const key = (d: DefFact) => `${d.kind}\0${d.owner ?? ""}\0${d.name}`;
  const add = (d: DefFact, f: FileFacts, to = out) => {
    if ((!d.topLevel && d.bodyHash === undefined) || (aimed && runByLanguage(d.name, f.lang))) return;
    const under = f.exportsLocal.filter((e) => e.local === d.name && e.exported !== "default").map((e) => e.exported);
    if (d.exported || !f.esm || f.defaultExport === d.name || under.length > 0) to.push(d.name, ...under);
  };
  const current = new Map(inputs.filter((i) => changed.has(i.path)).map((i) => [i.path, i.facts]));
  for (const path of new Set([...current.keys(), ...baseFacts.keys()])) {
    const now = current.get(path);
    const was = baseFacts.get(path)?.facts;
    const before = new Map(was?.defs.map((d) => [key(d), d.bodyHash]));
    const after = new Set(now?.defs.map(key));
    const lines = coverage?.get(path);
    if (now) for (const d of now.defs) {
      if (!before.has(key(d)) || before.get(key(d)) !== d.bodyHash) add(d, now);
      else if (lines?.overlaps(d.line, d.endLine)) add(d, now, sameBody);
    }
    if (was) for (const d of was.defs) if (!after.has(key(d))) add(d, was);
    if (was && familyOf(was.lang) === "js") {
      const [old, cur] = [exportTable(was), now ? exportTable(now) : new Map<string, string>()];
      // A default import is written under any name, most often the declared one.
      for (const [a, b] of [[old, cur], [cur, old]] as const) for (const [name, stands] of a) if (b.get(name) !== stands) rebound.push(name === "default" ? stands : name);
    }
  }
  const ranked = (list: string[]) => {
    const names = list.filter((n) => n.length >= 3 && ORDER_NAME.test(n));
    const telling = names.filter((n) => !COMMON_NAMES.has(n));
    return aimed ? [...telling, ...names] : telling;
  };
  return [...new Set([...ranked([...out, ...rebound]), ...ranked(sameBody)])].slice(0, MAX_ORDER_NAMES);
}

// The longest the search for the files that name the change may take.
export const MAX_ORDER_MS = 3000;

export async function buildGraph(args: BuildArgs): Promise<Graph> {
  const now = args.now ?? (() => performance.now());
  const started = now();
  const budgetMs = args.budgetMs ?? DEFAULT_BUDGET_MS;
  const deadline = started + budgetMs;
  const maxParseMs = args.maxParseMs ?? MAX_PARSE_MS;
  const maxFiles = args.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = args.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxHeap = (args.maxHeapMb ?? DEFAULT_MAX_HEAP_MB) * 1024 * 1024;
  const heapUsed = args.heapUsed ?? (() => process.memoryUsage().heapUsed);
  const store = args.store ?? null;
  const stages: Record<string, number> = {};
  let mark = now();
  const stage = (name: string) => {
    const t = now();
    stages[name] = Math.round((stages[name] ?? 0) + (t - mark));
    mark = t;
  };
  const overBudget = () => now() > deadline;
  // Reading files stops at this deadline; resolution and the stages after it run to the budget's.
  const hasChange = (args.files?.length ?? 0) > 0 || args.base !== undefined;
  let eligible = 0;
  let filesRead = 0;
  const searchReserve = () => (hasChange ? Math.min(args.maxSearchMs ?? MAX_SEARCH_MS, budgetMs * 0.1, SEARCH_MS * Math.max(0, eligible - filesRead)) : 0);
  const readDeadline = () => deadline - Math.max(filesRead * RESOLVE_MS, budgetMs * RESOLVE_SHARE) - searchReserve();
  const overRead = () => now() > readDeadline();
  const reasons: string[] = [];
  if (!store && args.storeRefused) reasons.push(`the graph folder is not used: ${args.storeRefused}`);
  const refusedBefore = store?.refusedFacts ?? 0;
  const changedBefore = store?.changedFacts ?? 0;
  const cuts: Cut[] = [];
  const notRead: NotRead[] = [];

  // ---------- inventory ----------
  if (args.inventory && (store !== null || args.capture)) throw new Error("a build from an inventory keeps nothing: pass no store and no capture");
  const reader = args.reader ?? new RepoReader(args.repoRoot);
  const only = args.only === undefined ? undefined : new Set(args.only);
  const inv = args.inventory ? listInventory(args.repoRoot, reader, { files: args.inventory, maxFileBytes, only }) : await takeInventory(args.repoRoot, reader, { maxFileBytes, only });
  // Every eligible file is known, read or not: an import lands on a file
  // over the size cap or one that could not be read, and a lookup there is
  // a gap (unread, below), never a missing definition.
  const known = new Set([...inv.entries.map((e) => e.path), ...inv.tooBig, ...inv.unreadable]);
  for (const f of inv.all) if (f.endsWith("__init__.py") && langOf(f) !== null) known.add(f);
  for (const f of inv.tooBig) notRead.push({ file: f, reason: "size" });
  for (const f of inv.unreadable) notRead.push({ file: f, reason: "unreadable" });
  eligible = inv.entries.length + inv.tooBig.length + inv.unreadable.length;
  const unreadLanguages = unreadList(inv.unread);
  // The change first, then everything else in git's order. When the parse
  // cap or the time budget may stop reading the rest, the files that name
  // a changed declaration move ahead of it, and in a large repository only
  // the files the change is about are read (below).
  const firstSet = new Set((args.files ?? []).filter((f) => known.has(f)));
  const first = inv.entries.filter((e) => firstSet.has(e.path));
  const rest = inv.entries.filter((e) => !firstSet.has(e.path));
  const order = [...first, ...rest];
  stage("inventory");

  // ---------- projects ----------
  // Read first, and traced: what the model read and looked for is part of
  // what a kept index is matched by.
  const traced = traceReads(reader);
  const model = discoverProjects(inv.all, traced.reader, traced.look);
  const goModules = readGoModules(traced.reader, inv.all);
  const declarations = readDeclarations(traced.reader, inv.all);
  stage("projects");

  const meta = store ? asPredictMeta(store.readMeta()?.predict ?? null) : null;
  const config = { budgetMs, maxFiles, maxFileBytes, maxHeapMb: Math.round(maxHeap / 1024 / 1024) };
  const versions = { model: MODEL_VERSION, extractor: EXTRACTOR_VERSION, resolver: RESOLVER_VERSION, policy: POLICY_VERSION };
  // What a kept index was resolved from (captureDigest above). Recomputed
  // below if any file changes between inventory listing and reading.
  let digest = captureDigest({ inv, only: args.only ?? null, maxFileBytes, reads: traced.entries(), model });

  // ---------- the kept index of this very capture ----------
  // A question on a work tree the folder already holds a complete build
  // of, with its index, loads that index whatever the mode: the same graph
  // (retained equals fresh), with nothing to parse, read or resolve. The
  // five-second rule decides how to build only when there is something to
  // build, so nothing is predicted or recorded here, and the answer names
  // the mode the rule holds (with no mode recorded yet, it builds). A
  // forced mode (tests, `graph build --full`) and a comparison with a base
  // always build. The store checks every file
  // of the index against its build's manifest: a file cut short, changed or
  // gone makes the build unusable, and the graph is built as if it were
  // not there.
  if (!args.mode && !args.base && store && meta) {
    const kept = store.list().find((m) => m.capture.digest === digest && m.complete && m.hasIndex);
    const opened = kept ? store.open({ id: kept.id }) : null;
    const loaded = opened ? readIndex(opened) : null;
    if (kept && loaded) {
      stage("load-index");
      const durationMs = Math.round(now() - started);
      args.onProgress?.(`Code graph: ${plural(loaded.status.filesParsed, "file")} from the kept index in ${(durationMs / 1000).toFixed(1)} s`);
      return { ...loaded, repoRoot: args.repoRoot, digest, status: { ...loaded.status, durationMs, parses: 0, cacheHits: 0, mode: meta.mode, generation: kept.id, predictedMs: null, stages } };
    }
  }

  // ---------- the mode ----------
  // Asked once per file: on a kept store each question looks on disk.
  const cachedPaths = new Set(store ? order.filter((e) => store.hasFacts(factsKey(e.lang, e.blob))).map((e) => e.path) : []);
  const cached = cachedPaths.size;
  const predicted = predictMs(meta, { eligible, cached });
  const decided = args.mode ? { mode: args.mode, streak: 0 } : decideMode(meta, predicted);
  stage("predict");

  // Retained: the same capture's index, when a complete one is kept.
  if (decided.mode === "retained" && store && !args.base) {
    const reused = store.list().find((m) => m.capture.digest === digest && m.complete && m.hasIndex);
    const opened = reused ? store.open({ id: reused.id }) : null;
    const loaded = opened ? readIndex(opened) : null;
    if (reused && loaded) {
      stage("load-index");
      const durationMs = Math.round(now() - started);
      // Recorded for the mode and its streak; nothing was parsed or resolved, so no rate is measured.
      const next = recordBuild(meta, { eligible, parsed: 0, cached: 0, stages: { parse: 0, facts: 0, other: durationMs }, predictedMs: predicted, actualMs: durationMs, mode: decided.mode, streak: decided.streak }, { rates: false });
      try {
        await store.updateMeta((m) => ({ ...m, predict: next }));
      } catch {
        // the record is lost; the next build decides again
      }
      args.onProgress?.(`Code graph: ${plural(loaded.status.filesParsed, "file")} from the retained index in ${(durationMs / 1000).toFixed(1)} s`);
      return { ...loaded, repoRoot: args.repoRoot, digest, status: { ...loaded.status, durationMs, parses: 0, cacheHits: 0, mode: "retained", generation: reused.id, predictedMs: predicted, stages } };
    }
  }

  // ---------- facts ----------
  const parsers = new Parsers(maxParseMs, now);
  const inputs: FileInput[] = [];
  const keys = new Map<string, { key: string; blob: string; lang: Lang }>();
  let hits = 0;
  let parseCapped = 0;
  let notSelected = 0;
  let budgetStopped = false;
  let memoryFilesStopped = false;
  let changedDuringBuild = 0;
  let factsMs = 0;
  let parseMs = 0;
  const memo = new Map<string, FileFacts>(); // facts of this build, for the base side of unchanged content
  let storageRefused = 0;
  const factsFor = async (lang: Lang, blob: string, read: () => Buffer | null, canParse: boolean): Promise<{ facts: FileFacts | null; key: string; blob: string; parsed: boolean; stopped?: "slow" | "budget" | null }> => {
    let key = factsKey(lang, blob);
    const t0 = now();
    const hit = memo.get(key) ?? store?.readFacts(key) ?? null;
    if (hit) {
      factsMs += now() - t0;
      memo.set(key, hit);
      return { facts: hit, key, blob, parsed: false };
    }
    if (!canParse) return { facts: null, key, blob, parsed: false };
    const t1 = now();
    const bytes = read();
    if (bytes === null) return { facts: null, key, blob, parsed: false };
    // A file that changed since the inventory is keyed by what was read.
    const actual = blobId(bytes);
    if (actual !== blob && blobId(Buffer.from(bytes.toString("utf8").replace(/\r\n/g, "\n"))) !== blob) {
      changedDuringBuild++;
      blob = actual;
      key = factsKey(lang, blob);
    }
    const facts = await parsers.facts(lang, bytes.toString("utf8"), readDeadline());
    parseMs += now() - t1;
    if (!facts) return { facts: null, key, blob, parsed: true, stopped: parsers.stopped };
    memo.set(key, facts);
    // The graph folder's bound holds while the build writes, not only when it publishes.
    if (store && store.writeFacts(key, facts) === "over-budget") storageRefused++;
    return { facts, key, blob, parsed: true };
  };
  // Reads the facts of each file of `list` in turn, under every cap. Past
  // the budget or the memory bound nothing more is admitted, cached facts
  // included: the files left are listed as not read, and the cause is
  // returned.
  const readFiles = async (list: InventoryEntry[]): Promise<"budget" | "memory" | null> => {
    for (const [i, e] of list.entries()) {
      if (overRead()) {
        budgetStopped = true;
        for (const left of list.slice(i)) notRead.push({ file: left.path, reason: "budget" });
        return "budget";
      }
      if (heapUsed() > maxHeap) {
        memoryFilesStopped = true;
        for (const left of list.slice(i)) notRead.push({ file: left.path, reason: "memory" });
        return "memory";
      }
      const canParse = parsers.count < maxFiles;
      const got = await factsFor(e.lang, e.blob, () => reader.readBytes(e.path, maxFileBytes), canParse);
      if (!got.facts) {
        if (!canParse) {
          parseCapped++;
          notRead.push({ file: e.path, reason: "parse-cap" });
        } else if (got.stopped) {
          if (got.stopped === "budget") budgetStopped = true;
          notRead.push({ file: e.path, reason: got.stopped === "slow" ? "slow-parse" : "budget" });
        } else notRead.push({ file: e.path, reason: got.parsed ? "parse-error" : "unreadable" });
        continue;
      }
      if (!got.parsed) hits++;
      keys.set(e.path, { key: got.key, blob: got.blob, lang: e.lang });
      inputs.push({ path: e.path, facts: got.facts });
      filesRead++;
    }
    return null;
  };
  try {
    // Every cap holds for every file, the changed ones too: they come
    // first, so a cap reached late never loses them, and one reached early
    // says so.
    const firstStop = await readFiles(first);
    stage("facts");

    // ---------- the memory bound past the files ----------
    // Base manifests, declarations, resolution, the framework plugins and the
    // export comparison hold the memory bound too: past it they stop as they
    // stop at the budget, and the graph is partial.
    let heapStopped = false;
    let heapReadAt = Number.NEGATIVE_INFINITY;
    const overHeap = () => {
      if (heapStopped) return true;
      heapReadAt = now();
      if (heapUsed() > maxHeap) heapStopped = true;
      return heapStopped;
    };
    const heapNote = `the heap passed the ${config.maxHeapMb} MB memory bound`;

    // ---------- base versions of the changed files ----------
    // Read right after the changed files and before the rest, so the parse
    // cap never leaves them out: a removed symbol is then known on a large
    // repository too, and its name orders the rest.
    const baseFacts = new Map<string, { file: string; facts: FileFacts }>();
    const current = new Set(inputs.map((i) => i.path));
    let removalUnchecked = 0;
    const baseManifests = new Map<string, string | null>();
    const base = args.base;
    const readBase = base?.read ?? ((path: string, maxBytes: number) => showBlob(args.repoRoot, base?.sha ?? "", path, maxBytes));
    for (const f of args.base?.files ?? []) {
      if (f.status === "added" || !args.base) continue;
      const basePath = f.oldPath ?? f.path;
      if (isManifest(basePath)) {
        if (overRead()) budgetStopped = true;
        else if (!overHeap()) {
          const bytes = await readBase(basePath, LOCKFILE_BYTES);
          baseManifests.set(basePath, bytes === null ? null : bytes.toString("utf8"));
        }
      }
      const lang = langOf(basePath);
      if (!lang) continue;
      known.add(basePath);
      if (f.status !== "deleted" && !current.has(f.path)) continue;
      // Base versions count against the same caps: the size is asked
      // before the bytes are read, and the budget, the memory bound and the
      // parse cap hold.
      const admitted = !overRead() && !overHeap();
      const bytes = admitted ? await readBase(basePath, maxFileBytes) : null;
      const got = bytes === null ? null : await factsFor(lang, blobId(bytes), () => bytes, !overRead() && parsers.count < maxFiles);
      if (!got?.facts) {
        removalUnchecked++;
        continue;
      }
      baseFacts.set(f.path, { file: basePath, facts: got.facts });
      filesRead++;
    }
    stage("base");

    // ---------- the rest of the files ----------
    // Which files write which names, for this stage and the search of the files left unread.
    const textHits = new TextHits(reader, now, { git: args.inventory || args.only ? null : { root: args.repoRoot, config: await safeGitConfig(args.repoRoot) } });
    if (firstStop !== null) {
      for (const left of rest) notRead.push({ file: left.path, reason: firstStop });
    } else {
      const room = maxFiles - parsers.count;
      const uncached = rest.reduce((n, e) => n + Number(!cachedPaths.has(e.path)), 0);
      // Whether the budget may stop reading before the end: the rest's
      // predicted read time, doubled for a slower or busier machine, against
      // the time left once the reserve for every file is kept.
      const rates = meta?.rates ?? DEFAULT_RATES;
      const restMs = 2000 * (uncached / rates.coldPerSec + (rest.length - uncached) / rates.warmPerSec);
      const mayRunOut = now() + restMs > deadline - Math.max((filesRead + rest.length) * RESOLVE_MS, budgetMs * RESOLVE_SHARE);
      // A large repository is read whole for a change only when every other
      // file's facts are kept already and there is time to read them. With
      // no source file in the change (a manifest alone) there is nothing to
      // aim at, and a caller that lists the files gets all of them.
      const aimed = eligible > TARGETED_OVER && (uncached > 0 || mayRunOut) && !args.inventory && !args.only && firstSet.size + baseFacts.size > 0;
      if ((aimed || uncached > room || mayRunOut) && !overRead()) {
        // A third of the time left to read: the search is part of the budget.
        const limit = args.maxOrderMs ?? Math.min(MAX_ORDER_MS, Math.floor((readDeadline() - now()) / 3));
        const names = changedNames(inputs, firstSet, baseFacts, aimed, args.base?.coverage);
        const sources = [...firstSet, ...[...baseFacts.values()].map((b) => b.file)].flatMap((path) => ({ path, lang: langOf(path) as Lang }));
        const modules = aimed ? [...new Set(sources.flatMap((f) => moduleWord(f.path, f.lang) ?? []))].slice(0, MAX_ORDER_NAMES) : [];
        const wanted = [...names.map((n) => spelling(n)), ...modules.map((m) => importOf(m)), aimed ? indexImport(sources) : null].flatMap((w) => w ?? []);
        const whole = textHits.search(rest.map((e) => e.path), wanted, now() + limit);
        const found = new Set(wanted.flatMap((w) => [...textHits.filesWith(w.key)]));
        const cutAt = `the search for files naming the changed code passed its ${limit} ms limit`;
        stage("order");
        if (aimed) {
          if (!whole) reasons.push(`${cutAt}, so a file it did not reach may name it and was not read`);
          const { left, found: total, foundRead } = await readTargeted({
            rest,
            // As they are and as they were: only the old import says what a name one of them passed on stood for.
            changed: [...inputs, ...[...baseFacts.values()].map((b) => ({ path: b.file, facts: b.facts }))],
            families: new Set(sources.map((f) => familyOf(f.lang))),
            follow: [...names, ...modules],
            wanted,
            hits: textHits,
            read: async (list) => {
              const before = inputs.length;
              const stopped = (await readFiles(list)) !== null;
              return { got: inputs.slice(before), stopped };
            },
            lookupFrom: (files) => createWorld({ files: [...files], known, model, goModules }).moduleLookup,
          });
          for (const e of left) notRead.push({ file: e.path, reason: "not-selected" });
          notSelected = left.length;
          if (notSelected > 0) {
            const those = foundRead === total ? "the files" : `${foundRead.toLocaleString("en-US")} of the ${plural(total, "file")}`;
            reasons.push(`the repository has ${plural(eligible, "eligible file")}, more than the ${TARGETED_OVER.toLocaleString("en-US")} a review of a change reads whole, so ${inputs.length.toLocaleString("en-US")} ${inputs.length === 1 ? "was" : "were"} read: the changed files, what they import and ${those} that name them`);
            cuts.push({ by: "not-selected", at: null, omitted: notSelected, exact: true, unit: "files", note: `a change to a repository of more than ${TARGETED_OVER} files reads the files it is about, at most ${MAX_SELECTED} besides the changed ones` });
          }
        } else {
          const list = args.inventory ? "the list's" : "git's";
          const first = found.size === 1 ? "the 1 file it had found was read first" : `the ${plural(found.size, "file")} it had found were read first`;
          if (!whole) reasons.push(`${cutAt}, so ${found.size === 0 ? `files were read in ${list} order` : `${first} and the others in ${list} order`}`);
          await readFiles([...rest.filter((e) => found.has(e.path)), ...rest.filter((e) => !found.has(e.path))]);
        }
      } else await readFiles(rest);
      stage("facts");
    }

    // ---------- projects and resolution ----------
    // Asked once per file by the resolver and by every framework plugin: kept per file.
    const projects = new Map<string, string>();
    const projectOf = (file: string): string => {
      let p = projects.get(file);
      if (p === undefined) projects.set(file, (p = projectFolder(model, goModules, file)));
      return p;
    };
    const plain = await declaredPlain(declarations, readDeadline(), maxParseMs, overHeap, now);
    const declared = plain.declared;
    // Cut by the time budget, as reading the files is: the build is partial
    // and says so. Cut by the memory bound, overHeap already marked it.
    const declarationsCut = plain.notRead > 0 && !heapStopped ? plain.notRead : 0;
    if (declarationsCut > 0) budgetStopped = true;
    // Read the heap unthrottled at the resolve stage boundary.
    if (!overBudget()) overHeap();
    let resolveStop: "budget" | "memory" | null = null;
    const stopResolve = () => {
      if (resolveStop !== null) return true;
      if (overBudget()) {
        resolveStop = "budget";
        return true;
      }
      if (heapStopped) {
        resolveStop = "memory";
        return true;
      }
      if (now() - heapReadAt < HEAP_CHECK_MS) return false;
      if (overHeap()) {
        resolveStop = "memory";
        return true;
      }
      return false;
    };
    // What a file left unread defines is not known: a lookup there is a gap,
    // never a miss. A file the change deleted or moved away is gone, not
    // unread: a call to it is the surviving caller of a removed symbol.
    const gone = new Set((args.base?.files ?? []).flatMap((f) => (f.status === "deleted" ? [f.path] : f.oldPath && f.oldPath !== f.path ? [f.oldPath] : [])));
    const unread = new Set(notRead.map((n) => n.file).filter((f) => known.has(f) && !gone.has(f)));
    const world = createWorld({ files: inputs, known, unread, model, goModules, declared, stop: stopResolve });
    const resolved = world.resolveAll();
    // What resolution left undone: the memory bound's or the time budget's.
    const resolveCut = resolved.budgetFiles.length > 0 || resolved.escapesCut;
    const resolveHeap = resolveCut && resolveStop === "memory";
    const resolveBudget = resolveCut && resolveStop !== "memory";
    if (resolveBudget) budgetStopped = true;
    if (resolveHeap && resolved.escapesCut) resolved.escapes.cutBy = "memory";
    stage("resolve");

    // ---------- frameworks ----------
    // After symbol resolution, on every build: a file whose content did not
    // change is re-read when a framework is newly detected around it.
    // Read the heap unthrottled before frameworks and before each plugin.
    if (!overBudget()) overHeap();
    let frameworkStop: "budget" | "memory" | null = null;
    const stopFrameworks = () => {
      if (overBudget()) {
        frameworkStop ??= "budget";
        return true;
      }
      if (overHeap()) {
        frameworkStop ??= "memory";
        return true;
      }
      return false;
    };
    const frameworkCalls: FrameworkCall[] = [];
    const frameworks = runFrameworks({
      files: inputs,
      paths: inv.all,
      nodes: resolved.nodes,
      defsByFile: resolved.defsByFile,
      edges: resolved.edges,
      world,
      model,
      projectOf,
      languages: new Set([...inv.entries.map((e) => e.lang), ...[...inv.tooBig, ...inv.unreadable].map((f) => langOf(f) as Lang)]),
      stop: stopFrameworks,
      stopBy: () => frameworkStop ?? (heapStopped ? "memory" : "budget"),
      stopCause: () => ((frameworkStop ?? (heapStopped ? "memory" : "budget")) === "memory" ? heapNote : "the budget ran out"),
      calls: frameworkCalls,
    });
    if (frameworkStop === "budget") budgetStopped = true;
    addFrameworkCalls(resolved.edges, frameworkCalls);
    for (const p of frameworks.plugins) {
      if (p.status !== "failed" && !(p.status === "stopped" && inputs.some((i) => i.facts.frameworks?.[p.id]))) continue;
      // Every plugin the budget stopped has the same reason: said once.
      const reason = p.reason ?? `the ${p.id} plugin did not run`;
      if (!reasons.includes(reason)) reasons.push(reason);
    }
    // A function written in place that no plugin bound is the code around it again.
    const bound = new Set<string>();
    for (const e of frameworks.edges) bound.add(e.from).add(e.to);
    for (const r of frameworks.roles) bound.add(r.target);
    foldInline(resolved, inputs, bound);
    stage("frameworks");

    // ---------- removed, moved and the export surface ----------
    const removed = removedSymbols(args.base?.files ?? [], baseFacts, inputs, resolved);
    let exportsDiff: ImpactExportChange[] = [];
    if (args.base && args.base.files.length > 0 && !overBudget() && !overHeap()) {
      const compared = await compareWorlds({
        args,
        inputs,
        baseFacts,
        baseManifests,
        known,
        unread,
        reader,
        all: inv.all,
        model,
        goModules,
        world,
        // Removed and moved definitions are reported with the removed symbols, never again as public names.
        removedKeys: new Set([...removed.values()].flat().map((n) => stableKey(n.id.replace(/^base:/, "")))),
        cuts,
        overHeap,
      });
      if (compared === null) reasons.push(`the export surface was not compared: ${heapNote}`);
      else exportsDiff = compared;
    } else if (args.base && args.base.files.length > 0) {
      if (overBudget()) budgetStopped = true;
      reasons.push(`the export surface was not compared: ${overBudget() ? "the budget ran out" : heapNote}`);
    }
    // The walks of export * and the export lookups stop with a cut, in either version.
    addWalkCuts(cuts, world);
    stage("compare");

    // ---------- the graph ----------
    const graphIn = new Map<string, GraphEdge[]>();
    const graphOut = new Map<string, GraphEdge[]>();
    for (const e of resolved.edges) {
      (graphIn.get(e.to) ?? graphIn.set(e.to, []).get(e.to))?.push(e);
      (graphOut.get(e.from) ?? graphOut.set(e.from, []).get(e.from))?.push(e);
    }
    const refsIn = new Map<string, GraphEdge[]>();
    const refsOut = new Map<string, GraphEdge[]>();
    for (const e of resolved.references) {
      (refsIn.get(e.to) ?? refsIn.set(e.to, []).get(e.to))?.push(e);
      (refsOut.get(e.from) ?? refsOut.set(e.from, []).get(e.from))?.push(e);
    }
    const unknowns: UnknownSite[] = [...resolved.unknowns];
    for (const file of resolved.budgetFiles) {
      // What the file's unresolved calls run is not known: no narrower target.
      unknowns.push(gap({ cause: resolveHeap ? "memory" : "budget", place: { file, line: 0 }, reaches: "scope", next: resolveHeap ? NEXT.memory : NEXT.budget, note: `the ${resolveHeap ? "memory bound was reached" : "budget ran out"} before every call of this file was resolved` }));
    }
    const unknownNames = new Map<string, number>();
    const valueCalls = new Map<string, number>();
    for (const u of unknowns) {
      for (const name of namesReached(u)) unknownNames.set(name, (unknownNames.get(name) ?? 0) + 1);
      if (u.scope === "project" && u.cause !== "metadata-unreadable") {
        const p = projectOf(u.file);
        valueCalls.set(p, (valueCalls.get(p) ?? 0) + 1);
      }
    }

    // ---------- the text of the files not read ----------
    let unreadSearch: UnreadSearch | undefined;
    if (notRead.length > 0 && hasChange) {
      const stopAt = Math.min(now() + (args.maxSearchMs ?? MAX_SEARCH_MS), deadline);
      const changed = new Set([...firstSet, ...(args.base?.files ?? []).map((f) => f.path)]);
      unreadSearch = searchUnread({
        files: notRead.map((n) => n.file).filter((f) => !gone.has(f)),
        asked: symbolsToAsk(changed, resolved, removed, graphIn),
        read: [
          ...inputs.map((i) => ({ file: i.path, snapshot: "current" as const, facts: i.facts })),
          ...[...baseFacts.values()].map((b) => ({ file: b.file, snapshot: "base" as const, facts: b.facts })),
        ],
        reader,
        now,
        stopAt,
        hits: textHits,
      });
      stage("unread");
    }

    const tooBig = inv.tooBig.length;
    const skipped = notRead.length;
    if (removalUnchecked > 0) reasons.push(`removed symbols were not checked in ${plural(removalUnchecked, "changed file")}`);
    if (budgetStopped) {
      const left = notRead.filter((n) => n.reason === "budget").length;
      const unresolved = resolveBudget ? resolved.budgetFiles.length : 0;
      const escapesCut = resolveBudget && resolved.escapesCut;
      const unreadParts = [left > 0 ? plural(left, "file") : "", declarationsCut > 0 ? plural(declarationsCut, "declaration file") : ""].filter(Boolean);
      const lost = [unreadParts.length > 0 ? `${unreadParts.join(" and ")} not read` : "", unresolved > 0 ? `the calls of ${plural(unresolved, "file")} not resolved` : ""].filter(Boolean).join(" and ");
      const budgetS = `${(budgetMs / 1000).toFixed(budgetMs < 1000 ? 3 : 0)} s`;
      // Reading may stop early, to keep time to resolve, and the rest finish in time: the budget did not run out then.
      reasons.push(
        overBudget()
          ? `the ${budgetS} budget ran out${lost ? ` with ${lost}` : ""}${escapesCut ? ", before every way a function escapes was found" : ""}`
          : `reading stopped early to save budget for resolving${lost ? `, with ${lost}` : ""}`,
      );
      const omitted = left + declarationsCut + unresolved;
      cuts.push({ by: "budget", at: null, omitted: omitted > 0 ? omitted : null, exact: omitted > 0, unit: "files", note: overBudget() ? `stopped ${Math.round(now() - deadline)} ms after the ${budgetMs} ms budget` : `files stopped being read early, keeping ${RESOLVE_MS} ms of the ${budgetMs} ms budget for each file read, and at least ${RESOLVE_SHARE * 100}% of it, to resolve them` });
    }
    if (memoryFilesStopped || heapStopped) {
      const left = notRead.filter((n) => n.reason === "memory").length;
      const unresolved = resolveHeap ? resolved.budgetFiles.length : 0;
      const escapesCut = resolveHeap && resolved.escapesCut;
      const lost = [left > 0 ? `${plural(left, "file")} not read` : "", unresolved > 0 ? `the calls of ${plural(unresolved, "file")} not resolved` : ""].filter(Boolean).join(" and ");
      reasons.push(!heapStopped ? `the ${config.maxHeapMb} MB memory bound left out ${plural(left, "file")}` : `the ${config.maxHeapMb} MB memory bound was reached${lost ? ` with ${lost}` : ""}${escapesCut ? ", before every way a function escapes was found" : ""}`);
      const omitted = left + unresolved;
      cuts.push({ by: "memory", at: null, omitted: omitted > 0 ? omitted : null, exact: omitted > 0, unit: "files", note: `the heap passed ${config.maxHeapMb} MB` });
    }
    if (parseCapped > 0) {
      reasons.push(`the ${plural(maxFiles, "parse")} cap left out ${plural(parseCapped, "file")}; run \`openqodex graph build\` once to complete it`);
      cuts.push({ by: "parse-cap", at: null, omitted: parseCapped, exact: true, unit: "files", note: `${maxFiles} parses per build` });
    }
    if (tooBig > 0) {
      reasons.push(`${plural(tooBig, "file")} over ${Math.round(maxFileBytes / 1024)} KB not read`);
      cuts.push({ by: "size", at: null, omitted: tooBig, exact: true, unit: "files", note: `files over ${maxFileBytes} bytes` });
    }
    const parseErrors = notRead.filter((n) => n.reason === "parse-error" || n.reason === "unreadable").length;
    if (parseErrors > 0) reasons.push(`${plural(parseErrors, "file")} could not be read or parsed`);
    // Named, since a floor in another project has no other reason that says it.
    const slow = notRead.filter((n) => n.reason === "slow-parse").map((n) => n.file);
    if (slow.length > 0) reasons.push(`${plural(slow.length, "file")} took longer than the ${maxParseMs / 1000} s limit on one parse and ${slow.length === 1 ? "was" : "were"} not read: ${slow.slice(0, 3).join(", ")}${slow.length > 3 ? ` and ${slow.length - 3} more` : ""}`);
    const gaps = model.unreadable;
    // Only a gap that can hide a relation makes the build partial
    // (discovery/projects.ts GAP_RULES); every gap is said.
    const hidingGaps = gaps.filter((g) => g.affects.length > 0);
    const firstGap = gaps[0];
    if (firstGap) reasons.push(gaps.length === 1 ? firstGap.note : `${plural(gaps.length, "manifest or tsconfig file")} could not be read, parsed or followed, the first: ${firstGap.note}`);
    if (changedDuringBuild > 0) reasons.push(`${plural(changedDuringBuild, "file")} changed while the graph was built; their facts are from what was read`);
    if (storageRefused > 0) {
      reasons.push(`the graph folder reached its ${Math.round((store?.boundBytes ?? 0) / 1024 / 1024)} MB bound: the facts of ${plural(storageRefused, "file")} were not saved and will be parsed again`);
      cuts.push({ by: "storage", at: null, omitted: storageRefused, exact: true, unit: "files", note: "facts not saved: the graph folder is at its size bound" });
    }
    if (store?.diskFull) reasons.push("the disk is full: the graph was not saved");
    const untrusted = (store?.refusedFacts ?? 0) - refusedBefore;
    if (untrusted > 0) reasons.push(`${plural(untrusted, "facts file")} in the graph folder could be changed by other users and ${untrusted === 1 ? "was" : "were"} parsed again`);
    const changed = (store?.changedFacts ?? 0) - changedBefore;
    if (changed > 0) reasons.push(`${plural(changed, "facts file")} in the graph folder differed from what openqodex recorded and ${changed === 1 ? "was" : "were"} parsed again`);
    stage("assemble");

    // If a file changed between inventory listing and reading, recompute the
    // digest from the blobs actually read so the graph's digest matches its
    // contents (never calling a reverted work tree "unchanged").
    if (changedDuringBuild > 0) {
      digest = captureDigest({
        inv: {
          ...inv,
          entries: inv.entries.map((entry) => {
            const got = keys.get(entry.path);
            return got ? { ...entry, blob: got.blob } : entry;
          }),
        },
        only: args.only ?? null,
        maxFileBytes,
        reads: traced.entries(),
        model,
      });
    }

    const durationMs = Math.round(now() - started);
    const graph: Graph = {
      repoRoot: args.repoRoot,
      nodes: resolved.nodes,
      edges: resolved.edges,
      in: graphIn,
      out: graphOut,
      references: resolved.references,
      refsIn,
      refsOut,
      dispatch: resolved.dispatch,
      summaries: resolved.summaries,
      importers: resolved.importers,
      defsByFile: resolved.defsByFile,
      removed,
      misses: resolved.misses,
      unknowns,
      unknownNames,
      valueCalls,
      escapes: resolved.escapes,
      model,
      goModules,
      projectOf,
      exportChanges: exportsDiff,
      frameworks,
      ...(unreadSearch ? { unreadSearch } : {}),
      digest,
      status: {
        status: skipped > 0 || removalUnchecked > 0 || resolved.budgetFiles.length > 0 || resolved.escapesCut || budgetStopped || heapStopped || hidingGaps.length > 0 ? "partial" : "ok",
        reason: reasons[0] ?? null,
        reasons,
        filesParsed: inputs.length,
        filesSkipped: skipped,
        durationMs,
        eligibleFiles: eligible,
        cacheHits: hits,
        parses: parsers.count,
        unresolvedSites: resolved.unresolvedSites,
        externalSites: resolved.externalSites,
        mode: decided.mode,
        generation: null,
        predictedMs: predicted,
        stages,
        cuts,
        notRead,
        ...(unreadLanguages.length > 0 ? { unreadLanguages } : {}),
      },
    };

    // ---------- publish ----------
    // Complete: nothing a later build of the same files could add. A file
    // over the size cap, or one the parser rejects, is left out the same way
    // every time; one cut by the budget, the parse cap, the memory bound or
    // a slow parse, one a change to a large repository did not need, or one
    // that vanished or changed while it was read, is not.
    // Nor is a build whose project model lacks a manifest or tsconfig that can
    // hide a relation: its index is never loaded as if nothing were missing.
    const later = new Set<NotRead["reason"]>(["budget", "parse-cap", "not-selected", "memory", "slow-parse", "unreadable"]);
    const complete =
      changedDuringBuild === 0 &&
      !notRead.some((n) => later.has(n.reason)) &&
      resolved.budgetFiles.length === 0 &&
      !resolved.escapesCut &&
      !budgetStopped &&
      !heapStopped &&
      hidingGaps.length === 0;
    // Under the five-second line too, a complete build of the work tree keeps
    // its index, so the next question on the same tree loads it (the kept
    // index above), but only when what it says is what any build of these
    // files would say: no file changed while it was read, and no facts file
    // was refused or left unsaved, whose reasons belong to this build alone.
    const steady = changedDuringBuild === 0 && untrusted === 0 && changed === 0 && storageRefused === 0;
    const withIndex = complete && (decided.mode === "retained" || (!args.mode && !args.base && steady));
    // A kept build of the same capture and configuration is the same graph:
    // it is named, and nothing new is written.
    const same = store && complete ? store.list().find((m) => m.capture.digest === digest && m.complete && (m.hasIndex || !withIndex)) : undefined;
    if (store && same) {
      graph.status.generation = same.id;
      stage("publish");
    } else if (store && !store.diskFull) {
      let treeSha: string | null = null;
      try {
        if (args.capture === "snapshot") treeSha = await captureSnapshot(args.repoRoot);
        else if (args.capture === "working-tree") treeSha = await captureWorkingTree(args.repoRoot);
      } catch (error) {
        reasons.push(`the capture's files were not kept: ${((error as Error).message ?? "").split("\n")[0]}`);
      }
      stage("capture");
      // The index's own files first: this build's projects.json, which also
      // keeps what the declaration files declare, replaces the index's.
      const files: Record<string, string> = {
        ...(withIndex ? writeIndex(graph) : {}),
        "inventory.json": JSON.stringify({ files: Object.fromEntries([...keys].map(([p, k]) => [p, k])) }),
        "projects.json": JSON.stringify({ model: serializeModel(model), goModules, ...(declared.length > 0 ? { declared } : {}) }),
        "coverage.json": JSON.stringify({ notRead, cuts, budgetFiles: resolved.budgetFiles, ...(unreadLanguages.length > 0 ? { unreadLanguages } : {}) }),
      };
      const published = await store.publish({
        manifest: {
          capture: { kind: args.capture === "working-tree" ? "working-tree" : args.capture === "snapshot" ? "snapshot" : "revision", treeSha, digest, dirtyPaths: null },
          versions,
          config,
          status: graph.status.status,
          complete,
          counts: { eligible, inGraph: inputs.length, parsed: parsers.count, fromCache: hits, skipped },
          mode: decided.mode,
          reasons,
          stages,
          wallMs: durationMs,
          hasIndex: withIndex,
        },
        files,
      });
      if (published.ok) {
        graph.status.generation = published.id;
        if (published.overBudget) reasons.push(`the graph folder is over its ${Math.round(published.overBudget.boundBytes / 1024 / 1024)} MB bound: ${plural(published.overBudget.protected.length, "build")} in use are kept`);
      } else if (published.error === "disk-full") reasons.push("the disk is full: the graph was not saved");
      else reasons.push(`the graph was not saved: ${published.reason}`);
      stage("publish");
      graph.status.reason = reasons[0] ?? null;
    }
    // The whole build, capture and publication included, measured for the five-second rule.
    const actualMs = Math.round(now() - started);
    graph.status.durationMs = actualMs;
    if (store && !store.diskFull) {
      const other = Math.max(0, actualMs - Math.round(parseMs) - Math.round(factsMs));
      const next = recordBuild(
        meta,
        {
          eligible,
          parsed: parsers.count,
          cached: hits,
          stages: { parse: Math.round(parseMs), facts: Math.round(factsMs), other },
          predictedMs: predicted,
          actualMs,
          mode: decided.mode,
          streak: decided.streak,
        },
        { part: notSelected > 0 },
      );
      try {
        await store.updateMeta((m) => ({ ...m, predict: next }));
      } catch {
        // the measurement is lost; the next build measures again
      }
    }
    args.onProgress?.(`Code graph: ${plural(inputs.length, "file")} in ${(actualMs / 1000).toFixed(1)} s (${parsers.count} parsed, ${hits} from cache, ${decided.mode})`);
    return graph;
  } finally {
    parsers.close();
  }
}

// Symbols in the base version of a changed file and gone from it now. A
// file git renamed is gone from its old path as a whole: a symbol still
// defined at the new path moved with it. Any other gone symbol moved when
// exactly one file of the change gained a definition of the same kind,
// owner and name, or else exactly one definition with the same body under
// another name (moved and renamed). impact.ts drops the move while a call
// site still reaches the old place.
function removedSymbols(files: ChangedFile[], baseDefs: Map<string, { file: string; facts: FileFacts }>, inputs: readonly FileInput[], resolved: Resolved): Map<string, GraphNode[]> {
  const keyOf = (n: GraphNode) => `${n.kind}\0${ownerOf(n.id)}\0${n.name}`;
  const baseKey = (d: DefFact) => `${d.kind}\0${d.owner ?? ""}\0${d.name}`;
  // A definition held by a callback has no owner to tell it from one at the
  // top of the file (`load` in a route handler, and `load`). Only its own
  // scope can name it, so it never stands in for the one other code names.
  const changed = new Set(files.map((f) => f.path));
  const held = new Set<string>();
  for (const i of inputs) if (changed.has(i.path)) for (const d of i.facts.defs) if (d.owner === null && !d.topLevel) held.add(symbolId(i.path, d));
  const standsIn = (d: DefFact, n: GraphNode) => !d.topLevel || !held.has(n.id);
  // Definitions the change added: in an added file, and in any other changed
  // file those its base version did not have. A file whose base version was
  // not read gained nothing that can be known.
  const gained = new Map<string, GraphNode[]>();
  const gainedBody = new Map<string, GraphNode[]>();
  for (const f of files) {
    const defs = f.status === "deleted" ? undefined : resolved.defsByFile.get(f.path);
    const base = baseDefs.get(f.path);
    if (!defs || (f.status !== "added" && !base)) continue;
    const had = new Set(base?.facts.defs.map(baseKey));
    const hadBody = new Set(base?.facts.defs.map((d) => d.bodyHash).filter(Boolean));
    for (const n of defs) {
      if (had.has(keyOf(n))) continue;
      (gained.get(keyOf(n)) ?? gained.set(keyOf(n), []).get(keyOf(n)))?.push(n);
      if (n.bodyHash && !hadBody.has(n.bodyHash)) (gainedBody.get(n.bodyHash) ?? gainedBody.set(n.bodyHash, []).get(n.bodyHash))?.push(n);
    }
  }
  const removed = new Map<string, GraphNode[]>();
  for (const [path, base] of baseDefs) {
    const renamed = base.file !== path;
    const now = new Map<string, GraphNode[]>();
    for (const n of resolved.defsByFile.get(path) ?? []) (now.get(keyOf(n)) ?? now.set(keyOf(n), []).get(keyOf(n)))?.push(n);
    const gone: GraphNode[] = [];
    for (const d of base.facts.defs) {
      // A function written in place is no symbol another file names: never a removed one.
      if (d.inlineIn !== undefined) continue;
      let to = now.get(baseKey(d))?.find((n) => standsIn(d, n));
      if (to && !renamed) continue;
      let byBody = false;
      if (!to) {
        const elsewhere = (gained.get(baseKey(d)) ?? []).filter((n) => n.file !== path && standsIn(d, n));
        if (new Set(elsewhere.map((n) => n.file)).size === 1) to = elsewhere[0];
      }
      if (!to && d.bodyHash) {
        // The same body under another name: one definition in one file only.
        const same = (gainedBody.get(d.bodyHash) ?? []).filter((n) => n.kind === d.kind && n.name !== d.name && standsIn(d, n));
        if (same.length === 1) {
          to = same[0];
          byBody = true;
        }
      }
      const node: GraphNode = {
        id: `base:${symbolId(base.file, d)}`,
        file: base.file,
        name: d.name,
        kind: d.kind,
        startLine: d.line,
        endLine: d.endLine,
        snapshot: "base",
        exported: d.exported,
        lang: base.facts.lang,
      };
      if (to) node.movedTo = { id: to.id, file: to.file, line: to.startLine, ...(byBody ? { renamed: true } : {}) };
      gone.push(node);
    }
    if (gone.length > 0) removed.set(path, gone);
  }
  return removed;
}

// A world's walk cuts, each kind once whichever version of the code made it.
// The calls a framework makes on behalf of a symbol (a FastAPI route's
// dependencies) join the calls edges: one more site on the edge between
// the two symbols, or a new edge.
function addFrameworkCalls(edges: GraphEdge[], calls: readonly FrameworkCall[]): void {
  if (calls.length === 0) return;
  const byPair = new Map<string, GraphEdge>();
  for (const e of edges) if (e.kind === "calls") byPair.set(`${e.from}\0${e.to}`, e);
  for (const c of calls) {
    const site = { file: c.site.file, line: c.site.line, column: c.site.column, tier: c.tier, evidence: c.evidence, via: c.via, note: c.note, rule: c.rule };
    const key = `${c.from}\0${c.to}`;
    const e = byPair.get(key);
    if (!e) {
      const made: GraphEdge = { from: c.from, to: c.to, kind: "calls", tier: c.tier, sites: [site] };
      edges.push(made);
      byPair.set(key, made);
      continue;
    }
    if (e.sites.some((s) => s.file === site.file && s.line === site.line && s.column === site.column && s.evidence === site.evidence)) continue;
    e.sites.push(site);
    e.tier = TIER_RANK[site.tier] > TIER_RANK[e.tier] ? site.tier : e.tier;
  }
}

function addWalkCuts(cuts: Cut[], world: World): void {
  for (const cut of world.walkCuts()) if (!cuts.some((x) => x.by === cut.by && x.note === cut.note)) cuts.push(cut);
}

// "a.ts#Cls.m@3:5" to "Cls"; "" for a symbol with no owner.
function ownerOf(id: string): string {
  const name = id.slice(id.indexOf("#") + 1, id.lastIndexOf("@"));
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(0, dot);
}

// The base world: the base version of every changed file (deleted and
// renamed files at their old path), the current facts of every other file,
// and, when a manifest changed, the project model as the base had it.
async function compareWorlds(c: {
  args: BuildArgs;
  inputs: FileInput[];
  baseFacts: Map<string, { file: string; facts: FileFacts }>;
  baseManifests: Map<string, string | null>;
  known: Set<string>;
  // The files there and not read; a changed file is unread in the base when its base version was not read.
  unread: Set<string>;
  reader: RepoReader;
  all: string[];
  model: ProjectModel;
  goModules: [string, string][];
  world: World;
  removedKeys: Set<string>;
  cuts: Cut[]; // the walk of export * adds its cut here
  // True once the heap passed the memory bound: the comparison is then not made.
  overHeap: () => boolean;
}): Promise<ImpactExportChange[] | null> {
  const changed = c.args.base?.files ?? [];
  const drop = new Set(changed.map((f) => f.path));
  const baseInputs: FileInput[] = c.inputs.filter((i) => !drop.has(i.path));
  for (const [, b] of c.baseFacts) baseInputs.push({ path: b.file, facts: b.facts });
  const baseKnown = new Set([...c.known].filter((p) => !changed.some((f) => f.status === "added" && f.path === p)));
  for (const [, b] of c.baseFacts) baseKnown.add(b.file);
  const baseUnread = new Set([...c.unread].filter((p) => !drop.has(p)));
  for (const f of changed) if (f.status !== "added" && !c.baseFacts.has(f.path) && langOf(f.oldPath ?? f.path)) baseUnread.add(f.oldPath ?? f.path);
  // The base model: the manifests as the base had them.
  let baseModel = c.model;
  const seeds: { manifest: string; files: string[] }[] = [];
  if (c.baseManifests.size > 0) {
    // A base manifest is held to the same cap as the changed one, so a file
    // over it is unreadable in both versions, never a change between them.
    const baseText = (path: string, max: number): string | null => {
      const t = c.baseManifests.get(path) ?? null;
      return t !== null && Buffer.byteLength(t, "utf8") <= max ? t : null;
    };
    const overlay = {
      root: c.reader.root,
      read: (path: string, max: number): string | null => (c.baseManifests.has(path) ? baseText(path, max) : c.reader.read(path, max)),
      readBytes: (path: string, max: number): Buffer | null => {
        const t = c.baseManifests.has(path) ? baseText(path, max) : c.reader.read(path, max);
        return t === null ? null : Buffer.from(t);
      },
    } as unknown as RepoReader;
    const baseAll = [...new Set([...c.all, ...[...c.baseManifests.keys()].filter((p) => c.baseManifests.get(p) !== null)])];
    baseModel = discoverProjects(baseAll, overlay);
    for (const manifest of c.baseManifests.keys()) {
      const dir = posix.dirname(manifest) === "." ? "" : posix.dirname(manifest);
      const base = posix.basename(manifest);
      let files: string[];
      if (base === "package.json") {
        // Every file that imports the package by name, in either world.
        const names = new Set([c.model.node.find((p) => p.file === manifest)?.pkg.name, baseModel.node.find((p) => p.file === manifest)?.pkg.name].filter((n): n is string => !!n));
        files = c.inputs.filter((i) => i.facts.imports.some((imp) => [...names].some((n) => imp.spec === n || imp.spec.startsWith(`${n}/`)))).map((i) => i.path);
      } else files = c.inputs.filter((i) => dir === "" || i.path.startsWith(`${dir}/`)).map((i) => i.path);
      seeds.push({ manifest, files });
    }
  }
  const baseWorld = createWorld({ files: baseInputs, known: baseKnown, unread: baseUnread, model: baseModel, goModules: c.goModules });
  if (c.overHeap()) return null;
  const changes = exportChanges({
    current: c.world,
    base: baseWorld,
    changed,
    files: c.inputs.map((i) => i.path),
    baseFiles: baseInputs.map((i) => i.path),
    removedKeys: c.removedKeys,
    seeds,
    nodeOf: (world, id) => {
      const n = (world === "base" ? baseWorld : c.world).node(id);
      return n ? { id: n.id, file: n.file, line: n.startLine } : null;
    },
  });
  addWalkCuts(c.cuts, baseWorld);
  return changes;
}

export type { InventoryEntry };
