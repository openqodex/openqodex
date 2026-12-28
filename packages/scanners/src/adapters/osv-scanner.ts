// OSV-Scanner adapter (dependency vulnerabilities). Runs osv-scanner 2's
// `scan source --format json --lockfile <path> ...` against each admitted
// lockfile in the repository and normalizes the vendor JSON into
// StaticFinding[]. This is the only scanner in the ensemble that sees
// known vulnerabilities in third-party dependencies; the others scan
// first-party source, not the dependency graph.
//
// osv-scanner asks osv.dev about the dependency names and versions it reads
// from the lockfile (never the code). Its other lookups are switched off:
// --no-resolve (no transitive resolution through deps.dev for a manifest
// such as pom.xml), --experimental-disable-plugins directory (no file hashes
// sent to identify vendored C and C++ code) and --no-call-analysis all (no
// reachability analysis, which runs the Go and Rust toolchains). Checked
// with osv-scanner 2.6.0 through a proxy: the scan opens api.osv.dev only.
// With OPENQODEX_OFFLINE=1 (set by the CLI for --offline) it is skipped with
// a plain reason instead.
//
// OSV's JSON reports a vulnerability against a (package, version) pair,
// NOT a source line. To anchor each advisory to a real diff line we
// re-read the lockfile and match the package name and version at token
// boundaries inside the entry's format-family bounds (lockfile-anchor.ts).
// That line-mapping is deterministic and mechanical (no model), and lets
// the changed-line filter keep only advisories whose lockfile entry the
// change actually touched (i.e. the dependency this change added or bumped).
// An advisory that cannot be anchored to a lockfile entry is emitted at
// line 1 and marked in a module-internal WeakSet so the runner keeps it
// counted for whole-added lockfiles and moves it outside the changed lines
// for modified lockfiles.
//
// osv-scanner writes nothing to disk in this mode. All errors are captured
// into the result; the runner never throws on a scanner failure: static
// analysis is additive context, not a gate.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Guard, isOwnCandidate } from "@openqodex/core";
import type {
  AdapterResult,
  DiffCoverage,
  ResolvedTool,
  ScannerSeverity as StaticFindingSeverity,
  StaticFinding,
} from "@openqodex/core";
import { execTool, isOffline, runInChunks, stderrTail, throwIfFailed } from "../exec.js";
import { overlapsCoverage } from "../filter.js";
import { safeFileArgs } from "../safe-args.js";
import { RUSTSEC_ID } from "../same-problem.js";
import type { Scratch } from "../scratch.js";
import type { Adapter } from "./index.js";
import { anchorInLockfile } from "./lockfile-anchor.js";
import { suchAs } from "./words.js";
import { readRepoFile, repoFileOrReason } from "./read.js";

// Findings whose package could not be anchored to any bounded lockfile entry.
// Kept out of StaticFinding so the public finding and candidate shapes stay
// unchanged; run.ts reads this set before applying changed-line filtering.
const unanchoredFindings = new WeakSet<StaticFinding>();

export function isUnanchoredFinding(finding: StaticFinding): boolean {
  return unanchoredFindings.has(finding);
}

export function copyUnanchoredFlag(from: StaticFinding, to: StaticFinding): void {
  if (unanchoredFindings.has(from)) unanchoredFindings.add(to);
}

export type DependencyFact = {
  name: string;
  version: string;
  aliases?: string[];
};

// Dependency package, version and advisory aliases attached to lockfile
// findings (osv-scanner and cargo-deny) without altering StaticFinding.
const dependencyFacts = new WeakMap<StaticFinding, DependencyFact>();
// Short advisory summary attached alongside DependencyFact so per-package
// consolidation can build a clean remediation message without reparsing.
const advisorySummaries = new WeakMap<StaticFinding, string>();

export function setDependencyFact(finding: StaticFinding, fact: DependencyFact): void {
  dependencyFacts.set(finding, fact);
}

export function getDependencyFact(finding: StaticFinding): DependencyFact | undefined {
  return dependencyFacts.get(finding);
}

export function copyDependencyFact(from: StaticFinding, to: StaticFinding): void {
  const fact = dependencyFacts.get(from);
  if (fact !== undefined) dependencyFacts.set(to, fact);
  const summary = advisorySummaries.get(from);
  if (summary !== undefined) advisorySummaries.set(to, summary);
}

export type BaseAdvisoryEntry = {
  versions: Set<string>;
  maxSeverityRank: number;
};

// Base-commit advisories per normalized lockfile path, keyed by
// baseAdvisoryKey(packageName, advisoryId).
export type BaseAdvisoryMap = Map<string, Map<string, BaseAdvisoryEntry>>;

const baseAdvisoryMaps = new WeakMap<AdapterResult, BaseAdvisoryMap>();

export function getBaseAdvisoryMap(result: AdapterResult): BaseAdvisoryMap | undefined {
  return baseAdvisoryMaps.get(result);
}

const SEVERITY_RANK: Record<StaticFindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

export function severityRank(s: StaticFindingSeverity): number {
  return SEVERITY_RANK[s] ?? 0;
}

export function baseAdvisoryKey(name: string, id: string): string {
  return `${name}\0${id}`;
}

export const OSV_TIMEOUT_MS = 90_000;
const BASE_MIN_BUDGET_MS = 1_000;
// The report of one process. osv-scanner prints only when its lookups are
// done, so a process that passes this has used a whole scan's time for
// nothing: high enough that few repositories need a second one, while a full
// report and its parsed form stay near 200 MB of memory.
const OSV_OUTPUT_MAX_BYTES = 32 * 1024 * 1024;
// A lockfile bigger than this is not read for line mapping; its advisories
// anchor to line 1.
const LOCKFILE_MAX_BYTES = 50 * 1024 * 1024;
// Tree line numbers are informational. Bound their aggregate text while
// changed lockfiles still get line mapping independently of this budget.
const TREE_LOCKFILE_TEXT_MAX_BYTES = 64 * 1024 * 1024;

export const OSV_OFFLINE_REASON = "offline, dependency lookups are off";

// Known before any tool is resolved, so an offline run never installs or
// starts osv-scanner.
function offlineReason(): string | null {
  return isOffline() ? OSV_OFFLINE_REASON : null;
}

// Lockfile / manifest basenames OSV-Scanner understands.
// Kept as a basename allowlist rather than
// a glob so we don't pass random files to --lockfile and get a parse
// error per file.
//
// NOT package.json, NOT go.sum. osv-scanner has no --lockfile extractor for
// either (checked with osv-scanner 2.6.0), and ONE path it cannot extract
// kills the whole run: the scan exits with an empty stdout and "could not
// determine extractor suitable to this file" on stderr, throwing away every
// package it had just read from the lockfile beside it. A change to
// package.json alone scans nothing; its real dependency change lands in the
// lockfile next to it, as go.sum's lands in go.mod.
const LOCKFILE_BASENAMES = new Set<string>([
  // JavaScript
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  // Python
  "Pipfile.lock",
  "poetry.lock",
  "pdm.lock",
  "uv.lock",
  "pylock.toml",
  // Ruby, PHP, Rust, Go
  "Gemfile.lock",
  "gems.locked",
  "composer.lock",
  "Cargo.lock",
  "go.mod",
  // Java
  "pom.xml",
  "gradle.lockfile",
  "buildscript-gradle.lockfile",
  // .NET (NuGet)
  "packages.lock.json",
  "packages.config",
  // Dart, Elixir, C and C++, R, Haskell
  "pubspec.lock",
  "mix.lock",
  "conan.lock",
  "renv.lock",
  "cabal.project.freeze",
  "stack.yaml.lock",
]);

export type OsvScannerRunArgs = {
  repoDir: string;
  changedPaths: string[];
  treePaths?: string[];
  tool: ResolvedTool | null;
  coverage?: DiffCoverage;
  baseText?: (path: string) => Promise<string | null>;
  scratch?: Scratch;
  // Lower limits than the ones above, so a test needs only small files.
  lockfileLimits?: { fileBytes?: number; treeBytes?: number; outputBytes?: number };
  timeoutMs?: number;
};

// Besides the names above, the ones osv-scanner 2.6.0 matches by pattern:
// a .txt file with "requirements" in its name (requirements-dev.txt), a
// .NET `<app>.deps.json`, and Gradle's gradle/verification-metadata.xml.
function isLockfilePath(p: string): boolean {
  const base = path.basename(p);
  if (LOCKFILE_BASENAMES.has(base)) return true;
  if (base.endsWith(".txt") && base.includes("requirements")) return true;
  if (base.endsWith(".deps.json") && base.length > ".deps.json".length) return true;
  return p === "gradle/verification-metadata.xml" || p.endsWith("/gradle/verification-metadata.xml");
}

// The lookups osv-scanner 2 makes beyond names and versions to osv.dev,
// switched off (see the top of this file).
const LOOKUPS_OFF = ["--no-resolve", "--experimental-disable-plugins", "directory", "--no-call-analysis", "all"];

export async function runOsvScanner(args: OsvScannerRunArgs): Promise<AdapterResult> {
  const origPathByNorm = new Map<string, string>();
  const lockfiles: string[] = [];
  for (const p of args.changedPaths) {
    if (!isLockfilePath(p)) continue;
    const norm = path.normalize(p);
    if (!origPathByNorm.has(norm)) {
      origPathByNorm.set(norm, p);
      lockfiles.push(norm);
    }
  }
  const changed = new Set(lockfiles);
  const tree = (args.treePaths ?? []).filter(isLockfilePath).map((p) => path.normalize(p)).filter((p) => !changed.has(p));
  if (lockfiles.length === 0 && tree.length === 0) return { findings: [], error: null };
  const skipped = offlineReason();
  if (skipped) return { findings: [], error: null, skipped };
  if (!args.tool) return { findings: [], error: "not installed" };

  // Pre-read each lockfile so the parser can map advisories to lines
  // without doing IO per advisory. A read failure for one lockfile leaves
  // its advisories unanchored at line 1 (still counted if the file was
  // added wholesale, moved outside changed lines if modified); never fatal.
  const lockfileLines = await readLockfileLines(args.repoDir, lockfiles, tree, args.lockfileLimits);

  // One process per chunk of lockfiles, so a whole-repo list stays under
  // the argument and output limits; the findings of every chunk are merged.
  const tool = args.tool;
  const timeoutMs = args.timeoutMs !== undefined ? Math.min(OSV_TIMEOUT_MS, args.timeoutMs) : OSV_TIMEOUT_MS;
  const scanIn = (
    cwd: string,
    paths: string[],
    budgetMs: number,
    lines: Map<string, string[]>,
    opts: { coverage?: DiffCoverage },
    completed?: StaticFinding[],
  ) =>
    runInChunks("osv-scanner", paths, budgetMs, async (chunk, left) => {
      // Escape only command arguments, so repository identity never depends
      // on the spelling needed to keep a leading dash out of flag parsing.
      const cliArgs = ["scan", "source", "--format", "json", ...LOOKUPS_OFF, ...safeFileArgs(chunk).flatMap((rel) => ["--lockfile", rel])];
      const run = await execTool(tool.path, cliArgs, {
        cwd,
        timeoutMs: left,
        maxBytes: args.lockfileLimits?.outputBytes ?? OSV_OUTPUT_MAX_BYTES,
        env: tool.env,
      });
      // The only failures are the ones that leave no report to read: the
      // binary did not start, the process was killed, or it overflowed.
      throwIfFailed("osv-scanner", run, budgetMs);

      let found: StaticFinding[];
      try {
        found = parseOsvScannerJson(run.stdout, lines, {
          repoDir: cwd,
          coverage: opts.coverage,
        });
      } catch (err) {
        // THE JSON IS THE RESULT, AND ONLY AN UNREADABLE ONE IS A FAILURE.
        // osv-scanner uses its exit code to describe what it found (1 is
        // vulnerabilities found), so the report decides, not the code. When the
        // report will not parse, the exit code is the best clue about why, so
        // it goes in the message when there was a non-zero one.
        const message = err instanceof Error ? err.message : String(err);
        const where = run.exitCode ? `exit ${run.exitCode}, ` : "";
        throw new Error(`parse: ${where}${message.slice(0, 200)}`);
      }

      // A completed scan that printed no report at all, under an exit code
      // that is not one of the two "I ran" codes, did not run. Except 128:
      // osv-scanner 2's "No package sources found", a lockfile that lists no
      // package (a new project's package-lock.json), which has nothing to report.
      if (!run.stdout.trim() && run.exitCode !== null && run.exitCode > 1) {
        if (run.exitCode === 128 && /No package sources found/.test(run.stderr)) return [];
        throw new Error(`osv-scanner exit ${run.exitCode}: ${stderrTail(run)}`);
      }
      return found;
    }, completed);
  const headStarted = Date.now();
  const changedCompleted: StaticFinding[] = [];
  const completed: StaticFinding[] = [];
  const [changedResult, treeError] = await Promise.all([
    scanIn(args.repoDir, lockfiles, timeoutMs, lockfileLines, { coverage: args.coverage }, changedCompleted).then(
      (findings) => ({ findings, error: null }),
      (err: unknown): { findings: StaticFinding[]; error: string } => ({ findings: changedCompleted, error: errorMessage(err) }),
    ),
    scanIn(args.repoDir, tree, timeoutMs, lockfileLines, { coverage: args.coverage }, completed).then(
      () => null,
      (err: unknown) => `Repository lockfiles: ${errorMessage(err)}`,
    ),
  ]);
  const headElapsedMs = Date.now() - headStarted;
  const findings = changedResult.findings.concat(completed);
  const result: AdapterResult = changedResult.error
    ? { findings, error: [changedResult.error, treeError].filter(Boolean).join("; ") }
    : treeError && lockfiles.length > 0
      ? { findings, error: null, note: treeError }
      : { findings, error: treeError };

  // Diff qualifying changed lockfiles against their base copy so pre-existing
  // advisories on touched blocks can be classified without failing head results.
  if (args.coverage && args.baseText) {
    const baseBudgetMs = Math.max(0, timeoutMs - headElapsedMs);
    if (baseBudgetMs >= BASE_MIN_BUDGET_MS) {
      const qualifying = new Set<string>();
      for (const f of changedResult.findings) {
        if (isUnanchoredFinding(f)) continue;
        if (changed.has(f.filePath) && overlapsCoverage(f, args.coverage)) {
          qualifying.add(f.filePath);
        }
      }
      if (qualifying.size > 0) {
        const baseMap = await runBaseScan({
          qualifying: [...qualifying],
          origPathByNorm,
          baseText: args.baseText,
          maxBytes: args.lockfileLimits?.fileBytes ?? LOCKFILE_MAX_BYTES,
          tempRoot: args.scratch?.temp ?? os.tmpdir(),
          deadline: headStarted + timeoutMs,
          scan: (cwd, paths, budgetMs, lines, baseCompleted) => scanIn(cwd, paths, budgetMs, lines, {}, baseCompleted),
        });
        if (baseMap && baseMap.size > 0) baseAdvisoryMaps.set(result, baseMap);
      }
    }
  }
  return result;
}

async function runBaseScan(opts: {
  qualifying: string[];
  origPathByNorm: Map<string, string>;
  baseText: (filePath: string) => Promise<string | null>;
  maxBytes: number;
  tempRoot: string;
  deadline: number;
  scan: (
    cwd: string,
    paths: string[],
    budgetMs: number,
    lines: Map<string, string[]>,
    completed: StaticFinding[],
  ) => Promise<StaticFinding[]>;
}): Promise<BaseAdvisoryMap | null> {
  const baseTexts = new Map<string, string>();
  await Promise.all(
    opts.qualifying.map(async (rel) => {
      try {
        const text = await opts.baseText(opts.origPathByNorm.get(rel) ?? rel);
        if (text === null) return;
        if (Buffer.byteLength(text, "utf8") > opts.maxBytes) return;
        baseTexts.set(rel, text);
      } catch {
        // Fail toward reporting head findings when base text cannot be read.
      }
    }),
  );
  if (baseTexts.size === 0) return null;
  if (opts.deadline - Date.now() < BASE_MIN_BUDGET_MS) return null;

  let baseDir: string;
  try {
    baseDir = await fs.promises.mkdtemp(path.join(opts.tempRoot, "openqodex-osv-base-"));
  } catch {
    return null;
  }

  const baseCompleted: StaticFinding[] = [];
  try {
    const guard = new Guard({ repoRoot: null, gitFolders: [], roots: [baseDir], noLinks: true });
    const written: string[] = [];
    for (const [rel, text] of baseTexts) {
      const normalized = path.normalize(rel);
      if (
        !normalized ||
        normalized === "." ||
        normalized === ".." ||
        path.isAbsolute(normalized) ||
        normalized.startsWith(`..${path.sep}`) ||
        normalized.includes("\0")
      ) {
        continue;
      }
      const dest = path.join(baseDir, normalized);
      const checkRel = path.relative(baseDir, dest);
      if (!checkRel || checkRel === ".." || checkRel.startsWith(`..${path.sep}`) || path.isAbsolute(checkRel)) {
        continue;
      }
      try {
        guard.write(dest, text);
        written.push(normalized);
      } catch {
        // Guard refused path or write failed: fail toward reporting this lockfile.
      }
    }
    if (written.length === 0) return null;

    const remainingMs = opts.deadline - Date.now();
    if (remainingMs < BASE_MIN_BUDGET_MS) return null;

    const baseLines = new Map<string, string[]>(written.map((rel) => [rel, []]));
    await opts.scan(baseDir, written, remainingMs, baseLines, baseCompleted);
    return buildBaseAdvisoryMap(baseCompleted);
  } catch {
    // Base scan failed or timed out: keep any completed chunks and fail toward
    // reporting the rest.
    return baseCompleted.length > 0 ? buildBaseAdvisoryMap(baseCompleted) : null;
  } finally {
    await fs.promises.rm(baseDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function buildBaseAdvisoryMap(findings: StaticFinding[]): BaseAdvisoryMap {
  const map: BaseAdvisoryMap = new Map();
  for (const f of findings) {
    const fact = getDependencyFact(f);
    if (!fact) continue;
    const filePath = path.normalize(f.filePath);
    let byKey = map.get(filePath);
    if (!byKey) {
      byKey = new Map();
      map.set(filePath, byKey);
    }
    const rank = severityRank(f.severity);
    for (const id of [f.ruleId, ...(fact.aliases ?? [])]) {
      if (!id) continue;
      const key = baseAdvisoryKey(fact.name, id);
      const entry = byKey.get(key);
      if (entry) {
        entry.versions.add(fact.version);
        if (rank > entry.maxSeverityRank) entry.maxSeverityRank = rank;
      } else {
        byKey.set(key, { versions: new Set([fact.version]), maxSeverityRank: rank });
      }
    }
  }
  return map;
}

// Register identity before any reads. Failed and budget-skipped reads still
// have exact keys, so a nested lockfile cannot inherit a sibling's lines.
// The optional limits let tests exercise real file reads with small files.
export async function readLockfileLines(
  repoDir: string,
  changedPaths: string[],
  treePaths: string[],
  limits: { fileBytes?: number; treeBytes?: number } = {},
): Promise<Map<string, string[]>> {
  const lines = new Map<string, string[]>([...changedPaths, ...treePaths].map((rel) => [path.normalize(rel), []]));
  const maxBytes = limits.fileBytes ?? LOCKFILE_MAX_BYTES;
  for (const rel of changedPaths) {
    try {
      lines.set(path.normalize(rel), (await readRepoFile(repoDir, rel, maxBytes)).split("\n"));
    } catch {
      // An unreadable changed lockfile anchors to line 1.
    }
  }
  let remaining = limits.treeBytes ?? TREE_LOCKFILE_TEXT_MAX_BYTES;
  for (const rel of treePaths) {
    if (remaining <= 0) break;
    try {
      const checked = await repoFileOrReason(repoDir, rel, maxBytes);
      if ("reason" in checked) continue;
      if (checked.size > remaining) break;
      const content = await readRepoFile(repoDir, rel, Math.min(maxBytes, remaining));
      remaining -= Buffer.byteLength(content, "utf8");
      lines.set(path.normalize(rel), content.split("\n"));
    } catch {
      // An unreadable tree lockfile stays informational at line 1.
    }
  }
  return lines;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const osvScanner: Adapter = {
  source: "osv-scanner",
  tree: true,
  files: (changedPaths) => changedPaths.filter(isLockfilePath),
  why: (files) => `lockfiles in the repository, ${suchAs(files)}`,
  skip: offlineReason,
  run: (args) => runOsvScanner(args),
};

type OsvSeverityEntry = { type?: unknown; score?: unknown };
type OsvVulnerability = {
  id?: unknown;
  summary?: unknown;
  details?: unknown;
  aliases?: unknown;
  severity?: unknown;
  affected?: unknown;
  database_specific?: { severity?: unknown };
};
type OsvGroup = { ids?: unknown; aliases?: unknown; max_severity?: unknown };
type OsvPackageEntry = {
  package?: { name?: unknown; version?: unknown; ecosystem?: unknown };
  vulnerabilities?: unknown;
  groups?: unknown;
};
type OsvResultEntry = {
  source?: { path?: unknown };
  packages?: unknown;
};

export function parseOsvScannerJson(
  json: string,
  lockfileLines: Map<string, string[]>,
  opts: { repoDir?: string; coverage?: DiffCoverage } = {},
): StaticFinding[] {
  if (!json.trim()) return [];
  const parsed = JSON.parse(json) as { results?: unknown };
  if (!parsed || !Array.isArray(parsed.results)) return [];
  const out: StaticFinding[] = [];
  for (const result of parsed.results as OsvResultEntry[]) {
    if (!result || typeof result !== "object") continue;
    const sourcePath = typeof result.source?.path === "string" ? result.source.path : "";
    const relPath = relativeLockfilePath(sourcePath, lockfileLines, opts.repoDir);
    const lines = lockfileLines.get(relPath) ?? null;
    if (!Array.isArray(result.packages)) continue;
    for (const pkg of result.packages as OsvPackageEntry[]) {
      if (!pkg || typeof pkg !== "object") continue;
      const pkgName = typeof pkg.package?.name === "string" ? pkg.package.name : "";
      const pkgVersion =
        typeof pkg.package?.version === "string" ? pkg.package.version : "";
      const anchored = anchorInLockfile(relPath || sourcePath, lines, pkgName, pkgVersion, opts.coverage?.get(relPath));
      const range = anchored ?? { start: 1, end: 1 };
      const maxSeverityByVulnId = groupSeverityById(pkg.groups);
      const leaderOf = groupLeaders(pkg.groups);
      const aliasesByLeader = groupAliasesByLeader(pkg.groups, pkg.vulnerabilities, leaderOf);
      if (!Array.isArray(pkg.vulnerabilities)) continue;
      for (const vuln of pkg.vulnerabilities as OsvVulnerability[]) {
        if (!vuln || typeof vuln !== "object") continue;
        const id = typeof vuln.id === "string" ? vuln.id : "";
        if (!id) continue;
        // osv-scanner groups advisories that alias one another (two GHSA
        // ids for one CVE): one finding per group, under its leader.
        const leader = leaderOf.get(id);
        if (leader !== undefined && leader !== id) continue;
        const severity = severityForVuln(vuln, maxSeverityByVulnId.get(id));
        const fixedIn = fixedVersions(vuln.affected, pkgName, pkg.package?.ecosystem);
        const rawSummary = vulnSummary(vuln);
        const finding: StaticFinding = {
          source: "osv-scanner",
          ruleId: id,
          filePath: relPath || sourcePath,
          lineStart: range.start,
          lineEnd: range.end,
          severity,
          message: vulnMessage(pkgName, pkgVersion, vuln, fixedIn),
          fixedIn,
          reference: id.startsWith("CVE-")
            ? `https://nvd.nist.gov/vuln/detail/${id}`
            : `https://osv.dev/vulnerability/${id}`,
        };
        if (anchored === null) unanchoredFindings.add(finding);
        const cleanSummary = rawSummary.replace(/\s+/g, " ").trim();
        if (cleanSummary) advisorySummaries.set(finding, cleanSummary);
        if (pkgName) {
          const aliases = aliasesByLeader.get(id);
          setDependencyFact(finding, {
            name: pkgName,
            version: pkgVersion,
            ...(aliases && aliases.length > 0 ? { aliases } : {}),
          });
        }
        out.push(finding);
      }
    }
  }
  return out;
}

// OSV prints the lockfile path it was given, often made absolute. Rebase it
// onto the repo root (under either spelling of a symlinked root) and look it
// up exactly, so `service/package-lock.json` never takes the root lockfile's
// path. Without a repo root, the longest key that ends the path at a folder
// boundary wins. Falls back to the raw path if nothing matches.
function relativeLockfilePath(
  sourcePath: string,
  lockfileLines: Map<string, string[]>,
  repoDir?: string,
): string {
  if (lockfileLines.has(sourcePath)) return sourcePath;
  if (repoDir && path.isAbsolute(sourcePath)) {
    const roots = [repoDir];
    try {
      roots.push(fs.realpathSync(repoDir));
    } catch {
      // The plain spelling is enough.
    }
    for (const root of roots) {
      const rel = path.relative(root, sourcePath);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && lockfileLines.has(rel)) return rel;
    }
  }
  if (!path.isAbsolute(sourcePath) && lockfileLines.has(path.normalize(sourcePath))) {
    return path.normalize(sourcePath);
  }
  let best: string | null = null;
  for (const key of lockfileLines.keys()) {
    const boundary = sourcePath.length === key.length || sourcePath[sourcePath.length - key.length - 1] === "/";
    if (sourcePath.endsWith(key) && boundary && (!best || key.length > best.length)) best = key;
  }
  return best ?? sourcePath;
}

// Build vulnId -> max CVSS severity label from the package's groups
// array. OSV groups aliased advisories and exposes max_severity (a CVSS
// base score string) per group. Used as a fallback when an individual
// vulnerability has no severity array of its own.
function groupSeverityById(groups: unknown): Map<string, StaticFindingSeverity> {
  const map = new Map<string, StaticFindingSeverity>();
  if (!Array.isArray(groups)) return map;
  for (const g of groups as OsvGroup[]) {
    if (!g || typeof g !== "object") continue;
    const score = typeof g.max_severity === "string" ? parseFloat(g.max_severity) : NaN;
    const sev = cvssScoreToSeverity(score);
    if (!Array.isArray(g.ids)) continue;
    for (const id of g.ids) {
      if (typeof id === "string") map.set(id, sev);
    }
  }
  return map;
}

// For each advisory id in a group, the group's RustSec id when it holds one,
// otherwise its first id. cargo-deny names a Rust advisory by its RustSec id,
// so the two scanners' findings of one advisory share a name and merge
// (same-problem.ts) whatever order osv.dev lists the group's ids in.
function groupLeaders(groups: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(groups)) return map;
  for (const g of groups as OsvGroup[]) {
    if (!g || typeof g !== "object" || !Array.isArray(g.ids)) continue;
    const ids = (g.ids as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0);
    if (ids.length === 0) continue;
    const leader = ids.find((id) => RUSTSEC_ID.test(id)) ?? ids[0]!;
    for (const id of ids) map.set(id, leader);
  }
  return map;
}

// Collect every advisory id in each group (group ids, group aliases and each
// member vulnerability's aliases), keyed by the group's leader id.
function groupAliasesByLeader(
  groups: unknown,
  vulns: unknown,
  leaderOf: Map<string, string>,
): Map<string, string[]> {
  const sets = new Map<string, Set<string>>();
  const add = (leader: string, id: string) => {
    if (!id || id === leader) return;
    let bucket = sets.get(leader);
    if (!bucket) {
      bucket = new Set<string>();
      sets.set(leader, bucket);
    }
    bucket.add(id);
  };
  if (Array.isArray(groups)) {
    for (const g of groups as OsvGroup[]) {
      if (!g || typeof g !== "object" || !Array.isArray(g.ids)) continue;
      const ids = (g.ids as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0);
      if (ids.length === 0) continue;
      const leader = leaderOf.get(ids[0]!) ?? ids[0]!;
      for (const id of ids) add(leader, id);
      if (Array.isArray(g.aliases)) {
        for (const a of g.aliases) {
          if (typeof a === "string") add(leader, a);
        }
      }
    }
  }
  if (Array.isArray(vulns)) {
    for (const v of vulns as OsvVulnerability[]) {
      if (!v || typeof v !== "object") continue;
      const vid = typeof v.id === "string" ? v.id : "";
      if (!vid) continue;
      const leader = leaderOf.get(vid) ?? vid;
      add(leader, vid);
      if (Array.isArray(v.aliases)) {
        for (const a of v.aliases) {
          if (typeof a === "string") add(leader, a);
        }
      }
    }
  }
  const out = new Map<string, string[]>();
  for (const [leader, set] of sets) out.set(leader, [...set]);
  return out;
}

function severityForVuln(
  vuln: OsvVulnerability,
  groupSeverity: StaticFindingSeverity | undefined,
): StaticFindingSeverity {
  // Prefer a CVSS vector score on the vuln itself.
  if (Array.isArray(vuln.severity)) {
    for (const s of vuln.severity as OsvSeverityEntry[]) {
      if (!s || typeof s !== "object") continue;
      const score = cvssVectorScore(s.score);
      if (score !== null) return cvssScoreToSeverity(score);
    }
  }
  // Then a database_specific qualitative label (GHSA uses these).
  const dbSev = vuln.database_specific?.severity;
  if (typeof dbSev === "string") {
    const mapped = qualitativeToSeverity(dbSev);
    if (mapped) return mapped;
  }
  // Then the group's max CVSS score.
  if (groupSeverity) return groupSeverity;
  // No severity data at all: a known CVE in a dependency is worth a look.
  return "high";
}

// OSV CVSS scores arrive as vector strings (e.g.
// "CVSS:3.1/AV:N/AC:L/...") whose base score isn't a bare number, OR as
// a plain numeric string. We only trust a bare numeric score here; a
// full vector requires a CVSS calculator we don't bundle, so those fall
// through to database_specific / group severity.
function cvssVectorScore(score: unknown): number | null {
  if (typeof score !== "string") return null;
  const n = parseFloat(score);
  if (Number.isFinite(n) && !score.includes("/")) return n;
  return null;
}

function cvssScoreToSeverity(score: number): StaticFindingSeverity {
  if (!Number.isFinite(score)) return "high";
  if (score >= 9.0) return "critical";
  if (score >= 7.0) return "high";
  if (score >= 4.0) return "medium";
  if (score > 0) return "low";
  return "info";
}

function qualitativeToSeverity(raw: string): StaticFindingSeverity | null {
  const v = raw.trim().toUpperCase();
  if (v === "CRITICAL") return "critical";
  if (v === "HIGH") return "high";
  if (v === "MODERATE" || v === "MEDIUM") return "medium";
  if (v === "LOW") return "low";
  return null;
}

function fixedVersions(affected: unknown, name: string, ecosystem: unknown): string[] {
  if (!Array.isArray(affected) || typeof ecosystem !== "string") return [];
  const fixed: string[] = [];
  for (const entry of affected) {
    if (!entry || entry.package?.name !== name || typeof entry.package?.ecosystem !== "string") continue;
    if (entry.package.ecosystem.split(":")[0] !== ecosystem.split(":")[0]) continue;
    if (!Array.isArray(entry.ranges)) continue;
    for (const range of entry.ranges) {
      if (!Array.isArray(range?.events)) continue;
      for (const event of range.events) {
        if (typeof event?.fixed === "string" && event.fixed && !fixed.includes(event.fixed)) fixed.push(event.fixed);
      }
    }
  }
  return fixed;
}

function vulnSummary(vuln: OsvVulnerability): string {
  return typeof vuln.summary === "string" && vuln.summary.trim()
    ? vuln.summary
    : typeof vuln.details === "string"
      ? vuln.details
      : "Known vulnerability";
}

function vulnMessage(pkgName: string, pkgVersion: string, vuln: OsvVulnerability, fixedIn: string[]): string {
  const id = typeof vuln.id === "string" ? vuln.id : "advisory";
  const aliases = Array.isArray(vuln.aliases)
    ? (vuln.aliases as unknown[]).filter((a): a is string => typeof a === "string")
    : [];
  const aliasStr = aliases.length > 0 ? ` (${aliases.slice(0, 3).join(", ")})` : "";
  const summary = vulnSummary(vuln);
  const where = pkgVersion ? `${pkgName}@${pkgVersion}` : pkgName || "dependency";
  const suffix = fixedIn.length > 0 ? `. Fixed in ${fixedIn.join(", ")}` : ". No fixed version published";
  return trimMessage(`${where}: ${id}${aliasStr}. ${summary}`, Math.max(0, 500 - suffix.length)) + suffix;
}

function trimMessage(m: string, limit: number): string {
  const collapsed = m.replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? collapsed.slice(0, Math.max(0, limit - 3)) + "..." : collapsed;
}

type ParsedVersion = {
  major: number;
  nums: number[];
  prerelease: string[] | null;
};

type FixSelection = {
  bucket: string;
  minFix: string | null;
  minParsed: ParsedVersion | null;
};

const MAX_LISTED_ADVISORIES = 6;

// Parses common semver-like version strings ("4.17.21", "v1.2.4", "2.0.0-rc.1",
// "1.2.3.4", "2.0"). Rejects git commit SHAs and non-version strings.
function parseSemverLike(raw: string): ParsedVersion | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withoutV = trimmed.startsWith("v") || trimmed.startsWith("V") ? trimmed.slice(1) : trimmed;
  const plusIdx = withoutV.indexOf("+");
  const coreAndPre = plusIdx >= 0 ? withoutV.slice(0, plusIdx) : withoutV;
  const dashIdx = coreAndPre.indexOf("-");
  const core = dashIdx >= 0 ? coreAndPre.slice(0, dashIdx) : coreAndPre;
  const preRaw = dashIdx >= 0 ? coreAndPre.slice(dashIdx + 1) : null;
  if (!core) return null;
  // Reject bare long integers with no dots (such as date stamps or numeric hashes).
  if (!core.includes(".") && core.length >= 7) return null;
  if (!/^\d+(?:\.\d+)*$/.test(core)) return null;
  const nums = core.split(".").map((part) => Number(part));
  if (nums.some((n) => !Number.isSafeInteger(n))) return null;
  if (preRaw !== null && (!preRaw || !/^[0-9A-Za-z.-]+$/.test(preRaw))) return null;
  return {
    major: nums[0]!,
    nums,
    prerelease: preRaw !== null ? preRaw.split(".") : null,
  };
}

function compareSemverLike(a: ParsedVersion, b: ParsedVersion): number {
  const len = Math.max(a.nums.length, b.nums.length);
  for (let i = 0; i < len; i++) {
    const av = a.nums[i] ?? 0;
    const bv = b.nums[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  const preLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < preLen; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function selectFix(fixedIn: readonly string[] | undefined, pkgVersion: string): FixSelection {
  if (!fixedIn || fixedIn.length === 0) {
    return { bucket: "no-fix", minFix: null, minParsed: null };
  }
  const parsedList: { raw: string; parsed: ParsedVersion }[] = [];
  for (const raw of fixedIn) {
    const parsed = parseSemverLike(raw);
    if (parsed) parsedList.push({ raw, parsed });
  }
  if (parsedList.length === 0) {
    return { bucket: "fixed", minFix: null, minParsed: null };
  }
  const current = parseSemverLike(pkgVersion);
  const aboveCurrent = current
    ? parsedList.filter((item) => compareSemverLike(item.parsed, current) > 0)
    : [];
  const pool = aboveCurrent.length > 0 ? aboveCurrent : parsedList;
  pool.sort((a, b) => compareSemverLike(a.parsed, b.parsed) || compareText(a.raw, b.raw));
  const best = pool[0]!;
  return {
    bucket: `major:${best.parsed.major}`,
    minFix: best.raw,
    minParsed: best.parsed,
  };
}

// Compatible upgrade bucket for OSV per-package consolidation:
// "no-fix" when no fixed version is published, "major:<N>" for semver-like
// fixing versions (picking the minimum applicable fix above pkgVersion when
// multiple release branches carry fixes), or "fixed" for non-semver fixes.
export function osvUpgradeBucket(fixedIn: readonly string[] | undefined, pkgVersion = ""): string {
  return selectFix(fixedIn, pkgVersion).bucket;
}

function advisoryIdPriority(id: string): number {
  if (RUSTSEC_ID.test(id) || id.startsWith("RUSTSEC-")) return 0;
  if (id.startsWith("GHSA-")) return 1;
  if (id.startsWith("CVE-")) return 2;
  return 3;
}

function comparePrimaryAdvisory(a: StaticFinding, b: StaticFinding): number {
  return (
    severityRank(b.severity) - severityRank(a.severity) ||
    advisoryIdPriority(a.ruleId) - advisoryIdPriority(b.ruleId) ||
    compareText(a.ruleId, b.ruleId) ||
    compareText(a.message, b.message)
  );
}

function summaryForFinding(finding: StaticFinding, where: string): string {
  const stored = advisorySummaries.get(finding);
  if (stored) return stored;
  let text = finding.message.replace(/\s+/g, " ").trim();
  const prefix = `${where}: ${finding.ruleId}`;
  if (text.startsWith(prefix)) {
    text = text.slice(prefix.length).trim();
    if (text.startsWith("(")) {
      const close = text.indexOf(")");
      if (close >= 0) text = text.slice(close + 1).trim();
    }
    if (text.startsWith(".")) text = text.slice(1).trim();
  }
  text = text.replace(/\.\s*(?:Fixed in .*|No fixed version published)$/, "").trim();
  return text || "Known vulnerability";
}

function sortFixedVersions(allFixed: string[], targetFix: string | null): string[] {
  const rest = targetFix === null ? allFixed.slice() : allFixed.filter((v) => v !== targetFix);
  rest.sort((a, b) => {
    const pa = parseSemverLike(a);
    const pb = parseSemverLike(b);
    if (pa && pb) return compareSemverLike(pb, pa) || compareText(a, b);
    if (pa && !pb) return -1;
    if (!pa && pb) return 1;
    return compareText(a, b);
  });
  return targetFix === null ? rest : [targetFix, ...rest];
}

function consolidatedMessage(
  pkgName: string,
  pkgVersion: string,
  sortedFindings: StaticFinding[],
  primary: StaticFinding,
  targetFix: string | null,
  fixedIn: string[],
): string {
  const where = pkgVersion ? `${pkgName}@${pkgVersion}` : pkgName || "dependency";
  const ids = sortedFindings.map((f) => f.ruleId);
  const listed = ids.slice(0, MAX_LISTED_ADVISORIES).join(", ");
  const overflow = ids.length > MAX_LISTED_ADVISORIES ? `, +${ids.length - MAX_LISTED_ADVISORIES} more` : "";
  const summary = summaryForFinding(primary, where).replace(/\.+$/, "");
  const suffix =
    fixedIn.length === 0
      ? ". No fixed version published"
      : targetFix !== null
        ? `. Upgrade to >= ${targetFix}`
        : `. Fixed in ${fixedIn.slice(0, 4).join(", ")}${fixedIn.length > 4 ? ` (+${fixedIn.length - 4} more)` : ""}`;
  const head = `${where}: ${ids.length} advisories (${listed}${overflow}; highest: ${primary.severity}). ${summary}`;
  return trimMessage(head, Math.max(0, 500 - suffix.length)) + suffix;
}

// Consolidate surviving osv-scanner findings that share a lockfile span,
// package name, version and compatible upgrade bucket into one remediation
// finding per bucket. Single-advisory groups pass through untouched.
// Secondary advisories are recorded in `absorbed` pointing at the primary
// finding (and any earlier cross-scanner absorptions into a secondary are
// re-pointed to the primary, with their `merged` tokens combined) so the
// scan trail and scanner stage counts stay exact.
export function consolidateOsvFindings(
  findings: StaticFinding[],
  merged?: Map<StaticFinding, string[]>,
  absorbed?: Map<StaticFinding, StaticFinding>,
  originalOf?: Map<StaticFinding, StaticFinding>,
): StaticFinding[] {
  type Entry = { finding: StaticFinding; fact: DependencyFact; fix: FixSelection };
  const groups = new Map<string, Entry[]>();
  for (const f of findings) {
    if (f.source !== "osv-scanner" || isOwnCandidate(f)) continue;
    const fact = getDependencyFact(f);
    if (!fact || !fact.name) continue;
    const fix = selectFix(f.fixedIn, fact.version);
    const key = `${f.filePath}\0${fact.name}\0${fact.version}\0${f.lineStart}\0${f.lineEnd}\0${fix.bucket}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push({ finding: f, fact, fix });
    else groups.set(key, [{ finding: f, fact, fix }]);
  }

  const replacement = new Map<StaticFinding, StaticFinding>();
  const dropped = new Set<StaticFinding>();

  for (const group of groups.values()) {
    if (group.length <= 1) continue;
    const sorted = [...group].sort((a, b) => comparePrimaryAdvisory(a.finding, b.finding));
    const primaryEntry = sorted[0]!;
    const primary = primaryEntry.finding;
    const primaryFact = primaryEntry.fact;

    let targetFix: string | null = null;
    let targetParsed: ParsedVersion | null = null;
    const allFixed: string[] = [];
    const seenFixed = new Set<string>();
    const aliasSet = new Set<string>();

    for (const member of sorted) {
      if (member.fix.minFix && member.fix.minParsed) {
        if (
          targetParsed === null ||
          compareSemverLike(member.fix.minParsed, targetParsed) > 0 ||
          (compareSemverLike(member.fix.minParsed, targetParsed) === 0 &&
            compareText(member.fix.minFix, targetFix!) < 0)
        ) {
          targetFix = member.fix.minFix;
          targetParsed = member.fix.minParsed;
        }
      }
      for (const v of member.finding.fixedIn ?? []) {
        if (v && !seenFixed.has(v)) {
          seenFixed.add(v);
          allFixed.push(v);
        }
      }
      if (member.finding.ruleId && member.finding.ruleId !== primary.ruleId) {
        aliasSet.add(member.finding.ruleId);
      }
      for (const alias of member.fact.aliases ?? []) {
        if (alias && alias !== primary.ruleId) aliasSet.add(alias);
      }
    }

    const mergedFixedIn = sortFixedVersions(allFixed, targetFix);
    const allAliases = [...aliasSet].sort(compareText);
    const where = primaryFact.version ? `${primaryFact.name}@${primaryFact.version}` : primaryFact.name;
    const primarySummary = summaryForFinding(primary, where);

    const consolidated: StaticFinding = {
      source: "osv-scanner",
      ruleId: primary.ruleId,
      filePath: primary.filePath,
      lineStart: primary.lineStart,
      lineEnd: primary.lineEnd,
      severity: primary.severity,
      message: consolidatedMessage(
        primaryFact.name,
        primaryFact.version,
        sorted.map((m) => m.finding),
        primary,
        targetFix,
        mergedFixedIn,
      ),
      fixedIn: mergedFixedIn,
      reference: primary.reference,
    };

    copyUnanchoredFlag(primary, consolidated);
    advisorySummaries.set(consolidated, primarySummary);
    setDependencyFact(consolidated, {
      name: primaryFact.name,
      version: primaryFact.version,
      ...(allAliases.length > 0 ? { aliases: allAliases } : {}),
    });

    originalOf?.set(consolidated, primary);
    replacement.set(primary, consolidated);

    const secondaries = new Set<StaticFinding>();
    for (const member of sorted.slice(1)) {
      dropped.add(member.finding);
      secondaries.add(member.finding);
      absorbed?.set(member.finding, primary);
    }

    if (absorbed && secondaries.size > 0) {
      for (const [loser, target] of absorbed) {
        if (secondaries.has(target)) absorbed.set(loser, primary);
      }
    }

    if (merged) {
      const combined: string[] = [];
      for (const member of sorted) {
        const tokens = merged.get(member.finding);
        if (!tokens) continue;
        for (const token of tokens) {
          if (!combined.includes(token)) combined.push(token);
        }
        merged.delete(member.finding);
      }
      if (combined.length > 0) merged.set(consolidated, combined);
    }
  }

  if (replacement.size === 0) return findings;
  const out: StaticFinding[] = [];
  for (const f of findings) {
    if (dropped.has(f)) continue;
    out.push(replacement.get(f) ?? f);
  }
  return out;
}
