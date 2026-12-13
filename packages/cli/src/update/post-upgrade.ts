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
import { readState, updateState } from "./state.js";

export const POST_UPGRADE_ID = "0.30-hooks-v1";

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

// Fast synchronous check used by trigger.ts after every command so normal
// runs never spawn a helper once the migration has finished.
export function needsPostUpgrade(home: string): boolean {
  if (!existsSync(recordPath(home))) return false;
  try {
    const record = loadRecord(home);
    return !(record.postUpgradeDone?.includes(POST_UPGRADE_ID) ?? false);
  } catch {
    return false;
  }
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
  const undo = opts.configHookInstalled ? `${runner} hook uninstall` : `${runner} init --uninstall`;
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
        return { outcome: "gone", refreshedHooks: [], codexRefreshed: false, configHookInstalled: false };
      }
      const record = loadRecord(home);
      const recordBefore = serialize(record);
      if (record.postUpgradeDone?.includes(POST_UPGRADE_ID)) {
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

      // 4. Record one crisp notice with undo command if anything upgraded.
      if (refreshedHooks.length > 0 || configHookInstalled) {
        try {
          const text = buildUpgradeNotice({ refreshedHooks, codexRefreshed, configHookInstalled, launcher });
          const state = readState(home);
          if (state.notice !== null && state.notice.version === __OPENQODEX_VERSION__) {
            if (!state.notice.text.includes(text)) {
              updateState(home, { notice: { ...state.notice, text: `${state.notice.text}\n${text}` } });
            }
          } else {
            updateState(home, { notice: { version: __OPENQODEX_VERSION__, text } });
          }
        } catch {
          // A lost notice does not undo the upgrade.
        }
      }

      return { outcome: "done", refreshedHooks, codexRefreshed, configHookInstalled };
    });
  } catch (error) {
    if (error instanceof BoundaryError && error.held) {
      return { outcome: "busy", refreshedHooks: [], codexRefreshed: false, configHookInstalled: false };
    }
    return { outcome: "failed", refreshedHooks: [], codexRefreshed: false, configHookInstalled: false };
  }
}
