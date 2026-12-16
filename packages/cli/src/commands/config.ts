// `openqodex config`: prints both config files (the project config in the
// repository and the machine config in ~/.openqodex/config.yaml) with the
// source of each value.
// `openqodex config migrate [--write]`: the rewrite of the repo's config
// that the CONFIG_CHANGES table of the core package asks for (renamed keys,
// removed keys, the 0.1.0 root file moved into .openqodex/). Without
// --write it prints the changes and the file as it would be, and writes
// nothing. Comments are kept, and a rewrite that would change what the
// config does is refused.
import { join } from "node:path";
import { parseDocument } from "yaml";
import {
  CONFIG_FILE,
  CONFIG_MAX_BYTES,
  OpenQodexError,
  applyMigration,
  entryLabel,
  findRepoRoot,
  loadConfig,
  planMigration,
  readRepoFile,
  telemetryValue,
} from "@openqodex/core";
import { openqodexHome } from "@openqodex/scanners";
import { EXIT_OK } from "../exit-codes.js";
import { parseFlags } from "../flags.js";
import { personalWebOff } from "../reviewers/settings.js";
import { noteSub } from "../telemetry/dispatch.js";
import { readUserConfig } from "../user-config.js";
import { userSettings, type Setting } from "./doctor.js";

const USAGE = "usage: openqodex config [migrate [--write]] [--cwd <dir>]";

function out(line = ""): void {
  process.stdout.write(`${line}\n`);
}

function projectRows(repoRoot: string, configFlag?: string): { header: string; rows: Setting[]; warnings: string[] } {
  const loaded = loadConfig(repoRoot, configFlag, { runtimeVersion: __OPENQODEX_VERSION__ });
  const c = loaded.config;
  const raw = loaded.path === null ? null : readRepoFile(repoRoot, loaded.path, CONFIG_MAX_BYTES);
  const doc = raw === null ? null : parseDocument(raw);
  const reviewBlock = doc !== null && doc.has("pr_review") && !doc.has("review") ? "pr_review" : "review";
  const has = (...path: string[]): boolean => doc !== null && doc.errors.length === 0 && doc.hasIn(path);
  const src = (...path: string[]): string => (has(...path) ? "project config" : "default");
  const reviewSrc = (...path: string[]): string => src(reviewBlock, ...path);
  const list = (items: readonly string[]): string => (items.length === 0 ? "none" : items.join(", "));
  const webOff = personalWebOff(openqodexHome());

  const rows: Setting[] = [
    {
      key: "review.reviewers",
      value: c.reviewers === undefined ? "auto" : c.reviewers.length === 0 ? "auto (empty list)" : c.reviewers.map(entryLabel).join("; "),
      source: reviewSrc("reviewers"),
    },
    ...(c.sideBySide !== undefined
      ? [{ key: "review.side_by_side", value: c.sideBySide.map(entryLabel).join("; "), source: reviewSrc("side_by_side") }]
      : []),
    {
      key: "review.reviewer_web",
      value: c.reviewerWeb === false || webOff ? "off" : "on",
      source: has(reviewBlock, "reviewer_web") ? "project config" : webOff ? "machine config: retired reviewer_web" : "default",
    },
    { key: "review.severity_threshold", value: c.severityThreshold, source: reviewSrc("severity_threshold") },
    { key: "review.block_on_severity", value: c.blockOnSeverity ?? "null", source: reviewSrc("block_on_severity") },
    { key: "review.stages", value: String(c.stages), source: reviewSrc("stages") },
    { key: "review.deep", value: String(c.deep === true), source: reviewSrc("deep") },
    { key: "review.default_base", value: c.defaultBase ?? "null", source: reviewSrc("default_base") },
    { key: "review.paths.exclude", value: list(c.exclude), source: reviewSrc("paths", "exclude") },
    { key: "review.disabled_rules", value: list(c.disabledRules), source: reviewSrc("disabled_rules") },
    { key: "review.include_fixtures", value: String(c.includeFixtures), source: reviewSrc("include_fixtures") },
    { key: "review.instructions_files", value: list(c.instructionsFiles ?? []), source: reviewSrc("instructions_files") },
    { key: "review.pr_comment", value: c.prComment === false ? "off" : "on", source: reviewSrc("pr_comment") },
    { key: "scanners.disable", value: list(c.disabledScanners), source: src("scanners", "disable") },
    { key: "scanners.custom", value: c.custom.length === 0 ? "none" : c.custom.map((s) => s.name).join(", "), source: src("scanners", "custom") },
    { key: "graph.enabled", value: String(c.graph.enabled), source: src("graph", "enabled") },
    {
      key: "openqodex_telemetry",
      value: has("openqodex_telemetry") ? (telemetryValue(doc!.get("openqodex_telemetry")) === "on" ? "1" : "0") : "1",
      source: src("openqodex_telemetry"),
    },
  ];
  const header = loaded.path !== null ? loaded.path : `${join(repoRoot, CONFIG_FILE)} (not found, defaults in use)`;
  return { header, rows, warnings: loaded.warnings };
}

function printSection(title: string, header: string, rows: Setting[], warnings: string[]): void {
  out(`${title}  ${header}`);
  const width = Math.max(...rows.map((r) => r.key.length), 20);
  for (const r of rows) out(`  ${r.key.padEnd(width)}  ${r.value} (${r.source})`);
  for (const w of warnings) out(`  ${w}`);
}

export async function run(args: string[]): Promise<number> {
  const { global, bools, positionals } = parseFlags(args, { bools: ["--write"], positionals: 1, globals: ["--cwd", "--config"] });
  const sub = positionals[0];
  if (sub === undefined) {
    if (bools.has("--write")) throw new OpenQodexError(`--write goes with config migrate\n${USAGE}`);
    let repoRoot: string | null = null;
    try {
      repoRoot = await findRepoRoot(global.cwd);
    } catch {
      // Outside a git repository: still show the machine config.
    }
    if (repoRoot === null) {
      out("Project config  not in a git repository");
    } else {
      const proj = projectRows(repoRoot, global.config);
      printSection("Project config", proj.header, proj.rows, proj.warnings);
    }
    out();
    const home = openqodexHome();
    const machine = userSettings(home, process.env, repoRoot);
    const exists = readUserConfig(home).raw !== null;
    printSection("Machine config", exists ? machine.file : `${machine.file} (not found, defaults in use)`, machine.values, machine.warnings);
    return EXIT_OK;
  }
  if (sub !== "migrate") throw new OpenQodexError(`unknown: ${sub}\n${USAGE}`);
  noteSub("migrate");
  const repoRoot = await findRepoRoot(global.cwd);
  const m = planMigration(repoRoot);
  if (m.file === null) {
    out("No config file in this repository: nothing to migrate.");
    return EXIT_OK;
  }
  if (m.text === null) {
    out(`${m.file} needs no change.`);
    return EXIT_OK;
  }
  out(`${m.file}:`);
  for (const change of m.changes) out(`  ${change}`);
  if (!bools.has("--write")) {
    out();
    out(`${m.target} would read:`);
    for (const line of m.text.replace(/\n$/, "").split("\n")) out(`  ${line}`);
    out();
    out("Nothing was written. To write it: openqodex config migrate --write");
    return EXIT_OK;
  }
  applyMigration(repoRoot, m);
  out(m.target === m.file ? `Wrote ${m.target}.` : `Wrote ${m.target} and removed ${m.file}.`);
  return EXIT_OK;
}
