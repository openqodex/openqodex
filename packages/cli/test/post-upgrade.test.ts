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
//  7. A helper that always fails spawns on every command forever instead of
//     stopping after 3 attempts, or starts a second helper while one runs,
//     or prevents a later `init` from finishing the migration.
//  8. `init --agent claude-code` marks postUpgradeDone even though Codex's
//     recorded user-scope hook was not refreshed.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { withBoundary } from "../src/agents/lock.js";
import { POST_UPGRADE_ID } from "../src/update/post-upgrade.js";
import { BIN, cli, env, globalConfigHook, lockTools, sandbox, type Sandbox } from "./init-helpers.js";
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

  it("7. a helper that always fails starts at most 3 times across 10 commands, never starts concurrently, and a later init still completes the migration", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push" });
    const version = (JSON.parse(readFileSync(join(BIN, "..", "..", "package.json"), "utf8")) as { version: string }).version;
    const runtimeBin = join(s.oqHome, "runtime", version, "dist", "bin.js");
    const origRuntimeBin = readFileSync(runtimeBin, "utf8");
    const startsLog = join(s.root, "post-upgrade-starts.log");
    const doneLog = join(s.root, "post-upgrade-done.log");
    const binUrl = pathToFileURL(BIN).href;

    // Wrap the runtime entry point to count every __post-upgrade start and exit
    // while running the real built CLI.
    writeFileSync(
      runtimeBin,
      [
        'import { appendFileSync } from "node:fs";',
        'if (process.argv.includes("__post-upgrade")) {',
        `  appendFileSync(${JSON.stringify(startsLog)}, "start\\n");`,
        `  process.on("exit", () => appendFileSync(${JSON.stringify(doneLog)}, "done\\n"));`,
        "}",
        `await import(${JSON.stringify(binUrl)});`,
        "",
      ].join("\n"),
    );

    // Replace install.json with a symlink to a copy of the same record:
    // loadRecord reads it, but saveRecord refuses symlinks and fails every time.
    const recPath = join(s.oqHome, "install.json");
    const recTarget = join(s.root, "install-target.json");
    renameSync(recPath, recTarget);
    symlinkSync(recTarget, recPath);

    const countLines = (p: string): number => (existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).length : 0);

    for (let i = 0; i < 10; i++) {
      const prevStarts = countLines(startsLog);
      const r = launch(s, ["guide", "config"]);
      expect(r.status, r.stderr).toBe(0);
      // Wait for any helper started by this command to exit before the next command.
      if (countLines(startsLog) > prevStarts) {
        await waitFor(() => countLines(doneLog) >= countLines(startsLog), 10_000, `helper exit #${i + 1}`);
      } else {
        await new Promise((res) => setTimeout(res, 100));
      }
    }

    const totalStarts = countLines(startsLog);
    expect(totalStarts).toBeGreaterThanOrEqual(1);
    expect(totalStarts).toBeLessThanOrEqual(3);

    // Restore regular install.json and original runtime copy, then verify a later `openqodex init` completes the migration.
    writeFileSync(runtimeBin, origRuntimeBin);
    rmSync(recPath);
    renameSync(recTarget, recPath);
    const initRes = cli(s, ["init", "--yes", "--agent", "codex", "--agent", "claude-code", "--no-repo"]);
    expect(initRes.status, initRes.stderr).toBe(0);
    expect(readFileSync(join(s.home, ".codex/hooks.json"), "utf8")).not.toContain("statusMessage");
    const finalRec = JSON.parse(readFileSync(recPath, "utf8")) as { postUpgradeDone?: string[] };
    expect(finalRec.postUpgradeDone?.includes(POST_UPGRADE_ID)).toBe(true);

    // Never start a second helper while one is already running.
    const s2 = sandbox();
    simulate029Install(s2, { hookChoice: "pre-push" });
    const startsLog2 = join(s2.root, "concurrent-starts.log");
    const runtimeBin2 = join(s2.oqHome, "runtime", version, "dist", "bin.js");
    writeFileSync(
      runtimeBin2,
      [
        'import { appendFileSync } from "node:fs";',
        'if (process.argv.includes("__post-upgrade")) {',
        `  appendFileSync(${JSON.stringify(startsLog2)}, "start\\n");`,
        "}",
        `await import(${JSON.stringify(binUrl)});`,
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(s2.oqHome, "update.json"),
      `${JSON.stringify({
        checkedAt: null,
        latestSeen: null,
        skipped: [],
        lastError: null,
        notice: null,
        held: null,
        userConfig: null,
        postUpgrade: { id: POST_UPGRADE_ID, attempts: 1, runningPid: process.pid, runningAt: new Date().toISOString() },
      })}\n`,
    );
    const whileRunning = launch(s2, ["guide", "config"]);
    expect(whileRunning.status, whileRunning.stderr).toBe(0);
    await new Promise((res) => setTimeout(res, 300));
    expect(countLines(startsLog2)).toBe(0);
  }, 60_000);

  it("8. init for only one agent does not mark postUpgradeDone while another recorded agent hook is still stale", () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push" });
    const codexPath = join(s.home, ".codex/hooks.json");
    const recPath = join(s.oqHome, "install.json");

    // Refresh only Claude Code: Codex still carries the 0.29.3 statusMessage.
    const partial = cli(s, ["init", "--yes", "--agent", "claude-code", "--no-repo"]);
    expect(partial.status, partial.stderr).toBe(0);
    expect(readFileSync(codexPath, "utf8")).toContain("statusMessage");
    const afterPartial = JSON.parse(readFileSync(recPath, "utf8")) as { postUpgradeDone?: string[] };
    expect(afterPartial.postUpgradeDone?.includes(POST_UPGRADE_ID) ?? false).toBe(false);

    // Refreshing Codex too completes every owned step and marks postUpgradeDone.
    const rest = cli(s, ["init", "--yes", "--agent", "codex", "--no-repo"]);
    expect(rest.status, rest.stderr).toBe(0);
    expect(readFileSync(codexPath, "utf8")).not.toContain("statusMessage");
    const afterAll = JSON.parse(readFileSync(recPath, "utf8")) as { postUpgradeDone?: string[] };
    expect(afterAll.postUpgradeDone?.includes(POST_UPGRADE_ID)).toBe(true);
  }, 60_000);
});
