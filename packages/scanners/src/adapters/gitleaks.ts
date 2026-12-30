// Gitleaks adapter. Runs `gitleaks detect --no-git --source <dir>` over a
// staging copy of the changed files to find secret patterns (high-entropy
// strings plus a built-in rule pack covering common API keys and tokens).
// Output goes to a temp JSON file because gitleaks reserves stdout for its
// banner and progress when --report-path is omitted.
//
// The raw report holds every matched secret in clear text, so it lives in a
// temp folder outside the repo and is deleted in a `finally` whatever
// happens. The matched strings go back to the runner in memory only
// (`secrets`), so it can redact them from everything OpenQodex writes or
// prints; a finding's message is the rule description, never the secret.
//
// All secret findings are surfaced at "high" severity. Gitleaks
// doesn't emit a per-finding severity itself, and conservatively
// every regex / entropy hit is worth a human glance.

import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { redactSecrets } from "@openqodex/core";
import type { AdapterResult, ResolvedTool, StaticFinding } from "@openqodex/core";
import { describeFailure, execTool, scanBudgetMs, stderrTail } from "../exec.js";
import type { Scratch } from "../scratch.js";
import type { Adapter } from "./index.js";
import { noLinkOnTheWay, readRepoFile, repoFileOrReason } from "./read.js";

const GITLEAKS_TIMEOUT_MS = 60_000;
const GITLEAKS_PER_FILE_TIMEOUT_MS = 50;
const GITLEAKS_MAX_TIMEOUT_MS = 15 * 60_000;

export function gitleaksBudgetMs(fileCount: number): number {
  return scanBudgetMs(GITLEAKS_TIMEOUT_MS, fileCount, GITLEAKS_PER_FILE_TIMEOUT_MS, GITLEAKS_MAX_TIMEOUT_MS);
}
const REPORT_MAX_BYTES = 8 * 1024 * 1024;
const GITLEAKS_CONFIG_MAX_BYTES = 1024 * 1024;
// Always passed when the repo has no safe root config, so gitleaks cannot
// implicitly load a staged .gitleaks.toml from the changed-files tree.
const DEFAULT_GITLEAKS_CONFIG = "[extend]\nuseDefault = true\n";

export type GitleaksRunArgs = {
  repoDir: string;
  changedPaths: string[];
  tool: ResolvedTool | null;
  scratch: Scratch;
  timeoutMs?: number;
};

export async function runGitleaks(args: GitleaksRunArgs): Promise<AdapterResult> {
  if (args.changedPaths.length === 0) return { findings: [], error: null };
  if (!args.tool) return { findings: [], error: "not installed" };
  if (args.timeoutMs !== undefined && !(args.timeoutMs > 0)) {
    return { findings: [], error: "gitleaks timed out after 0s" };
  }
  const scaled = gitleaksBudgetMs(args.changedPaths.length);
  const timeoutMs = args.timeoutMs === undefined ? scaled : Math.min(scaled, Math.max(1, Math.floor(args.timeoutMs)));
  const deadline = Date.now() + timeoutMs;

  let reportDir: string | null = null;
  let stagingDir: string | null = null;
  try {
    try {
      reportDir = await fs.mkdtemp(path.join(args.scratch.temp, "openqodex-gitleaks-"));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { findings: [], error: `mkdtemp: ${message.slice(0, 200)}` };
    }
    const reportPath = path.join(reportDir, "report.json");

    // Scan a staging tree holding only the changed files rather than the
    // whole working tree: on a large monorepo a whole-tree scan cannot finish
    // inside its timeout, and findings are filtered to changed lines
    // downstream anyway, so the extra reach would buy no coverage.
    let staged: StagedTree;
    try {
      staged = await stageChangedFiles(args.repoDir, args.changedPaths, args.scratch.temp);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { findings: [], error: `stage: ${message.slice(0, 200)}` };
    }
    stagingDir = staged.dir;
    // Every changed path is a deletion or otherwise absent from the working
    // tree. Nothing to scan, and not an error.
    if (staged.fileCount === 0) return { findings: [], error: null };

    // Always pass an explicit --config outside the staging tree: either the
    // validated root config snapshot or our default config. Passing a default
    // config prevents gitleaks from implicitly loading an untrusted
    // .gitleaks.toml that happened to be staged as a changed file.
    const configPath = path.join(reportDir, "config.toml");
    let configNote: string | null = null;
    try {
      const repoConfig = await readSafeGitleaksConfig(args.repoDir);
      configNote = repoConfig.note;
      await fs.writeFile(configPath, repoConfig.config ?? DEFAULT_GITLEAKS_CONFIG, "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { findings: [], error: `config: ${message.slice(0, 200)}` };
    }

    const cliArgs = [
      "detect",
      "--no-git",
      "--source",
      staged.dir,
      "--report-format",
      "json",
      "--report-path",
      reportPath,
      "--config",
      configPath,
      // exit 0 even when findings exist; we want the report, not a
      // status-code gate.
      "--exit-code",
      "0",
      // Quiet the progress banner; we don't read stdout.
      "--no-banner",
    ];

    const left = deadline - Date.now();
    if (left <= 0) {
      return { findings: [], error: `gitleaks timed out after ${Math.round(timeoutMs / 1000)}s` };
    }
    const result = await execTool(args.tool.path, cliArgs, {
      cwd: staged.dir,
      timeoutMs: left,
      maxBytes: 1024 * 1024,
      env: args.tool.env,
    });
    const failed = describeFailure("gitleaks", result, timeoutMs);
    if (failed) return { findings: [], error: failed };
    if (result.exitCode !== 0) {
      return { findings: [], error: `gitleaks exit ${result.exitCode}: ${stderrTail(result)}` };
    }

    let reportRaw: string;
    try {
      // Only a missing report is none; any other failure to look is an error below.
      const stat = await fs.stat(reportPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      // Gitleaks didn't produce a report. Could mean zero findings
      // on older versions that omit the file when empty, or a
      // silent failure. Treat as zero findings. `secrets` says the text was
      // scanned, which a run that staged no file never does.
      if (!stat) return { findings: [], error: null, secrets: [], ...(configNote ? { note: configNote } : {}) };
      if (stat.size > REPORT_MAX_BYTES) {
        return { findings: [], error: `report too large (${stat.size}B), refusing to load` };
      }
      reportRaw = await fs.readFile(reportPath, "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { findings: [], error: `read report: ${message.slice(0, 200)}` };
    }

    try {
      // Paths in the report are staging-tree absolute; stripping the
      // staging prefix is what puts them back in the repo-relative frame
      // the coverage filter matches against.
      const secrets = parseGitleaksSecrets(reportRaw);
      return { findings: parseGitleaksJson(reportRaw, staged.dir, secrets), error: null, secrets, ...(configNote ? { note: configNote } : {}) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { findings: [], error: `parse: ${message.slice(0, 200)}` };
    }
  } finally {
    if (stagingDir) await removeDir(stagingDir);
    if (reportDir) await removeDir(reportDir);
  }
}

async function removeDir(dir: string): Promise<void> {
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
}

export const gitleaks: Adapter = {
  source: "gitleaks",
  files: (changedPaths) => changedPaths,
  why: () => "any file",
  run: (args) => runGitleaks(args),
};

export type StagedTree = {
  dir: string;
  fileCount: number;
};

// Config filenames gitleaks discovers implicitly when --source is the
// repo itself. Order matters only in that the first hit wins.
const GITLEAKS_CONFIG_NAMES = [".gitleaks.toml", "gitleaks.toml"];

// Reason a gitleaks config is unsafe to pass, or null when safe.
// Rejects unparseable TOML and any `[extend] path` setting, including quoted
// dotted keys like `"extend.path"` (which Go's viper splits on `.` and matches
// case-insensitively before decoding).
function unsafeExtendReason(raw: string): string | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(raw);
  } catch {
    return "unparseable TOML";
  }
  const walk = (table: Record<string, unknown>, prefix: readonly string[]): boolean => {
    for (const [key, value] of Object.entries(table)) {
      const parts = [...prefix, ...key.toLowerCase().split(".")];
      const joined = parts.join(".");
      const isTable = value !== null && typeof value === "object" && !Array.isArray(value);
      if (joined === "extend") {
        if (!isTable) return true;
        if (walk(value as Record<string, unknown>, parts)) return true;
        continue;
      }
      if (joined === "extend.path" || joined.startsWith("extend.path.")) {
        if (value !== "") return true;
        continue;
      }
      if (isTable && walk(value as Record<string, unknown>, parts)) return true;
    }
    return false;
  };
  return walk(parsed, []) ? "uses [extend] path" : null;
}

export function hasUnsafeExtendPath(raw: string): boolean {
  return unsafeExtendReason(raw) !== null;
}

// Reads the first root gitleaks config file when it is a regular file inside
// the repo under the size cap and does not use `[extend] path`. If the first
// root entry fails validation, returns null with a note rather than falling through.
export async function readSafeGitleaksConfig(repoDir: string): Promise<{ config: string | null; note: string | null }> {
  for (const name of GITLEAKS_CONFIG_NAMES) {
    let stat;
    try {
      stat = await fs.lstat(path.join(repoDir, name));
    } catch {
      continue;
    }
    if (stat.isDirectory()) continue;
    try {
      const raw = await readRepoFile(repoDir, name, GITLEAKS_CONFIG_MAX_BYTES);
      const unsafe = unsafeExtendReason(raw);
      if (unsafe !== null) {
        return { config: null, note: `repository ${name} ignored (${unsafe}); using default rules` };
      }
      return { config: raw, note: null };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { config: null, note: `repository ${name} ignored (${reason}); using default rules` };
    }
  }
  return { config: null, note: null };
}

/**
 * Mirror the changed files into a temp tree, preserving their
 * relative paths, so one gitleaks run covers exactly the change.
 *
 * Hardlinked rather than copied: the scan is read-only, so this costs a
 * directory entry per file instead of the bytes. Falls back to a copy when
 * link() refuses (cross-device, or a filesystem without hardlinks).
 *
 * Paths that do not exist in the working tree are skipped, not fatal: a
 * path list can include deletions and the old side of renames, neither of
 * which is present.
 */
export async function stageChangedFiles(
  repoDir: string,
  changedPaths: string[],
  tempRoot: string,
): Promise<StagedTree> {
  const dir = await fs.mkdtemp(path.join(tempRoot, "openqodex-gitleaks-src-"));
  const createdDirs = new Set<string>([dir]);
  let fileCount = 0;
  let stagedIgnore = false;
  for (const rel of changedPaths) {
    // Never let a changed path escape the staging root. A "../" in a
    // changed path would otherwise write outside the temp tree.
    const normalized = path.normalize(rel);
    if (path.isAbsolute(normalized) || normalized.split(path.sep)[0] === "..") {
      continue;
    }
    const src = path.join(repoDir, normalized);
    const dest = path.join(dir, normalized);
    try {
      // Only a regular file inside the repo with no link on the way. A symlink
      // at a changed path, or a symlinked directory on the way, pointing at a
      // file elsewhere on the machine would otherwise get that target copied
      // into the staging tree, scanned, and any secret in it reported as a
      // finding on the link's own repo-relative path.
      if (!noLinkOnTheWay(repoDir, normalized)) continue;
      const checked = await repoFileOrReason(repoDir, normalized, Number.MAX_SAFE_INTEGER);
      if ("reason" in checked) continue;
      const parent = path.dirname(dest);
      if (!createdDirs.has(parent)) {
        await fs.mkdir(parent, { recursive: true });
        createdDirs.add(parent);
      }
      try {
        await fs.link(src, dest);
      } catch {
        await fs.copyFile(src, dest);
      }
      fileCount += 1;
      if (normalized === ".gitleaksignore") stagedIgnore = true;
    } catch {
      // Absent from the working tree (deletion, rename source) or unreadable.
      continue;
    }
  }

  // .gitleaksignore is resolved relative to the scanned source, so it
  // has to travel with the staged files rather than be pointed at. Always
  // remove any staged copy first (for example if .gitleaksignore was itself
  // in changedPaths) so an oversized ignore file cannot bypass the cap and
  // writing never mutates the repository's hardlinked inode.
  const ignoreDest = path.join(dir, ".gitleaksignore");
  await fs.rm(ignoreDest, { force: true }).catch(() => undefined);
  let wroteIgnore = false;
  try {
    const ignoreText = await readRepoFile(repoDir, ".gitleaksignore", GITLEAKS_CONFIG_MAX_BYTES);
    await fs.writeFile(ignoreDest, ignoreText, "utf8");
    wroteIgnore = true;
  } catch {
    // No safe ignore file. Fine.
  }
  if (stagedIgnore && !wroteIgnore) fileCount = Math.max(0, fileCount - 1);

  return { dir, fileCount };
}

type GitleaksReportEntry = {
  Description?: unknown;
  StartLine?: unknown;
  EndLine?: unknown;
  File?: unknown;
  RuleID?: unknown;
  Secret?: unknown;
};

// `secrets` are redacted from each message before it is trimmed, so a cut
// can never leave the first part of a secret behind.
export function parseGitleaksJson(json: string, repoDir: string, secrets: string[] = []): StaticFinding[] {
  if (!json.trim()) return [];
  const parsed = JSON.parse(json);
  if (!Array.isArray(parsed)) return [];
  const repoDirNormalized = repoDir.endsWith(path.sep)
    ? repoDir
    : repoDir + path.sep;
  const out: StaticFinding[] = [];
  for (const raw of parsed as GitleaksReportEntry[]) {
    if (!raw || typeof raw !== "object") continue;
    const file = typeof raw.File === "string" ? raw.File : "";
    if (!file) continue;
    // Gitleaks emits absolute paths when --source is absolute. Strip
    // the source prefix so file_path is repo-relative and lines up
    // with DiffCoverage.
    const relPath = file.startsWith(repoDirNormalized)
      ? file.slice(repoDirNormalized.length)
      : file;
    const lineStart = numberOrZero(raw.StartLine);
    const lineEnd = Math.max(lineStart, numberOrZero(raw.EndLine) || lineStart);
    const ruleId = typeof raw.RuleID === "string" ? raw.RuleID : "secret";
    const description =
      typeof raw.Description === "string" ? raw.Description : "Potential secret";
    if (lineStart <= 0) continue;
    out.push({
      source: "gitleaks",
      ruleId,
      filePath: relPath,
      lineStart,
      lineEnd,
      severity: "high",
      message: trimMessage(redactSecrets(description, secrets)),
      reference: null,
    });
  }
  return out;
}

// The matched secret of every report entry, for in-memory redaction only.
export function parseGitleaksSecrets(json: string): string[] {
  if (!json.trim()) return [];
  const parsed = JSON.parse(json);
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const raw of parsed as GitleaksReportEntry[]) {
    if (raw && typeof raw === "object" && typeof raw.Secret === "string" && raw.Secret) {
      out.push(raw.Secret);
    }
  }
  return out;
}

function numberOrZero(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.floor(v);
  return 0;
}

function trimMessage(m: string): string {
  const collapsed = m.replace(/\s+/g, " ").trim();
  return collapsed.length > 500 ? collapsed.slice(0, 497) + "..." : collapsed;
}
