// Identifiers on the changed lines, ranked by rarity, with their other
// declarations and uses. The snapshot is plain files, not a git database.
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { changedHunks, diffHunks, display, escapeMarkdown, isGeneratedLockfilePath, isTestFile, redactSecrets, secretTexts } from "@openqodex/core";
import type { Change, ImpactSummary, VerifyCandidate } from "@openqodex/core";
import { PACKET_DIR, PACKET_ROOT } from "@openqodex/graph";
import { FLOW_BLOCK_BYTES, FLOW_BRIDGE_MAX_BYTES, FLOW_BRIDGE_MAX_LINES, collectCrossUnitCallers, collectSplitHunkBridges, renderFlowBlock } from "./flow-context.js";
import type { FlowBridge, FlowCaller } from "./flow-context.js";
import { redactStored } from "./redact.js";
import { lineIndex, readLines, snapshotText } from "./snapshot.js";
import { createSurfaceCollector, extractAdjacentDocComments, extractSurfaces } from "./surfaces.js";
import type { AdjacentDocComment, Surface, SurfaceHit } from "./surfaces.js";

export { FLOW_BLOCK_BYTES, FLOW_BRIDGE_MAX_BYTES, FLOW_BRIDGE_MAX_LINES, renderFlowBlock };
export type { FlowBridge, FlowCaller };

// One place a symbol occurs. `kind` says whether a declaration regex matched
// the line (a label, never a selector). `context` is the lines around it,
// numbered as the snapshot holds them. `from` says who found it.
export type NeighbourhoodSite = { path: string; line: number; kind: "declared" | "used"; context: string; from: "graph" | "text" };

// One symbol: its name, the changed files that hold or touch it, its file
// count, and its sites. `filesOverCap` is the threshold where counting
// stopped; above it, only certain graph sites are kept.
export type NeighbourhoodSymbol = { name: string; changedIn: string[]; files: number; filesOverCap?: number; sites: NeighbourhoodSite[] };

// The packet: the symbols, where the packet was written inside the snapshot
// (a path relative to the snapshot root, null when nothing was written), and
// whether the time or size cap cut it (`partial` with the reason, `cause`
// with its kind). `droppedLinked` and `droppedOther`: the symbols the byte
// cap cut that the code graph links to the change, and the others. Only a
// linked one cut makes the packet partial; the others are counted alone.
export type Neighbourhood = {
  symbols: NeighbourhoodSymbol[];
  packetPath: string | null;
  partial: string | null;
  cause?: "bytes" | "time" | "error" | null;
  droppedLinked?: number;
  droppedOther?: number;
  durationMs: number;
  contracts?: Contract[];
  // Per declaring file, the changed declarations past CONTRACT_SYMBOLS that
  // were never searched for callers.
  contractsLeftOut?: { path: string; count: number }[];
  // Unchanged lines bridging split hunks inside one declaration.
  flowBridges?: FlowBridge[];
  // Certain graph caller edges connecting two changed files across units.
  flowCallers?: FlowCaller[];
  surfaceHits?: SurfaceHit[];
  adjacentDocComments?: AdjacentDocComment[];
};

// A declaration the change adds, alters or removes, and where other files
// call or use it, for the interfaces finder. `declaredIn`: the changed files
// that declare it. `declared`: the declaration's first lines, null when only
// a removed line declared it; `declared.context` is empty when its file was
// not read (an ignored folder, or the time cap). `callers`: at most CONTRACT_CALLERS sites in
// other files, chosen and ordered by callerRank: production code before
// test files, then files the change touched, then graph sites. `sites` and
// `files` count every site and file seen, so a brief can say how many were cut.
export type ContractSite = { path: string; line: number; context: string; from: "graph" | "text" };
export type Contract = { name: string; declaredIn: string[]; declared: ContractSite | null; callers: ContractSite[]; sites: number; files: number };

export const NEIGHBOURHOOD_TIME_MS = 10_000;
export const NEIGHBOURHOOD_MAX_BYTES = 64 * 1024;
export const NEIGHBOURHOOD_BLOCK_BYTES = 24 * 1024;
export const NEIGHBOURHOOD_MAX_FILES_PER_SYMBOL = 200;
export const NEIGHBOURHOOD_SITES_PER_SYMBOL = 12;
export const NEIGHBOURHOOD_SYMBOLS_PER_FILE = 30;
export const CONTRACT_CALLERS = 8;
export const CONTRACT_SYMBOLS = 200;
export const CONTRACTS_BLOCK_BYTES = 12 * 1024;
// Lines shown above and below a caller, and below a declaration.
const CONTRACT_CONTEXT = 4;
const CONTRACT_DECLARATION_LINES = 5;

const MAX_TEXT_BYTES = 512 * 1024;
const IGNORED = new Set([".git", "node_modules", "vendor", "dist", "build", "target", ".openqodex", PACKET_ROOT]);
const STOP_WORDS = new Set([
  "if", "else", "for", "while", "return", "function", "const", "let", "var", "val", "def", "class", "import", "from",
  "this", "self", "true", "false", "null", "None", "new", "public", "private", "protected", "static", "void", "int",
  "string", "bool", "boolean", "char", "float", "double", "long", "short", "unsigned", "struct", "interface", "enum",
  "trait", "func", "fun", "sub", "procedure", "export", "default", "async", "await", "try", "catch", "throw", "throws",
  "extends", "implements", "final", "switch", "case", "break", "continue", "with", "pass", "and", "not", "print",
]);
const IDENTIFIER = /\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g;
// These only label a matched site. They never choose which names to search.
const DECLARATIONS = [
  /\b(?:function|def|func|fn|class|struct|interface|enum|trait|fun|sub|procedure)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/g,
  // A name at the start of a line whose parameter list ends the line with a
  // body opener. A plain call (`reprice(10)`, with or without `;`) is a use.
  /^\s*([A-Za-z_][A-Za-z0-9_]{2,})\s*\(.*\)\s*(?:\{|:|=>)\s*$/g,
  /\b(?:const|let|var|val)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/g,
  /\b(?:public|private|protected|internal)\s+(?:(?:static|final|abstract|virtual|override|async)\s+)*[A-Za-z_][A-Za-z0-9_<>,.?[\]]*\s+([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/g,
];
// The declarations a contract is seeded from: functions, types, methods
// and exported values. A local `const` is not a contract between files.
const CONTRACT_DECLARATIONS = [
  DECLARATIONS[0]!, DECLARATIONS[1]!, DECLARATIONS[3]!,
  /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:const|let|var|type|async\s+function)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/g,
];
// A method name every class of its language shares (`constructor`, Python's
// `__init__` and other dunders): other files mention it for their own
// classes, so a name match is never a caller of this declaration.
const SHARED_METHOD = /^(?:constructor|__[A-Za-z0-9_]+__)$/;
const CONTRACTS_HEADER = "## Callers of the changed declarations\n\nEach declaration this change adds, alters or removes, and where other files call or use it. Graph entries are certain callers; name matches are unverified. Check that every caller still fits the declaration as changed: its arguments, its use of the result, the errors it expects.";
const HEADER = "## Code around the change\n\nThe identifiers on the changed lines, and where the repository declares and uses them. Graph entries are certain callers; name matches are unverified. Read the other side of every changed call here before judging it.";
const PACKET_PATH = `${PACKET_ROOT}/neighbourhood.md`;

type Collected = { name: string; files: number; graph: NeighbourhoodSite[]; declared: NeighbourhoodSite[]; used: NeighbourhoodSite[] };
type GraphSites = Map<string, Map<number, Set<string>>>;

// Files whose changed lines are prose or generated, never code: no name on
// them is searched for.
export const PROSE = /\.(?:md|markdown|mdx|txt|text|rst|adoc|asciidoc|org)$|(?:^|\/)(?:LICEN[CS]E|COPYING|NOTICE|AUTHORS|CHANGELOG|README)(?:\.[^/]*)?$/i;
// Config files: only the key a line sets is a name. Code reads a key by its
// name, so the code that reads a changed key is the code around it; the
// value and the comments are data.
const CONFIG = /\.(?:json|jsonc|json5|ya?ml|toml|ini|cfg|conf|properties|env)$/i;
const CONFIG_KEY = /^\s*(?:-\s+)?(?:"([^"\\]+)"|'([^'\\]+)'|([A-Za-z_][\w.-]*))\s*[:=]/;
// Comment syntax by file kind; a file of any other kind is read whole.
export const SLASH_COMMENTS = /\.(?:[cm]?[jt]sx?|java|kts?|scala|groovy|go|rs|swift|c|cc|cpp|cxx|h|hh|hpp|cs|php|dart|mm|proto|zig|sol)$/i;
export const HASH_COMMENTS = /\.(?:py|pyi|rb|sh|bash|zsh|fish|pl|pm|r|ex|exs|nim|cr|jl|ps1|tcl|mk|cmake)$|(?:^|\/)(?:Makefile|Dockerfile|Rakefile|Gemfile)$/i;
export const DASH_COMMENTS = /\.(?:sql|lua|hs|elm)$/i;

// The part of a changed line its names are read from: the code, without its
// comments and its string literals (a template's interpolations stay); a
// config line's key; nothing for a prose file or a lock file. A changed
// line inside a block comment that its leading star marks is a comment.
export function codeOf(path: string, line: string): string {
  if (PROSE.test(path) || isGeneratedLockfilePath(path)) return "";
  if (CONFIG.test(path)) {
    const key = CONFIG_KEY.exec(line);
    return key ? (key[1] ?? key[2] ?? key[3])! : "";
  }
  const slash = SLASH_COMMENTS.test(path);
  const hash = HASH_COMMENTS.test(path);
  const dash = DASH_COMMENTS.test(path);
  if (!slash && !hash && !dash) return line;
  if (slash && /^\s*\*(?:\s|\/|$)/.test(line)) return "";
  // A Rust apostrophe opens a lifetime more often than a character.
  const apostrophe = !/\.rs$/i.test(path);
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (slash && c === "/" && line[i + 1] === "/") break;
    if (slash && c === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) break;
      out += " ";
      i = end + 1;
      continue;
    }
    if (hash && c === "#") break;
    if (dash && c === "-" && line[i + 1] === "-") break;
    if (c === '"' || c === "`" || (c === "'" && apostrophe)) {
      let j = i + 1;
      for (; j < line.length && line[j] !== c; j++) {
        if (line[j] === "\\") j++;
        else if (c === "`" && line[j] === "$" && line[j + 1] === "{") {
          const end = line.indexOf("}", j + 2);
          if (end < 0) { j = line.length; break; }
          out += ` ${line.slice(j + 2, end)} `;
          j = end;
        }
      }
      out += " ";
      i = j;
      continue;
    }
    out += c;
  }
  return out;
}

function eligible(path: string): boolean {
  return !path.split("/").some((part) => IGNORED.has(part));
}

function declaredNames(line: string): Set<string> {
  return new Set(DECLARATIONS.flatMap((pattern) => [...line.matchAll(pattern)].map((m) => m[1])));
}

function contractNames(line: string): string[] {
  return [...new Set(CONTRACT_DECLARATIONS.flatMap((pattern) => [...line.matchAll(pattern)].map((m) => m[1]!)))].filter((name) => !STOP_WORDS.has(name));
}

function contextAt(lines: string[], index: number, secrets: string[], before = 2, after = 2): string {
  // Two lines above, the site, and two below, clipped at the file's ends.
  // Redact before clipping so a cut cannot leave part of a secret behind.
  const start = Math.max(0, index - before);
  return lines.slice(start, index + after + 1).map((line, i) => {
    const clean = redactSecrets(line, secrets);
    return `${start + i + 1}\t${clean.length > 240 ? `${clean.slice(0, 240)} [cut]` : clean}`;
  }).join("\n");
}

// A declaration's identity: the file that declares it and its name.
const declarationKey = (path: string, name: string) => `${path}\0${name}`;

// Only the edge into the touched symbol proves a caller of that symbol.
// A second hop calls the first caller, not necessarily the changed name.
// `declarations` gets the same sites keyed by the target's declarationKey.
function graphSites(impact: ImpactSummary | null, names: Map<string, Collected>, declarations: GraphSites): GraphSites {
  const out: GraphSites = new Map();
  if (!impact) return out;
  const symbols = new Map(impact.symbols.map((s) => [s.id, s]));
  const touched = new Set([...impact.touched, ...impact.removed]);
  for (const path of impact.callers) {
    const target = symbols.get(path.seed);
    if (!target || !touched.has(target.id) || !names.has(target.name)) continue;
    const edge = path.edges[0];
    if (edge.to !== target.id) continue;
    for (const site of edge.sites) {
      if (site.tier !== "certain") continue;
      let lines = out.get(site.file);
      if (!lines) out.set(site.file, (lines = new Map()));
      let at = lines.get(site.line);
      if (!at) lines.set(site.line, (at = new Set()));
      at.add(target.name);
      let byLine = declarations.get(site.file);
      if (!byLine) declarations.set(site.file, (byLine = new Map()));
      let keys = byLine.get(site.line);
      if (!keys) byLine.set(site.line, (keys = new Set()));
      keys.add(declarationKey(target.file, target.name));
    }
  }
  return out;
}

// A repository fence must not close the fence around its context.
function fenced(context: string): string {
  let longest = 2;
  for (const match of context.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${context}\n${fence}`;
}

const fromLabel = (from: "graph" | "text") => from === "graph" ? "from the code graph" : "by name, unverified: the same name may be another thing";

function renderSymbol(symbol: NeighbourhoodSymbol): string {
  const count = symbol.filesOverCap === undefined ? String(symbol.files) : `over ${symbol.filesOverCap}`;
  const out = [`#### ${escapeMarkdown(display(symbol.name))}: ${count} snapshot files`];
  for (const site of symbol.sites) out.push(`${site.kind} at ${escapeMarkdown(display(site.path))}:${site.line} (${fromLabel(site.from)})\n\n${fenced(site.context)}`);
  return out.join("\n\n");
}

// Both budgets keep whole symbols, printing each symbol once under its
// primary changed-file heading so a symbol touched in multiple files never
// repeats its rendered block across headings and crowds out other symbols.
// `tail` is given the symbols kept.
function capped(symbols: NeighbourhoodSymbol[], maxBytes: number, tail: (kept: readonly NeighbourhoodSymbol[]) => string[], forFiles?: ReadonlySet<string>): { symbols: NeighbourhoodSymbol[]; text: string } {
  const kept: NeighbourhoodSymbol[] = [];
  const files = new Map<string, { heading: string; entries: string[] }>();
  // Reserve the longest omission note. Its count can only shrink as we keep
  // symbols. The last byte is the final newline.
  const notes = tail([]);
  const reserved = notes.length > 0 ? Buffer.byteLength(notes.join("\n\n")) + 2 : 0;
  let bytes = Buffer.byteLength(HEADER) + reserved + 1;
  for (const symbol of symbols) {
    const paths = symbol.changedIn.filter((file) => !forFiles || forFiles.has(file));
    if (paths.length === 0) continue;
    const primary = paths[0]!;
    const text = renderSymbol(symbol);
    const entryBytes = Buffer.byteLength(text) + 2;
    const heading = files.get(primary)?.heading ?? `### ${escapeMarkdown(display(primary))}`;
    const extra = entryBytes + (files.has(primary) ? 0 : Buffer.byteLength(heading) + 2);
    if (bytes + extra > maxBytes) continue;
    bytes += extra;
    kept.push(symbol);
    let group = files.get(primary);
    if (!group) files.set(primary, (group = { heading, entries: [] }));
    group.entries.push(text);
  }
  const out = [HEADER];
  for (const group of files.values()) out.push(group.heading, ...group.entries);
  out.push(...tail(kept));
  return { symbols: kept, text: out.join("\n\n") + "\n" };
}

function writePacket(snapshotDir: string, impact: ImpactSummary | null, text: string): void {
  try {
    mkdirSync(join(snapshotDir, PACKET_ROOT), { mode: 0o700 });
  } catch (error) {
    // The graph writer reserves this root exclusively. Share only its known
    // directory, after it ran, and never follow a repository link.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (impact?.packet !== `${PACKET_DIR}/` || !lstatSync(join(snapshotDir, PACKET_ROOT)).isDirectory() || !lstatSync(join(snapshotDir, PACKET_DIR)).isDirectory()) {
      throw new Error(`Packet collision: ${PACKET_ROOT} already exists or is a link`);
    }
  }
  try {
    writeFileSync(join(snapshotDir, PACKET_PATH), text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Packet collision: ${PACKET_PATH} already exists`);
    throw error;
  }
}

// Builds the packet from the change and the snapshot tree and writes it
// inside the snapshot (the caller takes the snapshot's hash afterwards).
// `impact`: the graph's view, whose certain callers are listed first.
// Run after the graph's writePacket, passing the impact with its `packet`
// path. Creating PACKET_ROOT here first would make writePacket throw
// PacketCollision when it tries to reserve that directory.
// Never throws: a failure is a packet with `partial` set and no symbols.
// How a caller site of a changed declaration ranks, lower first: code
// before test files, then a file the change touched before one it did not,
// then a graph site before a text match.
function callerRank(path: string, from: "graph" | "text", touchedFiles: ReadonlySet<string>): number {
  return (isTestFile(path) ? 4 : 0) + (touchedFiles.has(path) ? 0 : 2) + (from === "graph" ? 0 : 1);
}

export function buildNeighbourhood(args: { change: Change; snapshotDir: string; impact: ImpactSummary | null; secrets: string[]; now?: () => number; maxFilesPerSymbol?: number }): Neighbourhood {
  const now = args.now ?? Date.now;
  let started = 0;
  let elapsed = 0;
  let timedOut = false;
  const duration = (): number => {
    elapsed = Math.max(elapsed, now() - started);
    return elapsed;
  };
  const expired = (): boolean => {
    timedOut ||= duration() >= NEIGHBOURHOOD_TIME_MS;
    return timedOut;
  };
  try {
    started = now();
    const paths: string[] = [];
    const walk = (dir: string): void => {
      if (expired()) return;
      for (const entry of readdirSync(join(args.snapshotDir, dir), { withFileTypes: true })) {
        if (IGNORED.has(entry.name)) continue;
        const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile()) paths.push(path);
        if (timedOut) break;
      }
    };
    walk("");
    paths.sort();
    const present = new Set(paths);
    // Changed files still seed names even when their directory has no sites.
    for (const file of args.change.files) {
      if (eligible(file.path)) continue;
      if (expired()) break;
      try { if (lstatSync(join(args.snapshotDir, file.path)).isFile()) present.add(file.path); }
      catch { /* A deleted file has no snapshot text to seed. */ }
    }
    const readText = snapshotText(args.snapshotDir);
    let filesRead = 0;
    const read = (path: string): string[] | null => {
      if (!present.has(path)) return null;
      if (lstatSync(join(args.snapshotDir, path)).size > MAX_TEXT_BYTES) return null;
      const text = readText(path);
      if (text === null) return null;
      filesRead++;
      const lines = text.split(/\r?\n/);
      if (lines[lines.length - 1] === "") lines.pop();
      return lines;
    };
    const names = new Map<string, Collected>();
    const byFile = new Map<string, Set<string>>();
    const binary = new Set(args.change.files.filter((f) => f.binary).map((f) => f.path));
    for (const file of args.change.files) if (!file.binary) byFile.set(file.path, new Set());
    const addName = (file: string, name: string): void => {
      let inFile = byFile.get(file);
      if (!inFile) byFile.set(file, (inFile = new Set()));
      inFile.add(name);
      if (!names.has(name)) names.set(name, { name, files: 0, graph: [], declared: [], used: [] });
    };
    // Only the code of a changed line seeds names (codeOf).
    const add = (file: string, line: string): void => {
      if (binary.has(file)) return;
      for (const [name] of codeOf(file, line).matchAll(IDENTIFIER)) {
        if (STOP_WORDS.has(name)) continue;
        addName(file, name);
      }
    };
    // The declarations the change adds, alters or removes, at most
    // CONTRACT_SYMBOLS, with where each is declared (none for a removed one).
    // Two changed files that declare the same name are two declarations,
    // each with its own callers.
    // `kept`: the best CONTRACT_CALLERS sites so far, by rank, then by the
    // order they were found.
    type Kept = { site: ContractSite; rank: number; order: number };
    type Seed = { key: string; name: string; declaredIn: Set<string>; at: { path: string; line: number; end: number } | null; declared: ContractSite | null; kept: Kept[]; sites: number; files: number; last: string | null };
    const contracts = new Map<string, Seed>();
    const contractsByName = new Map<string, Seed[]>();
    const leftOut = new Map<string, string>();
    const seed = (name: string, path: string, at: { line: number; end: number } | null): void => {
      if (SHARED_METHOD.test(name)) return;
      const key = declarationKey(path, name);
      let c = contracts.get(key);
      if (!c) {
        if (contracts.size >= CONTRACT_SYMBOLS) { leftOut.set(key, path); return; }
        contracts.set(key, (c = { key, name, declaredIn: new Set(), at: null, declared: null, kept: [], sites: 0, files: 0, last: null }));
        contractsByName.set(name, [...(contractsByName.get(name) ?? []), c]);
      }
      c.declaredIn.add(path);
      if (at && !c.at) c.at = { path, ...at };
    };
    // A body edit need not spell its enclosing symbol's name. The graph
    // knows which declarations were touched or removed, even without text.
    const touched = new Set([...(args.impact?.touched ?? []), ...(args.impact?.removed ?? [])]);
    // The names the code graph links to the change: each touched or removed
    // declaration, and each certain callee of one. They go before the names
    // found by text alone, and only one of them cut makes the packet partial.
    const linked = new Set<string>();
    const impactSymbols = new Map((args.impact?.symbols ?? []).map((s) => [s.id, s]));
    for (const path of args.impact?.callees ?? []) {
      const edge = path.edges[0];
      const callee = impactSymbols.get(edge.to);
      if (callee && touched.has(path.seed) && edge.sites.some((site) => site.tier === "certain")) linked.add(callee.name);
    }
    for (const symbol of args.impact?.symbols ?? []) {
      if (!touched.has(symbol.id)) continue;
      linked.add(symbol.name);
      addName(symbol.file, symbol.name);
      if (symbol.kind !== "file" && symbol.kind !== "module") seed(symbol.name, symbol.file, symbol.snapshot === "current" ? { line: symbol.startLine, end: symbol.endLine } : null);
    }

    const surfaces: Surface[] = [];
    const adjacentDocComments: AdjacentDocComment[] = [];
    let skippedPages = 0;
    for (const diff of args.change.diffs ?? []) {
      if (expired()) break;
      let inHunk = false;
      let n = 0;
      let newLine = 1;
      for (const hunk of diffHunks(args.change, diff.path, undefined, MAX_TEXT_BYTES, { onLimit: () => { skippedPages++; } })) {
        if (expired()) break;
        for (const line of redactSecrets(hunk, args.secrets).split("\n")) {
          if (n++ % 256 === 0 && expired()) break;
          if (line.startsWith("@@")) {
            const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
            inHunk = match !== null;
            if (match) newLine = Math.max(1, Number(match[1]));
          } else if (inHunk && line.startsWith("-")) {
            const text = line.slice(1);
            add(diff.path, text);
            if (!binary.has(diff.path)) {
              for (const name of contractNames(text)) seed(name, diff.path, null);
              surfaces.push(...extractSurfaces(diff.path, text, newLine, { removed: true }));
            }
          } else if (inHunk && (line.startsWith("+") || line.startsWith(" "))) {
            newLine++;
          } else if (!/^[ +\\]/.test(line)) inHunk = false;
        }
      }
    }
    const ranges = new Map<string, { start: number; end: number }[]>();
    for (const hunk of changedHunks(args.change)) {
      if (hunk.deletion || binary.has(hunk.path)) continue;
      let inFile = ranges.get(hunk.path);
      if (!inFile) ranges.set(hunk.path, (inFile = []));
      inFile.push(hunk);
    }
    const totalFiles = new Set([...paths, ...ranges.keys()].filter((path) => present.has(path))).size;
    // Changed files are read first to discover every candidate. Keep their
    // split lines until the single counting pass, so none is read twice.
    const cached = new Map<string, string[] | null>();
    const touchedByFile = new Map<string, { name: string; startLine: number }[]>();
    for (const symbol of args.impact?.symbols ?? []) {
      if (!touched.has(symbol.id) || symbol.snapshot !== "current" || symbol.kind === "file" || symbol.kind === "module") continue;
      let list = touchedByFile.get(symbol.file);
      if (!list) touchedByFile.set(symbol.file, (list = []));
      list.push({ name: symbol.name, startLine: symbol.startLine });
    }
    for (const [path, hunks] of ranges) {
      if (expired()) break;
      const lines = read(path);
      cached.set(path, lines);
      if (!lines) continue;
      let fenceAt: boolean[] | undefined;
      if (PROSE.test(path)) {
        fenceAt = [];
        let fenceChar: string | null = null;
        let fenceLen = 0;
        for (let idx = 0; idx < lines.length; idx++) {
          const line = lines[idx]!;
          if (fenceChar === null) {
            const openMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
            if (openMatch && !(openMatch[1]![0] === "`" && openMatch[2]!.includes("`"))) {
              fenceChar = openMatch[1]![0]!;
              fenceLen = openMatch[1]!.length;
            }
            fenceAt.push(false);
          } else {
            const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
            if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
              fenceChar = null;
              fenceLen = 0;
              fenceAt.push(false);
            } else {
              fenceAt.push(true);
            }
          }
        }
      }
      for (const hunk of hunks) {
        for (let i = Math.max(0, hunk.start - 1); i < Math.min(lines.length, hunk.end); i++) {
          if (i % 256 === 0 && expired()) break;
          add(path, lines[i]);
          for (const name of contractNames(lines[i])) seed(name, path, { line: i + 1, end: i + 1 + CONTRACT_DECLARATION_LINES });
          surfaces.push(...extractSurfaces(path, lines[i], i + 1, fenceAt ? { inFence: fenceAt[i] } : undefined));
        }
        if (timedOut) break;
      }
      adjacentDocComments.push(...extractAdjacentDocComments(path, lines, hunks, touchedByFile.get(path) ?? [], args.secrets));
    }
    const surfaceCollector = createSurfaceCollector(surfaces, {
      changedLines: args.change.coverage,
      secrets: args.secrets,
      maxReverseSites: NEIGHBOURHOOD_SITES_PER_SYMBOL,
    });
    const touchedFiles = new Set(args.change.files.map((f) => f.path));
    const readChanged = (path: string): string[] | null => {
      if (cached.has(path)) return cached.get(path)!;
      const lines = read(path);
      cached.set(path, lines);
      return lines;
    };
    const flowBridges = collectSplitHunkBridges({ change: args.change, impact: args.impact, readLines: readChanged, secrets: args.secrets, expired });
    const flowCallers = collectCrossUnitCallers({ impact: args.impact, touchedFiles, readLines: readChanged, secrets: args.secrets, expired });
    const flow = { ...(flowBridges.length ? { flowBridges } : {}), ...(flowCallers.length ? { flowCallers } : {}) };
    const graphDeclarations: GraphSites = new Map();
    const graph = graphSites(args.impact, names, graphDeclarations);
    // Ordering leads from the graph (including likely/possible callers, callees,
    // references and importers). They prioritize scan order only and never
    // upgrade a site's certainty or `from` label.
    const graphLeadFiles = new Set<string>();
    if (args.impact) {
      for (const path of [...args.impact.callers, ...(args.impact.possible ?? [])]) {
        if (!touched.has(path.seed)) continue;
        for (const site of path.edges[0]?.sites ?? []) graphLeadFiles.add(site.file);
      }
      for (const path of args.impact.callees) {
        if (!touched.has(path.seed)) continue;
        const edge = path.edges[0];
        if (!edge) continue;
        const callee = impactSymbols.get(edge.to);
        if (callee) graphLeadFiles.add(callee.file);
        for (const site of edge.sites) graphLeadFiles.add(site.file);
      }
      for (const ref of args.impact.references ?? []) {
        if (!touched.has(ref.seed)) continue;
        for (const site of ref.edge.sites) graphLeadFiles.add(site.file);
      }
      for (const edge of args.impact.importers) {
        const importer = impactSymbols.get(edge.from);
        if (importer) graphLeadFiles.add(importer.file);
        for (const site of edge.sites) graphLeadFiles.add(site.file);
      }
    }
    const touchedDirs = new Set([...touchedFiles].map((f) => posix.dirname(f)));
    const scanPathRank = (path: string): number => {
      const testOffset = isTestFile(path) ? 5 : 0;
      if (graph.has(path) || graphDeclarations.has(path)) return testOffset;
      if (graphLeadFiles.has(path)) return testOffset + 1;
      if (touchedFiles.has(path)) return testOffset + 2;
      if (touchedDirs.has(posix.dirname(path))) return testOffset + 3;
      return testOffset + 4;
    };
    paths.sort((a, b) => scanPathRank(a) - scanPathRank(b) || (a < b ? -1 : a > b ? 1 : 0));
    const maxFiles = args.maxFilesPerSymbol ?? NEIGHBOURHOOD_MAX_FILES_PER_SYMBOL;
    for (const path of paths) {
      if (expired()) break;
      const lines = cached.has(path) ? cached.get(path)! : read(path);
      cached.delete(path);
      if (!lines) continue;
      if (surfaceCollector.activeCount > 0) surfaceCollector.scanFile(path, lines);
      const seen = new Set<string>();
      const changed = args.change.coverage.get(path);
      const graphLines = graph.get(path);
      const declarationLines = graphDeclarations.get(path);
      for (const c of contracts.values()) {
        if (c.at?.path !== path || c.declared || c.at.line > lines.length) continue;
        c.declared = { path, line: c.at.line, from: args.impact?.symbols.some((s) => s.file === path && s.name === c.name) ? "graph" : "text", context: contextAt(lines, c.at.line - 1, args.secrets, 0, Math.max(0, Math.min(CONTRACT_DECLARATION_LINES, c.at.end - c.at.line))) };
      }
      for (let i = 0; i < lines.length; i++) {
        if (i % 256 === 0 && expired()) break;
        const matches = new Set<string>();
        let callers: Set<Seed> | undefined;
        for (const [name] of lines[i].matchAll(IDENTIFIER)) {
          for (const c of contractsByName.get(name) ?? []) if (!c.declaredIn.has(path)) (callers ??= new Set()).add(c);
          const symbol = names.get(name);
          if (!symbol || symbol.files > maxFiles) continue;
          if (!seen.has(name)) {
            seen.add(name);
            symbol.files++;
            if (symbol.files > maxFiles) {
              symbol.declared = []; symbol.used = [];
              continue;
            }
          }
          matches.add(name);
        }
        // Every caller in another file is counted; the first few are kept.
        // A name match is not counted for a declaration when the graph ties
        // the line to another declaration of the name, or the line's file
        // declares one.
        const certain = declarationLines?.get(i + 1);
        for (const c of callers ?? []) {
          const from = certain?.has(c.key) ? "graph" : "text";
          if (from === "text" && contractsByName.get(c.name)!.some((other) => certain?.has(other.key) || other.declaredIn.has(path))) continue;
          c.sites++;
          if (c.last !== path) { c.last = path; c.files++; }
          const rank = callerRank(path, from, touchedFiles);
          const order = c.sites;
          // A worse site leaves when the cap is full and a better one comes.
          const worst = c.kept.length < CONTRACT_CALLERS ? -1 : c.kept.reduce((w, k, at) => (k.rank > c.kept[w]!.rank || (k.rank === c.kept[w]!.rank && k.order > c.kept[w]!.order) ? at : w), 0);
          if (worst >= 0 && c.kept[worst]!.rank <= rank) continue;
          const kept: Kept = { site: { path, line: i + 1, from, context: contextAt(lines, i, args.secrets, CONTRACT_CONTEXT, CONTRACT_CONTEXT) }, rank, order };
          if (worst >= 0) c.kept[worst] = kept;
          else c.kept.push(kept);
        }
        if (changed?.has(i + 1)) continue;
        let context: string | undefined;
        const at = graphLines?.get(i + 1);
        for (const name of at ?? []) {
          const symbol = names.get(name)!;
          if (symbol.graph.length >= NEIGHBOURHOOD_SITES_PER_SYMBOL) continue;
          symbol.graph.push({ path, line: i + 1, kind: "used", from: "graph", context: context ??= contextAt(lines, i, args.secrets) });
        }
        if (matches.size === 0) continue;
        const declared = declaredNames(lines[i]);
        for (const name of matches) {
          if (at?.has(name)) continue;
          const symbol = names.get(name)!;
          const kind = declared.has(name) ? "declared" : "used";
          const sites = symbol[kind];
          if (sites.length < NEIGHBOURHOOD_SITES_PER_SYMBOL) sites.push({ path, line: i + 1, kind, from: "text", context: context ??= contextAt(lines, i, args.secrets) });
        }
      }
    }
    const isLinked = (s: Collected) => linked.has(s.name) || s.graph.length > 0;
    const selected = new Map<string, NeighbourhoodSymbol>();
    for (const [file, candidates] of byFile) {
      const ranked = [...candidates].map((name) => names.get(name)!)
        .filter((s) => s.graph.length > 0 || (s.files <= maxFiles && s.declared.length + s.used.length > 0))
        .sort((a, b) => Number(!isLinked(a)) - Number(!isLinked(b)) || a.files - b.files || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        // Every linked name stays, so only the byte cap, which counts it,
        // can cut one; names found by text alone fill the file's places.
        .filter((s, i) => isLinked(s) || i < NEIGHBOURHOOD_SYMBOLS_PER_FILE);
      for (const symbol of ranked) {
        let kept = selected.get(symbol.name);
        if (!kept) {
          kept = {
            name: symbol.name, files: symbol.files, changedIn: [],
            ...(symbol.files > maxFiles ? { filesOverCap: maxFiles } : {}),
            sites: (symbol.files > maxFiles ? symbol.graph : [...symbol.graph, ...symbol.declared, ...symbol.used]).slice(0, NEIGHBOURHOOD_SITES_PER_SYMBOL),
          };
          selected.set(symbol.name, kept);
        }
        kept.changedIn.push(file);
      }
    }
    const surfaceResult = surfaceCollector.finish();
    // Seed prose-only unit neighbourhoods from reverse tokens found in code/schema.
    const proseCounts = new Map<string, number>();
    for (const rev of surfaceResult.reverseSeeds) {
      if (rev.files > maxFiles || rev.sites.length === 0) continue;
      const proseFiles = rev.fromPaths.filter((file) => (proseCounts.get(file) ?? 0) < NEIGHBOURHOOD_SYMBOLS_PER_FILE);
      if (proseFiles.length === 0) continue;
      let kept = selected.get(rev.token);
      if (!kept) {
        kept = {
          name: rev.token,
          files: rev.files,
          changedIn: [],
          sites: rev.sites.slice(0, NEIGHBOURHOOD_SITES_PER_SYMBOL).map((site) => ({ ...site, from: "text" as const })),
        };
        selected.set(rev.token, kept);
      }
      for (const file of proseFiles) {
        if (!kept.changedIn.includes(file)) {
          kept.changedIn.push(file);
          proseCounts.set(file, (proseCounts.get(file) ?? 0) + 1);
        }
      }
    }
    duration();
    // Linked symbols first, so the byte cap cuts the others before them.
    const linkedNames = new Set([...selected.keys()].filter((name) => { const s = names.get(name); return s !== undefined && isLinked(s); }));
    const symbols = redactStored([...selected.values()].sort((a, b) => Number(!linkedNames.has(a.name)) - Number(!linkedNames.has(b.name))), args.secrets);
    const surfaceHits = redactStored(surfaceResult.hits, args.secrets);
    const redactedComments = redactStored(adjacentDocComments, args.secrets);
    const leftOutCounts = new Map<string, number>();
    for (const path of leftOut.values()) leftOutCounts.set(path, (leftOutCounts.get(path) ?? 0) + 1);
    const contractsLeftOut = leftOutCounts.size ? { contractsLeftOut: redactStored([...leftOutCounts].map(([path, count]) => ({ path, count })), args.secrets) } : {};
    // A declaration on a current line whose file was never read keeps its
    // place with no lines, so it is not mistaken for a removed one.
    const declaredAt = (c: Seed): ContractSite | null => c.declared ?? (c.at ? { path: c.at.path, line: c.at.line, from: "text", context: "" } : null);
    const found: Contract[] = redactStored([...contracts.values()].filter((c) => c.sites > 0).map((c) => ({ name: c.name, declaredIn: [...c.declaredIn], declared: declaredAt(c), callers: [...c.kept].sort((a, b) => a.rank - b.rank || a.order - b.order).map((k) => k.site), sites: c.sites, files: c.files })), args.secrets);
    const timeReason = [timedOut ? `Time cap reached after ${filesRead} of ${totalFiles} files; file counts and sites are partial.` : null, skippedPages ? `Skipped ${skippedPages} diff pages over the 512 KB byte budget.` : null].filter(Boolean).join(" ") || null;
    const causeOf = (cut: boolean) => timedOut ? "time" as const : skippedPages || cut ? "bytes" as const : null;
    if (symbols.length === 0) return { symbols, packetPath: null, partial: timeReason, cause: causeOf(false), droppedLinked: 0, droppedOther: 0, durationMs: elapsed, contracts: found, ...contractsLeftOut, ...flow, ...(surfaceHits.length ? { surfaceHits } : {}), ...(redactedComments.length ? { adjacentDocComments: redactedComments } : {}) };
    // The symbols the byte cap cut, linked and other. The note names the
    // cut only when a linked one is among them, and then counts them all.
    const dropped = (kept: readonly NeighbourhoodSymbol[]) => {
      const keptNames = new Set(kept.map((s) => s.name));
      const cut = symbols.filter((s) => !keptNames.has(s.name));
      const linkedCut = cut.filter((s) => linkedNames.has(s.name)).length;
      return { linked: linkedCut, other: cut.length - linkedCut };
    };
    const sizeReason = (kept: readonly NeighbourhoodSymbol[]) => {
      const cut = dropped(kept);
      return cut.linked > 0 ? `${cut.linked + cut.other} symbols cut at the packet byte cap.` : null;
    };
    const fit = capped(symbols, NEIGHBOURHOOD_MAX_BYTES, (kept) => [timeReason, sizeReason(kept)].filter((x): x is string => x !== null));
    const text = redactSecrets(fit.text, args.secrets);
    if (secretTexts(args.secrets).some((secret) => PACKET_PATH.includes(secret) || text.includes(secret))) throw new Error("A secret remains in the neighbourhood packet or its path");
    writePacket(args.snapshotDir, args.impact, text);
    duration();
    const cut = dropped(fit.symbols);
    return { symbols: fit.symbols, packetPath: PACKET_PATH, partial: [timeReason, sizeReason(fit.symbols)].filter(Boolean).join(" ") || null, cause: causeOf(cut.linked > 0), droppedLinked: cut.linked, droppedOther: cut.other, durationMs: elapsed, contracts: found, ...contractsLeftOut, ...flow, ...(surfaceHits.length ? { surfaceHits } : {}), ...(redactedComments.length ? { adjacentDocComments: redactedComments } : {}) };
  } catch (error) {
    try { duration(); } catch { /* Keep the last duration if the clock failed. */ }
    return { symbols: [], packetPath: null, partial: redactSecrets(`Could not build code around the change: ${display(error instanceof Error ? error.message : String(error))}`, args.secrets), cause: "error", droppedLinked: 0, droppedOther: 0, durationMs: elapsed };
  }
}

// The "## Code around the change" block for a brief: the entries whose
// symbols were changed in `forFiles` (every changed file when left out), at
// most `maxBytes`, and the packet's path for the rest. Empty string when the
// packet has nothing.
// `shown`: sites ("path:line") another block of the brief already shows,
// left out here; a symbol left with no site is left out.
export function renderNeighbourhoodBlock(packet: Neighbourhood, forFiles?: readonly string[], maxBytes = NEIGHBOURHOOD_BLOCK_BYTES, shown?: ReadonlySet<string>): string {
  const files = forFiles ? new Set(forFiles) : undefined;
  const symbols = packet.symbols
    .filter((s) => !files || s.changedIn.some((file) => files.has(file)))
    .map((s) => (shown ? { ...s, sites: s.sites.filter((site) => !shown.has(`${site.path}:${site.line}`)) } : s))
    .filter((s) => !shown || s.sites.length > 0);
  if (symbols.length === 0) return "";
  return capped(symbols, maxBytes, ({ length: kept }) => {
    const notes = packet.partial ? [packet.partial] : [];
    if (kept < symbols.length) notes.push(packet.packetPath ? `Read ${escapeMarkdown(display(packet.packetPath))} for the remaining ${symbols.length - kept} symbols.` : `${symbols.length - kept} symbols left out; no packet was written.`);
    return notes;
  }, files).text;
}

// The "## Callers of the changed declarations" block for the interfaces
// finder: each declaration changed in `forFiles`, its first lines and its
// callers in other files, at most `maxBytes`. Whatever a cap or the budget
// cut is said, with the count of what remains. Empty string when no changed
// declaration has a caller in another file and none was left out at the cap.
export function renderContractsBlock(packet: Neighbourhood, forFiles: readonly string[], maxBytes = CONTRACTS_BLOCK_BYTES): string {
  return contractsBlock(packet, forFiles, maxBytes).text;
}

// The callers block and the sites it shows ("path:line": each declaration
// shown with its lines, each caller kept), so another block can leave them out.
export function contractsBlock(packet: Neighbourhood, forFiles: readonly string[], maxBytes = CONTRACTS_BLOCK_BYTES): { text: string; shown: Set<string> } {
  const shown = new Set<string>();
  const files = new Set(forFiles);
  const contracts = (packet.contracts ?? []).filter((c) => c.declaredIn.some((file) => files.has(file)));
  const unsearched = (packet.contractsLeftOut ?? []).reduce((n, e) => n + (files.has(e.path) ? e.count : 0), 0);
  if (contracts.length === 0 && unsearched === 0) return { text: "", shown };
  const out = [CONTRACTS_HEADER];
  const leftOutNote = (n: number) => `${n} more changed ${n === 1 ? "declaration was" : "declarations were"} left out at this brief's size budget: search for ${n === 1 ? "its" : "their"} callers with your tools.`;
  const capNote = unsearched > 0 ? `${unsearched} more changed ${unsearched === 1 ? "declaration was" : "declarations were"} left out because the change has more than ${CONTRACT_SYMBOLS}: search for ${unsearched === 1 ? "its" : "their"} callers with your tools.` : null;
  // The longest notes are reserved, so they always fit.
  let bytes = Buffer.byteLength(CONTRACTS_HEADER) + Buffer.byteLength(leftOutNote(contracts.length)) + 4 + (capNote ? Buffer.byteLength(capNote) + 2 : 0);
  let left = 0;
  // Every declaration's heading and count line first, in order; then its
  // callers one round at a time, so each declaration shows a caller before
  // any shows a second, and the first declaration cannot use the budget.
  const plans: { c: Contract; head: string; callers: string[]; kept: string[]; count: (shown: number, why: string | null) => string }[] = [];
  for (const c of contracts) {
    const where = c.declared
      ? `declared at ${escapeMarkdown(display(c.declared.path))}:${c.declared.line}${c.declared.context ? `\n\n${fenced(c.declared.context)}` : " (its lines were not read for this brief: read them with your tools)"}`
      : `declared on a removed line of ${c.declaredIn.map((file) => escapeMarkdown(display(file))).join(", ")}`;
    const head = `### ${escapeMarkdown(display(c.name))}, ${where}`;
    const callers = c.callers.map((site) => `${site.from === "graph" ? "caller" : "use"} at ${escapeMarkdown(display(site.path))}:${site.line} (${fromLabel(site.from)})\n\n${fenced(site.context)}`);
    const count = (shown: number, why: string | null) => `The name appears at ${c.sites} ${c.sites === 1 ? "site" : "sites"} in ${c.files} other ${c.files === 1 ? "file" : "files"}.${shown < c.sites ? ` ${shown} shown; ${c.sites - shown} cut ${why}: search for the rest with your tools.` : ""}`;
    // The longest count line is reserved before any caller is kept.
    const reserve = Math.max(...["at this brief's size budget", `at the cap of ${CONTRACT_CALLERS} per declaration`].map((why) => Buffer.byteLength(count(0, why)))) + 2;
    const size = Buffer.byteLength(head) + 2 + reserve;
    if (bytes + size > maxBytes) { left++; continue; }
    bytes += size;
    plans.push({ c, head, callers, kept: [], count });
    if (c.declared?.context) shown.add(`${c.declared.path}:${c.declared.line}`);
  }
  // A declaration whose next caller does not fit stops there, so its
  // callers keep their order.
  const full = new Set<number>();
  for (let round = 0; round < CONTRACT_CALLERS; round++) {
    plans.forEach((p, at) => {
      const caller = p.callers[round];
      if (caller === undefined || full.has(at)) return;
      const extra = Buffer.byteLength(caller) + 2;
      if (bytes + extra > maxBytes) { full.add(at); return; }
      bytes += extra;
      p.kept.push(caller);
      const site = p.c.callers[round]!;
      shown.add(`${site.path}:${site.line}`);
    });
  }
  for (const p of plans) {
    const why = p.kept.length < p.callers.length ? "at this brief's size budget" : `at the cap of ${CONTRACT_CALLERS} per declaration`;
    out.push(p.head, p.count(p.kept.length, why), ...p.kept);
  }
  if (left > 0) out.push(leftOutNote(left));
  if (capNote) out.push(capNote);
  return { text: out.join("\n\n") + "\n", shown };
}

export const CITED_BLOCK_BYTES = 12 * 1024;
// Lines shown above and below a line a candidate cites in another file.
const CITED_CONTEXT = 6;

// The "## Cited code in other files" block for a verifier: the lines around
// each line a finder candidate cites outside `batch.file`, read from the
// snapshot, at most `maxBytes`. A removed line, or a path the snapshot does
// not hold as a text file inside it (outside the folder, under .git, a
// link, missing), is never read: it is named as not shown.
export function renderCitedBlock(snapshotDir: string, batch: { file: string; files?: string[]; candidates: VerifyCandidate[] }, secrets: string[], maxBytes = CITED_BLOCK_BYTES): string {
  return citedBlock(snapshotDir, batch, secrets, maxBytes).text;
}

// The cited-code block and the sites actually rendered into it ("path:line"),
// so a following neighbourhood block can omit those sites without duplicating them.
export function citedBlock(snapshotDir: string, batch: { file: string; files?: string[]; candidates: VerifyCandidate[] }, secrets: string[], maxBytes = CITED_BLOCK_BYTES): { text: string; shown: Set<string> } {
  const shown = new Set<string>();
  const ownFiles = new Set(batch.files?.length ? batch.files : [batch.file]);
  const cited = new Map<string, { id: string; path: string; line: number }>();
  for (const c of batch.candidates) {
    if (c.kind !== "finder") continue;
    for (const e of c.candidate.evidence) if (!e.removed && !ownFiles.has(e.file_path) && !cited.has(`${e.file_path}\0${e.line_number}`)) cited.set(`${e.file_path}\0${e.line_number}`, { id: c.id, path: e.file_path, line: e.line_number });
  }
  if (cited.size === 0) return { text: "", shown };
  const where = ownFiles.size === 1 ? escapeMarkdown(display(batch.file)) : "this batch's files";
  const header = `## Cited code in other files\n\nThe lines the candidates cite outside ${where}, as the snapshot holds them. Read them before you confirm or refute: a caller, a guard or a check there can prove or disprove the claim.`;
  const out = [header];
  const notShown: string[] = [];
  // Room for the note, which names at most five ranges of 200 characters.
  let bytes = Buffer.byteLength(header) + 1536;
  for (const { id, path, line } of cited.values()) {
    const from = Math.max(1, line - CITED_CONTEXT);
    const text = readLines(snapshotDir, path, from, line + CITED_CONTEXT, 64 * 1024);
    const label = `${escapeMarkdown(display(path))}:${line}`;
    if (text === null && lineIndex(snapshotDir, path)?.text) { notShown.push(`${label} (over 64 KB around the line; read it with your tools)`); continue; }
    if (text === null || text === "") { notShown.push(`${label} (not a text file in the snapshot)`); continue; }
    const rows = text.replace(/\n$/, "").split("\n").map((row, i) => {
      const clean = redactSecrets(row, secrets);
      return `${from + i}\t${clean.length > 240 ? `${clean.slice(0, 240)} [cut]` : clean}`;
    }).join("\n");
    const entry = `### ${id} cites ${label}\n\n${fenced(rows)}`;
    if (bytes + Buffer.byteLength(entry) + 2 > maxBytes) { notShown.push(`${label} (over this brief's size budget; read it with your tools)`); continue; }
    bytes += Buffer.byteLength(entry) + 2;
    out.push(entry);
    shown.add(`${path}:${line}`);
  }
  if (notShown.length > 0) out.push(`Not shown: ${notShown.slice(0, 5).map((label) => label.length > 200 ? `${label.slice(0, 200)} [cut]` : label).join("; ")}${notShown.length > 5 ? `; and ${notShown.length - 5} more` : ""}.`);
  return { text: redactSecrets(out.join("\n\n") + "\n", secrets), shown };
}
