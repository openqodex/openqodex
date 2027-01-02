// `openqodex doctor [--install [--all-scanners [--require-all]]] [--json]`:
// what this machine has, what each scanner needs, which scanners this
// repository's files call for and why, and where OpenQodex keeps its files.
// Installs nothing unless --install is given, and then waits for every
// install: inside a repository the scanners its files call for (the
// selector a review uses, over every tracked and untracked file, less the
// config's excludes and disabled scanners); outside one, or with
// --all-scanners, every scanner this machine supports. --require-all, for
// an image build, then checks every scanner (checkScanners): each must be
// installed at its pinned version with its runtime and report its check
// case's finding; one stderr line per missing scanner, and exit 2.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { join, relative, resolve } from "node:path";
import { OpenQodexError, REVIEWER_SPECS, autoOrderText, canonicalJson, entryLabel, findRepoRoot, getChange, highEffortNote, loadConfig, telemetryValue } from "@openqodex/core";
import type { ToolStatus } from "@openqodex/core";
import { checkScanners, choiceLine, downloadsFor, installTools, openqodexHome, repoInventory, selectScanners, toolchainHash, toolsDir, toolStatuses, trustState } from "@openqodex/scanners";
import type { PreinstallResult, ScannerChoice } from "@openqodex/scanners";
import { EXIT_OK, EXIT_TOOL_FAILED } from "../exit-codes.js";
import { removeDiffs } from "../pipeline.js";
import { parseFlags } from "../flags.js";
import { progress } from "../pipeline.js";
import type { ReviewerDriver } from "@openqodex/review";
import type { Config, ReviewerEntry } from "@openqodex/core";
import { listReadiness } from "../reviewers/list.js";
import { SWITCHED, allowedReviewers, machineDrivers } from "../reviewers/allowed.js";
import { personalWebOff, projectFile, retiredReviewerWarning } from "../reviewers/settings.js";
import { invalidGitLabHostsWarning, invalidPrCommentWarning, parseGitLabHosts, parsePrCommentValue, projectKeysWarning, readUserConfig, unknownKeysWarning } from "../user-config.js";
import { statusLines } from "./update.js";
import { machineProviders } from "../providers.js";
import { CI_MARKERS, TEST_MARKERS } from "../telemetry/config.js";
import { telemetryStatus } from "../telemetry/dispatch.js";

const run$ = promisify(execFile);

async function gitVersion(): Promise<string | null> {
  try {
    const { stdout } = await run$("git", ["--version"]);
    return stdout.trim().replace(/^git version /, "");
  } catch {
    return null;
  }
}

type Report = {
  node: string;
  git: string | null;
  repo: string | null;
  config: string;
  scanners: ToolStatus[];
  // In a repository whose config loads: each scanner, whether its files call
  // for it, and why or why not, one line each.
  selection: { scanner: string; wanted: boolean; line: string }[] | null;
  // What --install installs here: the scanners the repository calls for
  // that download a tool, or null for every scanner.
  downloads: string[] | null;
  // sha256 of the pinned scanner table and its lock files: with
  // `downloads`, what a cache of the tools folder is keyed on.
  toolchain: string;
  custom: { name: string; source: string; trust: string }[];
  // In a repository whose config loads: the project's reviewer list, each
  // entry and whether it can start on this machine, and the web tools.
  // `entries` is null when the file lists none (auto). `side_by_side`:
  // review.side_by_side, each seat and whether it can start; left out when
  // the file has none.
  reviewers: Reviewers | null;
  home: string;
  settings: { file: string; values: Setting[]; warnings: string[] };
  update: string[];
  // Whether the anonymous usage data is on here, and the switch that decided.
  telemetry: { on: boolean; why: string };
  // With --check-change or --base: how many changed files remain after
  // review.paths.exclude, or null when the change could not be measured.
  change?: { files: number } | null;
  // With --require-all: every scanner checked after the install.
  required?: PreinstallResult;
};

export type Setting = { key: string; value: string; source: string };
type ReviewerRow = ReviewerEntry & { ready: boolean; line: string };
type Reviewers = { web: "on" | "off"; entries: ReviewerRow[] | null; side_by_side?: ReviewerRow[] | null };

// The Reviewers block of doctor's text. With review.side_by_side: each
// seat, the seats that share one login, and the list that stands in for a
// seat that cannot review. Without it: the list, as before.
export function reviewerLines(r: Reviewers, configFile?: string | null): string[] {
  const lines: string[] = [];
  const seats = r.side_by_side ?? null;
  if (seats !== null) {
    lines.push("", "Reviewers  side by side");
    seats.forEach((e, i) => lines.push(`  Seat ${i + 1}. ${entryLabel(e)}: ${e.line}`));
    const tools = [...new Set(seats.flatMap((e) => (e.tool === undefined ? [] : [e.tool])))];
    for (const tool of tools) {
      const at = seats.flatMap((e, i) => (e.tool === tool ? [i + 1] : []));
      if (at.length < 2) continue;
      const label = REVIEWER_SPECS.find((s) => s.name === tool)?.label ?? tool;
      lines.push(`  Seats ${at.slice(0, -1).join(", ")} and ${at.at(-1)} use one ${label} login. They share its limits.`);
    }
    const standIns = r.entries ?? [];
    if (standIns.length === 0) lines.push("  Takes over when a seat cannot review: none");
    else {
      lines.push("  Takes over when a seat cannot review, tried in order:");
      standIns.forEach((e, i) => lines.push(`    ${i + 1}. ${entryLabel(e)}: ${e.line}`));
    }
  } else if (r.entries === null) lines.push("", `Reviewers  none listed in the project's config: ${autoOrderText()}`);
  else {
    lines.push("", "Reviewers  the project's list, tried top to bottom");
    r.entries.forEach((e, i) => lines.push(`  ${i + 1}. ${entryLabel(e)}: ${e.line}`));
  }
  lines.push(`  reviewer_web: ${r.web}`);
  const high = highEffortNote([...(r.side_by_side ?? []), ...(r.entries ?? [])], configFile);
  if (high !== null) lines.push(`  ${high}`);
  return lines;
}

// The project's reviewer list and side by side set, each entry and whether
// it can start on this machine, and the web tools.
export async function reviewerRows(config: Pick<Config, "reviewers" | "sideBySide" | "reviewerWeb">, drivers: readonly ReviewerDriver[], repo: string): Promise<Reviewers> {
  const listed = config.reviewers;
  const set = config.sideBySide;
  const seats = set?.length ?? 0;
  // The seats, then the list, in one check, so a tool both name is checked
  // once. A seat needs no consent; a stand-in, or an entry below the first
  // of a plain list, does.
  const all = await listReadiness([...(set ?? []), ...(listed ?? [])], drivers, repo, (i) => (set === undefined ? i === 0 : i < seats));
  const shown = (row: { entry: ReviewerEntry; version: string | null; line: string }): ReviewerRow => ({ ...row.entry, ready: row.version !== null, line: row.line });
  // The review never hands a seat's own entry to another seat (runSeats).
  const taken = new Set((set ?? []).map((e) => canonicalJson(e)));
  const standIn = (row: (typeof all)[number]): ReviewerRow => (taken.has(canonicalJson(row.entry)) ? { ...row.entry, ready: false, line: "never takes over: a seat already reviews with it" } : shown(row));
  return { web: config.reviewerWeb === false || personalWebOff(openqodexHome()) ? "off" : "on", entries: listed === undefined ? null : all.slice(seats).map(standIn), ...(set === undefined ? {} : { side_by_side: all.slice(0, seats).map(shown) }) };
}

// Each key of the user config with the value in force and where it comes
// from: the environment, the file, or the default. The reviewer keys it held
// up to 0.23.0 are named in a warning: the project's file holds them now.
export function userSettings(home: string, env: NodeJS.ProcessEnv, repo: string | null): Report["settings"] {
  const config = readUserConfig(home);
  const file = "machine config";
  const warnings: string[] = [];
  if (config.error !== null) warnings.push(`${config.error}: updates are off until it is fixed`);
  const unknown = unknownKeysWarning(config);
  if (unknown !== null) warnings.push(unknown);
  const project = projectFile(repo);
  const misplaced = config.error === null ? projectKeysWarning(config, repo !== null ? join(repo, project.file) : project.file) : null;
  if (misplaced !== null) warnings.push(...misplaced.split("\n"));
  const badPrComment = invalidPrCommentWarning(config);
  if (badPrComment !== null) warnings.push(badPrComment);
  const badGitLabHosts = invalidGitLabHostsWarning(config);
  if (badGitLabHosts !== null) warnings.push(badGitLabHosts);
  const retired = config.error === null ? retiredReviewerWarning(config, project) : null;
  if (retired !== null) warnings.push(...retired.split("\n"));
  const v = config.values;
  const set = (value: unknown): boolean => value !== undefined && value !== null;
  const onOff = (value: unknown): "on" | "off" | null => (value === "on" || value === true ? "on" : value === "off" || value === false ? "off" : null);

  let update: Setting;
  if (env.CI !== undefined && env.CI !== "") update = { key: "update", value: "off", source: "CI is set" };
  else if (env.OPENQODEX_OFFLINE === "1") update = { key: "update", value: "off", source: "OPENQODEX_OFFLINE=1" };
  else if (env.OPENQODEX_AUTO_UPDATE === "0") update = { key: "update", value: "off", source: "OPENQODEX_AUTO_UPDATE=0" };
  else if (config.error !== null) update = { key: "update", value: "off", source: `${file} cannot be used` };
  else if (!set(v.update)) update = { key: "update", value: "on", source: "default" };
  else update = { key: "update", value: onOff(v.update) ?? "off", source: onOff(v.update) === null ? `${file}: ${String(v.update)} is neither on nor off` : file };

  const skip = !set(v.skip_version) ? { key: "skip_version", value: "none", source: "default" } : { key: "skip_version", value: String(v.skip_version), source: file };

  const ciPrMarker = CI_MARKERS.find((m) => {
    const val = env[m];
    return val !== undefined && val !== "" && val !== "0" && val.toLowerCase() !== "false";
  });
  let prComment: Setting;
  if (ciPrMarker !== undefined) prComment = { key: "pr_comment", value: "off", source: `environment: ${ciPrMarker}` };
  else if (env.OPENQODEX_OFFLINE === "1") prComment = { key: "pr_comment", value: "off", source: "environment: OPENQODEX_OFFLINE=1" };
  else if (config.error !== null) prComment = { key: "pr_comment", value: "off", source: `${file} cannot be used` };
  else if (!set(v.pr_comment)) prComment = { key: "pr_comment", value: "on", source: "default" };
  else {
    const parsed = parsePrCommentValue(v.pr_comment);
    prComment =
      parsed === "on" || parsed === "off"
        ? { key: "pr_comment", value: parsed, source: file }
        : { key: "pr_comment", value: "off", source: `${file}: ${String(v.pr_comment)} is neither on nor off` };
  }

  const ciMarker = CI_MARKERS.find((m) => env[m] !== undefined);
  const testMarker = TEST_MARKERS.find((m) => env[m] !== undefined);
  const envTelemetry = env.OPENQODEX_TELEMETRY;
  const envTelemetryOn = envTelemetry !== undefined && ["1", "on", "true"].includes(envTelemetry.trim().toLowerCase());
  let telemetry: Setting;
  if (envTelemetry !== undefined && !envTelemetryOn) {
    telemetry = { key: "openqodex_telemetry", value: "0", source: "environment: OPENQODEX_TELEMETRY" };
  } else if (env.DO_NOT_TRACK !== undefined && env.DO_NOT_TRACK !== "" && !["0", "false"].includes(env.DO_NOT_TRACK.trim().toLowerCase())) {
    telemetry = { key: "openqodex_telemetry", value: "0", source: "environment: DO_NOT_TRACK" };
  } else if (env.OPENQODEX_OFFLINE === "1") {
    telemetry = { key: "openqodex_telemetry", value: "0", source: "environment: OPENQODEX_OFFLINE=1" };
  } else if (ciMarker !== undefined) {
    telemetry = { key: "openqodex_telemetry", value: "0", source: `environment: ${ciMarker}` };
  } else if (testMarker !== undefined) {
    telemetry = { key: "openqodex_telemetry", value: "0", source: `environment: ${testMarker}` };
  } else if (config.error !== null) {
    telemetry = { key: "openqodex_telemetry", value: "0", source: `${file} cannot be used` };
  } else if (set(v.openqodex_telemetry)) {
    telemetry = { key: "openqodex_telemetry", value: telemetryValue(v.openqodex_telemetry) === "on" ? "1" : "0", source: file };
  } else if (envTelemetryOn) {
    telemetry = { key: "openqodex_telemetry", value: "1", source: "environment: OPENQODEX_TELEMETRY" };
  } else {
    telemetry = { key: "openqodex_telemetry", value: "1", source: "default" };
  }

  const mp = machineProviders({ home, account: userInfo().homedir }, env);
  let providers: Setting;
  if (env.OPENQODEX_PROVIDERS === "0") {
    providers = { key: "providers", value: "off", source: "environment: OPENQODEX_PROVIDERS=0" };
  } else if (!mp.trust.ok) {
    providers = { key: "providers", value: "none", source: `the home ${mp.trust.why}` };
  } else if (mp.fileProblem !== null) {
    providers = { key: "providers", value: "none", source: `${file}: ${mp.fileProblem}` };
  } else if (mp.definitions.size > 0 || mp.problems.size > 0) {
    const names = [...mp.definitions.keys(), ...[...mp.problems.keys()].map((k) => `${k} (invalid)`)];
    providers = { key: "providers", value: names.join(", "), source: file };
  } else {
    providers = { key: "providers", value: "none", source: "default" };
  }

  let gitlabHosts: Setting | null = null;
  if (config.error === null && set(v.gitlab_hosts)) {
    const parsedHosts = parseGitLabHosts(v.gitlab_hosts);
    gitlabHosts =
      parsedHosts.hosts.length > 0
        ? { key: "gitlab_hosts", value: parsedHosts.hosts.join(", "), source: file }
        : { key: "gitlab_hosts", value: "none", source: parsedHosts.invalid.length > 0 ? `${file}: invalid` : file };
  }

  const values: Setting[] = [update, skip, prComment, ...(gitlabHosts !== null ? [gitlabHosts] : []), telemetry, providers];
  if (SWITCHED.length > 0) {
    // The switch as a review reads it: from the trusted home only.
    const allowed = allowedReviewers();
    values.push(
      !allowed.trust.ok
        ? { key: "allow_reviewers", value: "none", source: allowed.trust.parent !== undefined ? `parent folder ${allowed.trust.parent} ${allowed.trust.why}` : `the home ${allowed.trust.why}` }
        : allowed.on.size > 0
          ? { key: "allow_reviewers", value: [...allowed.on].join(", "), source: file }
          : { key: "allow_reviewers", value: "none", source: "default" },
    );
  }
  return { file: config.path, values, warnings };
}

const STATE_WORDS: Record<ToolStatus["state"], string> = {
  ready: "ready",
  will_install: "installs on first use",
  needs_runtime: "needs a runtime",
  installing: "installing",
  unsupported: "not available on this machine",
};

function text(r: Report, configFile?: string | null): string {
  const width = Math.max(...r.scanners.map((s) => s.scanner.length), 10);
  const lines = [
    `Node        ${r.node}`,
    `git         ${r.git ?? "not found; install git"}`,
    `repository  ${r.repo ?? "not in a git repository"}`,
    `config      ${r.config}`,
    `home        ${r.home}`,
    "",
    "Scanners",
    ...r.scanners.map((s) => {
      const detail = s.detail ? `: ${s.detail}` : "";
      return `  ${s.scanner.padEnd(width)}  ${s.version.padEnd(10)}  ${STATE_WORDS[s.state]}${detail}`;
    }),
  ];
  if (r.selection !== null) {
    const needed = r.selection.filter((s) => s.wanted);
    const idle = r.selection.filter((s) => !s.wanted).map((s) => s.scanner);
    lines.push("", "This repository needs");
    for (const s of needed) lines.push(`  ${s.line}`);
    if (needed.length === 0) lines.push("  no scanner");
    if (idle.length > 0) lines.push(`Not needed here: ${idle.join(", ")}`);
  }
  if (r.custom.length > 0) {
    lines.push("", "Custom scanners");
    for (const c of r.custom) lines.push(`  ${c.name}  ${c.source}  ${c.trust}`);
  }
  if (r.reviewers !== null) lines.push(...reviewerLines(r.reviewers, configFile));
  lines.push("", `Your settings  ${r.settings.file}`);
  for (const s of r.settings.values) lines.push(`  ${s.key.padEnd(20)}  ${s.value} (${s.source})`);
  for (const w of r.settings.warnings) lines.push(`  ${w}`);
  lines.push("", "Updates", ...r.update.map((l) => `  ${l}`));
  lines.push("", `telemetry   ${r.telemetry.on ? "on" : `off (${r.telemetry.why})`}`);
  if (r.change !== undefined) {
    const summary = r.change === null ? "could not be measured" : `${r.change.files} ${r.change.files === 1 ? "file" : "files"}`;
    lines.push(`change      ${summary}`);
  }
  if (r.required) {
    const ready = r.required.tools.filter((t) => t.ok).length;
    lines.push("", "Required scanners", r.required.ok ? `  all ${ready} ready, each tool reported its check case` : `  ${ready} ready, ${r.required.missing.length} missing (listed on stderr)`);
  }
  const waiting = r.scanners.filter((s) => s.state === "will_install" && (r.downloads === null || r.downloads.includes(s.scanner)));
  if (waiting.length > 0) {
    lines.push(
      "",
      r.downloads === null
        ? "To install every scanner now: npx openqodex doctor --install"
        : "To install what this repository needs now: npx openqodex doctor --install",
    );
  }
  return `${lines.join("\n")}\n`;
}

export async function run(args: string[]): Promise<number> {
  const { global, bools, values } = parseFlags(args, {
    bools: ["--install", "--all-scanners", "--json", "--require-all", "--check-change"],
    values: ["--base"],
  });
  const base = values.get("--base");
  const checkChange = bools.has("--check-change") || base !== undefined;
  if (bools.has("--install") && global.noInstall) {
    throw new OpenQodexError("--install cannot be used with --offline or --no-install");
  }
  if (bools.has("--all-scanners") && !bools.has("--install")) {
    throw new OpenQodexError("--all-scanners goes with --install");
  }
  if (bools.has("--require-all") && !(bools.has("--install") && bools.has("--all-scanners"))) {
    throw new OpenQodexError("--require-all goes with --install --all-scanners");
  }
  const git = await gitVersion();

  // A folder or config the developer named that does not work is an input
  // error: the table is still printed, and the exit code is 2.
  let inputError = false;
  let repo: string | null = null;
  if (values.has("--cwd") && !statSync(global.cwd, { throwIfNoEntry: false })?.isDirectory()) {
    inputError = true;
  } else {
    try {
      repo = await findRepoRoot(global.cwd);
    } catch {
      // not in a repository is fine for doctor
    }
  }

  let configLine = inputError ? `folder not found: ${global.cwd}` : "no repository, defaults in use";
  let configFile: string | null = null;
  const custom: Report["custom"] = [];
  let reviewers: Report["reviewers"] = null;
  let choices: ScannerChoice[] | null = null;
  let change: { files: number } | null | undefined = checkChange ? null : undefined;
  if (repo !== null) {
    try {
      const loaded = loadConfig(repo, global.config, { runtimeVersion: __OPENQODEX_VERSION__ });
      configFile = loaded.path === null ? null : relative(resolve(repo), resolve(loaded.path));
      choices = selectScanners({ repoDir: repo, paths: await repoInventory(repo, loaded.config), config: loaded.config });
      const n = loaded.config.custom.length;
      configLine = loaded.path === null ? "no config, defaults in use" : `ok, ${n} custom scanner${n === 1 ? "" : "s"}`;
      reviewers = await reviewerRows(loaded.config, machineDrivers(), repo);
      if (loaded.warnings.length > 0) configLine += ` (${loaded.warnings.join("; ")})`;
      if (checkChange) {
        try {
          const inspected = await getChange({
            repoRoot: repo,
            scope: base !== undefined ? { base } : {},
            exclude: loaded.config.exclude,
            defaultBase: loaded.config.defaultBase,
          });
          try {
            change = { files: inspected.files.length };
          } finally {
            removeDiffs(inspected);
          }
        } catch {
          change = null;
        }
      }
      for (const row of n > 0 ? trustState(repo, loaded.config) : []) {
        const trust =
          row.state === "trusted"
            ? "trusted"
            : row.state === "changed"
              ? "changed since approval; run openqodex trust"
              : "not approved; run openqodex trust";
        custom.push({ name: row.entry.name, source: row.entry.source, trust });
      }
    } catch (error) {
      configLine = (error as Error).message;
      inputError = true;
    }
  }

  // Outside a repository, or with --all-scanners: every scanner, as before.
  // A --cwd that does not exist, or a repository whose config does not load
  // (its scanners.disable is unknown), installs nothing.
  const downloads = inputError ? [] : bools.has("--all-scanners") || repo === null ? null : choices === null ? [] : downloadsFor(choices);
  if (bools.has("--install") && downloads === null && repo === null && !bools.has("--all-scanners")) {
    progress(global)("Not in a git repository: installing every scanner. Run it inside a repository to install only what that repository needs.");
  }
  const installed = bools.has("--install") ? await installTools(downloads, progress(global)) : null;
  const required = bools.has("--require-all") ? await checkScanners({ installRoot: toolsDir(openqodexHome()), require: "all", onProgress: progress(global) }) : null;
  // The table always lists every scanner.
  const statuses = await toolStatuses();
  const scanners = installed === null ? statuses : statuses.map((s) => installed.find((i) => i.scanner === s.scanner) ?? s);
  const report: Report = {
    node: process.versions.node,
    git,
    repo,
    config: configLine,
    scanners,
    selection: choices === null ? null : choices.map((c) => ({ scanner: c.scanner, wanted: c.wanted, line: choiceLine(c) })),
    downloads,
    toolchain: toolchainHash(),
    custom,
    reviewers,
    home: openqodexHome(),
    settings: userSettings(openqodexHome(), process.env, repo),
    update: statusLines(openqodexHome()),
    telemetry: telemetryStatus(args),
    ...(change !== undefined ? { change } : {}),
    ...(required ? { required } : {}),
  };
  process.stdout.write(bools.has("--json") ? `${JSON.stringify(report, null, 2)}\n` : text(report, configFile));
  for (const line of required?.missing ?? []) process.stderr.write(`openqodex: missing: ${line}\n`);
  return git === null || inputError || (required !== null && !required.ok) ? EXIT_TOOL_FAILED : EXIT_OK;
}
