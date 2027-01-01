// Semgrep adapter. Runs `semgrep scan` against the developer's working tree
// with three rule packs (default, security-audit, secrets) and normalizes the
// vendor JSON into StaticFinding[]. Every error is captured into the result;
// the runner never throws on a scanner failure: static analysis is additive
// context, not a gate.
//
// The rule packs are fetched from the Semgrep registry at run time onto the
// developer's machine and never bundled. Semgrep keeps its settings and logs
// under ~/.semgrep, outside the repo, and writes nothing into the working tree.
// Its temp files go to a folder of its own, removed after the scan. The scan's
// summary names each pack it consumed by the sha256 of its rules (rulePackHash)
// and the size of the bytes semgrep read, taken from that folder before it is
// removed.
//
// The packs' framework rule families fire on other frameworks' apps (on a
// Flask app, django's rules raise the SQL injection flask's own rule raises
// on the same line). Leaving a family out by framework was measured and
// rejected (benchmark/index/ledger/scanner.jsonl, SC-0002): what it removes
// are true findings, and on Fastify, Next.js, Sinatra and FastAPI apps a
// sister framework's family is the only one that finds some bugs.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { scannerJobs } from "@openqodex/core";
import type { AdapterResult, ResolvedTool, RulePack, StaticFinding } from "@openqodex/core";
import { execTool, runInChunks, isOffline, scanBudgetMs, stderrTail, throwIfFailed } from "../exec.js";
import { safeFileArgs } from "../safe-args.js";
import type { Scratch } from "../scratch.js";
import type { Adapter } from "./index.js";
import { scanRepoFileChunks } from "./read.js";

const SEMGREP_TIMEOUT_MS = 60_000;
const SEMGREP_PER_FILE_TIMEOUT_MS = 100;
const SEMGREP_MAX_TIMEOUT_MS = 15 * 60_000;
// Cap files per chunk so large scans checkpoint partial findings across chunks
// and OutputLimitError halving converges quickly, while normal diffs stay in
// one process.
export const SEMGREP_MAX_FILES_PER_CHUNK = 1_000;

export function semgrepBudgetMs(fileCount: number): number {
  return scanBudgetMs(SEMGREP_TIMEOUT_MS, fileCount, SEMGREP_PER_FILE_TIMEOUT_MS, SEMGREP_MAX_TIMEOUT_MS);
}
// Per-rule timeout. Semgrep's --timeout flag caps a single rule's
// run against a single file. Kept at 10s (2x Semgrep's 5s default) so one
// pathological file burns at most 30s (with --timeout-threshold=3) instead of
// 90s while leaving headroom for slower runners.
const SEMGREP_PER_RULE_TIMEOUT_SEC = 10;
// semgrep skips a larger file, so a suppression comment in one hides nothing.
export const SEMGREP_MAX_TARGET_BYTES = 1_000_000;
const SEMGREP_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;
// Minified-file exclusion thresholds. Pinned Semgrep 1.94.0 (pysemgrep) does
// not support --exclude-minified-files (it exits 2 with "No such option"), so
// runSemgrep skips minified bundles before invoking Semgrep using a
// language-agnostic raw-byte scan of the full file (up to
// SEMGREP_MAX_TARGET_BYTES), stopping early as soon as ordinary hand-written
// code lines appear.
const MINIFIED_MIN_BYTES = 4_096;
const MINIFIED_CHUNK_BYTES = 16_384;
const MINIFIED_MAX_WS_RATIO = 0.07;
const MINIFIED_AVG_LINE_BYTES = 500;
const MINIFIED_DENSE_AVG_LINE_BYTES = 200;
const MINIFIED_ORDINARY_LINE_MAX_BYTES = 200;
const MINIFIED_MAX_ORDINARY_CODE_LINES = 3;
const MINIFIED_MAX_HIGH_BYTE_RATIO = 0.25;

const RULE_PACKS = ["p/default", "p/security-audit", "p/secrets"];

// Semgrep asks semgrep.dev for the latest version on every run unless told
// not to; the rule packs are the only network use allowed. Both the variable
// and --disable-version-check are checked against semgrep 1.94.0.
const SEMGREP_ENV = { SEMGREP_ENABLE_VERSION_CHECK: "0" };

export const SEMGREP_OFFLINE_REASON = "offline, the rule packs need the network";

// Known before any tool is resolved, so an offline run never installs or
// starts semgrep (it would fetch the registry rule packs).
function offlineReason(): string | null {
  return isOffline() ? SEMGREP_OFFLINE_REASON : null;
}

export type SemgrepRunArgs = {
  repoDir: string;
  // Paths (relative to repoDir) to lint. We pass them as positional
  // args so semgrep only scans changed files, not the whole repo.
  changedPaths: string[];
  tool: ResolvedTool | null;
  scratch: Scratch;
  timeoutMs?: number;
};

export async function runSemgrep(args: SemgrepRunArgs): Promise<AdapterResult> {
  // Drop flag-shaped paths (argv smuggling via a file named, say,
  // "--config=https://attacker/rules.yaml", which would make semgrep load
  // remote rules); the "--" terminator below is defense in depth.
  const safeTargets = safeFileArgs(args.changedPaths);
  if (safeTargets.length === 0) return { findings: [], error: null };
  const skipped = offlineReason();
  if (skipped) return { findings: [], error: null, skipped };
  if (!args.tool) return { findings: [], error: "not installed" };

  const started = Date.now();
  const initialScaled = semgrepBudgetMs(safeTargets.length);
  const totalBudgetMs = args.timeoutMs !== undefined ? Math.min(initialScaled, Math.max(1, args.timeoutMs)) : initialScaled;
  const deadlineAt = started + totalBudgetMs;

  const { kept: targets, skippedMinified } = await filterMinifiedTargets(args.repoDir, safeTargets, deadlineAt);
  const minifiedNote = skippedMinified > 0 ? `skipped ${skippedMinified} minified ${skippedMinified === 1 ? "file" : "files"}` : undefined;
  if (targets.length === 0) {
    return { findings: [], error: null, ...(minifiedNote ? { skipped: minifiedNote } : {}) };
  }
  const remainingBeforeRun = deadlineAt - Date.now();
  if (remainingBeforeRun <= 0) {
    const msg = `timed out after ${Math.round(totalBudgetMs / 1000)} s`;
    return { findings: [], error: minifiedNote ? `${msg}; ${minifiedNote}` : msg, failed: true };
  }

  const jobs = scannerJobs();
  const cliArgs = (files: string[], cachedPacks: string[] | null): string[] => [
    "scan",
    ...(cachedPacks !== null
      ? [...cachedPacks.flatMap((p) => ["--config", p]), "--no-rewrite-rule-ids"]
      : RULE_PACKS.flatMap((p) => ["--config", p])),
    "--json",
    "--quiet",
    "--metrics",
    "off",
    "--disable-version-check",
    "--no-git-ignore",
    "-j",
    String(jobs),
    "--timeout",
    String(SEMGREP_PER_RULE_TIMEOUT_SEC),
    "--max-target-bytes",
    String(SEMGREP_MAX_TARGET_BYTES),
    "--",
    ...files,
  ];

  // Semgrep writes each rule pack to its temp folder as semgrep-*.rules and
  // never removes them, about 2.7 MB a scan. It gets a folder of its own,
  // which mkdtemp makes readable by this user only, removed after the scan
  // whatever the exit. Chunk 1 fetches the registry packs and saves them to
  // tmp; once validated, those local files are moved into tmp/packs and reused
  // with --no-rewrite-rule-ids on all subsequent chunks and halved sub-chunks.
  let tmp: string;
  try {
    tmp = await fs.mkdtemp(path.join(args.scratch.temp, "openqodex-semgrep-"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { findings: [], error: `mkdtemp: ${message.slice(0, 200)}` };
  }

  // One process per chunk of files, bounded by both argument bytes and
  // SEMGREP_MAX_FILES_PER_CHUNK; the findings of every chunk are merged.
  // Once chunk 1 fetches and validates the registry packs, later chunks reuse
  // those local files instead of hitting semgrep.dev again.
  const tool = args.tool;
  const scaled = semgrepBudgetMs(targets.length);
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    const msg = `timed out after ${Math.round(totalBudgetMs / 1000)} s`;
    return { findings: [], error: minifiedNote ? `${msg}; ${minifiedNote}` : msg, failed: true };
  }
  const timeoutMs = Math.min(scaled, remainingMs);
  const rules: RulePack[] = [];
  const seen = new Set<string>();
  const completed: StaticFinding[] = [];
  let rulesKnown = true;
  let cachedRuleFiles: string[] | null = null;
  try {
    const findings = await runInChunks(
      "semgrep",
      targets,
      timeoutMs,
      async (chunk, left) => {
        const usedCache = cachedRuleFiles !== null;
        let stdout: string;
        try {
          stdout = await execSemgrep(tool, cliArgs(chunk, cachedRuleFiles), args.repoDir, left, timeoutMs, tmp);
        } finally {
          if (usedCache) {
            // Semgrep still writes a temp copy per --config on local reuse;
            // drop those copies so tmp stays bounded across many chunks.
            await cleanupTempRuleCopies(tmp);
          } else {
            // Also when chunk 1 hit OutputLimitError: semgrep already wrote
            // the downloaded packs to tmp, so halved sub-chunks can reuse them.
            const consumed = await consumedPacks(tmp, seen);
            if (consumed.rules === null) rulesKnown = false;
            else for (const p of consumed.rules) if (!rules.some((r) => r.pack === p.pack && r.sha256 === p.sha256)) rules.push(p);
            if (consumed.files !== null) cachedRuleFiles = await cacheRuleFiles(tmp, consumed.files);
          }
        }
        try {
          return parseSemgrepJson(stdout);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          throw new Error(`parse: ${message.slice(0, 200)}`);
        }
      },
      completed,
      { maxFilesPerChunk: SEMGREP_MAX_FILES_PER_CHUNK },
    );
    return { findings, error: null, ...(rulesKnown ? { rules } : {}), ...(minifiedNote ? { note: minifiedNote } : {}) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { findings: completed, error: minifiedNote ? `${message}; ${minifiedNote}` : message, failed: true };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

// Streaming language-agnostic minified-file detector over raw file bytes.
// Rejects small files (< 4 KB), binary or predominantly non-ASCII data, and
// any file containing more than MINIFIED_MAX_ORDINARY_CODE_LINES ordinary-length
// non-comment lines (so a hand-written source file with one or more large
// inline strings or data blobs is never skipped, even in the middle of a large
// file). Comment banner lines (starting with //, /*, *, or #) are not counted
// as ordinary code lines so a minified bundle with a license header is still
// caught.
function createMinifiedDetector(): { feed: (chunk: Buffer) => boolean; isMinified: () => boolean } {
  let totalBytes = 0;
  let highBytes = 0;
  let hasNul = false;
  let codeBytes = 0;
  let codeWhitespace = 0;
  let codeLines = 0;
  let ordinaryCodeLines = 0;

  // Per-line tracking across chunk boundaries.
  let lineBytes = 0;
  let lineWhitespace = 0;
  let firstNonWs = -1;
  let secondNonWs = -1;

  const finishLine = (): boolean => {
    if (lineBytes > 0 && firstNonWs !== -1) {
      const isComment =
        firstNonWs === 0x23 /* # */ ||
        firstNonWs === 0x2a /* * */ ||
        (firstNonWs === 0x2f /* / */ && (secondNonWs === 0x2f || secondNonWs === 0x2a));
      if (!isComment) {
        codeLines++;
        codeBytes += lineBytes;
        codeWhitespace += lineWhitespace;
        if (lineBytes <= MINIFIED_ORDINARY_LINE_MAX_BYTES) {
          ordinaryCodeLines++;
          if (ordinaryCodeLines > MINIFIED_MAX_ORDINARY_CODE_LINES) return false;
        }
      }
    }
    lineBytes = 0;
    lineWhitespace = 0;
    firstNonWs = -1;
    secondNonWs = -1;
    return true;
  };

  return {
    feed(chunk: Buffer): boolean {
      totalBytes += chunk.length;
      for (let i = 0; i < chunk.length; i++) {
        const b = chunk[i]!;
        if (b === 0x00) {
          hasNul = true;
          return false;
        }
        if (b >= 0x80) highBytes++;
        if (b === 0x0a) {
          if (!finishLine()) return false;
          continue;
        }
        lineBytes++;
        if (b === 0x20 || b === 0x09 || b === 0x0d) {
          lineWhitespace++;
        } else if (firstNonWs === -1) {
          firstNonWs = b;
        } else if (secondNonWs === -1) {
          secondNonWs = b;
        }
      }
      return true;
    },
    isMinified(): boolean {
      if (hasNul || totalBytes < MINIFIED_MIN_BYTES) return false;
      if (!finishLine()) return false;
      if (highBytes / totalBytes > MINIFIED_MAX_HIGH_BYTE_RATIO) return false;
      if (codeBytes < MINIFIED_MIN_BYTES || codeLines === 0) return false;
      if (ordinaryCodeLines > MINIFIED_MAX_ORDINARY_CODE_LINES) return false;
      const avgCodeLineBytes = codeBytes / codeLines;
      const wsRatio = codeWhitespace / codeBytes;
      if (avgCodeLineBytes > MINIFIED_AVG_LINE_BYTES) return true;
      if (wsRatio < MINIFIED_MAX_WS_RATIO && avgCodeLineBytes > MINIFIED_DENSE_AVG_LINE_BYTES) return true;
      return false;
    },
  };
}

export function isMinifiedContent(sample: Buffer): boolean {
  const detector = createMinifiedDetector();
  if (!detector.feed(sample)) return false;
  return detector.isMinified();
}

export async function isMinifiedFile(realRepo: string, repoDir: string, rel: string, deadlineAt?: number): Promise<boolean> {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) return false;
  const normalized = path.normalize(rel);
  if (path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(`..${path.sep}`)) return false;
  try {
    const stat = await fs.lstat(path.join(repoDir, normalized));
    if (!stat.isFile() || stat.size < MINIFIED_MIN_BYTES || stat.size > SEMGREP_MAX_TARGET_BYTES) return false;
  } catch {
    return false;
  }
  const detector = createMinifiedDetector();
  const scanned = await scanRepoFileChunks(
    realRepo,
    repoDir,
    rel,
    SEMGREP_MAX_TARGET_BYTES,
    MINIFIED_CHUNK_BYTES,
    (chunk) => detector.feed(chunk),
    deadlineAt,
  );
  if (scanned === null || scanned.stopped) return false;
  return detector.isMinified();
}

async function filterMinifiedTargets(
  repoDir: string,
  targets: string[],
  deadlineAt: number,
): Promise<{ kept: string[]; skippedMinified: number }> {
  let realRepo: string;
  try {
    realRepo = await fs.realpath(repoDir);
  } catch {
    return { kept: targets, skippedMinified: 0 };
  }
  const kept: string[] = [];
  let skippedMinified = 0;
  for (let i = 0; i < targets.length; i++) {
    if (Date.now() >= deadlineAt) {
      for (let j = i; j < targets.length; j++) kept.push(targets[j]!);
      break;
    }
    const rel = targets[i]!;
    if (await isMinifiedFile(realRepo, repoDir, rel, deadlineAt)) skippedMinified++;
    else kept.push(rel);
  }
  return { kept, skippedMinified };
}

// Moves validated rule pack files into tmp/packs so later chunks can pass them
// with --config while cleanupTempRuleCopies removes fresh semgrep-*.rules
// copies from tmp.
async function cacheRuleFiles(tmp: string, files: string[]): Promise<string[] | null> {
  try {
    const packsDir = path.join(tmp, "packs");
    await fs.mkdir(packsDir, { recursive: true, mode: 0o700 });
    const cached: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const dest = path.join(packsDir, `pack-${i}.rules`);
      await fs.rename(files[i]!, dest);
      cached.push(dest);
    }
    return cached;
  } catch {
    return null;
  }
}

async function cleanupTempRuleCopies(tmp: string): Promise<void> {
  try {
    const names = (await fs.readdir(tmp)).filter((n) => n.startsWith("semgrep-") && n.endsWith(".rules"));
    await Promise.all(names.map((n) => fs.unlink(path.join(tmp, n)).catch(() => undefined)));
  } catch {
    // Best effort; the outer finally removes tmp completely.
  }
}

// The packs one semgrep process consumed, from the files it wrote that `seen`
// does not hold yet. semgrep 1.94.0 fetches the --config packs one after
// another in the order given, and writes each, as the text it then parses,
// to a new semgrep-<random>.rules file before it fetches the next
// (config_resolver.py: Config.from_config_list, parse_config_string). So
// those files, oldest first, are RULE_PACKS in order. `files` is non-null when
// all RULE_PACKS.length entries are validated non-empty regular rule files;
// `rules` is additionally null when two share an mtime and cannot be ordered.
async function consumedPacks(tmp: string, seen: Set<string>): Promise<{ rules: RulePack[] | null; files: string[] | null }> {
  try {
    const names = (await fs.readdir(tmp)).filter((n) => n.startsWith("semgrep-") && n.endsWith(".rules") && !seen.has(n));
    for (const n of names) seen.add(n);
    if (names.length !== RULE_PACKS.length) return { rules: null, files: null };
    const files = await Promise.all(
      names.map(async (name) => {
        const file = path.join(tmp, name);
        const stat = await fs.lstat(file, { bigint: true });
        if (!stat.isFile()) return null;
        const bytes = await fs.readFile(file);
        if (bytes.length === 0) return null;
        const sha256 = rulePackHash(bytes);
        if (sha256 === null) return null;
        return { file, written: stat.mtimeNs, sha256, bytes: bytes.length };
      }),
    );
    if (files.some((f) => f === null)) return { rules: null, files: null };
    const valid = files as { file: string; written: bigint; sha256: string; bytes: number }[];
    valid.sort((a, b) => (a.written < b.written ? -1 : a.written > b.written ? 1 : 0));
    const orderedPaths = valid.map((f) => f.file);
    const hasOrderTie = valid.some((f, i) => i > 0 && f.written === valid[i - 1]!.written);
    const rules = hasOrderTie
      ? null
      : valid.map((f, i) => ({ pack: RULE_PACKS[i]!, sha256: f.sha256, bytes: f.bytes }));
    return { rules, files: orderedPaths };
  } catch {
    return { rules: null, files: null };
  }
}

// The sha256 of a registry pack's rules, the same for every byte form the
// registry serves one rule set in. semgrep saves the response body as it
// came. The registry lists the same rules in another order from one origin
// response to the next (two CloudFront edges served p/default on 2026-10-11
// at one size with other bytes and another weak ETag, and only the order of
// the rules differed), and an edge can serve the YAML form, because the
// cache key ignores the Accept header semgrep sends.
//
// The normal form: the text is read as JSON, or as YAML when it is not
// JSON, with every number read as a JavaScript number (so an integer above
// 2^53 loses precision); only its `rules` array is kept (the JSON form's
// `missed`, a count of the rules this caller is not given, is dropped, as is
// any other top-level key); the rules are sorted by `id` in plain character
// order (by UTF-16 code unit, as JavaScript compares strings), and two rules
// with one id by their own normal-form text, compared the same way; every
// object's keys are sorted the same way, at every depth; arrays inside a
// rule keep their order; and it is written as JSON with no whitespace:
// {"rules":[...]}. The sha256 is of that text in UTF-8. Null when the text
// is not a rule pack (readRulePack).
export function rulePackHash(content: Buffer | string): string | null {
  const rules = readRulePack(content);
  if (rules === null) return null;
  const sorted = rules
    .map((rule) => ({ id: rule.id, text: normalJson(rule) }))
    .sort((a, b) => byText(a.id, b.id) || byText(a.text, b.text));
  const normal = `{"rules":[${sorted.map((r) => r.text).join(",")}]}`;
  return createHash("sha256").update(normal, "utf8").digest("hex");
}

export type PackRule = Record<string, unknown> & { id: string };

// The rules of a registry pack, in the order the text lists them. Null when
// the text is not a rule pack: neither JSON nor YAML, not a mapping with a
// `rules` array, or an entry of that array that is not a mapping with a
// string `id`.
export function readRulePack(content: Buffer | string): PackRule[] | null {
  const text = typeof content === "string" ? content : content.toString("utf8");
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    try {
      // "error": a parse error still throws, and a warning prints nothing.
      doc = parseYaml(text, { logLevel: "error" });
    } catch {
      return null;
    }
  }
  if (!isMapping(doc)) return null;
  const rules = doc.rules;
  if (!Array.isArray(rules)) return null;
  if (!rules.every((rule) => isMapping(rule) && typeof rule.id === "string")) return null;
  return rules as PackRule[];
}

function isMapping(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// JSON with every object's keys sorted, at every depth, and no whitespace.
function normalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(normalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort(byText);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${normalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function execSemgrep(tool: ResolvedTool, cliArgs: string[], cwd: string, timeoutMs: number, budgetMs: number, tmp: string): Promise<string> {
  const result = await execTool(tool.path, cliArgs, {
    cwd,
    timeoutMs,
    // Semgrep prints findings as a single JSON blob on stdout; on
    // a large change with many matches the buffer must accommodate it.
    maxBytes: SEMGREP_OUTPUT_MAX_BYTES,
    env: { ...tool.env, ...SEMGREP_ENV, TMPDIR: tmp },
  });
  throwIfFailed("semgrep", result, budgetMs);
  // Semgrep exit codes: 0 = clean, 1 = findings present, 2 =
  // error. We want stdout for both 0 and 1; only treat 2+ as a
  // real failure.
  if (result.exitCode !== null && result.exitCode >= 2) {
    throw new Error(`semgrep exit ${result.exitCode}: ${stderrTail(result)}`);
  }
  return result.stdout;
}

export const semgrep: Adapter = {
  source: "semgrep",
  files: (changedPaths) => safeFileArgs(changedPaths),
  why: () => "any file",
  skip: offlineReason,
  run: (args) => runSemgrep(args),
};

type SemgrepResult = {
  check_id?: unknown;
  path?: unknown;
  start?: { line?: unknown };
  end?: { line?: unknown };
  extra?: {
    severity?: unknown;
    message?: unknown;
    metadata?: { references?: unknown };
  };
};

export function parseSemgrepJson(json: string): StaticFinding[] {
  if (!json.trim()) return [];
  const parsed = JSON.parse(json) as { results?: unknown };
  if (!parsed || !Array.isArray(parsed.results)) return [];
  const out: StaticFinding[] = [];
  for (const raw of parsed.results as SemgrepResult[]) {
    if (!raw || typeof raw !== "object") continue;
    const ruleId = typeof raw.check_id === "string" ? raw.check_id : "";
    const filePath = typeof raw.path === "string" ? raw.path : "";
    const lineStart = numberOrZero(raw.start?.line);
    const lineEnd = Math.max(lineStart, numberOrZero(raw.end?.line) || lineStart);
    const message = typeof raw.extra?.message === "string" ? raw.extra.message : "";
    if (!ruleId || !filePath || lineStart <= 0) continue;
    out.push({
      source: "semgrep",
      ruleId,
      filePath,
      lineStart,
      lineEnd,
      severity: normalizeSemgrepSeverity(raw.extra?.severity),
      message: trimMessage(message),
      reference: firstReference(raw.extra?.metadata?.references),
    });
  }
  return out;
}

function normalizeSemgrepSeverity(raw: unknown) {
  if (typeof raw !== "string") return "medium" as const;
  const v = raw.toUpperCase();
  if (v === "ERROR") return "high" as const;
  if (v === "WARNING") return "medium" as const;
  if (v === "INFO") return "info" as const;
  return "medium" as const;
}

function numberOrZero(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.floor(v);
  return 0;
}

function trimMessage(m: string): string {
  // One paragraph, single line. Strip newlines and cap.
  const collapsed = m.replace(/\s+/g, " ").trim();
  return collapsed.length > 500 ? collapsed.slice(0, 497) + "..." : collapsed;
}

function firstReference(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  const first = v[0];
  return typeof first === "string" ? first : null;
}
