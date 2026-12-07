// Flow context for split hunks inside one declaration and cross-unit caller
// edges between changed files. All output shares the neighbourhood byte budget.
import { HUNK_CONTEXT_ROWS, changedHunks, display, escapeMarkdown, redactSecrets } from "@openqodex/core";
import type { Change, ImpactSummary } from "@openqodex/core";
import { redactStored } from "./redact.js";

// Maximum bytes for the "## Flow context" block inside NEIGHBOURHOOD_BLOCK_BYTES.
export const FLOW_BLOCK_BYTES = 8 * 1024;
// Per-bridge caps so one huge gap between hunks cannot crowd out other context.
export const FLOW_BRIDGE_MAX_LINES = 80;
export const FLOW_BRIDGE_MAX_BYTES = 4 * 1024;

// Context lines around a cross-unit call site, and below a target declaration.
const FLOW_CALLER_CONTEXT = 4;
const FLOW_DECLARATION_LINES = 5;
// Hunks separated by at most 2 * HUNK_CONTEXT_ROWS unchanged lines already
// overlap in staged diff context, so only larger gaps need bridge lines.
const MIN_BRIDGE_GAP_LINES = 2 * HUNK_CONTEXT_ROWS + 1;
const MAX_HEADER_SPAN_LINES = 15;

export type FlowBridge = {
  path: string;
  declaration: string;
  declarationStart: number;
  declarationEnd: number;
  fromLine: number;
  toLine: number;
  from: "graph" | "text";
  omittedLines: number;
  context: string;
};

export type FlowCaller = {
  targetName: string;
  targetFile: string;
  targetLine: number;
  targetContext: string;
  callerName: string | null;
  callerFile: string;
  callerLine: number;
  callerContext: string;
};

export type FlowPacket = {
  flowBridges?: readonly FlowBridge[];
  flowCallers?: readonly FlowCaller[];
};

type DeclarationSpan = { name: string; startLine: number; endLine: number; from: "graph" | "text" };

const PROSE = /\.(?:md|markdown|mdx|txt|text|rst|adoc|asciidoc|org)$|(?:^|\/)(?:LICEN[CS]E|COPYING|NOTICE|AUTHORS|CHANGELOG|README)(?:\.[^/]*)?$/i;
const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|go\.sum|mix\.lock|pubspec\.lock|packages\.lock\.json|flake\.lock|uv\.lock)$|\.lock$/;
const CONFIG = /\.(?:json|jsonc|json5|ya?ml|toml|ini|cfg|conf|properties|env)$/i;
const SLASH_COMMENTS = /\.(?:[cm]?[jt]sx?|java|kts?|scala|groovy|go|rs|swift|c|cc|cpp|cxx|h|hh|hpp|cs|php|dart|mm|proto|zig|sol)$/i;
const HASH_COMMENTS = /\.(?:py|pyi|rb|sh|bash|zsh|fish|pl|pm|r|ex|exs|nim|cr|jl|ps1|tcl|mk|cmake)$|(?:^|\/)(?:Makefile|Dockerfile|Rakefile|Gemfile)$/i;
const DASH_COMMENTS = /\.(?:sql|lua|hs|elm)$/i;
const INDENT_LANG = /\.(?:py|pyi|nim|coffee)$/i;
const END_BLOCK_LANG = /\.(?:rb|ex|exs|lua)$/i;

const CONTROL_WORDS = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "catch", "try", "finally", "with",
  "return", "throw", "new", "delete", "typeof", "void", "await", "yield", "import", "export",
  "class", "struct", "interface", "enum", "trait", "impl", "namespace", "module", "package",
  "sizeof", "alignof", "decltype", "super", "this", "self", "assert", "match", "select",
]);

const KEYWORD_FN = new Set(["function", "func", "fn", "fun"]);
const IDENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*$/;

const FLOW_HEADER = "## Flow context\n\nRead-only context connecting split hunks in one declaration and changed files linked across review units. Use these lines to trace guards, state changes and call sites before judging the diff.";

function fenced(context: string): string {
  let longest = 2;
  for (const match of context.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${context}\n${fence}`;
}

function formatRow(lineNumber: number, raw: string, secrets: string[]): string {
  const clean = redactSecrets(raw, secrets);
  return `${lineNumber}\t${clean.length > 240 ? `${clean.slice(0, 240)} [cut]` : clean}`;
}

function contextAround(lines: readonly string[], index: number, secrets: string[], before: number, after: number): string {
  const start = Math.max(0, index - before);
  const end = Math.min(lines.length, index + after + 1);
  const rows: string[] = [];
  for (let i = start; i < end; i++) rows.push(formatRow(i + 1, lines[i] ?? "", secrets));
  return rows.join("\n");
}

function indentOf(line: string): number {
  let cols = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === " ") cols++;
    else if (c === "\t") cols += 4;
    else break;
  }
  return cols;
}

// Strips comments and string contents from a Python-style line while tracking
// triple-quoted string state across lines.
function stripPythonLine(line: string, state: { triple: string | null }): { code: string; insideOnly: boolean } {
  let i = 0;
  let out = "";
  let hadCode = false;
  if (state.triple !== null) {
    const close = line.indexOf(state.triple);
    if (close < 0) return { code: "", insideOnly: true };
    i = close + 3;
    state.triple = null;
  }
  for (; i < line.length; i++) {
    const c = line[i]!;
    if (c === "#") break;
    if ((c === '"' || c === "'") && line[i + 1] === c && line[i + 2] === c) {
      const delim = c + c + c;
      const close = line.indexOf(delim, i + 3);
      out += " ";
      hadCode = true;
      if (close < 0) {
        state.triple = delim;
        break;
      }
      i = close + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      for (; j < line.length && line[j] !== c; j++) {
        if (line[j] === "\\") j++;
      }
      out += " ";
      hadCode = true;
      i = j;
      continue;
    }
    if (c !== " " && c !== "\t") hadCode = true;
    out += c;
  }
  return { code: out, insideOnly: !hadCode };
}

function scanIndentDeclarations(lines: readonly string[], expired: () => boolean): DeclarationSpan[] {
  const decls: DeclarationSpan[] = [];
  const stack: { name: string; startLine: number; indent: number; parenDepth: number; headerDone: boolean }[] = [];
  const state: { triple: string | null } = { triple: null };
  let lastNonBlank = 0;
  const DEF_HEADER = /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;

  const advanceHeader = (frame: { parenDepth: number; headerDone: boolean }, code: string, from: number): void => {
    for (let k = from; k < code.length; k++) {
      const c = code[k]!;
      if (c === "(") frame.parenDepth++;
      else if (c === ")" && frame.parenDepth > 0) frame.parenDepth--;
      else if (c === ":" && frame.parenDepth === 0) {
        frame.headerDone = true;
        return;
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    if (i % 256 === 0 && expired()) break;
    const raw = lines[i]!;
    const lineNum = i + 1;
    const wasInTriple = state.triple !== null;
    const { code, insideOnly } = stripPythonLine(raw, state);
    if (wasInTriple && insideOnly) {
      lastNonBlank = lineNum;
      continue;
    }
    const trimmed = code.trim();
    if (trimmed.length === 0) continue;

    const indent = indentOf(raw);
    while (stack.length > 0 && stack[stack.length - 1]!.headerDone && indent <= stack[stack.length - 1]!.indent) {
      const top = stack.pop()!;
      if (lastNonBlank > top.startLine) decls.push({ name: top.name, startLine: top.startLine, endLine: lastNonBlank, from: "text" });
    }

    const top = stack[stack.length - 1];
    if (top && !top.headerDone) {
      advanceHeader(top, code, 0);
      lastNonBlank = lineNum;
      continue;
    }

    const match = DEF_HEADER.exec(code);
    if (match) {
      const frame = { name: match[1]!, startLine: lineNum, indent, parenDepth: 0, headerDone: false };
      advanceHeader(frame, code, match.index + match[0].length - 1);
      stack.push(frame);
    }
    lastNonBlank = lineNum;
  }

  while (stack.length > 0) {
    const top = stack.pop()!;
    if (lastNonBlank > top.startLine) decls.push({ name: top.name, startLine: top.startLine, endLine: lastNonBlank, from: "text" });
  }
  return decls;
}

function scanEndBlockDeclarations(path: string, lines: readonly string[], expired: () => boolean): DeclarationSpan[] {
  const decls: DeclarationSpan[] = [];
  const stack: { name: string; startLine: number; indent: number }[] = [];
  const dash = DASH_COMMENTS.test(path);
  let lastNonBlank = 0;
  const HEADER = /^\s*(?:(?:private|protected|public|local)\s+)?(?:defp?|function)\s+(?:[A-Za-z_][A-Za-z0-9_]*[.:])?([A-Za-z_][A-Za-z0-9_?!]*)/;
  const END_LINE = /^end(?:\b|$)/;
  const MID_BLOCK = /^(?:rescue|ensure|else|elsif|when|catch|after)(?:\b|$)/;

  for (let i = 0; i < lines.length; i++) {
    if (i % 256 === 0 && expired()) break;
    const raw = lines[i]!;
    const lineNum = i + 1;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (!dash && trimmed.startsWith("#")) continue;
    if (dash && trimmed.startsWith("--")) continue;

    const indent = indentOf(raw);
    if (END_LINE.test(trimmed)) {
      if (stack.length > 0 && indent <= stack[stack.length - 1]!.indent) {
        const top = stack.pop()!;
        if (lineNum > top.startLine) decls.push({ name: top.name, startLine: top.startLine, endLine: lineNum, from: "text" });
      }
      lastNonBlank = lineNum;
      continue;
    }

    if (MID_BLOCK.test(trimmed)) {
      while (stack.length > 0 && indent < stack[stack.length - 1]!.indent) {
        const top = stack.pop()!;
        if (lastNonBlank > top.startLine) decls.push({ name: top.name, startLine: top.startLine, endLine: lastNonBlank, from: "text" });
      }
      lastNonBlank = lineNum;
      continue;
    }

    while (stack.length > 0 && indent <= stack[stack.length - 1]!.indent) {
      const top = stack.pop()!;
      if (lastNonBlank > top.startLine) decls.push({ name: top.name, startLine: top.startLine, endLine: lastNonBlank, from: "text" });
    }

    const match = HEADER.exec(raw);
    if (match) stack.push({ name: match[1]!, startLine: lineNum, indent });
    lastNonBlank = lineNum;
  }

  while (stack.length > 0) {
    const top = stack.pop()!;
    if (lastNonBlank > top.startLine) decls.push({ name: top.name, startLine: top.startLine, endLine: lastNonBlank, from: "text" });
  }
  return decls;
}

// Strips comments and string bodies from one brace-language line while carrying
// multi-line block comment, JS template literal and Go raw string state.
type BraceLexState = {
  slash: boolean;
  hash: boolean;
  dash: boolean;
  apostrophe: boolean;
  jsTemplate: boolean;
  goRaw: boolean;
  inBlockComment: boolean;
  inRawBacktick: boolean;
  inTemplateText: boolean;
  templateExprBraces: number[];
};

function stripBraceLine(line: string, st: BraceLexState): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (st.inBlockComment) {
      const end = line.indexOf("*/", i);
      if (end < 0) return out;
      out += " ";
      i = end + 2;
      st.inBlockComment = false;
      continue;
    }
    if (st.inRawBacktick) {
      const end = line.indexOf("`", i);
      if (end < 0) return out;
      out += " ";
      i = end + 1;
      st.inRawBacktick = false;
      continue;
    }
    if (st.inTemplateText) {
      const c = line[i]!;
      if (c === "\\") { i += 2; continue; }
      if (c === "`") {
        st.inTemplateText = false;
        out += " ";
        i++;
        continue;
      }
      if (c === "$" && line[i + 1] === "{") {
        st.inTemplateText = false;
        st.templateExprBraces.push(0);
        out += " ";
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    const c = line[i]!;
    if (st.slash && c === "/" && line[i + 1] === "/") break;
    if (st.slash && c === "/" && line[i + 1] === "*") {
      st.inBlockComment = true;
      i += 2;
      continue;
    }
    if (st.hash && c === "#") break;
    if (st.dash && c === "-" && line[i + 1] === "-") break;
    if (c === '"' || (c === "'" && st.apostrophe)) {
      let j = i + 1;
      for (; j < line.length && line[j] !== c; j++) {
        if (line[j] === "\\") j++;
      }
      out += " ";
      i = j + 1;
      continue;
    }
    if (c === "`") {
      if (st.jsTemplate) {
        st.inTemplateText = true;
        out += " ";
        i++;
        continue;
      }
      if (st.goRaw) {
        st.inRawBacktick = true;
        out += " ";
        i++;
        continue;
      }
      let j = i + 1;
      for (; j < line.length && line[j] !== "`"; j++) {
        if (line[j] === "\\") j++;
      }
      out += " ";
      i = j + 1;
      continue;
    }
    if (st.templateExprBraces.length > 0) {
      if (c === "{") {
        st.templateExprBraces[st.templateExprBraces.length - 1]!++;
      } else if (c === "}") {
        const depth = st.templateExprBraces[st.templateExprBraces.length - 1]!;
        if (depth === 0) {
          st.templateExprBraces.pop();
          st.inTemplateText = true;
          out += " ";
          i++;
          continue;
        }
        st.templateExprBraces[st.templateExprBraces.length - 1] = depth - 1;
      }
    }
    out += c;
    i++;
  }
  return out;
}

// Strips one trailing balanced generic parameter list `<...>` or `[...]` from `prefix`.
function stripTrailingGeneric(prefix: string): string {
  const trimmed = prefix.trimEnd();
  const close = trimmed.endsWith(">") ? ">" : trimmed.endsWith("]") ? "]" : null;
  if (close === null) return trimmed;
  const open = close === ">" ? "<" : "[";
  let depth = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const c = trimmed[i]!;
    if (c === close) depth++;
    else if (c === open) {
      depth--;
      if (depth === 0) return trimmed.slice(0, i).trimEnd();
    }
  }
  return trimmed;
}

// Plain-JS header check for brace-delimited function/method declarations.
// Never uses nested regex quantifiers, so runtime is strictly linear.
function detectBraceDeclHeader(code: string): { name: string; scanFrom: number; isArrow?: boolean; needsArrow?: boolean } | null {
  let lead = 0;
  while (lead < code.length && (code[lead] === " " || code[lead] === "\t")) lead++;
  const trimmed = code.slice(lead);
  if (trimmed.length === 0) return null;
  const firstChar = trimmed[0]!;
  if (firstChar === "{" || firstChar === "}" || firstChar === ";" || firstChar === "." || firstChar === "," || firstChar === ")" || firstChar === "]") return null;

  // 1. Arrow or function-expression binding: `(export )?(const|let|var) name = ... =>` or `= (async )?function(`.
  const binding = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
  if (binding) {
    const name = binding[1]!;
    const eqIdx = trimmed.indexOf("=", binding[0].length);
    if (eqIdx > 0 && trimmed[eqIdx + 1] !== "=") {
      const rhs = trimmed.slice(eqIdx + 1);
      const arrowRel = rhs.indexOf("=>");
      if (arrowRel >= 0) return { name, scanFrom: lead + eqIdx + 1 + arrowRel + 2, isArrow: true };
      const fnMatch = /^\s*(?:async\s+)?function(?:\s*\*)?\s*(?:[A-Za-z_][A-Za-z0-9_]*)?\s*\(/.exec(rhs);
      if (fnMatch) return { name, scanFrom: lead + eqIdx + 1 + fnMatch[0].length - 1 };
      const arrowStart = /^\s*(?:async\s+)?(?:<[^>]*>\s*)?\(/.exec(rhs);
      if (arrowStart) return { name, scanFrom: lead + eqIdx + 1 + arrowStart[0].length - 1, needsArrow: true };
    }
    return null;
  }

  // 2. Go receiver method: `func (r *Recv) Name(`.
  if (trimmed.startsWith("func")) {
    let k = 4;
    while (k < trimmed.length && (trimmed[k] === " " || trimmed[k] === "\t")) k++;
    if (trimmed[k] === "(") {
      const close = trimmed.indexOf(")", k + 1);
      if (close > k) {
        const after = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)?\(/.exec(trimmed.slice(close + 1));
        if (after) return { name: after[1]!, scanFrom: lead + close + 1 + after[0].length - 1 };
      }
    }
  }

  const parenRel = trimmed.indexOf("(");
  if (parenRel <= 0) return null;
  const prefix = stripTrailingGeneric(trimmed.slice(0, parenRel));
  if (prefix.length === 0) return null;

  const identMatch = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(prefix);
  if (!identMatch) return null;
  const name = identMatch[1]!;
  if (CONTROL_WORDS.has(name)) return null;

  // Reject dotted calls like `obj.foo(` or `ptr->foo(` (C++ `Cls::foo(` is kept).
  const beforeName = prefix.slice(0, identMatch.index).trimEnd();
  if (beforeName.endsWith(".") || beforeName.endsWith("->") || beforeName.endsWith("?.")) return null;
  if (beforeName.endsWith(":") && !beforeName.endsWith("::")) return null;

  // 3. Explicit function keyword before name: `function`, `func`, `fn`, `fun`.
  const beforeNoStar = beforeName.endsWith("*") ? beforeName.slice(0, -1).trimEnd() : beforeName;
  const prevWordMatch = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(beforeNoStar);
  if (prevWordMatch && KEYWORD_FN.has(prevWordMatch[1]!)) {
    return { name, scanFrom: lead + parenRel };
  }

  // 4. Class/C-style method declaration: reject statements and assignments.
  if (/[=;,?]/.test(prefix) || prefix.includes("||") || prefix.includes("&&")) return null;
  const firstWord = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(prefix)?.[1];
  if (firstWord && CONTROL_WORDS.has(firstWord)) return null;
  if (beforeName.length > 0) {
    const lastBefore = beforeName[beforeName.length - 1]!;
    if (!/[A-Za-z0-9_*&>\]:]/.test(lastBefore)) return null;
  }
  if (!IDENT_WORD.test(name)) return null;
  return { name, scanFrom: lead + parenRel };
}

const HEADER_LINE_END_CONT = /(?:=>|->|[,:|&]|\b(?:throws|where|const|override|final|noexcept))\s*$/;
const HEADER_NEXT_LINE_CONT = /^(?:\{|=>|->|:(?!:)|(?:where|throws)\b)/;

function headerContinuesAfterLine(code: string, lines: readonly string[], index: number, st: BraceLexState): boolean {
  if (HEADER_LINE_END_CONT.test(code)) return true;
  const limit = Math.min(lines.length, index + 4);
  for (let j = index + 1; j < limit; j++) {
    const t = lines[j]!.trim();
    if (t.length === 0) continue;
    if ((st.slash && t.startsWith("//")) || (st.hash && t.startsWith("#")) || (st.dash && t.startsWith("--"))) continue;
    return HEADER_NEXT_LINE_CONT.test(t);
  }
  return false;
}

function scanBraceDeclarations(path: string, lines: readonly string[], expired: () => boolean): DeclarationSpan[] {
  const decls: DeclarationSpan[] = [];
  const stack: { name: string; startLine: number; openDepth: number }[] = [];
  const st: BraceLexState = {
    slash: SLASH_COMMENTS.test(path),
    hash: HASH_COMMENTS.test(path),
    dash: DASH_COMMENTS.test(path),
    apostrophe: !/\.rs$/i.test(path),
    jsTemplate: /\.[cm]?[jt]sx?$/i.test(path),
    goRaw: /\.go$/i.test(path),
    inBlockComment: false,
    inRawBacktick: false,
    inTemplateText: false,
    templateExprBraces: [],
  };
  let braceDepth = 0;
  let pending: {
    name: string;
    startLine: number;
    parenDepth: number;
    angleDepth: number;
    inlineBraceDepth: number;
    seenParenOrArrow: boolean;
    needsArrow: boolean;
    age: number;
    lastNonSpace: string;
  } | null = null;

  for (let i = 0; i < lines.length; i++) {
    if (i % 256 === 0 && expired()) break;
    const lineNum = i + 1;
    const code = stripBraceLine(lines[i]!, st);
    let scanFrom = 0;
    if (pending !== null) {
      pending.age++;
      if (pending.age > MAX_HEADER_SPAN_LINES) pending = null;
    }
    if (pending === null) {
      const detected = detectBraceDeclHeader(code);
      if (detected) {
        pending = {
          name: detected.name,
          startLine: lineNum,
          parenDepth: 0,
          angleDepth: 0,
          inlineBraceDepth: 0,
          seenParenOrArrow: detected.isArrow === true,
          needsArrow: detected.needsArrow === true,
          age: 0,
          lastNonSpace: detected.isArrow ? ">" : "",
        };
        scanFrom = detected.scanFrom;
      }
    }
    for (let k = 0; k < code.length; k++) {
      const c = code[k]!;
      const active = pending !== null && k >= scanFrom;
      if (c === "(") {
        if (active) {
          pending!.parenDepth++;
          pending!.seenParenOrArrow = true;
          pending!.lastNonSpace = c;
        }
      } else if (c === ")") {
        if (active && pending!.parenDepth > 0) pending!.parenDepth--;
        if (active) pending!.lastNonSpace = c;
      } else if (c === "<") {
        if (active && pending!.parenDepth === 0) pending!.angleDepth++;
        if (active) pending!.lastNonSpace = c;
      } else if (c === ">") {
        if (active && pending!.parenDepth === 0) {
          if (pending!.lastNonSpace === "=") {
            pending!.needsArrow = false;
            pending!.seenParenOrArrow = true;
          } else if (pending!.angleDepth > 0) {
            pending!.angleDepth--;
          }
        }
        if (active) pending!.lastNonSpace = c;
      } else if (c === ";") {
        if (active && pending!.parenDepth === 0) pending = null;
      } else if (c === "{") {
        // Ignore inline TypeScript object return types like `): { a: number } {`
        // or generic return types like `): Promise<{ ok: boolean }> {`.
        const inlineType = active && (pending!.angleDepth > 0 || pending!.lastNonSpace === ":" || pending!.lastNonSpace === "|" || pending!.lastNonSpace === "&");
        if (active && pending!.parenDepth === 0 && pending!.seenParenOrArrow && !pending!.needsArrow && !inlineType) {
          stack.push({ name: pending!.name, startLine: pending!.startLine, openDepth: braceDepth });
          pending = null;
        } else if (active) {
          pending!.inlineBraceDepth++;
          pending!.lastNonSpace = c;
        }
        braceDepth++;
      } else if (c === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (stack.length > 0 && stack[stack.length - 1]!.openDepth === braceDepth) {
          const top = stack.pop()!;
          if (lineNum > top.startLine) decls.push({ name: top.name, startLine: top.startLine, endLine: lineNum, from: "text" });
        }
        if (active && pending!.inlineBraceDepth > 0) {
          pending!.inlineBraceDepth--;
          pending!.lastNonSpace = c;
        } else if (pending !== null) {
          pending = null;
        }
      } else if (active && c !== " " && c !== "\t") {
        pending!.lastNonSpace = c;
      }
    }
    if (
      pending !== null &&
      pending.parenDepth === 0 &&
      pending.angleDepth === 0 &&
      pending.inlineBraceDepth === 0 &&
      pending.seenParenOrArrow &&
      !headerContinuesAfterLine(code, lines, i, st)
    ) {
      pending = null;
    }
  }
  return decls;
}

// Deterministic fallback enclosing-declaration scan when the code graph is off
// or does not parse the file's language.
export function scanDeclarations(path: string, lines: readonly string[], expired: () => boolean = () => false): { name: string; startLine: number; endLine: number; from: "text" }[] {
  if (PROSE.test(path) || LOCKFILE.test(path) || CONFIG.test(path)) return [];
  if (INDENT_LANG.test(path)) return scanIndentDeclarations(lines, expired) as { name: string; startLine: number; endLine: number; from: "text" }[];
  if (END_BLOCK_LANG.test(path)) return scanEndBlockDeclarations(path, lines, expired) as { name: string; startLine: number; endLine: number; from: "text" }[];
  return scanBraceDeclarations(path, lines, expired) as { name: string; startLine: number; endLine: number; from: "text" }[];
}

// Formats unchanged bridge lines between two hunks, keeping both ends and an
// explicit omission marker when the gap exceeds FLOW_BRIDGE_MAX_LINES or
// FLOW_BRIDGE_MAX_BYTES.
function formatBridge(lines: readonly string[], fromLine: number, toLine: number, secrets: string[]): { context: string; omittedLines: number } {
  const total = toLine - fromLine + 1;
  if (total <= FLOW_BRIDGE_MAX_LINES) {
    const rows: string[] = [];
    let bytes = 0;
    let fits = true;
    for (let ln = fromLine; ln <= toLine; ln++) {
      const row = formatRow(ln, lines[ln - 1] ?? "", secrets);
      const add = (rows.length > 0 ? 1 : 0) + Buffer.byteLength(row, "utf8");
      if (bytes + add > FLOW_BRIDGE_MAX_BYTES) { fits = false; break; }
      rows.push(row);
      bytes += add;
    }
    if (fits) return { context: rows.join("\n"), omittedLines: 0 };
  }
  const markerOf = (start: number, end: number) =>
    `... ${end - start + 1} unchanged lines omitted (lines ${start}-${end}); read with your tools ...`;
  const maxMarkerBytes = Buffer.byteLength(markerOf(fromLine, toLine), "utf8");
  const head: string[] = [];
  const tail: string[] = [];
  let headNext = fromLine;
  let tailNext = toLine;
  let bytes = maxMarkerBytes;
  let takeHead = true;
  let headBlocked = false;
  let tailBlocked = false;
  while (headNext <= tailNext && head.length + tail.length < FLOW_BRIDGE_MAX_LINES && !(headBlocked && tailBlocked)) {
    const useHead = takeHead ? !headBlocked : tailBlocked;
    takeHead = !takeHead;
    const ln = useHead ? headNext : tailNext;
    const row = formatRow(ln, lines[ln - 1] ?? "", secrets);
    const add = Buffer.byteLength(row, "utf8") + 1;
    if (bytes + add > FLOW_BRIDGE_MAX_BYTES) {
      if (useHead) headBlocked = true; else tailBlocked = true;
      continue;
    }
    bytes += add;
    if (useHead) { head.push(row); headNext++; }
    else { tail.push(row); tailNext--; }
  }
  tail.reverse();
  const omittedLines = Math.max(0, tailNext - headNext + 1);
  const parts = omittedLines > 0
    ? [...head, markerOf(headNext, tailNext), ...tail]
    : [...head, ...tail];
  return { context: parts.join("\n"), omittedLines };
}

export function collectSplitHunkBridges(args: {
  change: Change;
  impact: ImpactSummary | null;
  readLines: (path: string) => string[] | null;
  secrets: string[];
  expired: () => boolean;
}): FlowBridge[] {
  const binary = new Set(args.change.files.filter((f) => f.binary).map((f) => f.path));
  const hunksByFile = new Map<string, { start: number; end: number }[]>();
  for (const hunk of changedHunks(args.change)) {
    if (binary.has(hunk.path) || PROSE.test(hunk.path) || LOCKFILE.test(hunk.path) || CONFIG.test(hunk.path)) continue;
    const start = Math.max(1, hunk.start);
    const end = Math.max(start, hunk.end);
    let list = hunksByFile.get(hunk.path);
    if (!list) hunksByFile.set(hunk.path, (list = []));
    list.push({ start, end });
  }
  const bridges: FlowBridge[] = [];
  const graphSymbolsByFile = new Map<string, DeclarationSpan[]>();
  for (const s of args.impact?.symbols ?? []) {
    if (s.snapshot !== "current" || (s.kind !== "function" && s.kind !== "method") || s.startLine < 1 || s.endLine <= s.startLine) continue;
    let list = graphSymbolsByFile.get(s.file);
    if (!list) graphSymbolsByFile.set(s.file, (list = []));
    list.push({ name: s.name, startLine: s.startLine, endLine: s.endLine, from: "graph" });
  }

  for (const [path, rawHunks] of hunksByFile) {
    rawHunks.sort((a, b) => a.start - b.start || a.end - b.end);
    // Merge hunks whose gap already fits inside diff context into one island.
    const islands: { start: number; end: number }[] = [];
    for (const h of rawHunks) {
      const prev = islands[islands.length - 1];
      if (prev && h.start <= prev.end + MIN_BRIDGE_GAP_LINES) {
        prev.end = Math.max(prev.end, h.end);
      } else {
        islands.push({ start: h.start, end: h.end });
      }
    }
    if (islands.length < 2) continue;
    if (args.expired()) break;

    const lines = args.readLines(path);
    if (!lines || lines.length === 0) continue;

    const graphDecls = (graphSymbolsByFile.get(path) ?? []).map((d) => ({ ...d, endLine: Math.min(lines.length, d.endLine) }));
    const decls: DeclarationSpan[] = graphDecls.length > 0 ? graphDecls : scanDeclarations(path, lines, args.expired);
    if (decls.length === 0) continue;

    for (let i = 0; i + 1 < islands.length; i++) {
      const left = islands[i]!;
      const right = islands[i + 1]!;
      const fromLine = left.end + 1;
      const toLine = Math.min(lines.length, right.start - 1);
      if (toLine - fromLine + 1 < MIN_BRIDGE_GAP_LINES) continue;

      let enclosing: DeclarationSpan | null = null;
      for (const decl of decls) {
        if (decl.startLine <= left.start && decl.endLine >= Math.min(lines.length, right.end)) {
          if (
            !enclosing ||
            decl.endLine - decl.startLine < enclosing.endLine - enclosing.startLine ||
            (decl.endLine - decl.startLine === enclosing.endLine - enclosing.startLine && decl.startLine < enclosing.startLine)
          ) {
            enclosing = decl;
          }
        }
      }
      if (!enclosing) continue;

      const { context, omittedLines } = formatBridge(lines, fromLine, toLine, args.secrets);
      bridges.push({
        path,
        declaration: enclosing.name,
        declarationStart: enclosing.startLine,
        declarationEnd: enclosing.endLine,
        fromLine,
        toLine,
        from: enclosing.from,
        omittedLines,
        context,
      });
    }
  }
  return redactStored(bridges, args.secrets);
}

export function collectCrossUnitCallers(args: {
  impact: ImpactSummary | null;
  touchedFiles: ReadonlySet<string>;
  readLines: (path: string) => string[] | null;
  secrets: string[];
  expired: () => boolean;
}): FlowCaller[] {
  const impact = args.impact;
  if (!impact || (impact.status !== "ok" && impact.status !== "partial") || impact.callers.length === 0) return [];

  const symbols = new Map(impact.symbols.map((s) => [s.id, s]));
  const touched = new Set([...impact.touched, ...impact.removed]);
  const seen = new Set<string>();
  const out: FlowCaller[] = [];

  for (const path of impact.callers) {
    if (args.expired()) break;
    const target = symbols.get(path.seed);
    if (!target || !touched.has(target.id)) continue;
    if (target.kind === "file" || target.kind === "module") continue;
    if (!args.touchedFiles.has(target.file)) continue;
    const edge = path.edges[0];
    if (!edge || edge.to !== target.id || edge.kind !== "calls") continue;
    const callerSym = symbols.get(edge.from);
    const callerName = callerSym && callerSym.kind !== "file" && callerSym.kind !== "module" ? callerSym.name : null;

    for (const site of edge.sites) {
      if (site.tier !== "certain") continue;
      if (site.file === target.file || !args.touchedFiles.has(site.file)) continue;
      const key = `${target.file}\0${target.name}\0${target.startLine}\0${site.file}\0${site.line}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const callerLines = args.readLines(site.file);
      if (!callerLines || site.line < 1 || site.line > callerLines.length) continue;
      const callerContext = contextAround(callerLines, site.line - 1, args.secrets, FLOW_CALLER_CONTEXT, FLOW_CALLER_CONTEXT);

      const targetLines = target.snapshot === "current" ? args.readLines(target.file) : null;
      const targetContext = targetLines && target.startLine >= 1 && target.startLine <= targetLines.length
        ? contextAround(targetLines, target.startLine - 1, args.secrets, 0, Math.max(0, Math.min(FLOW_DECLARATION_LINES, target.endLine - target.startLine)))
        : "";

      out.push({
        targetName: target.name,
        targetFile: target.file,
        targetLine: target.startLine,
        targetContext,
        callerName,
        callerFile: site.file,
        callerLine: site.line,
        callerContext,
      });
    }
  }

  out.sort((a, b) =>
    (a.targetFile < b.targetFile ? -1 : a.targetFile > b.targetFile ? 1 : 0) ||
    a.targetLine - b.targetLine ||
    (a.callerFile < b.callerFile ? -1 : a.callerFile > b.callerFile ? 1 : 0) ||
    a.callerLine - b.callerLine,
  );
  return redactStored(out, args.secrets);
}

function renderBridgeEntry(bridge: FlowBridge): string {
  const fromLabel = bridge.from === "graph" ? "declaration from the code graph" : "declaration from block scan";
  const file = escapeMarkdown(display(bridge.path));
  const decl = escapeMarkdown(display(bridge.declaration));
  return [
    `#### Split hunks in ${file} (${decl}, lines ${bridge.declarationStart}-${bridge.declarationEnd})`,
    "",
    `Read-only bridge lines ${bridge.fromLine}-${bridge.toLine} between hunks (${fromLabel}):`,
    "",
    fenced(bridge.context),
  ].join("\n");
}

function renderCallerEntry(link: FlowCaller, side: "target" | "caller", includeTargetSnippet: boolean): string {
  const targetName = escapeMarkdown(display(link.targetName));
  const targetFile = escapeMarkdown(display(link.targetFile));
  const callerFile = escapeMarkdown(display(link.callerFile));
  const callerLabel = link.callerName ? `${escapeMarkdown(display(link.callerName))} at ${callerFile}:${link.callerLine}` : `${callerFile}:${link.callerLine}`;
  if (side === "target") {
    return [
      `#### Cross-unit caller of ${targetName} (${targetFile}:${link.targetLine})`,
      "",
      `Read-only call site (${callerLabel}, in another review unit, from the code graph):`,
      "",
      fenced(link.callerContext),
    ].join("\n");
  }
  const parts = [
    `#### Cross-unit call to ${targetName} (${targetFile}:${link.targetLine})`,
    "",
    `Read-only call site (${callerLabel}, calling ${targetName} in another review unit, from the code graph):`,
    "",
    fenced(link.callerContext),
  ];
  if (includeTargetSnippet && link.targetContext) {
    parts.push("", `Declaration at ${targetFile}:${link.targetLine}:`, "", fenced(link.targetContext));
  }
  return parts.join("\n");
}

// Renders "## Flow context" within `maxBytes`. Never uses level-3 (`### `)
// headings so brief hunk and verifier candidate parsers stay unambiguous.
export function renderFlowBlock(
  packet: FlowPacket,
  forFiles?: readonly string[],
  maxBytes = FLOW_BLOCK_BYTES,
  otherUnitFiles?: ReadonlySet<string>,
): string {
  const files = forFiles ? new Set(forFiles) : undefined;
  const bridges = (packet.flowBridges ?? []).filter((b) => !files || files.has(b.path));
  const callers: { link: FlowCaller; side: "target" | "caller" }[] = [];
  if (otherUnitFiles && otherUnitFiles.size > 0) {
    for (const link of packet.flowCallers ?? []) {
      const ownsTarget = !files || files.has(link.targetFile);
      const ownsCaller = !files || files.has(link.callerFile);
      if (ownsTarget && otherUnitFiles.has(link.callerFile)) callers.push({ link, side: "target" });
      else if (ownsCaller && otherUnitFiles.has(link.targetFile)) callers.push({ link, side: "caller" });
    }
  }
  const total = bridges.length + callers.length;
  if (total === 0) return "";

  const omissionNote = (n: number) =>
    `${n} more flow context ${n === 1 ? "entry was" : "entries were"} left out at this brief's size budget: read the remaining lines with your tools.`;
  const headerBytes = Buffer.byteLength(FLOW_HEADER, "utf8");
  const maxNoteBytes = Buffer.byteLength(omissionNote(total), "utf8");
  // Reserve header, potential omission note separator + text, and trailing newline.
  const baseBytes = headerBytes + 2 + maxNoteBytes + 1;
  if (baseBytes >= maxBytes) return "";

  // Interleave split-hunk bridges and cross-unit callers so neither crowds out the other.
  type Candidate = { primary: string; fallback?: string };
  const candidates: Candidate[] = [];
  const rounds = Math.max(bridges.length, callers.length);
  for (let i = 0; i < rounds; i++) {
    if (i < bridges.length) candidates.push({ primary: renderBridgeEntry(bridges[i]!) });
    if (i < callers.length) {
      const c = callers[i]!;
      if (c.side === "caller" && c.link.targetContext) {
        candidates.push({ primary: renderCallerEntry(c.link, "caller", true), fallback: renderCallerEntry(c.link, "caller", false) });
      } else {
        candidates.push({ primary: renderCallerEntry(c.link, c.side, false) });
      }
    }
  }

  let bytes = headerBytes + 1;
  const kept: string[] = [];
  let omitted = 0;
  for (let idx = 0; idx < candidates.length; idx++) {
    const item = candidates[idx]!;
    const remainingAfter = candidates.length - idx - 1;
    const needNoteIfSkipMore = omitted > 0 || remainingAfter > 0;
    const reserve = needNoteIfSkipMore ? 2 + Buffer.byteLength(omissionNote(omitted + remainingAfter), "utf8") : 0;
    const primaryAdd = 2 + Buffer.byteLength(item.primary, "utf8");
    if (bytes + primaryAdd + reserve <= maxBytes) {
      bytes += primaryAdd;
      kept.push(item.primary);
      continue;
    }
    if (item.fallback !== undefined) {
      const fallbackAdd = 2 + Buffer.byteLength(item.fallback, "utf8");
      if (bytes + fallbackAdd + reserve <= maxBytes) {
        bytes += fallbackAdd;
        kept.push(item.fallback);
        continue;
      }
    }
    omitted++;
  }

  if (kept.length === 0) return "";
  const out = [FLOW_HEADER, ...kept];
  if (omitted > 0) out.push(omissionNote(omitted));
  return out.join("\n\n") + "\n";
}
