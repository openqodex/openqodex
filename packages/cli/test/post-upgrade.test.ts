// One-time detached post-upgrade helper (Piece B6, Traps T8-T11), run through
// the real built CLI and launcher in temp homes.
//
// Ways it could fail, written before the code:
//  1. After an update from 0.29.3, an unmodified Codex hook keeps its old
//     statusMessage instead of being refreshed to revision 3.2.
//  2. A hook entry the developer edited after install is overwritten.
//  3. On Git 2.54.0+, the machine-wide config hook is not enabled for an
//     install that accepted a pre-push hook before, OR is enabled for an
//     install that only chose --hook none.
//  4. No notice is saved, or the notice omits the undo command or the Codex
//     "/hooks" hint when Codex's hook was refreshed.
//  5. The helper runs more than once instead of becoming a no-op after
//     recording postUpgradeDone in install.json.
//  6. When the install commit boundary is held, the helper marks itself done
//     without running, instead of retrying on the next command.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { withBoundary } from "../src/agents/lock.js";
import { POST_UPGRADE_ID } from "../src/update/post-upgrade.js";
import { cli, env, globalConfigHook, lockTools, sandbox, type Sandbox } from "./init-helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const gitVer = /git version (\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout);
const hasGit254 = gitVer !== null && (Number(gitVer[1]) > 2 || (Number(gitVer[1]) === 2 && Number(gitVer[2]) >= 54));

function launch(s: Sandbox, args: string[]) {
  return spawnSync("sh", [join(s.oqHome, "bin/openqodex"), ...args], {
    encoding: "utf8",
    env: env(s),
    cwd: s.repo,
    timeout: 60_000,
  });
}

async function waitFor(check: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Simulates an install left behind by 0.29.3 right after the old worker
// switched runtime/current to this build: Codex hook carries statusMessage,
// no global config hook yet, and install.json has no postUpgradeDone marker.
function simulate029Install(s: Sandbox, opts: { hookChoice: "pre-push" | "none"; editCodex?: boolean }): void {
  lockTools(s);
  const args = ["init", "--yes", "--agent", "codex", "--agent", "claude-code", "--no-repo", "--hook", opts.hookChoice];
  const r = cli(s, args);
  expect(r.status, r.stderr).toBe(0);

  // Remove any global config hook written by this build's init so we start in
  // the exact 0.29.3 state.
  spawnSync("git", ["config", "--global", "--remove-section", "hook.openqodex"], { cwd: s.repo, env: env(s), encoding: "utf8" });

  // Rewrite Codex's hooks.json to the 0.29.3 shape (with statusMessage) and
  // record that exact entry in install.json (unless editCodex simulates a user edit).
  const codexHooksPath = join(s.home, ".codex/hooks.json");
  const launcher = join(s.oqHome, "bin/openqodex");
  const oldGroup = {
    matcher: "^Bash$",
    hooks: [
      {
        type: "command",
        command: `'${launcher}' hook check`,
        statusMessage: "OpenQodex: checking for a review before push",
      },
    ],
  };
  const diskGroup = opts.editCodex
    ? {
        matcher: "^Bash$",
        hooks: [
          {
            type: "command",
            command: `'${launcher}' hook check`,
            statusMessage: "My custom status message",
          },
        ],
      }
    : oldGroup;
  writeFileSync(codexHooksPath, `${JSON.stringify({ hooks: { PreToolUse: [diskGroup] } }, null, 2)}\n`);

  const recPath = join(s.oqHome, "install.json");
  const rec = JSON.parse(readFileSync(recPath, "utf8")) as {
    hooks: { path: string; entry: unknown }[];
    gitConfigHook?: unknown;
    postUpgradeDone?: string[];
  };
  for (const h of rec.hooks) {
    if (h.path === codexHooksPath) h.entry = oldGroup;
  }
  delete rec.gitConfigHook;
  delete rec.postUpgradeDone;
  writeFileSync(recPath, `${JSON.stringify(rec, null, 2)}\n`);
}

describe("Piece B6: one-time detached post-upgrade helper", () => {
  it("1, 3, 4, 5. refreshes unmodified Codex hook, enables Git 2.54+ config hook when accepted before, saves one crisp notice, and is a no-op on the second run", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push" });
    const codexPath = join(s.home, ".codex/hooks.json");
    expect(readFileSync(codexPath, "utf8")).toContain("statusMessage");
    expect(globalConfigHook(s)).toBeNull();

    // First command through the launcher spawns detached __post-upgrade.
    const first = launch(s, ["guide", "config"]);
    expect(first.status, first.stderr).toBe(0);

    // Wait for the detached helper to record postUpgradeDone.
    const recPath = join(s.oqHome, "install.json");
    await waitFor(
      () => {
        const rec = JSON.parse(readFileSync(recPath, "utf8")) as { postUpgradeDone?: string[] };
        return rec.postUpgradeDone?.includes(POST_UPGRADE_ID) === true;
      },
      10_000,
      "postUpgradeDone in install.json",
    );

    // Codex statusMessage was removed automatically.
    const refreshedCodex = readFileSync(codexPath, "utf8");
    expect(refreshedCodex).not.toContain("statusMessage");
    expect(refreshedCodex).toContain("hook check");

    // Global Git config hook installed on Git 2.54+.
    if (hasGit254) {
      expect(globalConfigHook(s)).toContain("hook pre-push-global");
    }

    // Notice saved in update.json and printed ONCE on the next command.
    const mtimeBefore = statSync(codexPath).mtimeMs;
    const second = launch(s, ["guide", "config"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stderr).toContain("OpenQodex upgraded your hooks:");
    expect(second.stderr).toContain("run /hooks in Codex once");
    expect(second.stderr).toContain("Undo:");

    // Third command: notice is gone, helper is a no-op and writes nothing.
    const third = launch(s, ["guide", "config"]);
    expect(third.status, third.stderr).toBe(0);
    expect(third.stderr).not.toContain("OpenQodex upgraded your hooks:");
    expect(statSync(codexPath).mtimeMs).toBe(mtimeBefore);
  }, 60_000);

  it("2, 3. preserves a user-edited Codex hook and never enables the config hook when the install only chose --hook none", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "none", editCodex: true });
    const codexPath = join(s.home, ".codex/hooks.json");
    const editedBefore = readFileSync(codexPath, "utf8");
    expect(editedBefore).toContain("My custom status message");

    const r = launch(s, ["guide", "config"]);
    expect(r.status, r.stderr).toBe(0);

    const recPath = join(s.oqHome, "install.json");
    await waitFor(
      () => {
        const rec = JSON.parse(readFileSync(recPath, "utf8")) as { postUpgradeDone?: string[] };
        return rec.postUpgradeDone?.includes(POST_UPGRADE_ID) === true;
      },
      10_000,
      "postUpgradeDone for edited/--hook none install",
    );

    // User-edited entry untouched.
    expect(readFileSync(codexPath, "utf8")).toBe(editedBefore);
    // --hook none never overridden.
    expect(globalConfigHook(s)).toBeNull();
    // Nothing upgraded, so no upgrade notice saved.
    const updatePath = join(s.oqHome, "update.json");
    if (existsSync(updatePath)) {
      const state = JSON.parse(readFileSync(updatePath, "utf8")) as { notice?: unknown };
      expect(state.notice ?? null).toBeNull();
    }
  }, 60_000);

  it("6. retries on the next command when the install commit boundary is held", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push" });
    const codexPath = join(s.home, ".codex/hooks.json");
    const recPath = join(s.oqHome, "install.json");

    // Hold the commit boundary while the first command runs.
    await withBoundary(s.oqHome, { wait: 5000 }, async () => {
      const first = launch(s, ["guide", "config"]);
      expect(first.status, first.stderr).toBe(0);
      await new Promise((r) => setTimeout(r, 800));
    });

    // Helper saw lock held and did NOT mark done.
    const afterHeld = JSON.parse(readFileSync(recPath, "utf8")) as { postUpgradeDone?: string[] };
    expect(afterHeld.postUpgradeDone?.includes(POST_UPGRADE_ID) ?? false).toBe(false);
    expect(readFileSync(codexPath, "utf8")).toContain("statusMessage");

    // Next command after lock release runs the helper and finishes migration.
    const retry = launch(s, ["guide", "config"]);
    expect(retry.status, retry.stderr).toBe(0);
    await waitFor(
      () => {
        const rec = JSON.parse(readFileSync(recPath, "utf8")) as { postUpgradeDone?: string[] };
        return rec.postUpgradeDone?.includes(POST_UPGRADE_ID) === true;
      },
      10_000,
      "postUpgradeDone after retry",
    );
    expect(readFileSync(codexPath, "utf8")).not.toContain("statusMessage");
  }, 60_000);
});
