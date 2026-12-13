// One-time detached post-upgrade helper (Piece B6, Traps T8-T11).
//
// The 0.29 to 0.30 switch runs inside the old version's update worker, which
// knows nothing about 0.30's hooks or Git 2.54.0+ config hooks. So the first
// command run by the new version spawns `openqodex __post-upgrade` detached,
// gated by `postUpgradeDone` in `<home>/install.json`:
//  1. Refreshes unmodified owned user-scope hook entries (matching exact
//     OpenQodex-recorded entries via planInstall; never overwrites edited ones).
//  2. On Git 2.54.0+, installs the machine-wide Git config hook ONLY when
//     install.json shows this machine previously accepted a pre-push hook
//     (never overriding --hook none, never editing tracked files like .husky).
//  3. Records one crisp notice in update.json with the undo command and
//     "run /hooks in Codex once" when Codex's hook was refreshed (Trap T11).
//
// Runs inside the install commit boundary with wait: 0; when another process
// holds the boundary, exits without marking done so the next command retries.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { openqodexHome } from "@openqodex/scanners";
import { AGENTS } from "../agents/detect.js";
import { readText } from "../agents/files.js";
import { supportsConfigHooks } from "../agents/git.js";
import { Guard } from "../agents/guarded-fs.js";
import { claudeHome, codexHome, gooseHome } from "../agents/homes.js";
import { BoundaryError, withBoundary } from "../agents/lock.js";
import { planInstall, type Ctx } from "../agents/plan.js";
import { loadRecord, recordPath, saveRecord, serialize, type InstallRecord } from "../agents/record.js";
import { targetsFor } from "../agents/targets.js";
import { planGitConfigHook } from "../commands/hook.js";
import { launcherPath, launcherRunner } from "../launcher.js";
import { readState, updateState, type UpdateState } from "./state.js";

export const POST_UPGRADE_ID = "0.30-hooks-v1";
export const POST_UPGRADE_MAX_ATTEMPTS = 3;
const RUNNING_TTL_MS = 5 * 60 * 1000;

export type PostUpgradeResult = {
  outcome: "done" | "already-done" | "busy" | "gone" | "failed";
  refreshedHooks: string[];
  codexRefreshed: boolean;
  configHookInstalled: boolean;
};

export function markPostUpgradeDone(record: InstallRecord): void {
  const list = record.postUpgradeDone ?? [];
  if (!list.includes(POST_UPGRADE_ID)) record.postUpgradeDone = [...list, POST_UPGRADE_ID];
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isRunningHelper(pid?: number, runningAt?: string): boolean {
  if (pid === undefined || !isPidAlive(pid)) return false;
  if (runningAt !== undefined) {
    const started = Date.parse(runningAt);
    if (Number.isFinite(started) && Date.now() - started > RUNNING_TTL_MS) return false;
  }
  return true;
}

export function clearPostUpgradeState(home: string): void {
  try {
    if (readState(home).postUpgrade !== undefined) updateState(home, { postUpgrade: null });
  } catch {
    // ignore
  }
}

export function recordPostUpgradeStart(home: string, pid: number | undefined): void {
  try {
    const state = readState(home);
    const prev = state.postUpgrade?.id === POST_UPGRADE_ID ? state.postUpgrade.attempts : 0;
    updateState(home, {
      postUpgrade: {
        id: POST_UPGRADE_ID,
        attempts: prev + 1,
        ...(pid !== undefined ? { runningPid: pid, runningAt: new Date().toISOString() } : {}),
      },
    });
  } catch {
    // ignore
  }
}

function finishPostUpgradeAttempt(home: string, outcome: "done" | "busy" | "failed"): void {
  try {
    if (outcome === "done") {
      clearPostUpgradeState(home);
      return;
    }
    const pu = readState(home).postUpgrade;
    if (outcome === "busy") {
      if (pu === undefined || pu === null || pu.id !== POST_UPGRADE_ID) return;
      const attempts = pu.runningPid === process.pid ? Math.max(0, pu.attempts - 1) : pu.attempts;
      updateState(home, { postUpgrade: attempts === 0 ? null : { id: POST_UPGRADE_ID, attempts } });
      return;
    }
    const attempts =
      pu !== undefined && pu !== null && pu.id === POST_UPGRADE_ID
        ? pu.runningPid === process.pid
          ? Math.max(1, pu.attempts)
          : pu.attempts + 1
        : 1;
    updateState(home, { postUpgrade: { id: POST_UPGRADE_ID, attempts } });
  } catch {
    // ignore
  }
}

// Fast synchronous check used by trigger.ts after every command so normal
// runs never spawn a helper once the migration has finished, while one is
// already running, or after the bounded retry count is reached.
export function needsPostUpgrade(home: string, state?: UpdateState): boolean {
  if (!existsSync(recordPath(home))) return false;
  try {
    const record = loadRecord(home);
    if (record.postUpgradeDone?.includes(POST_UPGRADE_ID) ?? false) return false;
  } catch {
    return false;
  }
  const pu = (state ?? readState(home)).postUpgrade;
  if (pu !== undefined && pu !== null && pu.id === POST_UPGRADE_ID) {
    if (pu.attempts >= POST_UPGRADE_MAX_ATTEMPTS) return false;
    if (isRunningHelper(pu.runningPid, pu.runningAt)) return false;
  }
  return true;
}

// True when every step owned by the post-upgrade migration is already done on
// disk (no unmodified owned user-scope hook-json entry still needs an update,
// and on Git 2.54.0+ the global config hook is already in place if accepted).
export async function postUpgradeSatisfied(record: InstallRecord, userHome: string, home: string): Promise<boolean> {
  const copy = structuredClone(record);
  const launcher = launcherPath(home);
  const runner = launcherRunner(launcher);
  const roots = [userHome, claudeHome(userHome), codexHome(userHome), gooseHome(userHome), home];
  const guard = new Guard({ repoRoot: null, gitFolders: [], roots });
  const seenPaths = new Set<string>();
  for (const agent of AGENTS) {
    const targets = targetsFor({
      agent,
      scope: "user",
      home: userHome,
      repoRoot: null,
      version: __OPENQODEX_VERSION__,
      runner,
      launcher,
      clineCli: false,
    }).targets;
    for (const t of targets) {
      if (t.kind !== "hook-json") continue;
      if (seenPaths.has(t.path)) continue;
      seenPaths.add(t.path);
      if (!copy.hooks.some((h) => h.path === t.path)) continue;
      try {
        const action = planInstall(t, { record: copy, scope: "user", repoRoot: null, guard });
        if (action.verb === "update" && action.apply !== undefined) return false;
      } catch {
        return false;
      }
    }
  }
  if (previouslyAcceptedPrePush(copy) && (await supportsConfigHooks(userHome))) {
    try {
      const action = await planGitConfigHook(copy, home);
      if ((action.verb === "create" || action.verb === "update") && action.apply !== undefined) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function previouslyAcceptedPrePush(record: InstallRecord): boolean {
  if (record.hookChoices.some((c) => c.hook === "pre-push")) return true;
  if ((record.hookCommonDirs ?? []).some((c) => c.hook === "pre-push")) return true;
  return record.files.some((f) => f.usesLauncher && (f.path.endsWith("/pre-push") || f.path.endsWith("\\pre-push")));
}

function buildUpgradeNotice(opts: {
  refreshedHooks: string[];
  codexRefreshed: boolean;
  configHookInstalled: boolean;
  launcher: string;
}): string {
  const parts: string[] = [];
  if (opts.codexRefreshed) parts.push("refreshed Codex hook (run /hooks in Codex once)");
  else if (opts.refreshedHooks.length > 0) parts.push("refreshed agent hook");
  if (opts.configHookInstalled) parts.push("enabled the global Git pre-push hook");
  const runner = launcherRunner(opts.launcher);
  const undo = `${runner} init --uninstall`;
  return `OpenQodex upgraded your hooks: ${parts.join(", ")}. Undo: ${undo}`;
}

export async function runPostUpgradeWorker(opts: {
  home?: string;
  userHome?: string;
  wait?: number;
} = {}): Promise<PostUpgradeResult> {
  const home = opts.home ?? openqodexHome();
  const userHome = opts.userHome ?? homedir();
  const wait = opts.wait ?? 0;
  try {
    return await withBoundary(home, { wait }, async (): Promise<PostUpgradeResult> => {
      if (!existsSync(launcherPath(home))) {
        finishPostUpgradeAttempt(home, "done");
        return { outcome: "gone", refreshedHooks: [], codexRefreshed: false, configHookInstalled: false };
      }
      const record = loadRecord(home);
      const recordBefore = serialize(record);
      if (record.postUpgradeDone?.includes(POST_UPGRADE_ID)) {
        finishPostUpgradeAttempt(home, "done");
        return { outcome: "already-done", refreshedHooks: [], codexRefreshed: false, configHookInstalled: false };
      }

      const launcher = launcherPath(home);
      const runner = launcherRunner(launcher);
      const roots = [userHome, claudeHome(userHome), codexHome(userHome), gooseHome(userHome), home];
      const guard = new Guard({ repoRoot: null, gitFolders: [], roots });

      const refreshedHooks: string[] = [];
      let codexRefreshed = false;
      const seenPaths = new Set<string>();

      // 1. Refresh unmodified owned user-scope hook-json entries.
      for (const agent of AGENTS) {
        const targets = targetsFor({
          agent,
          scope: "user",
          home: userHome,
          repoRoot: null,
          version: __OPENQODEX_VERSION__,
          runner,
          launcher,
          clineCli: false,
        }).targets;
        for (const t of targets) {
          if (t.kind !== "hook-json") continue;
          if (seenPaths.has(t.path)) continue;
          seenPaths.add(t.path);
          if (!record.hooks.some((h) => h.path === t.path)) continue;
          const ctx: Ctx = { record, scope: "user", repoRoot: null, guard };
          try {
            const action = planInstall(t, ctx);
            if (action.verb !== "update" || action.apply === undefined) continue;
            if (action.guard && readText(action.guard.path) !== action.guard.before) continue;
            await action.apply();
            refreshedHooks.push(t.path);
            if (agent === "codex") codexRefreshed = true;
          } catch {
            // Never fail the rest of the upgrade if one file cannot be read or written.
          }
        }
      }

      // 2. On Git 2.54.0+, enable the machine-wide Git config hook ONLY if this
      //    machine previously accepted a pre-push hook (never overriding --hook none).
      let configHookInstalled = false;
      if (previouslyAcceptedPrePush(record) && (await supportsConfigHooks(userHome))) {
        try {
          const action = await planGitConfigHook(record, home);
          if ((action.verb === "create" || action.verb === "update") && action.apply !== undefined) {
            await action.apply();
            configHookInstalled = true;
          }
        } catch {
          // Leave existing hooks intact if git config cannot be written.
        }
      }

      // 3. Mark done inside the install lock so future commands are no-ops.
      markPostUpgradeDone(record);
      saveRecord(home, record, recordBefore, guard);

      // 4. Clear retry state and record one crisp notice with undo command if anything upgraded.
      if (refreshedHooks.length > 0 || configHookInstalled) {
        try {
          const text = buildUpgradeNotice({ refreshedHooks, codexRefreshed, configHookInstalled, launcher });
          const state = readState(home);
          if (state.notice !== null && state.notice.version === __OPENQODEX_VERSION__) {
            if (!state.notice.text.includes(text)) {
              updateState(home, { notice: { ...state.notice, text: `${state.notice.text}\n${text}` }, postUpgrade: null });
            } else {
              clearPostUpgradeState(home);
            }
          } else {
            updateState(home, { notice: { version: __OPENQODEX_VERSION__, text }, postUpgrade: null });
          }
        } catch {
          // A lost notice does not undo the upgrade.
        }
      } else {
        finishPostUpgradeAttempt(home, "done");
      }

      return { outcome: "done", refreshedHooks, codexRefreshed, configHookInstalled };
    });
  } catch (error) {
    if (error instanceof BoundaryError && error.held) {
      finishPostUpgradeAttempt(home, "busy");
      return { outcome: "busy", refreshedHooks: [], codexRefreshed: false, configHookInstalled: false };
    }
    finishPostUpgradeAttempt(home, "failed");
    return { outcome: "failed", refreshedHooks: [], codexRefreshed: false, configHookInstalled: false };
  }
}
