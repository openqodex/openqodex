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
// Facts come in changed files first, so a cut never loses them. The parse
// cap counts parses, never cached facts. The heap bound holds in every
// stage and marks the graph partial when passed. The one timer stops the
// search for the files that name the change at its limit (callerFiles).
//
// A generation is published to the store (store/types.ts) with its
// inventory, its project model and what it could not read; the capture's
// tree is written into the repository's objects so its bytes stay readable.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { spawn } from "node:child_process";
import { safeGitConfig, safeGitEnv } from "@openqodex/core";
import type { ImpactExportChange } from "@openqodex/core";
import type { Node as SyntaxNode, Parser, Tree } from "web-tree-sitter";
import { captureSnapshot, captureWorkingTree } from "./capture/capture.js";
import { showBlob } from "./capture/git.js";
import { SOURCE_EXTENSIONS, blobId, inventoryDigest, langOf, listInventory, takeInventory, unreadList } from "./capture/inventory.js";
import type { Inventory, InventoryEntry, ListedFile } from "./capture/inventory.js";
import { exportChanges } from "./changes/exports.js";
import type { ChangedFile } from "./changes/exports.js";
import { goModule, LOCKFILE_BYTES, MANIFEST_BYTES } from "./discovery/manifests.js";
import { discoverProjects } from "./discovery/projects.js";
import { traceReads } from "./discovery/trace.js";
import { keptName } from "./frameworks/shared/kept.js";
import type { ProjectModel } from "./discovery/projects.js";
import { EXTRACTOR_VERSION, extract } from "./extract.js";
import { ambientOf } from "./types.js";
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
import type { DefFact, FileFacts, Graph, GraphEdge, GraphNode, Lang, NotRead, UnknownSite, UnreadSearch } from "./types.js";
import { MAX_SEARCH_MS, SEARCH_MS, defaultExportKey, searchUnread, symbolsToAsk } from "./unread.js";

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
  // when it is refused, missing or larger than `maxBytes`.
  base?: { sha: string; files: ChangedFile[]; read?: (path: string, maxBytes: number) => Promise<Buffer | null> };
  // In place of git's listing of repoRoot: the files to build from, each
  // with git's id of the bytes it holds now (the server review's
  // materialised snapshot, a folder with no .git). Only these paths exist
  // for the graph and nothing runs git. Such a build keeps nothing: `store`
  // and `capture` must be left out.
  inventory?: ListedFile[];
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
        const scrubbed = scrubUnreadFacts(facts, spans, false) as FileFacts;
        if (typeof scrubbed.defaultExport === "string") scrubbed.defaultExport = keptName(scrubbed.defaultExport);
        return scrubbed;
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

// Replace key-shaped runs in strings and object keys of facts created inside
// unread syntax regions (e.g. an unclosed string containing an API key), while
// keeping clean identifiers outside those error spans intact and leaving
// bodyHash untouched because 16 hex digits look key-shaped.
function scrubUnreadFacts(value: unknown, spans: readonly [number, number][], inError: boolean): unknown {
  if (typeof value === "string") return inError ? keptName(value) : value;
  if (Array.isArray(value)) return value.map((item) => scrubUnreadFacts(item, spans, inError));
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const nextInError = inError || (typeof rec.line === "number" && lineInSpans(rec.line, spans));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      const nextKey = !nextInError || k === "bodyHash" ? k : keptName(k);
      out[nextKey] = k === "bodyHash" ? v : scrubUnreadFacts(v, spans, nextInError);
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

// The names a capped build orders the rest of the files by: the
// declarations the change added, changed or removed (a body that differs
// from the base, or a name on one side only), or every declaration of a
// changed file whose base was not read. A name shorter than three
// characters, or one most files of a repository use, would pull most files
// ahead and order nothing, so it is left out; at most MAX_ORDER_NAMES.
export const MAX_ORDER_NAMES = 200;
const COMMON_NAMES = new Set(["get", "set", "run", "new", "init", "close", "open", "call", "apply", "main", "test", "setUp", "tearDown", "toString", "equals", "hashCode", "valueOf", "render", "constructor", "__init__", "String", "Error", "value", "name", "type", "data", "id", "key", "size", "length", "start", "stop", "update", "create", "delete", "remove", "add", "build", "handle", "execute", "process", "load", "save", "read", "write", "reset", "clear", "list", "map", "filter", "find", "parse", "format", "validate", "next", "default", "index", "props", "self", "this", "super"]);
const ORDER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function changedNames(inputs: FileInput[], changed: ReadonlySet<string>, baseFacts: ReadonlyMap<string, { facts: FileFacts }>): string[] {
  const out: string[] = [];
  const key = (d: DefFact) => `${d.kind}\0${d.owner ?? ""}\0${d.name}`;
  const outward = (d: DefFact) => d.topLevel || d.bodyHash !== undefined;
  const current = new Map(inputs.filter((i) => changed.has(i.path)).map((i) => [i.path, i.facts]));
  for (const path of new Set([...current.keys(), ...baseFacts.keys()])) {
    const now = current.get(path)?.defs ?? [];
    const was = baseFacts.get(path)?.facts.defs;
    if (was === undefined) {
      for (const d of now) if (outward(d)) out.push(d.name);
      continue;
    }
    const before = new Map(was.map((d) => [key(d), d.bodyHash]));
    const after = new Set(now.map(key));
    for (const d of now) if (outward(d) && (!before.has(key(d)) || before.get(key(d)) !== d.bodyHash)) out.push(d.name);
    for (const d of was) if (outward(d) && !after.has(key(d))) out.push(d.name);
  }
  return [...new Set(out)].filter((n) => n.length >= 3 && ORDER_NAME.test(n) && !COMMON_NAMES.has(n)).slice(0, MAX_ORDER_NAMES);
}

// The longest the search for the files that name the change may take.
export const MAX_ORDER_MS = 1500;
// The most output the search may give: past it the order is git's.
const ORDER_BYTES = 32 * 1024 * 1024;

// The source files of the work tree and its untracked files, as the
// inventory lists them, that name one of `names` as a whole word: one `git
// grep`, run as safeGit runs git, over the extensions the graph reads.
// "timeout" when it runs past `limitMs`, which stops it; null when git
// fails or says too much.
export async function callerFiles(repoRoot: string, names: string[], limitMs: number): Promise<Set<string> | "timeout" | null> {
  if (names.length === 0) return new Set();
  if (!(limitMs > 0)) return "timeout";
  let config: string[];
  try {
    config = await safeGitConfig(repoRoot);
  } catch {
    return null;
  }
  const argv = [...config, "grep", "-l", "-z", "-I", "-w", "-F", "--untracked", "--no-color", ...names.flatMap((n) => ["-e", n]), "--", ...SOURCE_EXTENSIONS.map((ext) => `:(icase)*${ext}`)];
  return new Promise((done) => {
    const child = spawn("git", argv, { cwd: repoRoot, env: safeGitEnv(), stdio: ["ignore", "pipe", "ignore"] });
    const out: Buffer[] = [];
    let bytes = 0;
    let ended: "timeout" | "overflow" | null = null;
    const timer = setTimeout(() => {
      ended ??= "timeout";
      child.kill("SIGKILL");
    }, limitMs);
    child.stdout?.on("data", (b: Buffer) => {
      bytes += b.length;
      if (bytes > ORDER_BYTES) {
        ended ??= "overflow";
        child.kill("SIGKILL");
      } else out.push(b);
    });
    child.on("error", () => {
      clearTimeout(timer);
      done(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (ended === "timeout") done("timeout");
      // 1: no file names any of them.
      else if (ended !== null || (code !== 0 && code !== 1)) done(null);
      else done(new Set(Buffer.concat(out).toString("utf8").split("\0").filter(Boolean)));
    });
  });
}

// `rest` with the files that name one of `names` first, each part in its
// own order (callerFiles). When the search fails or runs out of time,
// `rest` as it is.
export async function callerFirst(repoRoot: string, rest: InventoryEntry[], names: string[], limitMs: number): Promise<{ order: InventoryEntry[]; timedOut: boolean }> {
  const found = await callerFiles(repoRoot, names, limitMs);
  if (found === null || found === "timeout") return { order: rest, timedOut: found === "timeout" };
  return { order: [...rest.filter((e) => found.has(e.path)), ...rest.filter((e) => !found.has(e.path))], timedOut: false };
}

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
  const searchReserve = () => (hasChange ? Math.min(MAX_SEARCH_MS, budgetMs * 0.1, SEARCH_MS * Math.max(0, eligible - filesRead)) : 0);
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
  const reader = new RepoReader(args.repoRoot);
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
  // a changed declaration move ahead of it (callerFirst, below).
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
      // Only a build a cap may cut, read through git: an inventory build has no .git.
      const reorder = (uncached > room || mayRunOut) && !args.inventory && !overRead();
      let ordered = rest;
      if (reorder) {
        // A third of the time left to read: the search is part of the budget.
        const limit = args.maxOrderMs ?? Math.min(MAX_ORDER_MS, Math.floor((readDeadline() - now()) / 3));
        const found = await callerFirst(args.repoRoot, rest, changedNames(inputs, firstSet, baseFacts), limit);
        ordered = found.order;
        if (found.timedOut) reasons.push(`the search for files naming the changed code passed its ${limit} ms limit, so files were read in git's order`);
        stage("order");
      }
      await readFiles(ordered);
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
      stop: stopFrameworks,
      stopBy: () => frameworkStop ?? (heapStopped ? "memory" : "budget"),
      stopCause: () => ((frameworkStop ?? (heapStopped ? "memory" : "budget")) === "memory" ? heapNote : "the budget ran out"),
      calls: frameworkCalls,
    });
    if (frameworkStop === "budget") budgetStopped = true;
    addFrameworkCalls(resolved.edges, frameworkCalls);
    for (const p of frameworks.plugins) if (p.status === "failed" || (p.status === "stopped" && inputs.some((i) => i.facts.frameworks?.[p.id]))) reasons.push(p.reason ?? `the ${p.id} plugin did not run`);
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

    let unreadSearch: UnreadSearch | undefined;
    if (notRead.length > 0 && hasChange) {
      const unreadFiles = notRead.map((n) => n.file).filter((f) => !gone.has(f));
      const changedFiles = new Set<string>([...firstSet, ...(args.base?.files.map((f) => f.path) ?? [])]);
      const asked = symbolsToAsk(changedFiles, resolved, removed, graphIn);
      const defaultExports = new Map<string, string>();
      const structuralReasons = new Map<string, string>();
      const askedIds = new Set(asked.map((a) => a.id));
      const javaDefById = new Map<string, { file: string; def: DefFact; facts: FileFacts; prefix: string }>();
      const noteStructural = (file: string, facts: FileFacts, prefix: string) => {
        for (const d of facts.defs) {
          const id = `${prefix}${symbolId(file, d)}`;
          if (facts.lang === "java" && d.iface) {
            if (!d.annotation) javaDefById.set(id, { file, def: d, facts, prefix });
            continue;
          }
          const isProto = facts.lang === "python" && d.kind === "class" && ((d.bases ?? []).some((b) => b.name === "Protocol") || (d.dynamicBases ?? []).some((b) => b.head?.name === "Protocol"));
          const isTsObjAlias = (facts.lang === "typescript" || facts.lang === "tsx") && d.kind === "type" && (d.alias?.name === "{}" || d.alias?.name === "&" || Object.keys(d.fields).length > 0);
          if (d.iface || isProto || isTsObjAlias) {
            structuralReasons.set(id, "it is a structural interface, so a type can implement it without writing its name");
          }
        }
      };
      for (const i of inputs) {
        if (i.facts.defaultExport) defaultExports.set(defaultExportKey(i.path, "current"), i.facts.defaultExport);
        noteStructural(i.path, i.facts, "");
      }
      for (const b of baseFacts.values()) {
        if (b.facts.defaultExport) defaultExports.set(defaultExportKey(b.file, "base"), b.facts.defaultExport);
        noteStructural(b.file, b.facts, "base:");
      }
      if (javaDefById.size > 0) {
        const JAVA_ZERO_ARG_OBJECT = new Set(["hashCode/0", "toString/0"]);
        for (const [id, entry] of javaDefById) {
          if (!askedIds.has(id)) continue;
          const visited = new Set<string>();
          const queue: string[] = [id];
          let hasUnresolvedBase = entry.prefix !== "" && entry.def.bases.length > 0;
          const ownersBySig = new Map<string, Set<string>>();
          const absByOwner = new Map<string, { sig: string; count: number }[]>();
          let definiteOwnAbstract = 0;
          let hasEquals1 = false;
          while (queue.length > 0) {
            const cur = queue.shift() as string;
            if (visited.has(cur)) continue;
            visited.add(cur);
            const info = javaDefById.get(cur);
            if (!info) {
              hasUnresolvedBase = true;
              continue;
            }
            const fullOwner = info.def.owner ? `${info.def.owner}.${info.def.name}` : info.def.name;
            const ownAbs = new Map<string, number>();
            for (const m of info.facts.defs) {
              if (m.owner !== fullOwner || m.kind !== "method") continue;
              const sig = `${m.name}/${m.params?.length ?? 0}`;
              if (JAVA_ZERO_ARG_OBJECT.has(sig)) continue;
              if (sig === "equals/1") hasEquals1 = true;
              if (m.abstract) {
                ownAbs.set(sig, (ownAbs.get(sig) ?? 0) + 1);
                if (cur === id && sig !== "equals/1") definiteOwnAbstract++;
              }
              if (m.abstract || !m.static) {
                let owners = ownersBySig.get(sig);
                if (!owners) {
                  owners = new Set();
                  ownersBySig.set(sig, owners);
                }
                owners.add(cur);
              }
            }
            absByOwner.set(cur, [...ownAbs.entries()].map(([sig, count]) => ({ sig, count })));
            if (info.prefix === "") {
              const extEdges = (graphOut.get(cur) ?? []).filter((e) => e.kind === "inherits");
              if (info.def.bases.length > extEdges.length) hasUnresolvedBase = true;
              for (const e of extEdges) if (!visited.has(e.to)) queue.push(e.to);
            }
          }
          // Own non-Object abstract methods can never be defaulted by a super-interface.
          if (definiteOwnAbstract >= 2) continue;
          let hasCollision = false;
          for (const owners of ownersBySig.values()) {
            if (owners.size > 1) {
              hasCollision = true;
              break;
            }
          }
          let totalAbstract = 0;
          let uniqueNonEqualsAbstract = 0;
          for (const list of absByOwner.values()) {
            for (const { sig, count } of list) {
              totalAbstract += count;
              if (sig !== "equals/1" && (ownersBySig.get(sig)?.size ?? 0) === 1) uniqueNonEqualsAbstract += count;
            }
          }
          if (!hasUnresolvedBase && (totalAbstract === 0 || uniqueNonEqualsAbstract >= 2)) continue;
          if (!hasUnresolvedBase && !hasCollision && !hasEquals1) {
            if (totalAbstract === 1) {
              structuralReasons.set(id, "it is a Java functional interface, so a lambda or method reference can implement it without writing its name");
            }
          } else if (hasUnresolvedBase) {
            structuralReasons.set(id, "it is a Java interface whose super-interfaces could not all be checked, so a lambda may implement it without writing its name");
          } else {
            structuralReasons.set(id, "it is a Java interface whose abstract method count could not be settled, so a lambda may implement it without writing its name");
          }
        }
      }
      // Unread framework route tables (such as Rails config/routes.rb or Django urls.py):
      // routes defined there (like `resources :orders` or DRF routers) can dispatch to
      // controller/view handlers without writing the handler method name.
      const unreadSet = new Set(notRead.map((n) => n.file));
      const fwUnreadByApp = new Map<string, string[]>();
      const railsUnreadByProject = new Map<string, string[]>();
      const djangoUnreadByProject = new Map<string, string[]>();
      const appById = new Map(frameworks.apps.map((a) => [a.id, a]));
      const noteFwUnread = (map: Map<string, string[]>, key: string, file: string) => {
        const list = map.get(key);
        if (list) {
          if (!list.includes(file)) list.push(file);
        } else map.set(key, [file]);
      };
      for (const u of frameworks.unknowns) {
        // Only Rails and Django have central route tables that dispatch to methods by convention
        // without writing the method name (Next.js, Hono, Gin, Go net/http route by file path or named handler).
        if (u.plugin !== "rails" && u.plugin !== "django") continue;
        if (u.cause !== "file-not-parsed" || !u.affects.includes("handles")) continue;
        const file = u.site?.file;
        // Only treat the site as an unread route file when the file itself is in notRead.
        if (!file || !unreadSet.has(file)) continue;
        const byProject = u.plugin === "rails" ? railsUnreadByProject : djangoUnreadByProject;
        if ("app" in u.scope) {
          noteFwUnread(fwUnreadByApp, u.scope.app, file);
          const app = appById.get(u.scope.app);
          if (app) noteFwUnread(byProject, app.project, file);
        } else if ("project" in u.scope) {
          noteFwUnread(byProject, u.scope.project, file);
        } else if ("file" in u.scope) {
          noteFwUnread(byProject, projectOf(u.scope.file), file);
        }
      }
      if (fwUnreadByApp.size > 0 || railsUnreadByProject.size > 0 || djangoUnreadByProject.size > 0) {
        const DJANGO_IMPLICIT_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "list", "create", "retrieve", "update", "partial_update", "destroy"]);
        const normRubyOwner = (s: string) => s.replaceAll("::", ".");
        const handlerInfo = new Map<string, { plugin: "rails" | "django"; apps: Set<string> }>();
        const otherFrameworkHandlers = new Set<string>();
        const controllerOwners = new Map<string, Set<string>>();
        for (const r of frameworks.roles) {
          if (r.role !== "route_handler") continue;
          const rolePlugin = r.app
            ? appById.get(r.app)?.plugin
            : r.evidence.rule.id.startsWith("rails-")
              ? "rails"
              : r.evidence.rule.id.startsWith("django-")
                ? "django"
                : null;
          if (rolePlugin !== "rails" && rolePlugin !== "django") {
            otherFrameworkHandlers.add(r.target);
            continue;
          }
          let info = handlerInfo.get(r.target);
          if (!info) {
            info = { plugin: rolePlugin, apps: new Set<string>() };
            handlerInfo.set(r.target, info);
          }
          if (r.app) info.apps.add(r.app);
          if (rolePlugin === "rails") {
            const hashIdx = r.target.indexOf("#");
            const atIdx = r.target.lastIndexOf("@");
            if (hashIdx > 0 && atIdx > hashIdx) {
              const sym = r.target.slice(hashIdx + 1, atIdx);
              const dot = sym.lastIndexOf(".");
              if (dot > 0) {
                const ownerKey = `${r.target.slice(0, hashIdx)}#${normRubyOwner(sym.slice(0, dot))}`;
                const cset = controllerOwners.get(ownerKey) ?? new Set<string>();
                if (r.app) cset.add(r.app);
                controllerOwners.set(ownerKey, cset);
              }
            }
          }
        }
        // Also seed Rails controller classes directly (matching rails/resolve.ts controllers()) from both
        // current nodes and base files, so concern-only controllers and deleted controllers still map to
        // their Rails app's unread route files.
        const railsApps = frameworks.apps.filter((a) => a.plugin === "rails");
        const railsAppRootOf = (file: string): string | null => {
          let best: { id: string; len: number } | null = null;
          for (const app of railsApps) {
            const prefix = app.root === "" ? "" : `${app.root}/`;
            if ((prefix === "" || file.startsWith(prefix)) && (!best || app.root.length > best.len)) best = { id: app.id, len: app.root.length };
          }
          return best?.id ?? null;
        };
        if (railsApps.length > 0) {
          const railsCtrlAppOf = (file: string): string | null => {
            let best: { id: string; len: number } | null = null;
            for (const app of railsApps) {
              const prefix = app.root === "" ? "app/controllers/" : `${app.root}/app/controllers/`;
              if (file.startsWith(prefix) && (!best || app.root.length > best.len)) best = { id: app.id, len: app.root.length };
            }
            return best?.id ?? null;
          };
          for (const [id, node] of resolved.nodes) {
            if (node.kind !== "class" || node.lang !== "ruby") continue;
            if (!node.name.endsWith("Controller") || !node.file.endsWith("_controller.rb")) continue;
            const aid = railsCtrlAppOf(node.file);
            if (!aid) continue;
            const stable = normRubyOwner(id.slice(0, id.lastIndexOf("@")));
            const cset = controllerOwners.get(stable) ?? new Set<string>();
            cset.add(aid);
            controllerOwners.set(stable, cset);
          }
          for (const b of baseFacts.values()) {
            if (b.facts.lang !== "ruby" || !b.file.endsWith("_controller.rb")) continue;
            const aid = railsCtrlAppOf(b.file);
            if (!aid) continue;
            for (const d of b.facts.defs) {
              if (d.kind !== "class" || !d.name.endsWith("Controller")) continue;
              const full = normRubyOwner(d.owner ? `${d.owner}.${d.name}` : d.name);
              const ownerKey = `${b.file}#${full}`;
              const cset = controllerOwners.get(ownerKey) ?? new Set<string>();
              cset.add(aid);
              controllerOwners.set(ownerKey, cset);
            }
          }
        }
        // Track non-action Ruby methods (private, protected, or static singleton `def self.x`) in controllers
        // and concerns so Rails never warns about route dispatch to methods Rails refuses to route to.
        type RailsVisMark = { kind: "visibility"; cls: number; line: number; value: "public" | "private" | "protected"; names: string[] | null };
        const rubyNonActionMethodIds = new Set<string>();
        const noteRubyVisibility = (file: string, facts: FileFacts, prefix: string) => {
          if (facts.lang !== "ruby") return;
          const raw = facts.frameworks?.rails;
          const marksByCls = new Map<number, RailsVisMark[]>();
          if (Array.isArray(raw)) {
            for (const item of raw) {
              if (!item || typeof item !== "object" || (item as { kind?: unknown }).kind !== "visibility") continue;
              const m = item as unknown as RailsVisMark;
              let list = marksByCls.get(m.cls);
              if (!list) marksByCls.set(m.cls, (list = []));
              list.push(m);
            }
          }
          const containers = facts.defs.filter((d) => d.kind === "class" || d.kind === "module");
          for (const d of facts.defs) {
            if (d.kind !== "method" || !d.owner) continue;
            if (d.static) {
              rubyNonActionMethodIds.add(`${prefix}${symbolId(file, d)}`);
              continue;
            }
            if (marksByCls.size === 0) continue;
            const normOwner = normRubyOwner(d.owner);
            let best: DefFact | null = null;
            for (const c of containers) {
              const full = normRubyOwner(c.owner ? `${c.owner}.${c.name}` : c.name);
              if (full !== normOwner || c.line > d.line || d.line > c.endLine) continue;
              if (!best || c.endLine - c.line < best.endLine - best.line) best = c;
            }
            if (!best) continue;
            const marks = marksByCls.get(best.line);
            if (!marks) continue;
            let visible = true;
            for (const m of marks) {
              if (m.names !== null) {
                if (m.names.includes(d.name)) visible = m.value === "public";
                continue;
              }
              if (m.line < d.line) visible = m.value === "public";
            }
            if (!visible) rubyNonActionMethodIds.add(`${prefix}${symbolId(file, d)}`);
          }
        };
        for (const i of inputs) noteRubyVisibility(i.path, i.facts, "");
        for (const b of baseFacts.values()) noteRubyVisibility(b.file, b.facts, "base:");
        // Walk Ruby modules/concerns included or inherited by controller classes (e.g. `module Crud; def show`),
        // covering both current resolved edges and base-version facts (for deleted concerns or deleted controllers).
        const concernApps = new Map<string, Set<string>>();
        if (controllerOwners.size > 0) {
          const ctrlClassIds = new Set<string>();
          const ctrlIdApps = new Map<string, Set<string>>();
          for (const [id, node] of resolved.nodes) {
            if (node.kind !== "class") continue;
            const stable = normRubyOwner(id.slice(0, id.lastIndexOf("@")));
            const apps = controllerOwners.get(stable);
            if (apps) {
              ctrlClassIds.add(id);
              ctrlIdApps.set(id, apps);
            }
          }
          for (const cid of ctrlClassIds) {
            const apps = ctrlIdApps.get(cid) ?? new Set<string>();
            const seen = new Set<string>([cid]);
            const queue = [cid];
            while (queue.length > 0) {
              const cur = queue.shift() as string;
              for (const e of graphOut.get(cur) ?? []) {
                if (e.kind !== "inherits" && e.kind !== "implements") continue;
                if (seen.has(e.to)) continue;
                seen.add(e.to);
                queue.push(e.to);
                const targetStable = normRubyOwner(e.to.slice(0, e.to.lastIndexOf("@")));
                const set = concernApps.get(targetStable) ?? new Set<string>();
                for (const aid of apps) set.add(aid);
                concernApps.set(targetStable, set);
              }
            }
          }
          // Also walk base/current Ruby class/module `bases` (include/prepend/superclass) using lexical
          // Ruby constant lookup (enclosing namespaces from `b.qualifier` to root, plus superclass namespaces
          // for included modules, never unrelated namespaces by short name) so deleting a concern file
          // (alone or together with its controller) maps matching modules without silent losses.
          if (baseFacts.size > 0 && railsApps.length > 0) {
            type RbBaseRef = { raw: string; explicitRoot: boolean; norm: string; qualifier: string | null; isSuper: boolean };
            type RbContainer = { ownerKey: string; full: string; app: string | null; bases: RbBaseRef[] };
            const rbContainersByFull = new Map<string, RbContainer[]>();
            const rbContainersByKey = new Map<string, RbContainer>();
            const addRbContainers = (file: string, facts: FileFacts) => {
              if (facts.lang !== "ruby") return;
              const aid = railsAppRootOf(file);
              for (const d of facts.defs) {
                if (d.kind !== "class" && d.kind !== "module") continue;
                const full = normRubyOwner(d.owner ? `${d.owner}.${d.name}` : d.name);
                const ownerKey = `${file}#${full}`;
                const baseRefs: RbBaseRef[] = d.bases
                  .filter((b) => b.rel !== "extend")
                  .map((b) => ({
                    raw: b.name,
                    explicitRoot: b.name.startsWith("::"),
                    norm: normRubyOwner(b.name.replace(/^::/, "")),
                    qualifier: b.qualifier ? normRubyOwner(b.qualifier) : null,
                    isSuper: b.rel === undefined,
                  }));
                const prev = rbContainersByKey.get(ownerKey);
                const mergedBases = prev ? [...prev.bases, ...baseRefs.filter((r) => !prev.bases.some((p) => p.raw === r.raw && p.qualifier === r.qualifier && p.isSuper === r.isSuper))] : baseRefs;
                const entry: RbContainer = { ownerKey, full, app: aid, bases: mergedBases };
                rbContainersByKey.set(ownerKey, entry);
                let list = rbContainersByFull.get(full);
                if (!list) rbContainersByFull.set(full, (list = []));
                const existingIdx = list.findIndex((x) => x.ownerKey === ownerKey);
                if (existingIdx >= 0) list[existingIdx] = entry;
                else list.push(entry);
              }
            };
            for (const i of inputs) addRbContainers(i.path, i.facts);
            for (const b of baseFacts.values()) addRbContainers(b.file, b.facts);
            const lookupLexical = (scopeFull: string | null, ref: RbBaseRef, apps: Set<string>, superScopes: readonly string[]): RbContainer[] => {
              const candidates = new Set<string>();
              if (ref.explicitRoot) {
                candidates.add(ref.norm);
              } else {
                const startScope = ref.isSuper ? ref.qualifier : (ref.qualifier ?? scopeFull);
                if (startScope) {
                  const parts = startScope.split(".");
                  for (let n = parts.length; n > 0; n--) candidates.add(`${parts.slice(0, n).join(".")}.${ref.norm}`);
                }
                if (!ref.isSuper) {
                  for (const sup of superScopes) candidates.add(`${sup}.${ref.norm}`);
                }
                candidates.add(ref.norm);
              }
              const hits: RbContainer[] = [];
              const hitKeys = new Set<string>();
              for (const cand of candidates) {
                for (const h of rbContainersByFull.get(cand) ?? []) {
                  if (h.app && apps.size > 0 && !apps.has(h.app)) continue;
                  if (hitKeys.has(h.ownerKey)) continue;
                  hitKeys.add(h.ownerKey);
                  hits.push(h);
                }
              }
              return hits;
            };
            for (const [ownerKey, apps] of controllerOwners) {
              const seen = new Set<string>([ownerKey]);
              const queue = [ownerKey];
              while (queue.length > 0) {
                const cur = queue.shift() as string;
                const entry = rbContainersByKey.get(cur);
                if (!entry) continue;
                // Resolve superclass chain of `entry` first so `include Auth` can find constants
                // nested inside a superclass (e.g. `Admin::BaseController::Auth`).
                const superScopes: string[] = [];
                const supSeen = new Set<string>([entry.ownerKey]);
                const supQueue: RbContainer[] = [entry];
                while (supQueue.length > 0) {
                  const sc = supQueue.shift() as RbContainer;
                  for (const sref of sc.bases) {
                    if (!sref.isSuper) continue;
                    for (const sh of lookupLexical(sc.full, sref, apps, [])) {
                      if (supSeen.has(sh.ownerKey)) continue;
                      supSeen.add(sh.ownerKey);
                      superScopes.push(sh.full);
                      supQueue.push(sh);
                    }
                  }
                }
                for (const baseRef of entry.bases) {
                  for (const hit of lookupLexical(entry.full, baseRef, apps, superScopes)) {
                    if (seen.has(hit.ownerKey)) continue;
                    seen.add(hit.ownerKey);
                    queue.push(hit.ownerKey);
                    const set = concernApps.get(hit.ownerKey) ?? new Set<string>();
                    for (const aid of apps) set.add(aid);
                    concernApps.set(hit.ownerKey, set);
                  }
                }
              }
            }
          }
        }
        // For Python view classes (subclasses with a base class, or baseless mixins inherited by
        // another class in the repo) and DRF `@action`-decorated methods.
        const pyClassHasBase = new Set<string>();
        const pyClassIsBase = new Set<string>();
        const pyActionMethodIds = new Set<string>();
        const notePyFile = (file: string, facts: FileFacts, prefix: string) => {
          if (facts.lang !== "python") return;
          for (const d of facts.defs) {
            if (d.kind === "class" && (d.bases.length > 0 || (d.dynamicBases?.length ?? 0) > 0)) {
              const full = d.owner ? `${d.owner}.${d.name}` : d.name;
              pyClassHasBase.add(`${file}#${full}`);
            } else if (d.kind === "method" && d.owner && d.decorators?.includes("action")) {
              pyActionMethodIds.add(`${prefix}${symbolId(file, d)}`);
            }
          }
        };
        for (const i of inputs) notePyFile(i.path, i.facts, "");
        for (const b of baseFacts.values()) notePyFile(b.file, b.facts, "base:");
        for (const [id, node] of resolved.nodes) {
          if (node.kind !== "class" || node.lang !== "python") continue;
          if ((graphIn.get(id) ?? []).some((e) => e.kind === "inherits")) {
            pyClassIsBase.add(id.slice(0, id.lastIndexOf("@")));
          }
        }
        const fmtFiles = (files: Set<string>) => {
          const listed = [...files].sort();
          return listed.length > 3 ? `${listed.slice(0, 3).join(", ")} and ${listed.length - 3} more` : listed.join(", ");
        };
        for (const a of asked) {
          if (structuralReasons.has(a.id)) continue;
          if (otherFrameworkHandlers.has(a.id)) continue;
          const hinfo = handlerInfo.get(a.id);
          if (hinfo) {
            const byProject = hinfo.plugin === "rails" ? railsUnreadByProject : djangoUnreadByProject;
            const routeFiles = new Set<string>();
            for (const aid of hinfo.apps) for (const f of fwUnreadByApp.get(aid) ?? []) routeFiles.add(f);
            if (routeFiles.size === 0) for (const f of byProject.get(projectOf(a.file)) ?? []) routeFiles.add(f);
            if (routeFiles.size > 0) {
              structuralReasons.set(a.id, `a framework route file was not read (${fmtFiles(routeFiles)}), and routes defined there can dispatch to it without writing its name`);
            }
            continue;
          }
          // Public instance Ruby concern/base method inherited or included by a controller class (or a removed public controller action).
          if (a.lang === "ruby" && a.kind === "method") {
            if (rubyNonActionMethodIds.has(a.id)) continue;
            const hashIdx = a.id.indexOf("#");
            const atIdx = a.id.lastIndexOf("@");
            const sym = hashIdx > 0 && atIdx > hashIdx ? a.id.slice(hashIdx + 1, atIdx) : "";
            const dot = sym.lastIndexOf(".");
            const ownerStable = dot > 0 ? `${a.file}#${normRubyOwner(sym.slice(0, dot))}` : "";
            const capps = ownerStable ? (concernApps.get(ownerStable) ?? (a.snapshot === "base" ? controllerOwners.get(ownerStable) : undefined)) : undefined;
            if (capps) {
              const routeFiles = new Set<string>();
              for (const aid of capps) for (const f of fwUnreadByApp.get(aid) ?? []) routeFiles.add(f);
              if (routeFiles.size === 0) for (const f of railsUnreadByProject.get(projectOf(a.file)) ?? []) routeFiles.add(f);
              if (routeFiles.size > 0) {
                structuralReasons.set(a.id, `a framework route file was not read (${fmtFiles(routeFiles)}), and routes defined there can dispatch to it without writing its name`);
              }
              continue;
            }
          }
          // Python subclass/mixin view method or DRF `@action` method in a Django project with an unread URL table.
          if (a.lang === "python" && a.kind === "method") {
            const hashIdx = a.id.indexOf("#");
            const atIdx = a.id.lastIndexOf("@");
            const sym = hashIdx > 0 && atIdx > hashIdx ? a.id.slice(hashIdx + 1, atIdx) : "";
            const dot = sym.lastIndexOf(".");
            const ownerStable = dot > 0 ? `${a.file}#${sym.slice(0, dot)}` : "";
            const isViewOrMixin = ownerStable !== "" && (pyClassHasBase.has(ownerStable) || pyClassIsBase.has(ownerStable));
            if (pyActionMethodIds.has(a.id) || (isViewOrMixin && DJANGO_IMPLICIT_METHODS.has(a.name))) {
              const routeFiles = new Set<string>(djangoUnreadByProject.get(projectOf(a.file)) ?? []);
              if (routeFiles.size > 0) {
                structuralReasons.set(a.id, `a framework route file was not read (${fmtFiles(routeFiles)}), and if its class is a view, routes defined there can dispatch to it without writing its name`);
              }
            }
          }
        }
      }
      const allFacts: FileFacts[] = [...inputs.map((i) => i.facts), ...[...baseFacts.values()].map((b) => b.facts)];
      const fileFacts = [
        ...inputs.map((i) => ({ file: i.path, snapshot: "current" as const, facts: i.facts })),
        ...[...baseFacts.values()].map((b) => ({ file: b.file, snapshot: "base" as const, facts: b.facts })),
      ];
      const basePathSet = new Set<string>([...baseFacts.values()].map((b) => b.file));
      const baseLangByFile = new Map<string, Lang>([...baseFacts.values()].map((b) => [b.file, b.facts.lang]));
      const currentPathSet = new Set<string>(inputs.map((i) => i.path));
      const JS_ALIAS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
      const resolveRelativeFromSet = (fromFile: string, spec: string, set: ReadonlySet<string>): string | null => {
        if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
        const baseDir = posix.dirname(fromFile);
        const joined = posix.normalize(baseDir === "." ? spec : `${baseDir}/${spec}`);
        if (joined.startsWith("../") || joined === "..") return null;
        if (set.has(joined)) return joined;
        const swapped = joined.replace(/\.(m|c)?jsx?$/, (_m, k: string | undefined) => `.${k ?? ""}ts`);
        if (swapped !== joined) {
          if (set.has(swapped)) return swapped;
          if (set.has(`${swapped}x`)) return `${swapped}x`;
        }
        for (const ext of JS_ALIAS_EXTS) if (set.has(joined + ext)) return joined + ext;
        for (const ext of JS_ALIAS_EXTS) if (set.has(`${joined}/index${ext}`)) return `${joined}/index${ext}`;
        return null;
      };
      const resolveModule = (file: string, spec: string, isBase = false): string | null => {
        if (!isBase) {
          const res = world.moduleLookup(file, spec);
          return res.kind === "module" ? res.file : null;
        }
        const baseHit = resolveRelativeFromSet(file, spec, basePathSet);
        if (baseHit !== null) return baseHit;
        const curRelHit = resolveRelativeFromSet(file, spec, currentPathSet);
        if (curRelHit !== null) return curRelHit;
        const res = world.moduleLookup(file, spec, baseLangByFile.get(file));
        return res.kind === "module" ? res.file : null;
      };
      const limitMs = Math.min(args.maxSearchMs ?? MAX_SEARCH_MS, deadline - now());
      if (asked.length > 0) {
        unreadSearch = searchUnread({ files: unreadFiles, asked, facts: allFacts, fileFacts, resolveModule, defaultExports, structuralReasons, reader, now, limitMs });
      }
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
    // a slow parse, or one that vanished or changed while it was read, is not.
    // Nor is a build whose project model lacks a manifest or tsconfig that can
    // hide a relation: its index is never loaded as if nothing were missing.
    const later = new Set<NotRead["reason"]>(["budget", "parse-cap", "memory", "slow-parse", "unreadable"]);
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
      const next = recordBuild(meta, {
        eligible,
        parsed: parsers.count,
        cached: hits,
        stages: { parse: Math.round(parseMs), facts: Math.round(factsMs), other },
        predictedMs: predicted,
        actualMs,
        mode: decided.mode,
        streak: decided.streak,
      });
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
        const same = (gainedBody.get(d.bodyHash) ?? []).filter((n) => n.kind === d.kind && n.name !== d.name);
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
