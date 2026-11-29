// Maps an osv-scanner (package, version) pair to the lines of its lockfile
// entry so the changed-line filter keeps only dependencies the change touched.
//
// Name and version are matched at token boundaries inside an entry bounded by
// its lockfile format family (indent, sibling block, TOML header, or single
// line). A matched entry spans from its opening line through the last content
// line of the block, excluding any closing delimiter line.

import path from "node:path";
import type { LineSet } from "@openqodex/core";

type Family = "header" | "line" | "siblings" | "indent";

const HEADER_FILES = new Set(["Cargo.lock", "poetry.lock", "pdm.lock", "uv.lock", "pylock.toml"]);
const LINE_FILES = new Set(["gradle.lockfile", "buildscript-gradle.lockfile", "go.mod", "cabal.project.freeze", "mix.lock"]);
const SIBLING_FILES = new Set(["composer.lock", "pom.xml"]);
const PYTHON_FILES = new Set(["Pipfile.lock", "poetry.lock", "pdm.lock", "uv.lock", "pylock.toml"]);
const RUBY_LOCKFILES = new Set(["Gemfile.lock", "gems.locked"]);

// A child property inside an indent-bounded entry whose value names the
// package (for example `"name": "wrap-ansi",` in a package-lock.json v3 alias,
// `name: wrap-ansi` in pnpm-lock.yaml, or `"Package": "ggplot2",` in renv.lock).
const NAME_PROPERTY = /^\s*["']?(?:name|package)["']?\s*:\s*(.+)$/i;

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const indent = (line: string): number => line.length - line.trimStart().length;

function isRequirementsFile(base: string): boolean {
  return base.endsWith(".txt") && base.includes("requirements");
}

function isPythonLockfile(base: string): boolean {
  return PYTHON_FILES.has(base) || isRequirementsFile(base);
}

function familyOf(base: string): Family {
  if (HEADER_FILES.has(base)) return "header";
  if (LINE_FILES.has(base) || isRequirementsFile(base)) return "line";
  if (SIBLING_FILES.has(base)) return "siblings";
  return "indent";
}

function tokenPattern(token: string, python: boolean): string {
  if (!python) return esc(token);
  // osv-scanner 2.6.0 emits PEP 503 normalized PyPI names ([-_.]+ collapsed
  // to "-"), while Python lockfiles keep the author's spelling.
  return token.replace(/[-_.]+|[^-_.]+/g, (part) => (/^[-_.]+$/.test(part) ? "[-_.]+" : esc(part)));
}

function nameRegex(base: string, token: string, ver: string): RegExp {
  const before = base === "cabal.project.freeze" ? "(?<![A-Za-z0-9._-])(?:any\\.)?" : "(?<![A-Za-z0-9._-])";
  const allowSlashAfter = base.endsWith(".deps.json") || base === "conan.lock" || base === "pnpm-lock.yaml";
  let after = allowSlashAfter ? "(?![A-Za-z0-9._-])" : "(?![A-Za-z0-9._/-])";
  if (base === "stack.yaml.lock") {
    const verTail = ver ? `v?${esc(ver)}(?![0-9A-Za-z.+-])` : "\\d";
    after = `(?:(?![A-Za-z0-9._/-])|(?=-${verTail}))`;
  }
  return new RegExp(`${before}${tokenPattern(token, isPythonLockfile(base))}${after}`, "i");
}

function versionRegex(base: string, ver: string): RegExp | null {
  if (!ver) return null;
  // Bundler writes platform gems as `name (1.13.10-arm64-darwin)` while
  // osv-scanner reports the bare version `1.13.10`. Allow an optional
  // platform suffix on Ruby lockfiles without letting `1.13.1` match `1.13.10`.
  const suffix = RUBY_LOCKFILES.has(base) && !ver.includes("-") ? "(?:-[A-Za-z][A-Za-z0-9_.-]*)?" : "";
  return new RegExp(`(?<![0-9A-Za-z.])v?${esc(ver)}${suffix}(?![0-9A-Za-z.+-])`, "i");
}

function isNameProperty(line: string, nameRe: RegExp): boolean {
  const match = NAME_PROPERTY.exec(line);
  return match !== null && nameRe.test(match[1]!);
}

// Bounds of the indent-family entry enclosing a child property at `index`:
// its opening line (nearest preceding non-blank line with smaller indent)
// through its last child (excluding any closing delimiter line).
function enclosingEntryBounds(lines: string[], index: number): { start: number; end: number } | null {
  const childIndent = indent(lines[index]!);
  if (childIndent === 0) return null;
  let open = index - 1;
  while (open >= 0 && lines[open]!.trim() !== "" && indent(lines[open]!) >= childIndent) open--;
  if (open < 0 || lines[open]!.trim() === "") return null;
  const openIndent = indent(lines[open]!);
  if (openIndent === 0 && lines[open]!.trim() === "{") return null;
  let end = open;
  while (end + 1 < lines.length && lines[end + 1]!.trim() !== "" && indent(lines[end + 1]!) > openIndent) end++;
  return { start: open, end };
}

function entryBounds(lines: string[], index: number, fam: Family): { start: number; end: number } {
  if (fam === "line") return { start: index, end: index };
  if (fam === "header") {
    let start = index;
    while (start > 0 && !/^\s*\[/.test(lines[start - 1]!)) start--;
    let end = index;
    while (end + 1 < lines.length && !/^\s*\[/.test(lines[end + 1]!)) end++;
    while (start < index && !lines[start]!.trim()) start++;
    while (end > index && !lines[end]!.trim()) end--;
    return { start, end };
  }
  const baseIndent = indent(lines[index]!);
  if (fam === "siblings") {
    if (baseIndent === 0) return { start: index, end: index };
    let start = index;
    while (start > 0 && lines[start - 1]!.trim() !== "" && indent(lines[start - 1]!) >= baseIndent) start--;
    let end = index;
    while (end + 1 < lines.length && lines[end + 1]!.trim() !== "" && indent(lines[end + 1]!) >= baseIndent) end++;
    return { start, end };
  }
  let end = index;
  while (end + 1 < lines.length && lines[end + 1]!.trim() !== "" && indent(lines[end + 1]!) > baseIndent) end++;
  return { start: index, end };
}

function hasMatch(lines: string[], start: number, end: number, re: RegExp, onlyIndent?: number): boolean {
  for (let i = start; i <= end; i++) {
    if (onlyIndent !== undefined && i !== start && indent(lines[i]!) !== onlyIndent) continue;
    if (re.test(lines[i]!)) return true;
  }
  return false;
}

export function anchorInLockfile(
  relPath: string,
  lines: string[] | null,
  pkgName: string,
  pkgVersion: string,
  changed?: LineSet,
): { start: number; end: number } | null {
  if (!lines || lines.length === 0 || !pkgName) return null;
  const base = path.basename(relPath);
  const fam = familyOf(base);
  const ver = pkgVersion.replace(/^v(?=\d)/i, "");
  const verRe = versionRegex(base, ver);
  const colon = pkgName.indexOf(":");
  const hasGroup = colon > 0 && colon < pkgName.length - 1;
  const primary = hasGroup ? pkgName.slice(colon + 1) : pkgName;
  const groupRe = hasGroup ? nameRegex(base, pkgName.slice(0, colon), ver) : null;
  const nameRe = nameRegex(base, primary, ver);

  const matches: { start: number; end: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!nameRe.test(lines[i]!)) continue;
    let bounds = entryBounds(lines, i, fam);
    let siblingIndent: number | undefined;
    if (fam === "indent" && bounds.end === bounds.start && isNameProperty(lines[i]!, nameRe)) {
      const enclosing = enclosingEntryBounds(lines, i);
      if (enclosing) {
        bounds = enclosing;
        siblingIndent = indent(lines[i]!);
      }
    }
    const { start, end } = bounds;
    const matched =
      (!groupRe || hasMatch(lines, start, end, groupRe, siblingIndent)) &&
      (!verRe || hasMatch(lines, start, end, verRe, siblingIndent));
    if (matched) matches.push({ start: start + 1, end: end + 1 });
    if (fam === "header") i = end;
  }
  if (matches.length === 0) return null;
  const pool = fam === "indent" && matches.some((m) => m.end > m.start) ? matches.filter((m) => m.end > m.start) : matches;
  return (changed ? pool.find((m) => changed.overlaps(m.start, m.end)) : undefined) ?? pool[0]!;
}
