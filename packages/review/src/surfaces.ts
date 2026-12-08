// Deterministic bidirectional code-to-doc and doc-to-code surface index,
// plus untouched adjacent doc comments above changed declarations.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { display, escapeMarkdown, HUNK_CONTEXT_ROWS, redactSecrets } from "@openqodex/core";
import { PACKET_ROOT } from "@openqodex/graph";
import { codeOf, DASH_COMMENTS, HASH_COMMENTS, NEIGHBOURHOOD_TIME_MS, PROSE, SLASH_COMMENTS } from "./neighbourhood.js";
import { snapshotText } from "./snapshot.js";

export type SurfaceKind = "flag" | "env" | "route" | "configKey" | "errorCode" | "name";
export type Surface = {
  kind: SurfaceKind;
  token: string;
  from: { path: string; line: number; removed?: boolean };
};

export type SurfaceHitKind = "doc" | "comment" | "schema" | "code";
export type SurfaceHit = {
  surface: Surface;
  path: string;
  line: number;
  text: string;
  kind: SurfaceHitKind;
};

export type AdjacentDocComment = {
  path: string;
  declaration: string;
  declarationLine: number;
  startLine: number;
  endLine: number;
  text: string;
};

export type SurfaceBudget = {
  timeMs?: number;
  maxProseHits?: number;
  maxHitsPerSurface?: number;
  now?: () => number;
  changedLines?: ReadonlyMap<string, { has(n: number): boolean }>;
  secrets?: readonly string[];
};

export type ReverseSeed = {
  token: string;
  fromPaths: string[];
  files: number;
  sites: { path: string; line: number; kind: "declared" | "used"; context: string }[];
};

export const SURFACE_BLOCK_BYTES = 8 * 1024;
export const SURFACE_MAX_PROSE_HITS = 15;
export const SURFACE_HITS_PER_SURFACE = 6;
export const SURFACE_MAX_ADJACENT_COMMENT_LINES = 20;
export const SURFACE_HEADING = "## Docs and surfaces this change touches";

const MAX_TEXT_BYTES = 512 * 1024;
const MAX_LINE_CHARS = 240;
const MAX_TOKEN_CHARS = 120;
const MAX_SURFACES_PER_CHANGE = 200;
const IGNORED = new Set([".git", "node_modules", "vendor", "dist", "build", "target", ".openqodex", PACKET_ROOT]);

const SCHEMA_FILE = /\.(?:json|jsonc|json5|ya?ml|toml|ini|cfg|conf|properties|env|proto|graphql|gql|avsc|xsd)$|(?:^|\/)\.env(?:\.[^/]*)?$/i;
const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|go\.sum|mix\.lock|pubspec\.lock|packages\.lock\.json|flake\.lock|uv\.lock)$|\.lock$/;
const SCHEMA_KEY = /^\s*(?:-\s+)?(?:"([^"\\]+)"|'([^'\\]+)'|([A-Za-z_/][\w./-]*))\s*[:=]/;
const FILE_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|pyi|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|sh|bash|zsh|md|mdx|txt|rst|json|yaml|yml|toml|ini|xml|html|css|scss|sql|png|jpg|jpeg|gif|svg|ico|lock|map|gz|tar|zip|pdf|wasm)$/i;

const FLAG_RE = /(?<![A-Za-z0-9-])(--[a-z][a-z0-9-]{1,})(?![A-Za-z0-9-])/g;
const UPPER_SNAKE_RE = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g;
const ERROR_CODE_PREFIX_RE = /^(?:ERR|ERROR|E)_[A-Z0-9_]{2,}$/;
const ERROR_CODE_NUM_RE = /\b((?:ERR|ERROR|E)[-_]?\d{3,5}|[A-Z]{2,6}-\d{3,5})\b/g;
const ERROR_CODE_EXACT_RE = /^(?:(?:ERR|ERROR|E)_[A-Z0-9_]{2,}|(?:ERR|ERROR|E)[-_]?\d{3,5}|[A-Z]{2,6}-\d{3,5})$/;
const ROUTE_RE = /(?:^|[\s"'`(])(\/[a-zA-Z0-9_:-][a-zA-Z0-9_/:.{}-]*)/g;
const HTTP_ROUTE_RE = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[a-zA-Z0-9_:-][a-zA-Z0-9_/:.{}-]*)/g;
const DOTTED_KEY_RE = /^[a-z][a-zA-Z0-9_-]*(?:\.[a-z][a-zA-Z0-9_-]*)+$/;
const DOTTED_KEY_SCAN_RE = /\b([a-z][a-zA-Z0-9_-]*(?:\.[a-z][a-zA-Z0-9_-]*)+)\b/g;
const SNAKE_KEY_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const KEBAB_KEY_RE = /^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)+$/;
const IDENTIFIER_EXACT_RE = /^[A-Za-z_][A-Za-z0-9_]{2,}$/;
const BACKTICK_SPAN_RE = /(?<!`)`([^`\n]+)`(?!`)/g;
const STRUCT_TAG_RE = /(?:json|yaml|toml|mapstructure|ini):"([a-zA-Z_][a-zA-Z0-9_.-]*)(?:,[^"]*)?"/g;
const ENV_PROP_RE = /\benv\.([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g;
const CONFIG_GETTER_RE = /\b(?:config|cfg|settings|options|opts|schema|properties|params|flags)\s*(?:\.\s*get\s*\(\s*|\[\s*)["']([a-zA-Z_][a-zA-Z0-9_.-]{2,})["']/g;
const ERROR_CTX_RE = /\b(?:error_?[Cc]ode|err_?[Cc]ode|code)\s*[:=]\s*["']([A-Za-z][A-Za-z0-9_.-]{2,})["']/g;

const STOP_WORDS = new Set([
  "if", "else", "for", "while", "return", "function", "const", "let", "var", "val", "def", "class", "import", "from",
  "this", "self", "true", "false", "null", "None", "new", "public", "private", "protected", "static", "void", "int",
  "string", "bool", "boolean", "char", "float", "double", "long", "short", "unsigned", "struct", "interface", "enum",
  "trait", "func", "fun", "sub", "procedure", "export", "default", "async", "await", "try", "catch", "throw", "throws",
  "extends", "implements", "final", "switch", "case", "break", "continue", "with", "pass", "and", "not", "print",
  "type", "get", "set", "use", "run", "test", "main", "init", "constructor",
]);
const SCHEMA_GENERIC_KEYS = new Set([
  "name", "type", "id", "version", "value", "values", "data", "status", "description", "title", "kind",
  "path", "paths", "url", "key", "keys", "text", "label", "default", "enabled", "items", "rules", "files",
  "args", "env", "run", "uses", "with", "steps", "jobs", "needs", "from", "to", "src", "dest", "spec",
  "metadata", "labels", "match", "include", "exclude", "options", "config", "settings", "format", "mode",
  "level", "target", "source", "output", "input", "order", "index", "count", "limit", "state", "result",
  "error", "message", "code", "info", "meta", "body", "head", "ref", "refs", "sha", "tag", "tags",
  "branch", "branches", "commit", "commits", "event", "events", "action", "actions", "script", "scripts",
  "test", "tests", "build", "lint", "check", "start", "stop", "open", "close", "read", "write", "list",
  "get", "set", "add", "put", "post", "delete", "patch", "port", "host", "user", "group", "role", "roles",
  "scope", "scopes", "token", "secret", "secrets", "image", "command", "shell", "working-directory",
  "continue-on-error", "timeout-minutes",
]);
const SHARED_METHOD = /^(?:constructor|__[A-Za-z0-9_]+__)$/;

const SURFACE_DECLARATIONS = [
  /\b(?:function|def|func|fn|class|struct|interface|enum|trait|fun|sub|procedure|type)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/g,
  /\bfunc\s+\([^)]+\)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/g,
  /^\s*(?:(?:public|private|protected|internal|static|final|abstract|virtual|override|async|readonly)\s+)*([A-Za-z_][A-Za-z0-9_]{2,})\s*\(.*\)\s*(?:\{|:|=>)\s*$/g,
  /^(?:export\s+)?(?:const|let|var|val)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/g,
  /^([A-Z][A-Z0-9_]{3,})\s*(?::[^=]+)?=/g,
];

const DOC_DECLARATIONS = [
  /\b(?:function|def|func|fn|class|struct|interface|enum|trait|fun|sub|procedure|type)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/,
  /\bfunc\s+\([^)]+\)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/,
  /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:const|let|var|type|async\s+function)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/,
  /^\s*(?:(?:public|private|protected|internal|static|final|abstract|virtual|override|async|readonly)\s+)*([A-Za-z_][A-Za-z0-9_]{2,})\s*\(.*\)\s*(?:\{|:|=>)\s*$/,
];

const HEADER = `${SURFACE_HEADING}\n\nDocs, comments, schemas and code that match flags, environment variables, routes, keys, error codes or names from this change. Check whether the change makes any line here stale or contradicts it.`;

function normalizeRoute(raw: string): string | null {
  let token = raw.replace(/[.,;:!?)]+$/, "");
  if (token.length > 1 && token.endsWith("/")) token = token.slice(0, -1);
  if (token.length < 2 || token.startsWith("//") || token.startsWith("/.") || token === "/dev/null") return null;
  if (!/^\/[a-zA-Z0-9_/:.{}-]+$/.test(token)) return null;
  return token;
}

// Extract string literal contents from a code line without altering codeOf.
function stringLiteralsOf(path: string, line: string): string[] {
  const slash = SLASH_COMMENTS.test(path);
  const hash = HASH_COMMENTS.test(path);
  const dash = DASH_COMMENTS.test(path);
  if (slash && /^\s*\*(?:\s|\/|$)/.test(line)) return [];
  const apostrophe = !/\.rs$/i.test(path);
  const out: string[] = [];
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (slash && c === "/" && line[i + 1] === "/") break;
    if (slash && c === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (hash && c === "#") break;
    if (dash && c === "-" && line[i + 1] === "-") break;
    if (c === '"' || c === "`" || (c === "'" && apostrophe)) {
      let segment = "";
      let j = i + 1;
      for (; j < line.length && line[j] !== c; j++) {
        if (line[j] === "\\") {
          if (j + 1 < line.length) segment += line[j + 1]!;
          j++;
        } else if (c === "`" && line[j] === "$" && line[j + 1] === "{") {
          if (segment.length > 0) out.push(segment);
          segment = "";
          const end = line.indexOf("}", j + 2);
          if (end < 0) { j = line.length; break; }
          j = end;
        } else {
          segment += line[j]!;
        }
      }
      if (segment.length > 0) out.push(segment);
      i = j;
    }
  }
  return out;
}

function classifySingleToken(raw: string): { kind: SurfaceKind; token: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_CHARS) return null;
  if (/^--[a-z][a-z0-9-]{1,}$/.test(trimmed)) return { kind: "flag", token: trimmed };
  if (ERROR_CODE_EXACT_RE.test(trimmed)) return { kind: "errorCode", token: trimmed };
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(trimmed) && trimmed.length >= 4) return { kind: "env", token: trimmed };
  if (trimmed.startsWith("/")) {
    const route = normalizeRoute(trimmed);
    if (route) return { kind: "route", token: route };
  }
  if (DOTTED_KEY_RE.test(trimmed) && !FILE_EXT.test(trimmed)) return { kind: "configKey", token: trimmed };
  if (KEBAB_KEY_RE.test(trimmed) && trimmed.length >= 4) return { kind: "configKey", token: trimmed };
  const callMatch = /^([A-Za-z_][A-Za-z0-9_]{2,})\(\)$/.exec(trimmed);
  if (callMatch && !STOP_WORDS.has(callMatch[1]!)) return { kind: "name", token: callMatch[1]! };
  if (SNAKE_KEY_RE.test(trimmed) && trimmed.length >= 4 && !STOP_WORDS.has(trimmed)) return { kind: "configKey", token: trimmed };
  if (IDENTIFIER_EXACT_RE.test(trimmed) && !STOP_WORDS.has(trimmed)) return { kind: "name", token: trimmed };
  return null;
}

export function extractSurfaces(path: string, line: string, lineNumber = 1, options?: { inFence?: boolean; removed?: boolean }): Surface[] {
  if (LOCKFILE.test(path)) return [];
  const out: Surface[] = [];
  const seen = new Set<string>();
  const from = options?.removed ? { path, line: lineNumber, removed: true } : { path, line: lineNumber };
  const push = (kind: SurfaceKind, token: string): void => {
    if (!token || token.length > MAX_TOKEN_CHARS) return;
    const key = `${kind}\0${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, token, from });
  };

  if (PROSE.test(path)) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) return [];
    // 1. Backticked spans.
    for (const match of line.matchAll(BACKTICK_SPAN_RE)) {
      const span = match[1]!.trim();
      if (!span || span.length > MAX_TOKEN_CHARS) continue;
      if (!/\s/.test(span)) {
        const single = classifySingleToken(span);
        if (single) { push(single.kind, single.token); continue; }
      }
      for (const m of span.matchAll(FLAG_RE)) push("flag", m[1]!);
      for (const m of span.matchAll(UPPER_SNAKE_RE)) {
        if (m[1]!.length >= 4) push(ERROR_CODE_PREFIX_RE.test(m[1]!) ? "errorCode" : "env", m[1]!);
      }
      for (const m of span.matchAll(ERROR_CODE_NUM_RE)) push("errorCode", m[1]!);
      for (const m of span.matchAll(ROUTE_RE)) {
        const route = normalizeRoute(m[1]!);
        if (route) push("route", route);
      }
      for (const m of span.matchAll(DOTTED_KEY_SCAN_RE)) {
        if (!FILE_EXT.test(m[1]!)) push("configKey", m[1]!);
      }
      for (const m of span.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/g)) {
        if (!STOP_WORDS.has(m[1]!)) push("name", m[1]!);
      }
    }

    // 2. Plain un-backticked flags, UPPER_SNAKE, error codes, and HTTP routes.
    for (const m of line.matchAll(FLAG_RE)) push("flag", m[1]!);
    for (const m of line.matchAll(UPPER_SNAKE_RE)) {
      if (m[1]!.length >= 4) push(ERROR_CODE_PREFIX_RE.test(m[1]!) ? "errorCode" : "env", m[1]!);
    }
    for (const m of line.matchAll(ERROR_CODE_NUM_RE)) push("errorCode", m[1]!);
    for (const m of line.matchAll(HTTP_ROUTE_RE)) {
      const route = normalizeRoute(m[1]!);
      if (route) push("route", route);
    }

    // 3. Fenced-command tokens (inside a code fence or shell prompt line).
    if (options?.inFence || /^\s*\$\s+/.test(line)) {
      for (const m of line.matchAll(ROUTE_RE)) {
        const route = normalizeRoute(m[1]!);
        if (route) push("route", route);
      }
      for (const m of line.matchAll(DOTTED_KEY_SCAN_RE)) {
        if (!FILE_EXT.test(m[1]!)) push("configKey", m[1]!);
      }
      const key = SCHEMA_KEY.exec(line);
      const rawKey = key ? (key[1] ?? key[2] ?? key[3]) : undefined;
      if (rawKey && !STOP_WORDS.has(rawKey)) {
        const classified = classifySingleToken(rawKey);
        if (classified) push(classified.kind, classified.token);
      }
      for (const m of line.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/g)) {
        if (!STOP_WORDS.has(m[1]!)) push("name", m[1]!);
      }
    }
    return out;
  }

  // Code and schema files.
  if (SCHEMA_FILE.test(path)) {
    const key = SCHEMA_KEY.exec(line);
    const rawKey = key ? (key[1] ?? key[2] ?? key[3]) : undefined;
    if (rawKey && rawKey.length >= 2) {
      if (rawKey.startsWith("/")) {
        const route = normalizeRoute(rawKey);
        if (route) push("route", route);
      } else if (ERROR_CODE_EXACT_RE.test(rawKey)) {
        push("errorCode", rawKey);
      } else if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(rawKey) && rawKey.length >= 4) {
        push("env", rawKey);
      } else if (!STOP_WORDS.has(rawKey) && !SCHEMA_GENERIC_KEYS.has(rawKey.toLowerCase())) {
        push("configKey", rawKey);
      }
    }
  }

  // Extract tokens from string literals on code lines.
  for (const lit of stringLiteralsOf(path, line)) {
    for (const m of lit.matchAll(FLAG_RE)) push("flag", m[1]!);
    for (const m of lit.matchAll(UPPER_SNAKE_RE)) {
      if (m[1]!.length >= 4) push(ERROR_CODE_PREFIX_RE.test(m[1]!) ? "errorCode" : "env", m[1]!);
    }
    for (const m of lit.matchAll(ERROR_CODE_NUM_RE)) push("errorCode", m[1]!);
    for (const m of lit.matchAll(ROUTE_RE)) {
      const route = normalizeRoute(m[1]!);
      if (route) push("route", route);
    }
    for (const m of lit.matchAll(STRUCT_TAG_RE)) {
      if (m[1]!.length >= 2 && !STOP_WORDS.has(m[1]!)) push("configKey", m[1]!);
    }
    const trimmed = lit.trim();
    if (trimmed && !/\s/.test(trimmed)) {
      if (DOTTED_KEY_RE.test(trimmed) && !FILE_EXT.test(trimmed)) push("configKey", trimmed);
      else if (SNAKE_KEY_RE.test(trimmed) && trimmed.length >= 4 && !STOP_WORDS.has(trimmed)) push("configKey", trimmed);
      else if (KEBAB_KEY_RE.test(trimmed) && trimmed.length >= 4 && !STOP_WORDS.has(trimmed)) push("configKey", trimmed);
    }
  }

  // Context-aware code patterns (without altering codeOf).
  for (const m of line.matchAll(ENV_PROP_RE)) {
    if (m[1]!.length >= 4) push("env", m[1]!);
  }
  for (const m of line.matchAll(CONFIG_GETTER_RE)) {
    if (!STOP_WORDS.has(m[1]!)) push("configKey", m[1]!);
  }
  for (const m of line.matchAll(ERROR_CTX_RE)) {
    if (!STOP_WORDS.has(m[1]!)) push("errorCode", m[1]!);
  }

  // Changed declared symbol names from codeOf (comments and strings stripped).
  const code = codeOf(path, line);
  if (code) {
    for (const pattern of SURFACE_DECLARATIONS) {
      for (const m of code.matchAll(pattern)) {
        const name = m[1]!;
        if (!STOP_WORDS.has(name) && !SHARED_METHOD.test(name)) push("name", name);
      }
    }
  }

  return out;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isBoundaryChar(ch: string | undefined, kind: SurfaceKind, side: "before" | "after", token: string): boolean {
  if (ch === undefined) return true;
  if (kind === "flag") return !/[A-Za-z0-9_-]/.test(ch);
  if (kind === "route") {
    return side === "before" ? !/[A-Za-z0-9_/-]/.test(ch) : !/[A-Za-z0-9_-]/.test(ch);
  }
  if (kind === "configKey") {
    if (side === "before" && token.includes(".")) return !/[A-Za-z0-9_.-]/.test(ch);
    return !/[A-Za-z0-9_-]/.test(ch);
  }
  if (kind === "errorCode" && token.includes("-")) return !/[A-Za-z0-9_-]/.test(ch);
  return !/[A-Za-z0-9_]/.test(ch);
}

function findExactToken(line: string, token: string, kind: SurfaceKind): number {
  let at = line.indexOf(token);
  while (at !== -1) {
    const before = at > 0 ? line[at - 1] : undefined;
    const after = at + token.length < line.length ? line[at + token.length] : undefined;
    if (isBoundaryChar(before, kind, "before", token) && isBoundaryChar(after, kind, "after", token)) {
      return at;
    }
    at = line.indexOf(token, at + 1);
  }
  return -1;
}

function commentStartOnLine(path: string, line: string): number {
  const slash = SLASH_COMMENTS.test(path);
  const hash = HASH_COMMENTS.test(path);
  const dash = DASH_COMMENTS.test(path);
  if (!slash && !hash && !dash) return -1;
  const apostrophe = !/\.rs$/i.test(path);
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (slash && c === "/" && (line[i + 1] === "/" || line[i + 1] === "*")) return i;
    if (hash && c === "#") return i;
    if (dash && c === "-" && line[i + 1] === "-") return i;
    if (c === '"' || c === "`" || (c === "'" && apostrophe)) {
      let j = i + 1;
      for (; j < line.length && line[j] !== c; j++) {
        if (line[j] === "\\") j++;
      }
      i = j;
    }
  }
  return -1;
}

function clipText(line: string, secrets: readonly string[]): string {
  const clean = redactSecrets(line, [...secrets]);
  return clean.length > MAX_LINE_CHARS ? `${clean.slice(0, MAX_LINE_CHARS)} [cut]` : clean;
}

function contextAt(lines: readonly string[], index: number, secrets: readonly string[]): string {
  const start = Math.max(0, index - 2);
  const end = Math.min(lines.length, index + 3);
  const out: string[] = [];
  for (let i = start; i < end; i++) {
    out.push(`${i + 1}\t${clipText(lines[i]!, secrets)}`);
  }
  return out.join("\n");
}

function isDeclaredOnLine(line: string, token: string): boolean {
  for (const pattern of SURFACE_DECLARATIONS) {
    for (const m of line.matchAll(pattern)) {
      if (m[1] === token) return true;
    }
  }
  return false;
}

function kindPriority(fromProse: boolean, hitKind: SurfaceHitKind): number {
  if (fromProse) {
    return hitKind === "code" ? 0 : hitKind === "schema" ? 1 : 2;
  }
  return hitKind === "doc" ? 0 : hitKind === "schema" ? 1 : hitKind === "comment" ? 2 : 3;
}

type KindLists = Record<SurfaceHitKind, SurfaceHit[]>;
const emptyKindLists = (): KindLists => ({ doc: [], schema: [], comment: [], code: [] });

function findPyTripleClose(line: string, start: number, delim: '"""' | "'''"): number {
  let i = start;
  while (i < line.length) {
    if (line[i] === "\\") { i += 2; continue; }
    if (line.startsWith(delim, i)) return i;
    i++;
  }
  return -1;
}

// Scans Python code starting at `start` (outside docstrings and open strings)
// and returns the triple-quote delimiter left open at line end, or null.
function scanPyTripleOpen(line: string, start: number): '"""' | "'''" | null {
  let i = start;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "#") break;
    if ((ch === '"' || ch === "'") && line[i + 1] === ch && line[i + 2] === ch) {
      const delim = (ch + ch + ch) as '"""' | "'''";
      const close = findPyTripleClose(line, i + 3, delim);
      if (close < 0) return delim;
      i = close + 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < line.length && line[j] !== ch) {
        if (line[j] === "\\") j++;
        j++;
      }
      i = j + 1;
      continue;
    }
    i++;
  }
  return null;
}

type TokenBucket = {
  token: string;
  surfaces: { surface: Surface; fromProse: boolean; unchanged: KindLists; changed: KindLists }[];
  hasForward: boolean;
  hasReverse: boolean;
  proseLines: number;
  dropped: boolean;
  reverseFiles: Set<string>;
  reverseSites: { path: string; line: number; kind: "declared" | "used"; context: string }[];
};

export type SurfaceCollector = {
  readonly activeCount: number;
  scanFile(path: string, lines: readonly string[], rawText?: string): void;
  finish(): { hits: SurfaceHit[]; reverseSeeds: ReverseSeed[] };
};

export function createSurfaceCollector(
  surfaces: readonly Surface[],
  options: {
    maxProseHits?: number;
    maxHitsPerSurface?: number;
    changedLines?: ReadonlyMap<string, { has(n: number): boolean }>;
    secrets?: readonly string[];
    maxReverseSites?: number;
  } = {},
): SurfaceCollector {
  const maxProseHits = options.maxProseHits ?? SURFACE_MAX_PROSE_HITS;
  const maxHitsPerSurface = options.maxHitsPerSurface ?? SURFACE_HITS_PER_SURFACE;
  const maxReverseSites = options.maxReverseSites ?? 12;
  const secrets = options.secrets ?? [];
  const changedLines = options.changedLines;

  // Deduplicate by (from.path, kind, token) and cap total surfaces.
  // Non-removed surfaces win over removed ones on the same token so an in-place
  // edit that keeps a token does not match its own line.
  const deduped: Surface[] = [];
  const seen = new Set<string>();
  const ordered = [...surfaces].sort(
    (a, b) => Number(a.kind === "name") - Number(b.kind === "name") || Number(Boolean(a.from.removed)) - Number(Boolean(b.from.removed)),
  );
  for (const s of ordered) {
    if (deduped.length >= MAX_SURFACES_PER_CHANGE) break;
    const key = `${s.from.path}\0${s.kind}\0${s.token}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(s);
  }

  const buckets = new Map<string, TokenBucket>();
  for (const surface of deduped) {
    let bucket = buckets.get(surface.token);
    if (!bucket) {
      bucket = {
        token: surface.token,
        surfaces: [],
        hasForward: false,
        hasReverse: false,
        proseLines: 0,
        dropped: false,
        reverseFiles: new Set(),
        reverseSites: [],
      };
      buckets.set(surface.token, bucket);
    }
    const fromProse = PROSE.test(surface.from.path);
    if (fromProse) bucket.hasReverse = true;
    else bucket.hasForward = true;
    bucket.surfaces.push({ surface, fromProse, unchanged: emptyKindLists(), changed: emptyKindLists() });
  }

  const allBuckets = [...buckets.values()];
  let activeCount = allBuckets.length;

  // Build chunked pre-filter regexes (80 tokens per group) for fast file rejection.
  const prefilters: RegExp[] = [];
  const sortedTokens = allBuckets.map((b) => b.token).sort((a, b) => b.length - a.length);
  for (let i = 0; i < sortedTokens.length; i += 80) {
    const chunk = sortedTokens.slice(i, i + 80).map(escapeRegExp).join("|");
    if (chunk) prefilters.push(new RegExp(chunk));
  }

  const scanFile = (path: string, lines: readonly string[], rawText?: string): void => {
    if (activeCount === 0 || LOCKFILE.test(path)) return;
    const isProse = PROSE.test(path);
    const isSchema = !isProse && SCHEMA_FILE.test(path);
    const isSlash = !isProse && !isSchema && SLASH_COMMENTS.test(path);
    const isPy = !isProse && !isSchema && /\.pyi?$/i.test(path);

    const joined = rawText ?? lines.join("\n");
    if (!prefilters.some((re) => re.test(joined))) return;

    const candidates: TokenBucket[] = [];
    for (const bucket of allBuckets) {
      if (bucket.dropped) continue;
      if (joined.includes(bucket.token)) candidates.push(bucket);
    }
    if (candidates.length === 0) return;

    const changed = changedLines?.get(path);
    let inBlockComment = false;
    let pyDocDelim: '"""' | "'''" | null = null;
    let pyStrDelim: '"""' | "'''" | null = null;
    const PY_DOC_OPEN = /^\s*(?:[rRuUfFbB]{0,2})("""|''')/;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const lineNum = i + 1;
      const trimmed = line.trim();

      let wholeLineComment = false;
      let inPyStr = false;
      if (isSlash) {
        if (inBlockComment) {
          wholeLineComment = true;
          if (line.includes("*/")) inBlockComment = false;
        } else if (trimmed.startsWith("/*")) {
          wholeLineComment = true;
          if (!line.includes("*/", line.indexOf("/*") + 2)) inBlockComment = true;
        } else if (trimmed.startsWith("//") || trimmed.startsWith("*")) {
          wholeLineComment = true;
        }
      } else if (isPy) {
        if (pyDocDelim !== null) {
          wholeLineComment = true;
          const close = findPyTripleClose(line, 0, pyDocDelim);
          if (close >= 0) {
            pyDocDelim = null;
            pyStrDelim = scanPyTripleOpen(line, close + 3);
          }
        } else if (pyStrDelim !== null) {
          inPyStr = true;
          const close = findPyTripleClose(line, 0, pyStrDelim);
          if (close >= 0) {
            pyStrDelim = scanPyTripleOpen(line, close + 3);
          }
        } else if (trimmed.startsWith("#")) {
          wholeLineComment = true;
        } else {
          const docOpen = PY_DOC_OPEN.exec(line);
          if (docOpen) {
            const delim = docOpen[1] as '"""' | "'''";
            const close = findPyTripleClose(line, docOpen[0].length, delim);
            if (close < 0) {
              wholeLineComment = true;
              pyDocDelim = delim;
            } else {
              const after = line.slice(close + 3).trim();
              if (after === "" || after.startsWith("#") || after.startsWith(";")) {
                wholeLineComment = true;
              } else {
                pyStrDelim = scanPyTripleOpen(line, close + 3);
              }
            }
          } else {
            pyStrDelim = scanPyTripleOpen(line, 0);
          }
        }
      } else if (!isProse && !isSchema) {
        if (HASH_COMMENTS.test(path) && trimmed.startsWith("#")) wholeLineComment = true;
        else if (DASH_COMMENTS.test(path) && trimmed.startsWith("--")) wholeLineComment = true;
      }

      let commentCol = -2;
      let clipped: string | undefined;
      let context: string | undefined;

      for (const bucket of candidates) {
        if (bucket.dropped) continue;
        if (!line.includes(bucket.token)) continue;

        let matchedPos = -1;
        for (const entry of bucket.surfaces) {
          const pos = findExactToken(line, bucket.token, entry.surface.kind);
          if (pos !== -1) { matchedPos = pos; break; }
        }
        if (matchedPos === -1) continue;

        if (isProse) {
          bucket.proseLines++;
          if (bucket.proseLines > maxProseHits) {
            bucket.dropped = true;
            activeCount--;
            continue;
          }
        }

        let hitKind: SurfaceHitKind;
        if (isProse) hitKind = "doc";
        else if (isSchema) hitKind = "schema";
        else if (wholeLineComment) hitKind = "comment";
        else if (inPyStr) hitKind = "code";
        else {
          if (commentCol === -2) commentCol = commentStartOnLine(path, line);
          hitKind = commentCol !== -1 && matchedPos > commentCol ? "comment" : "code";
        }

        const isChanged = changed?.has(lineNum) ?? false;

        if (bucket.hasReverse && (hitKind === "code" || hitKind === "schema")) {
          bucket.reverseFiles.add(path);
          if (bucket.reverseSites.length < maxReverseSites && !isChanged) {
            bucket.reverseSites.push({
              path,
              line: lineNum,
              kind: hitKind === "code" && isDeclaredOnLine(line, bucket.token) ? "declared" : "used",
              context: context ??= contextAt(lines, i, secrets),
            });
          }
        }

        for (const entry of bucket.surfaces) {
          const s = entry.surface;
          if (!s.from.removed && path === s.from.path && lineNum === s.from.line) continue;
          if (findExactToken(line, bucket.token, s.kind) === -1) continue;
          if (entry.fromProse) {
            // Reverse tokens from prose are kept only when found in a code or schema file.
            if (hitKind !== "code" && hitKind !== "schema") continue;
          } else {
            // Forward name surfaces skip code-to-code sites (neighbourhood already owns them).
            if (s.kind === "name" && hitKind === "code") continue;
          }
          // Cap each hit kind separately so earlier code hits never crowd out doc or schema hits.
          const list = (isChanged ? entry.changed : entry.unchanged)[hitKind];
          if (list.length < maxHitsPerSurface) {
            list.push({
              surface: s,
              path,
              line: lineNum,
              text: clipped ??= clipText(line.trim(), secrets),
              kind: hitKind,
            });
          }
        }
      }
    }
  };

  const finish = (): { hits: SurfaceHit[]; reverseSeeds: ReverseSeed[] } => {
    const hits: SurfaceHit[] = [];
    const reverseSeeds: ReverseSeed[] = [];
    for (const bucket of allBuckets) {
      if (bucket.dropped) continue;
      for (const entry of bucket.surfaces) {
        const rank = (a: SurfaceHit, b: SurfaceHit) =>
          kindPriority(entry.fromProse, a.kind) - kindPriority(entry.fromProse, b.kind)
          || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
          || a.line - b.line;
        const unchanged = [...entry.unchanged.doc, ...entry.unchanged.schema, ...entry.unchanged.comment, ...entry.unchanged.code].sort(rank);
        const changed = [...entry.changed.doc, ...entry.changed.schema, ...entry.changed.comment, ...entry.changed.code].sort(rank);
        const kept = [...unchanged, ...changed].slice(0, maxHitsPerSurface);
        hits.push(...kept);
      }
      if (bucket.hasReverse && bucket.reverseSites.length > 0) {
        const fromPaths = [...new Set(bucket.surfaces.filter((e) => e.fromProse).map((e) => e.surface.from.path))];
        reverseSeeds.push({
          token: bucket.token,
          fromPaths,
          files: bucket.reverseFiles.size,
          sites: bucket.reverseSites,
        });
      }
    }
    return { hits, reverseSeeds };
  };

  return {
    get activeCount() { return activeCount; },
    scanFile,
    finish,
  };
}

export function searchSurfaces(
  snapshot: string | { dir: string; paths?: readonly string[] },
  surfaces: readonly Surface[],
  budget: SurfaceBudget = {},
): SurfaceHit[] {
  if (surfaces.length === 0) return [];
  const snapshotDir = typeof snapshot === "string" ? snapshot : snapshot.dir;
  const now = budget.now ?? Date.now;
  const timeMs = budget.timeMs ?? NEIGHBOURHOOD_TIME_MS;
  const started = now();
  const expired = () => now() - started >= timeMs;

  const collector = createSurfaceCollector(surfaces, {
    maxProseHits: budget.maxProseHits,
    maxHitsPerSurface: budget.maxHitsPerSurface,
    changedLines: budget.changedLines,
    secrets: budget.secrets,
  });

  let paths: string[];
  if (typeof snapshot !== "string" && snapshot.paths) {
    paths = [...snapshot.paths];
  } else {
    paths = [];
    const walk = (dir: string): void => {
      if (expired()) return;
      for (const entry of readdirSync(join(snapshotDir, dir), { withFileTypes: true })) {
        if (IGNORED.has(entry.name)) continue;
        const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (entry.isFile()) paths.push(rel);
        if (expired()) break;
      }
    };
    walk("");
    paths.sort();
  }

  const readText = snapshotText(snapshotDir);
  for (const path of paths) {
    if (expired() || collector.activeCount === 0) break;
    try {
      if (lstatSync(join(snapshotDir, path)).size > MAX_TEXT_BYTES) continue;
    } catch { continue; }
    const text = readText(path);
    if (text === null) continue;
    const lines = text.split(/\r?\n/);
    if (lines[lines.length - 1] === "") lines.pop();
    collector.scanFile(path, lines, text);
  }
  return collector.finish().hits;
}

function declarationNameOnLine(path: string, line: string): string | null {
  const code = codeOf(path, line);
  if (!code) return null;
  for (const pattern of DOC_DECLARATIONS) {
    const m = pattern.exec(code);
    if (m && !STOP_WORDS.has(m[1]!) && !SHARED_METHOD.test(m[1]!)) return m[1]!;
  }
  return null;
}

function indentOf(line: string): number {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") n++;
    else if (line[i] === "\t") n += 2;
    else break;
  }
  return n;
}

export function extractAdjacentDocComments(
  path: string,
  lines: readonly string[],
  changedRanges: readonly { start: number; end: number }[],
  touchedDeclarations: readonly { name: string; startLine: number }[] = [],
  secrets: readonly string[] = [],
): AdjacentDocComment[] {
  if (PROSE.test(path) || LOCKFILE.test(path) || SCHEMA_FILE.test(path) || lines.length === 0) return [];
  const slash = SLASH_COMMENTS.test(path);
  const hash = HASH_COMMENTS.test(path);
  const dash = DASH_COMMENTS.test(path);
  if (!slash && !hash && !dash) return [];
  const isPy = /\.pyi?$/i.test(path);

  const covered = new Set<number>();
  for (const r of changedRanges) {
    const from = Math.max(1, r.start - HUNK_CONTEXT_ROWS);
    const to = Math.min(lines.length, r.end + HUNK_CONTEXT_ROWS);
    for (let l = from; l <= to; l++) covered.add(l);
  }

  const decls = new Map<number, string>();
  for (const d of touchedDeclarations) {
    if (d.startLine >= 1 && d.startLine <= lines.length) decls.set(d.startLine, d.name);
  }
  for (const r of changedRanges) {
    let foundInHunk = false;
    for (let lineNum = Math.max(1, r.start); lineNum <= Math.min(lines.length, r.end); lineNum++) {
      const name = declarationNameOnLine(path, lines[lineNum - 1]!);
      if (name) {
        decls.set(lineNum, name);
        foundInHunk = true;
      }
    }
    if (!foundInHunk) {
      let firstIndent = Infinity;
      for (let lineNum = Math.max(1, r.start); lineNum <= Math.min(lines.length, r.end); lineNum++) {
        const row = lines[lineNum - 1]!;
        if (row.trim().length > 0) { firstIndent = indentOf(row); break; }
      }
      const limit = Math.max(1, r.start - 60);
      for (let lineNum = r.start - 1; lineNum >= limit; lineNum--) {
        const row = lines[lineNum - 1]!;
        const trimmed = row.trim();
        if (!trimmed) continue;
        if (slash && indentOf(row) === 0 && trimmed === "}") break;
        const name = declarationNameOnLine(path, row);
        if (name && indentOf(row) < firstIndent) {
          decls.set(lineNum, name);
          break;
        }
        if (isPy && indentOf(row) === 0) break;
      }
    }
  }

  const out: AdjacentDocComment[] = [];
  const seenRanges = new Set<string>();
  const addRange = (declLine: number, declName: string, startLine: number, endLine: number, keepFromTop = false): void => {
    let from = startLine;
    let to = endLine;
    // Skip if every line of this doc comment is already shown in the 3-line hunk context.
    let allCovered = true;
    for (let l = from; l <= to; l++) {
      if (!covered.has(l)) { allCovered = false; break; }
    }
    if (allCovered) return;
    if (to - from + 1 > SURFACE_MAX_ADJACENT_COMMENT_LINES) {
      if (keepFromTop) to = from + SURFACE_MAX_ADJACENT_COMMENT_LINES - 1;
      else from = to - SURFACE_MAX_ADJACENT_COMMENT_LINES + 1;
    }
    const key = `${from}-${to}`;
    if (seenRanges.has(key)) return;
    seenRanges.add(key);
    const body = lines.slice(from - 1, to).map((row, idx) => `${from + idx}\t${clipText(row, secrets)}`).join("\n");
    out.push({ path, declaration: declName, declarationLine: declLine, startLine: from, endLine: to, text: body });
  };

  for (const [declLine, declName] of [...decls.entries()].sort((a, b) => a[0] - b[0])) {
    let idx = declLine - 2;
    while (idx >= 0) {
      const t = lines[idx]!.trim();
      if (/^(?:@[A-Za-z_]|#\[)/.test(t)) {
        idx--;
        continue;
      }
      if (t.endsWith(")") || t.endsWith("]") || t.endsWith("})")) {
        let up = idx - 1;
        const limit = Math.max(0, idx - 20);
        while (up >= limit && !/^(?:@[A-Za-z_]|#\[)/.test(lines[up]!.trim())) up--;
        if (up >= limit && /^(?:@[A-Za-z_]|#\[)/.test(lines[up]!.trim())) {
          idx = up - 1;
          continue;
        }
      }
      break;
    }
    if (idx >= 0) {
      const prev = lines[idx]!.trim();
      if (slash && prev.endsWith("*/")) {
        let startIdx = idx;
        const floor = Math.max(0, idx - 100);
        while (startIdx > floor && !lines[startIdx]!.includes("/*")) startIdx--;
        if (lines[startIdx]!.includes("/*")) addRange(declLine, declName, startIdx + 1, idx + 1);
      } else if (slash && prev.startsWith("//")) {
        let startIdx = idx;
        while (startIdx > 0 && lines[startIdx - 1]!.trimStart().startsWith("//")) startIdx--;
        addRange(declLine, declName, startIdx + 1, idx + 1);
      } else if (hash && prev.startsWith("#")) {
        let startIdx = idx;
        while (startIdx > 0 && lines[startIdx - 1]!.trimStart().startsWith("#")) startIdx--;
        addRange(declLine, declName, startIdx + 1, idx + 1);
      } else if (dash && prev.startsWith("--")) {
        let startIdx = idx;
        while (startIdx > 0 && lines[startIdx - 1]!.trimStart().startsWith("--")) startIdx--;
        addRange(declLine, declName, startIdx + 1, idx + 1);
      }
    }

    // Python docstring immediately inside a changed def/class.
    if (isPy) {
      let sigIdx = declLine - 1;
      const sigLimit = Math.min(lines.length, declLine + 10);
      while (sigIdx < sigLimit && !codeOf(path, lines[sigIdx]!).trimEnd().endsWith(":")) sigIdx++;
      let bodyIdx = sigIdx < sigLimit ? sigIdx + 1 : lines.length;
      while (bodyIdx < lines.length && lines[bodyIdx]!.trim() === "") bodyIdx++;
      if (bodyIdx < lines.length) {
        const trimmed = lines[bodyIdx]!.trim();
        const delim = trimmed.startsWith('"""') ? '"""' : trimmed.startsWith("'''") ? "'''" : null;
        if (delim) {
          let endIdx = bodyIdx;
          if (!trimmed.slice(3).includes(delim)) {
            const ceil = Math.min(lines.length - 1, bodyIdx + 100);
            endIdx++;
            while (endIdx <= ceil && !lines[endIdx]!.includes(delim)) endIdx++;
          }
          if (endIdx < lines.length && lines[endIdx]!.includes(delim)) {
            addRange(declLine, declName, bodyIdx + 1, endIdx + 1, true);
          }
        }
      }
    }
  }

  return out;
}

function inlineCode(text: string): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const ticks = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

function fenced(text: string): string {
  let longest = 2;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

export function renderSurfaceBlock(
  hits: readonly SurfaceHit[],
  forFiles?: readonly string[] | ReadonlySet<string>,
  adjacentComments: readonly AdjacentDocComment[] = [],
  maxBytes = SURFACE_BLOCK_BYTES,
  secrets: readonly string[] = [],
): string {
  const files = forFiles ? (forFiles instanceof Set ? forFiles : new Set(forFiles)) : undefined;
  const matchedHits = hits.filter((h) => !files || files.has(h.surface.from.path) || files.has(h.path));
  const matchedComments = adjacentComments.filter((c) => !files || files.has(c.path));
  if (matchedHits.length === 0 && matchedComments.length === 0) return "";

  // Deduplicate hits by (kind, token, path, line) and group by (kind, token).
  type Group = { kind: SurfaceKind; token: string; from: { path: string; line: number }; hits: SurfaceHit[] };
  const groups = new Map<string, Group>();
  const seenHits = new Set<string>();
  for (const hit of matchedHits) {
    const hitKey = `${hit.surface.kind}\0${hit.surface.token}\0${hit.path}\0${hit.line}`;
    if (seenHits.has(hitKey)) continue;
    seenHits.add(hitKey);
    const groupKey = `${hit.surface.kind}\0${hit.surface.token}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { kind: hit.surface.kind, token: hit.surface.token, from: hit.surface.from, hits: [] };
      groups.set(groupKey, group);
    }
    group.hits.push(hit);
  }

  const totalHits = seenHits.size;
  const totalComments = matchedComments.length;
  const omissionNote = (omittedHits: number, omittedComments: number): string => {
    const parts: string[] = [];
    if (omittedHits > 0) parts.push(`${omittedHits} surface ${omittedHits === 1 ? "hit" : "hits"}`);
    if (omittedComments > 0) parts.push(`${omittedComments} adjacent doc ${omittedComments === 1 ? "comment" : "comments"}`);
    return parts.length > 0 ? `Omitted ${parts.join(" and ")} at the ${Math.round(maxBytes / 1024)} KB surface block cap.` : "";
  };

  // Reserve space for the longest omission note and trailing newline.
  const reserved = Buffer.byteLength(omissionNote(totalHits, totalComments), "utf8") + 3;
  const limit = maxBytes - reserved;
  let bytes = Buffer.byteLength(HEADER, "utf8");
  if (bytes > limit) return "";

  const renderedComments: string[] = [];
  const skippedComments: string[] = [];
  const commentCap = groups.size > 0 ? Math.floor((limit - bytes) / 2) : limit - bytes;
  let commentBytes = 0;

  for (const c of matchedComments) {
    const entry = `Doc comment above ${inlineCode(display(c.declaration))} in ${escapeMarkdown(display(c.path))} (lines ${c.startLine}-${c.endLine}):\n\n${fenced(c.text)}`;
    const extra = Buffer.byteLength(entry, "utf8") + 2;
    if (commentBytes + extra <= commentCap && bytes + extra <= limit) {
      renderedComments.push(entry);
      commentBytes += extra;
      bytes += extra;
    } else {
      skippedComments.push(entry);
    }
  }

  const renderedGroups: string[] = [];
  let keptHits = 0;
  for (const group of groups.values()) {
    const head = `- ${inlineCode(display(group.token))} (${group.kind}, from ${escapeMarkdown(display(group.from.path))}:${group.from.line}):`;
    const headBytes = Buffer.byteLength(head, "utf8");
    const lines: string[] = [];
    let groupBytes = headBytes;
    for (const hit of group.hits) {
      const row = `  - ${escapeMarkdown(display(hit.path))}:${hit.line} (${hit.kind}): ${inlineCode(display(hit.text))}`;
      const rowBytes = Buffer.byteLength(row, "utf8") + 1;
      const needed = 2 + groupBytes + rowBytes;
      if (bytes + needed > limit) break;
      lines.push(row);
      groupBytes += rowBytes;
      keptHits++;
    }
    if (lines.length > 0) {
      const block = `${head}\n${lines.join("\n")}`;
      bytes += Buffer.byteLength(block, "utf8") + (renderedGroups.length === 0 ? 2 : 1);
      renderedGroups.push(block);
    }
  }

  for (const entry of skippedComments) {
    const extra = Buffer.byteLength(entry, "utf8") + 2;
    if (bytes + extra <= limit) {
      renderedComments.push(entry);
      bytes += extra;
    }
  }

  if (renderedComments.length === 0 && renderedGroups.length === 0) return "";
  const sections: string[] = [HEADER];
  if (renderedComments.length > 0) sections.push(renderedComments.join("\n\n"));
  if (renderedGroups.length > 0) sections.push(renderedGroups.join("\n"));
  const note = omissionNote(totalHits - keptHits, totalComments - renderedComments.length);
  if (note) sections.push(note);
  const text = `${sections.join("\n\n")}\n`;
  return secrets.length > 0 ? redactSecrets(text, [...secrets]) : text;
}
