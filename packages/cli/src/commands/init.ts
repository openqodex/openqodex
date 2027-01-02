// `openqodex init`: installs OpenQodex into the developer's coding agents in
// one step. User scope by default, so one install works in every repo and the
// agent files stay out of the repo's git status; `--project` writes them into
// the repo for a team to commit. Inside a repo the plan also holds the git
// pre-push hook, the two team files in `.openqodex/` and the team review
// section, each on by default (--hook none and --no-repo leave them out). For
// every agent the plan also registers the code graph's MCP server, on by
// default too (--no-mcp leaves it out). It prints the whole plan, for the
// developer and for the team, and asks once.
// It ends with a review (init-review.ts) unless --no-review is given.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { CONFIG_FILE, CONFIG_MAX_BYTES, DEFAULT_CONFIG_YAML, REVIEWERS_SINCE, getChange, readRepoFile, FOLDER_CONFIG, INSTRUCTIONS_FILE, STATE_DIR, entryLabel, highEffortNote, hostReviewer, loadConfig, orList, parseConfig, proposedLabels, repoStat, reviewerLabel, safeGit, switchedLine, telemetryValue } from "@openqodex/core";
import type { BuiltinScanner, Config } from "@openqodex/core";
import { AGENT_NAMES, AGENTS, detectAgents, type AgentId } from "../agents/detect.js";
import { readText, sha256 } from "../agents/files.js";
import { Guard } from "../agents/guarded-fs.js";
import { claudeHome, codexHome, gooseHome } from "../agents/homes.js";
import { excludeLine, gitCommonDir, gitDirs, gitPath, inWorkTree, planRuleGitignore, planRuleGitignoreRemoval, planUnexclude, repoRootOf } from "../agents/git.js";
import { isTargetSetUp, planInstall, planMcpOff, planUninstall, type Action, type Ctx } from "../agents/plan.js";
import { withBoundary } from "../agents/lock.js";
import { loadRecord, saveRecord, serialize, type InstallRecord } from "../agents/record.js";
import { commitLines, INSTRUCTIONS_LINE, planRepoFiles, planRepoFilesRemoval, ROOT_CONFIG_NOTE } from "../agents/repo-folder.js";
import { clineCliData, legacyGlobalSectionTarget, targetsFor, TEAM_INSTRUCTION_FILE, teamSection, teamTargets, type Scope, type Target } from "../agents/targets.js";
import { runningContract } from "../contract.js";
import { prepareInInit } from "../prepare.js";
import { EXIT_OK, EXIT_TOOL_FAILED } from "../exit-codes.js";
import { hostAgent } from "@openqodex/review";
import { machineDrivers } from "../reviewers/allowed.js";
import { defaultReviewerList, detectCodexDefaultModel, fillReviewerDefaults, formatAutoFillNote, insertReviewerList, isCiEnvironment, needsReviewerFill } from "../reviewers/list.js";
import { launcherPath, launcherRunner, launcherUsers, oldLocks, openqodexHomeDir, planRuntime, planRuntimeRemoval, pruneRuntimes, removeOldLocks, staleRuntimes } from "../launcher.js";
import { clearHookChoice, planGitConfigHookRemoval, planGitHook, planGitHookRemovals, setHookChoice } from "./hook.js";
import { conventionHint } from "../instructions.js";
import { firstReviewLine, reviewAfterInit } from "./init-review.js";
import type { FirstReview } from "./init-review.js";
import { dispatch, permitId, record as recordEvent } from "../telemetry/dispatch.js";
import { reviewerReadiness, type Readiness, type ReadyReviewer } from "../review-run.js";
import { pruneHomeReceipts, staleReceipts } from "../receipts.js";
import { readUserConfig, userConfigPath } from "../user-config.js";
import { setUserKeys } from "../update/state.js";

type HookChoice = "pre-push" | "none";

// `mcp`: --mcp (true), --no-mcp (false), or neither (null).
type Flags = { agents: AgentId[]; project: boolean; yes: boolean; uninstall: boolean; dryRun: boolean; hook: HookChoice | null; noRepo: boolean; noReview: boolean; mcp: boolean | null };

const USAGE =
  "usage: openqodex init [--agent <claude-code|cursor|codex|cline|goose|all>]... [--project] [--hook <pre-push|none>] [--no-repo] [--mcp | --no-mcp] [--no-review] [--yes] [--uninstall] [--dry-run]";

// The one question init asks, after the whole plan.
const WRITE_QUESTION = "Write these files?";

function parseFlags(args: string[]): Flags | string {
  const flags: Flags = { agents: [], project: false, yes: false, uninstall: false, dryRun: false, hook: null, noRepo: false, noReview: false, mcp: null };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--project") flags.project = true;
    else if (arg === "--no-repo") flags.noRepo = true;
    else if (arg === "--no-review") flags.noReview = true;
    else if (arg === "--mcp") flags.mcp = true;
    else if (arg === "--no-mcp") flags.mcp = false;
    else if (arg === "--yes" || arg === "-y") flags.yes = true;
    else if (arg === "--uninstall") flags.uninstall = true;
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--hook" || arg.startsWith("--hook=")) {
      const value = arg === "--hook" ? args[++i] : arg.slice("--hook=".length);
      if (value !== "pre-push" && value !== "none") return `unknown hook: ${value ?? "(missing)"}. Choose pre-push or none.`;
      flags.hook = value;
    }    else if (arg === "--agent" || arg.startsWith("--agent=")) {
      const value = arg === "--agent" ? args[++i] : arg.slice("--agent=".length);
      if (value === "all") flags.agents.push(...AGENTS);
      else if ((AGENTS as readonly string[]).includes(value)) flags.agents.push(value as AgentId);
      else return `unknown agent: ${value ?? "(missing)"}. Choose claude-code, cursor, codex, cline, goose or all.`;
    } else return `unknown argument: ${arg}`;
  }
  flags.agents = AGENTS.filter((a) => flags.agents.includes(a));
  return flags;
}

function out(line = ""): void {
  process.stdout.write(`${line}\n`);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function interactive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function confirm(question: string): Promise<boolean> {
  const prompts = await import("@clack/prompts");
  const answer = await prompts.confirm({ message: question, initialValue: true });
  return !prompts.isCancel(answer) && answer === true;
}

// The agents to install into when detection found none; null when the
// developer cancels.
async function chooseAgents(): Promise<AgentId[] | null> {
  const prompts = await import("@clack/prompts");
  const answer = await prompts.multiselect<AgentId>({
    message: "No coding agent found on this machine. Which ones should OpenQodex install into?",
    options: AGENTS.map((a) => ({ value: a, label: AGENT_NAMES[a] })),
    required: true,
  });
  return prompts.isCancel(answer) ? null : AGENTS.filter((a) => answer.includes(a));
}

// Whether this repo gets the git pre-push hook: --hook, then the choice this
// repo (or another work tree sharing its git common dir) made before, then yes.
// `earlier`: the choice came from the record.
async function hookChoiceFor(s: Setup, record: InstallRecord): Promise<{ hook: HookChoice; earlier: boolean; commonDir: string | null }> {
  const commonDir = s.repoRoot !== null ? await gitCommonDir(s.repoRoot) : null;
  if (s.flags.hook !== null) return { hook: s.flags.hook, earlier: false, commonDir };
  const before = record.hookChoices.find((c) => c.repo === s.repoRoot);
  if (before) return { hook: before.hook, earlier: true, commonDir };
  if (commonDir !== null) {
    const byCommon = record.hookCommonDirs?.find((c) => c.commonDir === commonDir);
    if (byCommon) return { hook: byCommon.hook, earlier: true, commonDir };
    for (const c of record.hookChoices) {
      if ((await gitCommonDir(c.repo)) === commonDir) return { hook: c.hook, earlier: true, commonDir };
    }
  }
  return { hook: "pre-push", earlier: false, commonDir };
}

// Whether this repo gets the team review section: --no-repo, then the
// choice this repo made before, then yes. --yes takes the defaults only for
// what was never answered: it never undoes a recorded --no-repo.
function teamChoiceFor(s: Setup, record: InstallRecord): { write: boolean; earlier: boolean } {
  if (s.flags.noRepo) return { write: false, earlier: false };
  const before = record.teamChoices.find((c) => c.repo === s.repoRoot);
  return before ? { write: before.write, earlier: true } : { write: true, earlier: false };
}

function setTeamChoice(record: InstallRecord, repo: string, write: boolean): void {
  record.teamChoices = record.teamChoices.filter((c) => c.repo !== repo);
  record.teamChoices.push({ repo, write });
}

// Where the --no-mcp choice of this run is recorded: this machine in user
// scope, the repository in project scope.
function mcpKey(s: Setup): string | null {
  return s.flags.project ? s.repoRoot : null;
}

// Whether the plan registers the code graph's MCP server: --mcp or --no-mcp,
// then a --no-mcp recorded here before, then yes. --yes never undoes a
// recorded --no-mcp. `earlier`: the choice came from the record.
function mcpChoiceFor(s: Setup, record: InstallRecord): { on: boolean; earlier: boolean } {
  if (s.flags.mcp !== null) return { on: s.flags.mcp, earlier: false };
  const off = record.mcpOff.some((c) => c.repo === mcpKey(s));
  return { on: !off, earlier: off };
}

// Records --no-mcp; --mcp takes it out, which is the default, on.
function setMcpChoice(record: InstallRecord, key: string | null, on: boolean): void {
  record.mcpOff = record.mcpOff.filter((c) => c.repo !== key);
  if (!on) record.mcpOff.push({ repo: key });
}

function isMcp(t: Target): t is Extract<Target, { kind: "mcp-json" | "mcp-toml" }> {
  return t.kind === "mcp-json" || t.kind === "mcp-toml";
}

// The team section in the repo's CLAUDE.md and AGENTS.md, planned apart from
// the agents: it is the team's, not one agent's. A link on the way refuses
// both files with the reason.
// True when the repo's git ignore rules hide this untracked path: a section
// written there would never show in git status to be committed.
function ignoredByGit(repoRoot: string, path: string): boolean {
  return spawnSync("git", ["check-ignore", "-q", "--", path], { cwd: repoRoot }).status === 0;
}

function planTeam(s: Setup, record: InstallRecord): Action[] {
  const ctx: Ctx = { record, scope: s.scope, repoRoot: s.repoRoot, guard: s.guard };
  try {
    const actions: Action[] = [];
    const all = teamTargets(s.repoRoot!, s.version);
    const needed = new Set(s.agents.map((a) => join(s.repoRoot!, TEAM_INSTRUCTION_FILE[a])));
    const chosen = s.flags.uninstall ? all : all.filter((t) => present(t.path) || needed.has(t.path));
    for (const t of chosen) {
      if (!s.flags.uninstall && ignoredByGit(s.repoRoot!, t.path)) {
        actions.push({ verb: "skip", path: t.path, note: `team review section not written: ${relative(s.repoRoot!, t.path)} is in this repo's git ignore rules, so it could not be committed` });
        continue;
      }
      const a = s.flags.uninstall ? planUninstall(t, ctx) : planInstall(t, ctx);
      if (a) actions.push({ ...a, agent: undefined });
    }
    return actions;
  } catch (error) {
    return [{ verb: "refuse", failed: true, path: "-", note: `team review section not ${s.flags.uninstall ? "removed" : "written"}: ${message(error)}` }];
  }
}

// The scanners this repo will need, with one line each saying why: the
// selector a review uses, over every tracked and untracked file as a review
// sees them, less the config's excludes and the scanners it switches off.
// The files init itself just wrote are not the developer's code and call
// for nothing.
async function scannerPlan(repoRoot: string, written: string[] = []): Promise<{ downloads: BuiltinScanner[]; lines: string[] }> {
  const { choiceLine, downloadsFor, repoInventory, selectScanners } = await import("@openqodex/scanners");
  const { config } = loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ });
  const ours = new Set(written.map((p) => relative(repoRoot, p)));
  const paths = (await repoInventory(repoRoot, config)).filter((p) => !ours.has(p));
  const choices = selectScanners({ repoDir: repoRoot, paths, config });
  const downloads = downloadsFor(choices);
  return { downloads, lines: choices.filter((c) => downloads.includes(c.scanner)).map((c) => `  ${choiceLine(c)}`) };
}

// Starts the scanner installs this repo will need, outside any agent
// sandbox. The first review joins these downloads (init-review.ts). Never
// fails init: a review installs on first use anyway.
async function startScannerInstalls(repoRoot: string, written: string[]): Promise<void> {
  try {
    const { installToolsDetached } = await import("@openqodex/scanners");
    const plan = await scannerPlan(repoRoot, written);
    if (plan.downloads.length === 0) return;
    installToolsDetached(plan.downloads);
    out("Downloading the scanners this repo needs in the background:");
    for (const line of plan.lines) out(line);
  } catch (error) {
    process.stderr.write(`openqodex: could not start the scanner installs (${message(error)}); they install on first review instead\n`);
  }
}

// `init --dry-run`: the same lines, and nothing downloaded.
async function printScannerPlan(repoRoot: string): Promise<void> {
  try {
    const plan = await scannerPlan(repoRoot);
    if (plan.downloads.length === 0) {
      out("Scanners: none to download for this repo.");
      return;
    }
    out("Scanners init would download for this repo:");
    for (const line of plan.lines) out(line);
  } catch (error) {
    process.stderr.write(`openqodex: could not work out the scanners this repo needs (${message(error)})\n`);
  }
}

type Setup = {
  flags: Flags;
  agents: AgentId[];
  scope: Scope;
  home: string;
  oqHome: string;
  repoRoot: string | null;
  version: string;
  // Files this run wrote, so the closing review does not take init's own
  // files for the developer's change.
  written: string[];
  // Each written path's text before init wrote it, null when it was not there.
  before: Map<string, string | null>;
  // How the commands init prints start: the launcher by its full path, which
  // works with nothing on PATH, or in project scope the pinned npx form.
  runner: string;
  // The repository's git folders (none outside a repository): a file git
  // could stage lies outside them.
  gitFolders: string[];
  // Where init may write, and the repository whose links it never follows:
  // every write, rename and delete goes through it (guarded-fs.ts).
  guard: Guard;
  // The git hook and MCP choices this run planned, for the usage data.
  chosen?: { hook: HookChoice | null; mcp: boolean };
};

// Whether anything is at `path`, a link as itself.
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// One target per kind and path: two agents can share a project skill path
// (.agents/skills); the hook and the permission rules share settings.json.
function targetKey(t: Target): string {
  return `${t.kind} ${t.path}`;
}

// On uninstall, the agents that stay set up, so what they use stays. An
// agent counts by a target of its own: one no other agent of that scope
// writes (Codex and Cursor share the project skill) and, in this scope, no
// agent being removed writes either.
// `inScope`: agents not being removed, set up in this scope
// (isTargetSetUp). Read from disk and the record, so it holds on a
// teammate's machine with no record.
// `kept`: each target this run would remove that one of them writes too,
// with those agents.
// `inOtherScope`: inside a repository, the agents set up in the other
// scope for it, which use its team files and git hook too: only as this
// machine's record holds them, and user-scope agents only once a
// user-scope init ran in this repository (its team section choice).
// Worked out before anything is planned, while the record is as loaded.
type Staying = { inScope: AgentId[]; kept: Map<string, AgentId[]>; inOtherScope: AgentId[] };

function stayingSetup(s: Setup, record: InstallRecord, targets: Target[], args: { launcher: string; clineCli: boolean }): Staying {
  const touched = new Set(targets.map(targetKey));
  // Each agent's targets in `scope`, and whether a target is that agent's alone.
  const inScopeOf = (scope: Scope): { agent: AgentId; targets: Target[] }[] => {
    const runner = scope === "project" ? `npx -y openqodex@${s.version}` : launcherRunner(args.launcher);
    return AGENTS.map((agent) => ({ agent, targets: targetsFor({ agent, scope, home: s.home, repoRoot: s.repoRoot, version: s.version, runner, ...args }).targets }));
  };
  const alone = (all: { targets: Target[] }[]): ((t: Target) => boolean) => {
    const writers = new Map<string, number>();
    for (const t of all.flatMap((a) => a.targets)) writers.set(targetKey(t), (writers.get(targetKey(t)) ?? 0) + 1);
    return (t) => writers.get(targetKey(t)) === 1;
  };
  const here = inScopeOf(s.scope);
  const hereAlone = alone(here);
  const inScope: AgentId[] = [];
  const kept = new Map<string, AgentId[]>();
  for (const { agent, targets: mine } of here) {
    if (s.agents.includes(agent)) continue;
    if (!mine.some((t) => hereAlone(t) && !touched.has(targetKey(t)) && isTargetSetUp(t, record, s.scope, s.guard))) continue;
    inScope.push(agent);
    for (const t of mine.filter((t) => touched.has(targetKey(t)))) kept.set(targetKey(t), [...(kept.get(targetKey(t)) ?? []), agent]);
  }
  const other: Scope = s.scope === "user" ? "project" : "user";
  const forRepo = s.repoRoot !== null && (other === "project" || record.teamChoices.some((c) => c.repo === s.repoRoot));
  const there = forRepo ? inScopeOf(other) : [];
  const thereAlone = alone(there);
  const inOtherScope = there.filter(({ targets: theirs }) => theirs.some((t) => thereAlone(t) && isTargetSetUp(t, record, other, s.guard, "other"))).map((a) => a.agent);
  return { inScope, kept, inOtherScope };
}

// The note on what stays because these agents are still set up.
function stillSetUp(agents: string[]): string {
  return `${agents.join(" and ")} ${agents.length === 1 ? "is" : "are"} still set up and ${agents.length === 1 ? "uses" : "use"} it; left in place`;
}

// What a removal would have changed, shown as kept with `note`. Its skip,
// keep and refuse lines are left out: nothing was going to change there.
function keepPlanned(actions: Action[], note: string): Action[] {
  return actions.filter((a) => a.apply !== undefined).map((a) => ({ verb: "keep", path: a.path, note }));
}

// The repository's team files and the git pre-push hook, as a removal.
async function planRepoRemoval(s: Setup, record: InstallRecord): Promise<Action[]> {
  const actions = await planRepoFilesRemoval(s.repoRoot!, record, s.guard);
  const hooks = await planGitHookRemovals(s.repoRoot!, record, s.oqHome, s.guard);
  return [...actions, ...hooks];
}

// `mcpOn`: whether this run registers the code graph's MCP server.
function collectTargets(s: Setup, record: InstallRecord, mcpOn: boolean): { targets: Target[]; notes: string[]; staying: Staying } {
  const launcher = launcherPath(s.oqHome);
  const runner = s.flags.project ? `npx -y openqodex@${s.version}` : launcherRunner(launcher);
  // A removal plans the Cline CLI's MCP file whatever is there now, so one
  // init recorded is found and its record cleared even when the folder is gone.
  const clineCli = s.flags.uninstall || !mcpOn || existsSync(clineCliData(s.home));
  const targets: Target[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const agent of s.agents) {
    const r = targetsFor({ agent, scope: s.scope, home: s.home, repoRoot: s.repoRoot, version: s.version, runner, launcher, clineCli });
    notes.push(...r.skipped);
    if (mcpOn && !s.flags.uninstall) notes.push(...r.mcpNotes);
    const agentSeen = new Set<string>();
    for (const t of r.targets) {
      const key = targetKey(t);
      if (s.flags.uninstall ? seen.has(key) : agentSeen.has(key)) continue;
      if (s.flags.uninstall) seen.add(key);
      else agentSeen.add(key);
      targets.push(t);
    }
    if (s.flags.uninstall && s.scope === "user") {
      const legacy = legacyGlobalSectionTarget(agent, s.home);
      if (legacy !== null) {
        const key = targetKey(legacy);
        if (!seen.has(key)) {
          seen.add(key);
          targets.push(legacy);
        }
      }
    }
  }
  const staying = s.flags.uninstall ? stayingSetup(s, record, targets, { launcher, clineCli }) : { inScope: [], kept: new Map<string, AgentId[]>(), inOtherScope: [] };
  return { targets, notes, staying };
}

// Plans one agent's targets. A file that cannot be read, or a path through
// a link the repository holds, stops that agent with the reason. With
// `mcpOn` false, the MCP server registrations init recorded are removed.
// `kept`: the shared targets an agent staying set up still uses
// (stayingSetup), left in place and in the record; a keep line names one
// only while OpenQodex's part of it is there.
async function planAgents(s: Setup, record: InstallRecord, targets: Target[], mcpOn: boolean, kept: Map<string, AgentId[]>): Promise<Action[]> {
  const ctx: Ctx = { record, scope: s.scope, repoRoot: s.repoRoot, guard: s.guard };
  const excludeFile = s.repoRoot !== null ? await gitPath(s.repoRoot, "info/exclude") : null;
  const actions: Action[] = [];
  const done = new Set<string>();
  for (const agent of s.agents) {
    const mine = targets.filter((t) => t.agent === agent);
    const planned: Action[] = [];
    const plannedKeys: string[] = [];
    try {
      for (const t of mine) {
        const key = targetKey(t);
        if (!s.flags.uninstall && done.has(key)) continue;
        const users = s.flags.uninstall ? kept.get(key) : undefined;
        if (users !== undefined) {
          if (isTargetSetUp(t, record, s.scope, s.guard)) planned.push({ verb: "keep", path: t.path, agent, note: `${t.label}: ${stillSetUp(users.map((a) => AGENT_NAMES[a]))}` });
          continue;
        }
        const a = s.flags.uninstall ? planUninstall(t, ctx) : !mcpOn && isMcp(t) ? planMcpOff(t, ctx) : planInstall(t, ctx);
        if (a) planned.push(a);
        plannedKeys.push(key);
        // A repo file written in user scope is hidden from git status via a
        // local `.gitignore` beside it (never writing inside `.git`). Switching
        // to project scope or uninstalling removes any ignore the installer
        // wrote for that path (local `.gitignore` or legacy `.git/info/exclude`).
        if (s.repoRoot !== null && t.kind === "file" && t.inRepo) {
          // A rule the developer edited or owns stays, and so does its
          // ignore rule; on uninstall so does any file left at that path.
          const stays = a !== null ? a.verb === "keep" || a.verb === "refuse" : s.flags.uninstall && present(t.path);
          if (stays) continue;
          if (s.flags.uninstall || s.flags.project) {
            const gi = planRuleGitignoreRemoval(t.path, s.repoRoot, record, s.guard);
            if (gi) planned.push({ ...gi, agent });
            if (excludeFile !== null) {
              const ex = planUnexclude(excludeFile, excludeLine(s.repoRoot, t.path), s.repoRoot, record, s.guard);
              if (ex) planned.push({ ...ex, agent });
            }
          } else planned.push({ ...planRuleGitignore(t.path, s.repoRoot, record, s.guard, excludeFile), agent });
        }
      }
    } catch (error) {
      actions.push({ verb: "refuse", failed: true, path: "-", agent, note: `${AGENT_NAMES[agent]} not ${s.flags.uninstall ? "removed" : "installed"}: ${message(error)}` });
      continue;
    }
    if (!s.flags.uninstall) for (const key of plannedKeys) done.add(key);
    actions.push(...planned);
  }
  return actions;
}

function printPlan(actions: Action[], notes: string[]): void {
  for (const a of actions) out(`  ${a.verb.padEnd(8)} ${a.path}  (${a.note})`);
  for (const note of notes) out(`  note     ${note}`);
}

// The section each agent's own instruction file gets, as it will be written.
function printSection(actions: Action[], targets: Target[]): void {
  const writes = new Set(actions.filter((a) => a.apply).map((a) => a.path));
  const sections = targets.flatMap((t) => (t.kind === "md-section" && writes.has(t.path) ? [t] : []));
  if (sections.length === 0) return;
  out(`The instruction section init writes into ${sections.map((t) => t.label).join(" and ")}:`);
  for (const line of sections[0].section.split("\n")) out(`    ${line}`);
}

// Returns the active environment variable disabling telemetry, or null.
// Matches runtime precedence: an explicit OPENQODEX_TELEMETRY=1/on/true wins
// over DO_NOT_TRACK=1.
function envTelemetryOptOut(env: NodeJS.ProcessEnv = process.env): string | null {
  const forced = env.OPENQODEX_TELEMETRY;
  if (forced !== undefined) {
    return ["1", "on", "true"].includes(forced.trim().toLowerCase()) ? null : `OPENQODEX_TELEMETRY=${forced}`;
  }
  const dnt = env.DO_NOT_TRACK;
  if (dnt !== undefined && dnt !== "" && !["0", "false"].includes(dnt.trim().toLowerCase())) {
    return `DO_NOT_TRACK=${dnt}`;
  }
  return null;
}

// When OPENQODEX_TELEMETRY=0 or DO_NOT_TRACK=1 is set during init, persist
// openqodex_telemetry: 0 into ~/.openqodex/config.yaml so the opt-out survives
// new shells. Skips if already opted out or if the config cannot be parsed.
function planTelemetryOptOut(s: Setup): Action | null {
  const envReason = envTelemetryOptOut();
  if (envReason === null) return null;
  const user = readUserConfig(s.oqHome);
  if (user.error !== null) return null;
  if (user.values.openqodex_telemetry !== undefined && telemetryValue(user.values.openqodex_telemetry) !== "on") {
    return null;
  }
  const path = userConfigPath(s.oqHome);
  return {
    verb: user.raw === null ? "create" : "update",
    path,
    note: `persist telemetry opt-out (openqodex_telemetry: 0) from ${envReason}`,
    guard: { path, before: user.raw },
    apply: () => setUserKeys(s.oqHome, { openqodex_telemetry: 0 }),
  };
}

function formatPlanReviewer(r: ReadyReviewer): string {
  const details = [
    ...(r.model !== undefined ? [r.model] : []),
    ...(r.effort !== undefined ? [`effort ${r.effort}`] : []),
    ...(r.keyed !== undefined ? [`at ${r.keyed.host}`] : []),
  ];
  const base = r.keyed !== undefined ? r.name : reviewerLabel(r.name);
  return details.length > 0 ? `${base} (${details.join(", ")})` : base;
}

// Discloses the post-setup AI model review in the install plan (both normal
// init before the confirmation prompt and --dry-run) so the developer knows
// before confirming that a review will run and how to skip it.
async function firstReviewPlanLine(s: Setup): Promise<string | null> {
  if (s.flags.uninstall) return null;
  if (s.flags.noReview) return "First review: skipped (--no-review).";
  if (s.repoRoot === null) return null;
  let reviewerDesc = "your detected AI reviewer";
  let ready = true;
  try {
    const found = await reviewerReadiness(s.repoRoot);
    if (found.ready !== null) {
      const list = [found.ready, ...(found.also ?? [])].map(formatPlanReviewer);
      reviewerDesc = list.join(", ");
    } else {
      ready = false;
    }
  } catch {
    // Keep generic description if readiness check fails.
  }
  let scopeDesc = "the current change";
  try {
    const head = await safeGit(s.repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (head.code !== 0 || head.stdout.toString("utf8").trim() === "") {
      scopeDesc = "no commits yet (will skip until the first commit)";
    } else {
      const { config } = loadConfig(s.repoRoot, undefined, { runtimeVersion: s.version });
      const change = await getChange({ repoRoot: s.repoRoot, scope: {}, exclude: config.exclude, defaultBase: config.defaultBase, idOnly: true });
      const count = (change.entries ?? []).filter((e) => !e.excluded).length;
      scopeDesc = count > 0
        ? `${count} changed ${count === 1 ? "file" : "files"} against ${change.baseRef}`
        : `no current change against ${change.baseRef} (will skip and show next commands)`;
    }
  } catch {
    // Keep default scope description on git/config errors.
  }
  if (!ready) {
    return `First review: after setup, init checks for a ready AI reviewer on ${scopeDesc} (none ready right now; skip with --no-review).`;
  }
  return `First review: after setup, init runs an AI model review on ${scopeDesc} using ${reviewerDesc}. Skip with --no-review.`;
}

// Short noun phrases for what `mine` will write, in one line for the compact plan.
function summarizeMachineWork(work: Action[], runtimeActions: Set<Action>, targets: Target[], gitHook: Action | null, telemetryAction: Action | null): string[] {
  const byPath = new Map<string, Target[]>();
  for (const t of targets) byPath.set(t.path, [...(byPath.get(t.path) ?? []), t]);
  const parts: string[] = [];
  const add = (label: string): void => {
    if (!parts.includes(label)) parts.push(label);
  };
  for (const a of work) {
    if (runtimeActions.has(a)) { add("launcher"); continue; }
    if (gitHook !== null && a === gitHook) { add("git pre-push hook"); continue; }
    if (telemetryAction !== null && a === telemetryAction) { add("telemetry opt-out"); continue; }
    const matching = byPath.get(a.path) ?? [];
    for (const t of matching) {
      if (t.kind === "file" && t.skillRunner !== undefined) add("skills");
      else if (t.kind === "file") add("agent rules");
      else if (t.kind === "hook-json") add("push hooks");
      else if (t.kind === "allow-rules") add("permission rules");
      else if (t.kind === "mcp-json" || t.kind === "mcp-toml") add("MCP server");
      else if (t.kind === "md-section") add("global instructions");
    }
  }
  return parts;
}

// The install plan, every file under the one it is for: the developer, on
// this machine (user-scope agent files, the launcher, the git hook, which
// lives in this clone only), or the team, in the repo to commit. Normal init
// prints a compact summary (~10 lines); --dry-run and any failed plan keep
// the full file-by-file list.
function printInstallPlan(
  s: Setup,
  mine: Action[],
  team: Action[],
  notes: string[],
  targets: Target[],
  teamActions: Action[],
  runtimeActions: Set<Action>,
  gitHook: Action | null,
  telemetryAction: Action | null,
  hookChoice: HookChoice | null,
  mcpOn: boolean,
  extraLines: string[],
): void {
  const full = s.flags.dryRun || mine.some((a) => a.failed) || team.some((a) => a.failed);
  out(`OpenQodex ${s.version} install plan (${s.scope} scope):`);
  if (full) {
    if (mine.length > 0) {
      out("For you, on this machine:");
      printPlan(mine, []);
    }
    if (team.length > 0) {
      out("For the team, in this repo (commit these):");
      printPlan(team, []);
    }
    printPlan([], notes);
    for (const line of extraLines) out(line);
    printSection([...mine, ...team], targets);
    if (teamActions.some((a) => a.apply)) {
      const files = teamActions.filter((a) => a.apply).map((a) => relative(s.repoRoot!, a.path)).join(" and ");
      out(`The review section init writes into the repo's ${files}:`);
      for (const line of teamSection(s.version).split("\n")) out(`    ${line}`);
    }
    // The opt-outs of what this plan adds by default.
    const optOuts = [
      ...(hookChoice === "pre-push" ? ["To leave out the git pre-push hook: --hook none."] : []),
      ...(teamActions.length > 0 ? ["To leave out the team review section in CLAUDE.md/AGENTS.md (keeps .openqodex/ files): --no-repo."] : []),
      ...(mcpOn && targets.some(isMcp) ? ["To leave out the code graph's MCP server for your agents: --no-mcp."] : []),
      ...(!s.flags.noReview && s.repoRoot !== null ? ["To skip the first AI review after setup: --no-review."] : []),
    ];
    if (optOuts.length > 0) out(optOuts.join(" "));
    return;
  }

  const workMine = mine.filter((a) => a.apply !== undefined);
  const issuesMine = mine.filter((a) => a.verb === "keep" || a.verb === "refuse");
  if (mine.length > 0) {
    const agentList = s.agents.map((a) => AGENT_NAMES[a]).join(", ");
    if (workMine.length > 0) {
      const summary = summarizeMachineWork(workMine, runtimeActions, targets, gitHook, telemetryAction);
      out(`For you, on this machine (${agentList}): ${summary.length > 0 ? summary.join(", ") : `${workMine.length} files`}.`);
    } else if (issuesMine.length === 0) {
      out("For you, on this machine: already installed.");
    }
    for (const a of issuesMine) out(`  ${a.verb.padEnd(8)} ${a.path}  (${a.note})`);
  }
  const workTeam = team.filter((a) => a.apply !== undefined);
  const issuesTeam = team.filter(
    (a) =>
      a.verb === "keep" ||
      a.verb === "refuse" ||
      (a.verb === "skip" && !a.note.includes("already ") && !a.note.includes("none in project scope")),
  );
  if (team.length > 0) {
    if (workTeam.length > 0) {
      const paths = [...new Set(workTeam.map((a) => shown(s, a.path)))];
      out(`For the team, in this repo (commit these): ${paths.join(", ")}.`);
    } else if (issuesTeam.length === 0) {
      out("For the team, in this repo: already set up.");
    }
    for (const a of issuesTeam) out(`  ${a.verb.padEnd(8)} ${a.path}  (${a.note})`);
  }
  for (const a of workTeam) {
    const target = targets.find((t) => t.path === a.path && "hint" in t && typeof t.hint === "string" && t.hint.length > 0);
    if (target && "hint" in target && target.hint) out(`  note     ${shown(s, a.path)}  (${target.hint})`);
  }
  for (const note of notes) out(`  note     ${note}`);
  for (const line of extraLines) out(line);
  const optOuts = [
    ...(hookChoice === "pre-push" ? ["--hook none"] : []),
    ...(teamActions.length > 0 ? ["--no-repo"] : []),
    ...(mcpOn && targets.some(isMcp) ? ["--no-mcp"] : []),
    ...(!s.flags.noReview && s.repoRoot !== null ? ["--no-review"] : []),
  ];
  if (optOuts.length > 0) out(`Skip parts with ${optOuts.join(", ")}. Run --dry-run to see every file.`);
  else out("Run --dry-run to see every file.");
}

// How the install step ended, beside its exit code. Only "written" and
// "unchanged" go on to the review: a declined plan ("cancelled") stops there,
// and so does a run with nothing to write and no consent ("unconfirmed").
type Outcome = { code: number; ended: "written" | "unchanged" | "unconfirmed" | "cancelled" | "stopped" | "dry-run" | "removed" };

async function runLocked(s: Setup): Promise<Outcome> {
  const record = loadRecord(s.oqHome);
  const recordBefore = serialize(record);
  const mcp = mcpChoiceFor(s, record);
  const { targets, notes, staying } = collectTargets(s, record, mcp.on);
  if (!s.flags.uninstall && s.agents.includes("goose")) {
    notes.push("Goose push hook: not written, because OpenQodex has not been tested with Goose's hooks. The hints ask Goose to review before a push, and the git pre-push hook checks every push where init adds it");
  }
  const actions: Action[] = [];
  const runtimeActions = new Set<Action>();
  // The install plan by whom each file is for (printInstallPlan).
  const mine: Action[] = [];
  const team: Action[] = [];
  const teamActions: Action[] = [];
  const extraLines: string[] = [];
  let failed = false;

  s.chosen = { hook: null, mcp: mcp.on };
  const agentActions = await planAgents(s, record, targets, mcp.on, staying.kept);
  let rootConfig = false;
  let hookChoice: HookChoice | null = null;
  // The git pre-push hook action, when the plan holds one.
  let gitHook: Action | null = null;
  let telemetryAction: Action | null = null;
  if (s.flags.uninstall) {
    actions.push(...agentActions);
    // While an agent stays set up, what it uses stays, and so do the choices
    // made with it: in this scope the --no-mcp choice and, in user scope, the
    // team sections; in either scope the repository's team files and git
    // pre-push hook, and the hook choice. Each is planned on a copy of the
    // record and shown as kept.
    const other = `${s.scope === "user" ? "project" : "user"} scope`;
    const inScope = staying.inScope.map((a) => AGENT_NAMES[a]);
    // A user-scope agent uses this repository's setup only once a user-scope
    // init ran here (its team section choice), as stayingSetup asks of the
    // other scope.
    const forRepo = s.scope === "project" || record.teamChoices.some((c) => c.repo === s.repoRoot);
    const inEither = [...(forRepo ? inScope : []), ...staying.inOtherScope.map((a) => `${AGENT_NAMES[a]} (${other})`)];
    if (inScope.length === 0) record.mcpOff = record.mcpOff.filter((c) => c.repo !== mcpKey(s));
    if (s.repoRoot !== null) {
      if (inEither.length > 0) {
        try {
          actions.push(...keepPlanned(await planRepoRemoval(s, structuredClone(record)), stillSetUp(inEither)));
        } catch {
          // A keep line only names what stays; there is nothing to stop.
        }
      } else {
        actions.push(...(await planRepoRemoval(s, record)));
        await clearHookChoice(record, s.repoRoot);
      }
      if (!s.flags.project && inScope.length > 0) actions.push(...keepPlanned(planTeam(s, structuredClone(record)), stillSetUp(inScope)));
      else if (!s.flags.project) {
        actions.push(...planTeam(s, record));
        record.teamChoices = record.teamChoices.filter((c) => c.repo !== s.repoRoot);
      }
    }
    // Global Git 2.54.0+ config hook: stays while any agent stays set up,
    // removed once the last agent is uninstalled.
    const allStaying = [...inScope, ...staying.inOtherScope.map((a) => `${AGENT_NAMES[a]} (${other})`)];
    if (allStaying.length > 0) {
      const cfg = await planGitConfigHookRemoval(structuredClone(record), s.oqHome);
      if (cfg !== null) actions.push(...keepPlanned([cfg], stillSetUp(allStaying)));
    } else {
      const cfg = await planGitConfigHookRemoval(record, s.oqHome);
      if (cfg !== null) actions.push(cfg);
    }
  } else {
    // Every user-scope install gets the runtime and the launcher: the skill
    // calls it even where no hook does.
    const needsLauncher = s.scope === "user" || targets.some((t) => t.kind === "hook-json" && t.usesLauncher);
    const runtime = needsLauncher ? planRuntime(record, s.version, s.oqHome, s.guard) : [];
    for (const a of runtime) runtimeActions.add(a);
    mine.push(...runtime);
    // Project-scope agent files are committed: the team's.
    (s.flags.project ? team : mine).push(...agentActions);
    telemetryAction = planTelemetryOptOut(s);
    if (telemetryAction !== null) mine.push(telemetryAction);
    if (!s.flags.dryRun && s.flags.mcp !== null) setMcpChoice(record, mcpKey(s), s.flags.mcp);
    if (!mcp.on) notes.push(`the code graph's MCP server: left out${mcp.earlier ? ", as chosen before" : ""} (--no-mcp); --mcp adds it`);
    if (s.repoRoot !== null) {
      const repo = planRepoFiles(s.repoRoot, record, s.guard);
      rootConfig = repo.rootConfig;
      team.push(...repo.actions);
      const conv = conventionNote(s);
      if (conv !== null) extraLines.push(conv);
      const revLine = await planReviewerList(s, team, record);
      if (revLine !== null) extraLines.push(revLine);
      const hook = await hookChoiceFor(s, record);
      hookChoice = hook.hook;
      s.chosen.hook = hookChoice;
      if (!s.flags.dryRun) setHookChoice(record, s.repoRoot, hookChoice, hook.commonDir);
      if (hookChoice === "pre-push") {
        if (runtimeActions.size === 0) {
          const more = planRuntime(record, s.version, s.oqHome, s.guard);
          for (const a of more) runtimeActions.add(a);
          // The runtime goes first: the hook calls it.
          mine.unshift(...more);
        }
        const plannedHook = await planGitHook(s.repoRoot, record, s.oqHome, false, s.guard, { allowBlock: true });
        if (plannedHook.unsupported) {
          hookChoice = "none";
          s.chosen.hook = "none";
          if (!s.flags.dryRun) setHookChoice(record, s.repoRoot, "none", hook.commonDir);
        }
        gitHook = plannedHook.action;
        (plannedHook.inRepo ? team : mine).push(gitHook);
      } else notes.push(`git pre-push hook: left out${hook.earlier ? ", as this repo chose before" : ""}; --hook pre-push adds it`);
      // Project scope writes its own section into the same two files.
      if (!s.flags.project) {
        const choice = teamChoiceFor(s, record);
        if (!s.flags.dryRun) setTeamChoice(record, s.repoRoot, choice.write);
        if (choice.write) {
          teamActions.push(...planTeam(s, record));
          team.push(...teamActions);
        } else notes.push(choice.earlier ? "team review section: left out, as this repo chose before (--no-repo; skips CLAUDE.md/AGENTS.md only, keeps .openqodex/ files)" : "team review section: left out (--no-repo; skips CLAUDE.md/AGENTS.md only, keeps .openqodex/ files), and recorded for this repo");
      }
    }
    const reviewLine = await firstReviewPlanLine(s);
    if (reviewLine !== null) extraLines.push(reviewLine);
    actions.push(...mine, ...team);
    if ([...runtimeActions].some((a) => a.failed)) {
      printInstallPlan(s, mine, team, notes, targets, teamActions, runtimeActions, gitHook, telemetryAction, hookChoice, mcp.on, extraLines);
      process.stderr.write("openqodex init: nothing was written; the launcher hooks call cannot be set up (see above)\n");
      return { code: EXIT_TOOL_FAILED, ended: "stopped" };
    }
  }

  if (s.flags.uninstall && !s.flags.project) {
    // Hook files this run leaves alone (another agent, a file that could not
    // be parsed) still call the launcher.
    const touched = new Set(actions.filter((a) => a.apply).map((a) => a.path));
    const willStay = launcherUsers(record).filter((p) => !touched.has(p));
    actions.push(...planRuntimeRemoval(record, s.oqHome, willStay, s.guard));
  }

  if (s.flags.uninstall) {
    out("OpenQodex uninstall plan:");
    printPlan(actions, notes);
  } else printInstallPlan(s, mine, team, notes, targets, teamActions, runtimeActions, gitHook, telemetryAction, hookChoice, mcp.on, extraLines);

  if (actions.some((a) => a.failed)) failed = true;
  const work = actions.filter((a) => a.apply !== undefined);

  if (s.flags.dryRun) {
    if (!s.flags.uninstall && s.repoRoot !== null) await printScannerPlan(s.repoRoot);
    out(work.length === 0 ? "Nothing to change." : "Dry run: nothing was written.");
    return { code: failed ? EXIT_TOOL_FAILED : EXIT_OK, ended: "dry-run" };
  }
  // One consent for the whole run, settled before anything is written, the
  // record included, and before the review: --yes; else a terminal, where
  // the plan is asked about when it writes files; else the agent this runs
  // inside; else none.
  //
  // A host marker (CLAUDECODE, CODEX_THREAD_ID, CURSOR_AGENT) counts as
  // consent because it grants nothing --yes does not: whoever can run init
  // in that shell can pass --yes. It only spares an agent's shell, which has
  // no terminal, the exit 2. Decided 2026-10-07; uninstall still needs --yes.
  const host = hostAgent();
  const consent = s.flags.yes ? "yes" : interactive() ? "terminal" : host !== null && !s.flags.uninstall ? "agent" : "none";
  if (work.length === 0) {
    // Nothing to write in the agents' files; the record may still change (a
    // choice, an entry found in place), and the housekeeping in
    // ~/.openqodex may have something to remove. Without consent neither
    // happens. In a terminal either is asked about, as any write is.
    const recordChanges = serialize(record) !== recordBefore;
    const housekeeping = oldLocks(s.oqHome).length + staleRuntimes(s.oqHome).length + staleReceipts(s.oqHome).length > 0;
    if (consent === "terminal" && (recordChanges || housekeeping)) {
      out(
        `No file of your agents changes. init would ${[...(recordChanges ? ["record the choices above"] : []), ...(housekeeping ? ["remove old runtimes, receipts or lock files from ~/.openqodex"] : [])].join(" and ")}.`,
      );
      if (!(await confirm(WRITE_QUESTION))) {
        out("Nothing was written.");
        return { code: EXIT_OK, ended: "cancelled" };
      }
    }
    if (consent !== "none") {
      if (!s.flags.uninstall && !failed) {
        await prepareInInit({ record, userHome: s.home, home: s.oqHome, version: s.version, repoRoot: s.repoRoot });
      }
      saveRecord(s.oqHome, record, recordBefore, s.guard);
    }
    out(s.flags.uninstall ? "Nothing to remove." : "Nothing to change: OpenQodex is already installed.");
    if (!s.flags.uninstall) {
      closingRepoLines(s, rootConfig);
      out(`To undo: ${undoCommand(s)}`);
    }
    const ended = consent === "none" ? "unconfirmed" : s.flags.uninstall ? "removed" : "unchanged";
    return { code: failed ? EXIT_TOOL_FAILED : EXIT_OK, ended };
  }
  if (consent !== "yes") {
    if (consent === "terminal") {
      if (!(await confirm(s.flags.uninstall ? "Remove these?" : WRITE_QUESTION))) {
        out("Nothing was written.");
        return { code: EXIT_OK, ended: "cancelled" };
      }
    } else if (consent === "agent" && host !== null) {
      out(`Running inside ${reviewerLabel(host)} with no terminal to ask in: writing the plan above.`);
    } else {
      process.stderr.write(
        s.flags.uninstall
          ? "openqodex init: no terminal to confirm in; run again with --yes\n"
          : "openqodex init: no terminal to confirm in, and no agent to act for; nothing was written.\n" +
              "Run it again with --yes to write the plan above. To change the plan: --hook none (no git pre-push hook), --no-repo (no team review section in CLAUDE.md/AGENTS.md; keeps .openqodex/ files), --no-mcp (no code graph MCP server), --no-review (skip the first AI review), --project (the agent files inside the repo, for the team to commit), --agent <name> (only that agent).\n",
      );
      return { code: EXIT_TOOL_FAILED, ended: "stopped" };
    }
  }

  const failedPaths = new Set<string>();
  // The files below are written under this version's agent contract.
  if (!s.flags.uninstall) record.agentContract = runningContract().agent;
  // Only a file git could stage is part of the change: never one in the git
  // folder (the pre-push hook, the exclude file), wherever that folder is.
  const gitFolders = s.gitFolders;
  try {
    const brokenAgents = new Set<AgentId>();
    for (const a of work) {
      if (a.agent && brokenAgents.has(a.agent)) continue;
      try {
        if (a.guard && readText(a.guard.path) !== a.guard.before) {
          throw new Error(`changed while init was running, nothing written to ${a.guard.path}`);
        }
        // Every action writes through s.guard, which walks its path again
        // when it writes: a link the repository put in place after the plan
        // is refused there.
        // The text before init's first write, so the review after init
        // takes the developer's own edits and not init's.
        if (s.repoRoot !== null && !s.before.has(a.path) && inWorkTree(s.repoRoot, gitFolders, a.path)) {
          try {
            s.before.set(a.path, readText(a.path));
          } catch {
            // not a text file: the review takes it as it is on disk
          }
        }
        await a.apply!();
        s.written.push(a.path);
      } catch (error) {
        process.stderr.write(`openqodex init: ${a.path}: ${message(error)}\n`);
        failed = true;
        failedPaths.add(a.path);
        // A hook must never point at a launcher that does not work.
        if (runtimeActions.has(a) && !s.flags.uninstall) return { code: EXIT_TOOL_FAILED, ended: "stopped" };
        if (a.agent) brokenAgents.add(a.agent);
      }
    }
    if (!s.flags.uninstall && !failed) {
      await prepareInInit({ record, userHome: s.home, home: s.oqHome, version: s.version, repoRoot: s.repoRoot });
    }
  } finally {
    saveRecord(s.oqHome, record, recordBefore, s.guard);
  }

  out();
  if (s.flags.uninstall) {
    out("OpenQodex was removed from the files above.");
    const cacheLeft = present(join(s.oqHome, "cache"));
    out(
      cacheLeft
        ? `Scanners stay in ${join(s.oqHome, "tools")} and their download cache in ${join(s.oqHome, "cache")}; delete those folders to remove them too.`
        : `Scanners stay in ${join(s.oqHome, "tools")}; delete that folder to remove them too.`,
    );
    return { code: failed ? EXIT_TOOL_FAILED : EXIT_OK, ended: "removed" };
  }

  if (s.repoRoot !== null) await startScannerInstalls(s.repoRoot, s.written);
  out(`OpenQodex ${s.version} is installed for ${s.agents.map((a) => AGENT_NAMES[a]).join(", ")}.`);
  // What was written, by whom it is for, as the plan grouped it.
  const written = (list: Action[]): string[] => [...new Set(list.filter((a) => a.apply && !failedPaths.has(a.path)).map((a) => shown(s, a.path)))];
  const forYou = written(mine);
  if (forYou.length > 0) {
    out("Written for you, on this machine only:");
    for (const p of forYou) out(`  ${p}`);
    out(`  To undo: ${undoCommand(s)}`);
  }
  // Every push is checked only when the OpenQodex hook is in place: written
  // now or found as written. Husky, lefthook or a hook of the developer's
  // own gets nothing, and the plan's note says what to add there.
  if (gitHook !== null) {
    const inPlace = gitHook.verb === "skip" || (gitHook.apply !== undefined && !failedPaths.has(gitHook.path));
    if (inPlace) out("Every push from this repo is now checked for a review through the git pre-push hook.");
    else out(`The git pre-push hook is not set up: ${gitHook.note.replace(/^git (?:global )?pre-push hook: /, "")}.`);
  }
  const forTeam = written(team);
  if (forTeam.length > 0) {
    out("Written for the team, in this repo:");
    for (const p of forTeam) out(`  ${p}`);
    const teamChanged = teamActions.filter((a) => a.apply && !failedPaths.has(a.path)).map((a) => relative(s.repoRoot!, a.path));
    closingRepoLines(s, rootConfig, "  ", teamChanged);
  }
  if (forYou.length === 0) out(`To undo: ${undoCommand(s)}`);
  // --project moves the agent files only: the scanners, init's record and the
  // launcher a git hook needs stay on this machine.
  if (s.repoRoot !== null && !s.flags.project) {
    out(`To put the agent files in this repo instead, for the team to commit: ${s.runner} init --project (the scanners and init's record stay in ~/.openqodex)`);
  }
  if (s.repoRoot !== null) {
    out(`Installed for this repository. Run ${s.runner} init in any other repository to add it there.`);
  }
  // An agent reads its MCP servers when it starts.
  const mcpPaths = new Set(targets.filter(isMcp).map((t) => t.path));
  const mcpWritten = mcp.on ? [...new Set(agentActions.filter((a) => a.agent && mcpPaths.has(a.path) && s.written.includes(a.path)).map((a) => AGENT_NAMES[a.agent!]))] : [];
  if (mcpWritten.length > 0) out(`Restart ${mcpWritten.join(", ")} to load the code graph's MCP server.`);
  if (s.agents.includes("codex")) out("Codex: run /hooks once inside Codex and trust the new OpenQodex hook, or Codex will not run it.");
  return { code: failed ? EXIT_TOOL_FAILED : EXIT_OK, ended: "written" };
}

// One-line hint naming convention files when none are configured yet.
function conventionNote(s: Setup): string | null {
  if (s.repoRoot === null) return null;
  let paths: readonly string[] = [];
  try {
    paths = loadConfig(s.repoRoot, undefined, { runtimeVersion: s.version }).config.instructionsFiles ?? [];
  } catch {
    // Broken config still prints the candidate hint.
  }
  return conventionHint(s.repoRoot, paths);
}

// The project's reviewer list, when its config has none (review.reviewers
// absent; an empty list is the team's choice and stays): both families at
// medium effort, with the installer's agent first (defaultReviewerList).
// Written with no second question. Read back from disk when applied so the
// file's own comments stay, and init's record of a file it created follows
// the new bytes so uninstall still knows it.
async function planReviewerList(s: Setup, actions: Action[], record: InstallRecord): Promise<string | null> {
  if (s.repoRoot === null) return null;
  const repoRoot = s.repoRoot;
  let loadedPath: string | null;
  let loadedConfig: Config;
  try {
    const loaded = loadConfig(repoRoot, undefined, { runtimeVersion: s.version });
    loadedPath = loaded.path;
    loadedConfig = loaded.config;
  } catch {
    // A config that does not load, or needs a newer openqodex, is left as it
    // is; review names the problem.
    return null;
  }
  const path = loadedPath ?? join(repoRoot, STATE_DIR, FOLDER_CONFIG);
  const before = readRepoFile(repoRoot, path, CONFIG_MAX_BYTES);
  if (insertReviewerList(before ?? DEFAULT_CONFIG_YAML, []) === null) {
    const high = highEffortNote([...(loadedConfig.reviewers ?? []), ...(loadedConfig.sideBySide ?? [])], shown(s, path));
    if (before !== null && resolve(path) === resolve(repoRoot, CONFIG_FILE) && !isCiEnvironment()) {
      const check = needsReviewerFill(before);
      if (check.needed && !check.missingList) {
        const codexModel = check.needsCodexModel ? await detectCodexDefaultModel(machineDrivers(), repoRoot) : undefined;
        const preview = fillReviewerDefaults(before, { codexModel, running: s.version });
        if (preview !== null && preview.text !== before && Buffer.byteLength(preview.text, "utf8") <= CONFIG_MAX_BYTES) {
          let valid = false;
          try {
            parseConfig(preview.text, shown(s, path), { runtimeVersion: s.version });
            valid = true;
          } catch {
            valid = false;
          }
          if (valid) {
            const note = formatAutoFillNote(shown(s, path), preview);
            actions.push({
              verb: "update",
              path,
              note: "fill missing default model and medium effort in review.reviewers",
              guard: { path, before },
              apply: () => {
                const now = readRepoFile(repoRoot, path, CONFIG_MAX_BYTES);
                if (now === null) return;
                const next = fillReviewerDefaults(now, { codexModel, running: s.version });
                if (next === null || next.text === now || Buffer.byteLength(next.text, "utf8") > CONFIG_MAX_BYTES) return;
                try {
                  parseConfig(next.text, shown(s, path), { runtimeVersion: s.version });
                } catch {
                  return;
                }
                s.guard.write(path, next.text, { keepMode: true });
                const owned = record.files.find((f) => f.path === path);
                if (owned !== undefined && owned.sha256 === sha256(now)) owned.sha256 = sha256(next.text);
                process.stderr.write(`${note}\n`);
              },
            });
          }
        }
      }
    }
    return high;
  }
  if (before !== null) {
    return `No reviewer list in ${shown(s, path)}. Add review.reviewers there to choose reviewers.`;
  }
  const planned = actions.find((a) => a.path === path && a.apply !== undefined);
  if (planned === undefined) return null;
  const preferred = s.agents.includes("codex") && !s.agents.includes("claude-code")
    ? "codex"
    : s.agents.includes("claude-code") && !s.agents.includes("codex")
      ? "claude"
      : undefined;
  const proposed = await defaultReviewerList(machineDrivers(), repoRoot, undefined, preferred);
  if (proposed.entries.length === 0) return null;
  const entries = proposed.entries;
  const write = (): void => {
    const now = readRepoFile(repoRoot, path, CONFIG_MAX_BYTES);
    if (now === null) return;
    const next = insertReviewerList(now, entries);
    // A file the list would push past the size a review reads is left as it is.
    if (next === null || Buffer.byteLength(next.text, "utf8") > CONFIG_MAX_BYTES) return;
    s.guard.write(path, next.text, { keepMode: true });
    const owned = record.files.find((f) => f.path === path);
    if (owned !== undefined && owned.sha256 === sha256(now)) owned.sha256 = sha256(next.text);
    if (next.oldMin !== null) out(`${shown(s, path)} says min_version: ${next.oldMin}; openqodex older than ${REVIEWERS_SINCE} ignores the reviewer list, so raise min_version to ${REVIEWERS_SINCE} if teammates may run one.`);
  };
  const apply = planned.apply!;
  planned.apply = async () => { await apply(); write(); };
  planned.note += "; with the reviewer list";
  return `Reviewers for ${shown(s, path)}: ${entries.map((e) => entryLabel(e)).join("; ")}.`;
}

// A path as the closing lines show it: inside the repo relative to it,
// inside the home folder from ~, anything else as it is.
function shown(s: Setup, path: string): string {
  if (s.repoRoot !== null) {
    const r = relative(s.repoRoot, path);
    if (r !== "" && !r.startsWith("..") && !isAbsolute(r)) return r;
  }
  const h = relative(s.home, path);
  return h !== "" && !h.startsWith("..") && !isAbsolute(h) ? `~/${h}` : path;
}

// The command that removes this install, written for the runner that works
// on this machine: the launcher, or in project scope the pinned npx form.
function undoCommand(s: Setup): string {
  return `${s.runner} init --uninstall${s.flags.project ? " --project" : ""}`;
}

// Runs every reviewer's detect() at once and says which one a review would
// start, or why none can and what fixes each. True when one can start.
// `wholeRepo`: a reviewer that can start can also review the whole
// repository (a keyed provider cannot yet).
async function reviewerCheck(s: Setup): Promise<{ ok: boolean; wholeRepo: boolean }> {
  out();
  let found: Readiness;
  try {
    found = await reviewerReadiness(s.repoRoot ?? process.cwd());
  } catch (error) {
    process.stderr.write(`openqodex: ${message(error)}\n`);
    return { ok: false, wholeRepo: false };
  }
  if (found.ready !== null) {
    if (found.switched !== undefined) out(switchedLine(found.switched, "ready"));
    // Side by side, one line for each seat that can start.
    for (const r of [found.ready, ...(found.also ?? [])]) {
      // It may send no key, and an entry above it may serve instead.
      if (r.keyed !== undefined) out(`Reviewer ready: ${r.name}, model ${r.version}, at ${r.keyed.host}. A review it serves sends the change there.`);
      else out(`Reviewer ready: ${reviewerLabel(r.name)} ${r.version}, installed and logged in. Each review starts it as a separate process.`);
    }
    return { ok: true, wholeRepo: found.noWholeRepo !== true };
  }
  // A keyed provider's setup may be what is wrong: no login tool is asked for.
  if (found.providersListed) out("No reviewer can start yet. Fix one of these:");
  else out(`No reviewer can start yet. A review needs ${orList(proposedLabels())}, installed and logged in. Fix one of these:`);
  for (const line of found.reasons) out(`  - ${line}`);
  out(`Until then, the agent you are in can review the change itself: ${s.runner} review --agent`);
  return { ok: false, wholeRepo: false };
}

// Names the two team files in the repo, and `also` (the files that got the
// team review section), and what to do with them.
function closingRepoLines(s: Setup, rootConfig: boolean, indent = "", also: string[] = []): void {
  if (s.repoRoot === null) return;
  const repoRoot = s.repoRoot;
  const files = [`${STATE_DIR}/${FOLDER_CONFIG}`, `${STATE_DIR}/${INSTRUCTIONS_FILE}`].filter((f) => repoStat(repoRoot, f) !== null);
  for (const line of commitLines(repoRoot, [...files, ...also])) out(`${indent}${line}`);
  if (files.includes(`${STATE_DIR}/${INSTRUCTIONS_FILE}`)) out(`${indent}${INSTRUCTIONS_LINE}`);
  if (rootConfig) out(`${indent}${ROOT_CONFIG_NOTE}`);
}

export async function run(args: string[]): Promise<number> {
  const parsed = parseFlags(args);
  if (typeof parsed === "string") {
    process.stderr.write(`openqodex init: ${parsed}\n${USAGE}\n`);
    return EXIT_TOOL_FAILED;
  }
  const flags = parsed;
  const repoRoot = await repoRootOf(process.cwd());
  if (flags.project && repoRoot === null) {
    process.stderr.write("openqodex init --project: run it inside a git repository\n");
    return EXIT_TOOL_FAILED;
  }
  const home = homedir();
  let agents = flags.agents;
  if (agents.length === 0) agents = flags.uninstall ? [...AGENTS] : detectAgents(home);
  // None found: a terminal can ask which ones (an agent installed where no
  // check looks, or one about to be installed); a shell without one gets the list.
  if (agents.length === 0 && interactive() && !flags.yes && !flags.dryRun) {
    const chosen = await chooseAgents();
    if (chosen === null) {
      out("Nothing was written.");
      return EXIT_OK;
    }
    agents = chosen;
  }
  if (agents.length === 0) {
    process.stderr.write(
      "openqodex init: no coding agent found on this machine. Name one with --agent:\n" +
        AGENTS.map((a) => `  --agent ${a}    ${AGENT_NAMES[a]}\n`).join("") +
        "  --agent all\n",
    );
    return EXIT_TOOL_FAILED;
  }
  const gitFolders = repoRoot !== null ? await gitDirs(repoRoot) : [];
  const setup: Setup = {
    flags,
    agents,
    scope: flags.project ? "project" : "user",
    home,
    oqHome: openqodexHomeDir(),
    repoRoot,
    version: __OPENQODEX_VERSION__,
    written: [],
    before: new Map(),
    runner: flags.project ? `npx -y openqodex@${__OPENQODEX_VERSION__}` : launcherRunner(launcherPath(openqodexHomeDir())),
    gitFolders,
    // Every folder this run may write, each opened once, here.
    guard: new Guard({ repoRoot, gitFolders, roots: [home, claudeHome(home), codexHome(home), gooseHome(home), openqodexHomeDir()] }),
  };
  try {
    // A dry run writes nothing and takes no lock. Otherwise everything runs
    // inside the commit boundary, so no update switches versions meanwhile.
    if (flags.dryRun) return (await runLocked(setup)).code;
    const outcome = await withBoundary(setup.oqHome, { wait: 60_000 }, async () => {
      const outcome = await runLocked(setup);
      // The housekeeping in ~/.openqodex runs only on a run the developer
      // agreed to: never on a declined, stopped or unconfirmed one.
      if (outcome.ended === "written" || outcome.ended === "unchanged" || outcome.ended === "removed") {
        removeOldLocks(setup.oqHome, setup.guard);
        if (!flags.uninstall) pruneRuntimes(setup.oqHome, Date.now(), setup.guard);
        pruneHomeReceipts(setup.oqHome, Date.now(), setup.guard);
      }
      return outcome;
    });
    // After the boundary is released, so the review holds no install lock.
    // A declined or stopped install reviews nothing.
    const installed = outcome.ended === "written" || outcome.ended === "unchanged";
    // The setup's usage data leaves now, before the first review starts, so
    // an install whose review is abandoned still counts. Only an install
    // the developer agreed to may create the install id.
    if (installed) permitId();
    if (outcome.ended !== "dry-run" && outcome.ended !== "removed") {
      recordEvent("init.completed", () => ({ ended: outcome.ended, agents, scope: setup.scope, hook: setup.chosen?.hook ?? "none", mcp: setup.chosen?.mcp ?? false, inRepo: repoRoot !== null, interactive: interactive(), exitCode: outcome.code }));
      dispatch();
    }
    if (outcome.code === EXIT_OK && outcome.ended === "written") {
      // Whether a reviewer can start, checked whatever comes next, so "set up"
      // never hides a review that cannot run.
      const check = await reviewerCheck(setup);
      const ready = check.ok;
      const end: { why?: string } = {};
      let result: FirstReview;
      let skipReason: string | undefined;
      if (flags.noReview) {
        firstReviewLine("skipped", "--no-review");
        result = "skipped";
        skipReason = "flag";
      } else if (repoRoot === null) {
        firstReviewLine("skipped", "not inside a git repository");
        result = "skipped";
        skipReason = "no_repo";
      } else if (!ready) {
        firstReviewLine("unavailable");
        result = "unavailable";
      } else {
        result = await reviewAfterInit({ repoRoot, runner: setup.runner, initFiles: setup.before, end, wholeRepo: check.wholeRepo });
        if (result === "skipped") skipReason = "no_change";
      }
      recordEvent("init.first_review", () => ({ result, reviewerReady: ready, ...(skipReason !== undefined ? { skipReason } : {}) }));
      // The command to run next, by the launcher's full path: an npx install
      // puts no `openqodex` on PATH, and init never edits a shell profile.
      // Printed only when no review finished, so an agent does not start a second one.
      if (result !== "finished") {
        out();
        if (!ready && hostReviewer() !== null) {
          out(`Next: run ${setup.runner} review --agent and follow the brief it prints`);
        } else {
          out(`Next: say "review my change with openqodex" to your agent, or run ${setup.runner} review`);
        }
      }
    } else if (outcome.code === EXIT_OK && outcome.ended === "unchanged") {
      out();
      out(`Next: say "review my change with openqodex" to your agent, or run ${setup.runner} review`);
    } else if (outcome.ended === "unconfirmed") {
      firstReviewLine("skipped", "no terminal to confirm in, and no agent to act for; run init with --yes");
    }
    return outcome.code;
  } catch (error) {
    process.stderr.write(`openqodex init: ${message(error)}\n`);
    return EXIT_TOOL_FAILED;
  }
}
