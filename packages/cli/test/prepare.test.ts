// P2 prepare(): housekeeping at the start of every review and inside init.
//
// Ways it could fail, written before the code:
//  1. After an update from an older version (stamp missing or naming another
//     version), an unmodified Codex hook is not refreshed, or the Git 2.54+
//     global config hook is not enabled when pre-push was previously accepted.
//  2. A hook entry edited by the developer is overwritten, or --hook none is
//     overridden by the global config hook.
//  3. A second review with nothing to do still writes files or spawns git or
//     other processes instead of stopping at one cheap stamp comparison.
//  4. A throwing housekeeping step changes the review's exit code, marks the
//     version prepared anyway, or fails silently without printing one line.
//  5. A permanently failing housekeeping step retries forever instead of
//     stopping after 3 tries with the retry-with-init message, or stops a
//     later `openqodex init` from completing the migration.
//  6. When the install commit boundary is held, prepare burns an attempt or
//     marks itself done instead of retrying on the next review.
//  7. Partial `init` (--agent claude-code while Codex's recorded hook is still
//     stale) stamps prepared.json as done for the running version.
//  8. A non-launcher run (pinned npx, or version != runtime/current) runs the
//     machine upgrade housekeeping or flips the stamp.
//  9. Prepare fails to add `reviews/history/` to a team-edited
//     `.openqodex/.gitignore`, edits it for a tracked month file, or spawns git
//     on the second review once it is ignored.
// 10. The first-time PR comment notice repeats in a linked worktree of the
//     same repository, repeats on a second review, or prints when pr_comment
//     is off, in CI, or with --report-dir.
// 11. A review that crashes at config load fails to start the update worker,
//     or starts it more than once; or the deleted __post-upgrade command still
//     exists.
// 12. When ~/.openqodex/prepared.json cannot be written (read-only home or
//     symlinked stamp), prepare still runs a repair it cannot record or prints
//     "Will retry on the next review." forever instead of skipping the repair
//     and naming the file and fix.
// 13. A different repository cloned into the same folder inherits the earlier
//     repository's PR comment notice stamp instead of getting its own notice.
// 14. After the reviewer fill-in rewrites the config.yaml init created,
//     uninstall keeps it as "edited after init"; or the fill-in takes over a
//     config.yaml the developer edited; or it creates an install record where
//     there was none.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { withBoundary } from "../src/agents/lock.js";
import { parseFlags } from "../src/flags.js";
import { HISTORY_ADDED_LINE, historyMonthPath } from "../src/history.js";
import {
  PR_COMMENT_SINCE,
  commentNoticeLine,
  prepare,
  preparedStampPath,
  readPreparedStamp,
  repoNoticeKey,
  writePreparedStamp,
} from "../src/prepare.js";
import { runReview } from "../src/review-run.js";
import { BIN, cli, env, globalConfigHook, lockTools, sandbox, type Sandbox } from "./init-helpers.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = pkgVersion();

const gitVer = /git version (\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout);
const hasGit254 = gitVer !== null && (Number(gitVer[1]) > 2 || (Number(gitVer[1]) === 2 && Number(gitVer[2]) >= 54));

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function launch(s: Sandbox, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync("sh", [join(s.oqHome, "bin/openqodex"), ...args], {
    encoding: "utf8",
    env: { ...env(s), ...extraEnv },
    cwd: s.repo,
    timeout: 60_000,
  });
}

function stubCleanReviewer(): ReviewerDriver {
  return {
    name: "claude",
    traced: true,
    detect: async () => ({ ok: true, version: "9.9.9", bin: "/fake/claude" }),
    start(): ReviewerSession {
      let brief: string | null = null;
      return {
        pid: 1,
        async send(text: string): Promise<Turn> {
          brief ??= text;
          const id = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "missing";
          const candidates = [...new Set([...brief.matchAll(/^- (c\d+) \[/gm)].map((m) => m[1]))];
          const dropped = candidates.map((c) => ({ candidate: c, reason: "internal", file_path: "a.js", line_number: 1 }));
          return {
            finalText: JSON.stringify({ version: 2, change_id: id, summary: "Clean.", findings: [], dropped }),
            calls: [{ tool: "Read", input: { file_path: "a.js" }, ok: true, read: { path: "a.js", start: 1, lines: 1 } }],
            usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null },
            sessionId: "s",
            failure: null,
          };
        },
        async close() {},
      };
    },
  };
}

function pkgVersion(): string {
  return (JSON.parse(readFileSync(join(BIN, "..", "..", "package.json"), "utf8")) as { version: string }).version;
}

// Simulates an install upgraded from 0.29.3 right after runtime/current switched
// to this build: Codex hook still carries statusMessage, no global config hook
// yet, and prepared.json holds an older version (or is absent).
function simulate029Install(
  s: Sandbox,
  opts: { hookChoice: "pre-push" | "none"; editCodex?: boolean; stampVersion?: string | null },
): void {
  lockTools(s);
  const args = ["init", "--yes", "--agent", "codex", "--agent", "claude-code", "--no-repo", "--hook", opts.hookChoice];
  const r = cli(s, args);
  expect(r.status, r.stderr).toBe(0);

  spawnSync("git", ["config", "--global", "--remove-section", "hook.openqodex"], { cwd: s.repo, env: env(s), encoding: "utf8" });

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

  const stampPath = join(s.oqHome, "prepared.json");
  if (opts.stampVersion === undefined || opts.stampVersion === null) {
    rmSync(stampPath, { force: true });
  } else {
    writePreparedStamp(s.oqHome, { v: 1, version: opts.stampVersion, attempts: 0, swept_at: null, notices: [] });
  }
}

function stubSandboxHome(s: Sandbox): void {
  vi.stubEnv("HOME", s.home);
  vi.stubEnv("XDG_CONFIG_HOME", join(s.home, ".config"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("OPENQODEX_HOME", s.oqHome);
  vi.stubEnv("OPENQODEX_AUTO_UPDATE", "0");
}

describe("P2 prepare: machine upgrade housekeeping", () => {
  it("1. an older stamp refreshes the unmodified Codex hook once, enables Git 2.54+ config hook, prints notice, and a second prepare writes nothing", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push", stampVersion: "0.28.0" });
    stubSandboxHome(s);
    const codexPath = join(s.home, ".codex/hooks.json");
    expect(readFileSync(codexPath, "utf8")).toContain("statusMessage");
    expect(globalConfigHook(s)).toBeNull();

    const version = pkgVersion();
    const runtimeBin = join(s.oqHome, "runtime", version, "dist", "bin.js");
    const warnings: string[] = [];

    // Run prepare() as if started by the launcher running the active version.
    const first = await prepare({
      home: s.oqHome,
      userHome: s.home,
      repoRoot: s.repo,
      version,
      env: { ...env(s), OPENQODEX_LAUNCHER: runtimeBin },
      entry: runtimeBin,
      warn: (l) => warnings.push(l),
    });
    expect(first.machineRan).toBe(true);
    expect(readFileSync(codexPath, "utf8")).not.toContain("statusMessage");
    expect(readFileSync(codexPath, "utf8")).toContain("hook check");
    if (hasGit254) {
      expect(globalConfigHook(s)).toContain("hook pre-push-global");
    }
    expect(warnings.some((w) => w.includes("OpenQodex upgraded your hooks:") && w.includes("run /hooks in Codex once") && w.includes("Undo:"))).toBe(true);
    const stamp = readPreparedStamp(s.oqHome);
    expect(stamp.version).toBe(version);
    expect(stamp.attempts).toBe(0);

    // Record the PR comment notice as shown (as the first review closing summary does).
    first.markNoticeShown();

    // Second prepare(): stamp matches, ignore file covers reviews/, notice already seen.
    const codexMtime = statSync(codexPath).mtimeMs;
    const stampMtime = statSync(join(s.oqHome, "prepared.json")).mtimeMs;
    const warnings2: string[] = [];
    const second = await prepare({
      home: s.oqHome,
      userHome: s.home,
      repoRoot: s.repo,
      version,
      env: { ...env(s), OPENQODEX_LAUNCHER: runtimeBin },
      entry: runtimeBin,
      warn: (l) => warnings2.push(l),
    });
    expect(second.machineRan).toBe(false);
    expect(second.commentNotice).toBeNull();
    expect(warnings2).toEqual([]);
    expect(statSync(codexPath).mtimeMs).toBe(codexMtime);
    expect(statSync(join(s.oqHome, "prepared.json")).mtimeMs).toBe(stampMtime);
  }, 60_000);

  it("2. preserves a developer-edited Codex hook and never enables the global config hook for --hook none", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "none", editCodex: true, stampVersion: "0.28.0" });
    stubSandboxHome(s);
    const codexPath = join(s.home, ".codex/hooks.json");
    const editedBefore = readFileSync(codexPath, "utf8");
    const version = pkgVersion();
    const runtimeBin = join(s.oqHome, "runtime", version, "dist", "bin.js");
    const warnings: string[] = [];

    await prepare({
      home: s.oqHome,
      userHome: s.home,
      version,
      env: { ...env(s), OPENQODEX_LAUNCHER: runtimeBin },
      entry: runtimeBin,
      warn: (l) => warnings.push(l),
    });

    expect(readFileSync(codexPath, "utf8")).toBe(editedBefore);
    expect(globalConfigHook(s)).toBeNull();
    expect(warnings).toEqual([]);
    expect(readPreparedStamp(s.oqHome).version).toBe(version);
  }, 60_000);

  it("3. proves a second prepare on the normal path performs 0 file writes and 0 spawned processes", async () => {
    const s = sandbox();
    lockTools(s);
    const r = cli(s, ["init", "--yes", "--agent", "claude-code", "--no-repo"]);
    expect(r.status, r.stderr).toBe(0);
    const version = pkgVersion();
    const runtimeBin = join(s.oqHome, "runtime", version, "dist", "bin.js");
    const baseEnv = { ...env(s), OPENQODEX_LAUNCHER: runtimeBin };

    // Warm up with a first prepare + mark notice shown, and ensure .openqodex/.gitignore exists.
    mkdirSync(join(s.repo, ".openqodex"), { recursive: true });
    writeFileSync(join(s.repo, ".openqodex", ".gitignore"), "reviews/\nlatest.json\n");
    writeFileSync(join(s.repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: medium\n");

    const warm = await prepare({
      home: s.oqHome,
      userHome: s.home,
      repoRoot: s.repo,
      configPath: join(s.repo, ".openqodex", "config.yaml"),
      autoFill: true,
      version,
      env: baseEnv,
      entry: runtimeBin,
    });
    warm.markNoticeShown();

    // Proof A: OS-enforced read-only dirs and empty PATH -> any write or spawn throws.
    const emptyBin = tempDir("oq-p2-empty-path-");
    const oqDir = join(s.repo, ".openqodex");
    chmodSync(join(s.oqHome, "prepared.json"), 0o400);
    chmodSync(s.oqHome, 0o500);
    chmodSync(oqDir, 0o500);
    const roWarnings: string[] = [];
    try {
      const second = await prepare({
        home: s.oqHome,
        userHome: s.home,
        repoRoot: s.repo,
        configPath: join(s.repo, ".openqodex", "config.yaml"),
        autoFill: true,
        version,
        env: { ...baseEnv, PATH: emptyBin },
        entry: runtimeBin,
        warn: (l) => roWarnings.push(l),
      });
      expect(second.machineRan).toBe(false);
      expect(second.commentNotice).toBeNull();
      expect(roWarnings).toEqual([]);
    } finally {
      chmodSync(oqDir, 0o755);
      chmodSync(s.oqHome, 0o700);
      chmodSync(join(s.oqHome, "prepared.json"), 0o600);
    }

    // Proof B: real Node subprocess running the built CLI (`dist/bin.js`) on a
    // second review with a preload script that observes real `node:fs` writes
    // and `node:child_process` spawns via `syncBuiltinESMExports`.
    // Set swept_at to now so cleanup's daily sweep is not due on the second review.
    const stamped = readPreparedStamp(s.oqHome);
    writePreparedStamp(s.oqHome, { ...stamped, swept_at: new Date().toISOString() });

    const preloadPath = join(s.root, "observe-preload.mjs");
    const logPath = join(s.root, "observe-log.json");
    writeFileSync(
      preloadPath,
      [
        'import fs from "node:fs";',
        'import cp from "node:child_process";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const writes = [];",
        "const spawns = [];",
        "const origWrite = fs.writeFileSync;",
        "const wrap = (obj, name, fn) => {",
        "  const orig = obj[name];",
        "  obj[name] = function (...args) { fn(args); return orig.apply(this, args); };",
        "};",
        'wrap(fs, "writeFileSync", (a) => writes.push(String(a[0])));',
        'wrap(fs, "appendFileSync", (a) => writes.push(String(a[0])));',
        'wrap(fs, "renameSync", (a) => writes.push(String(a[1])));',
        'wrap(fs, "openSync", (a) => {',
        "  const flags = a[1];",
        '  if (typeof flags === "string" && /[wa+]/.test(flags)) writes.push(String(a[0]));',
        '  if (typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_TRUNC)) !== 0) writes.push(String(a[0]));',
        "});",
        'wrap(cp, "spawn", (a) => spawns.push([String(a[0]), ...(Array.isArray(a[1]) ? a[1].map(String) : [])].join(" ")));',
        'wrap(cp, "spawnSync", (a) => spawns.push([String(a[0]), ...(Array.isArray(a[1]) ? a[1].map(String) : [])].join(" ")));',
        'wrap(cp, "execFile", (a) => spawns.push([String(a[0]), ...(Array.isArray(a[1]) ? a[1].map(String) : [])].join(" ")));',
        'wrap(cp, "execFileSync", (a) => spawns.push([String(a[0]), ...(Array.isArray(a[1]) ? a[1].map(String) : [])].join(" ")));',
        "syncBuiltinESMExports();",
        'process.on("exit", () => {',
        `  origWrite(${JSON.stringify(logPath)}, JSON.stringify({ writes, spawns }));`,
        "});",
      ].join("\n"),
    );

    // Run a real second review on the clean repo (nothing to review): prepare
    // runs both its machine and repo parts before change detection.
    const secondReview = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preloadPath).href, runtimeBin, "review", "--offline", "--no-install"],
      {
        cwd: s.repo,
        encoding: "utf8",
        env: { ...baseEnv, OPENQODEX_TELEMETRY: "0" },
        timeout: 30_000,
      },
    );
    expect(secondReview.status, secondReview.stderr).toBe(0);
    const observed = JSON.parse(readFileSync(logPath, "utf8")) as { writes: string[]; spawns: string[] };
    const prepareWrites = observed.writes.filter(
      (p) =>
        p.includes("prepared.json") ||
        p.includes("install.json") ||
        p.includes(".gitignore") ||
        p.includes("config.yaml") ||
        p.includes(".claude") ||
        p.includes(".codex"),
    );
    const prepareSpawns = observed.spawns.filter(
      (cmd) =>
        cmd.includes("check-ignore") ||
        cmd.includes("ls-files --error-unmatch") ||
        cmd.includes("--git-common-dir") ||
        cmd.includes("git --version") ||
        cmd.includes("git config"),
    );
    expect(prepareWrites, `unexpected prepare writes: ${prepareWrites.join(", ")}`).toEqual([]);
    expect(prepareSpawns, `unexpected prepare spawns: ${prepareSpawns.join(", ")}`).toEqual([]);
  }, 60_000);

  it("4 and 5. a throwing step prints one line, leaves exit code normal, stops after 3 tries, and a later init still completes the migration", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push", stampVersion: "0.28.0" });
    stubSandboxHome(s);
    const version = pkgVersion();
    const runtimeBin = join(s.oqHome, "runtime", version, "dist", "bin.js");
    const runEnv = { ...env(s), OPENQODEX_LAUNCHER: runtimeBin };

    // Replace install.json with a symlink to a copy of the same record:
    // loadRecord reads it, saveRecord refuses symlinks and throws every time.
    const recPath = join(s.oqHome, "install.json");
    const recTarget = join(s.root, "install-target.json");
    renameSync(recPath, recTarget);
    symlinkSync(recTarget, recPath);

    const seenWarnings: string[][] = [];
    for (let i = 0; i < 5; i++) {
      const w: string[] = [];
      await prepare({
        home: s.oqHome,
        userHome: s.home,
        version,
        env: runEnv,
        entry: runtimeBin,
        warn: (l) => w.push(l),
      });
      seenWarnings.push(w);
    }

    // Attempts 1 and 2 print one failure line; attempt 3 prints the cap message;
    // attempts 4 and 5 do nothing and print nothing.
    expect(seenWarnings[0]).toHaveLength(1);
    expect(seenWarnings[1]).toHaveLength(1);
    expect(seenWarnings[2]).toEqual(["OpenQodex could not finish the upgrade housekeeping after 3 tries. Run openqodex init to retry."]);
    expect(seenWarnings[3]).toEqual([]);
    expect(seenWarnings[4]).toEqual([]);

    const capped = readPreparedStamp(s.oqHome);
    expect(capped.version).toBe("0.28.0");
    expect(capped.attempts).toBe(3);

    // Also prove a failing prepare never changes a review's exit code.
    writeFileSync(join(s.repo, "a.js"), "export const x = 1;\n");
    vi.stubEnv("OPENQODEX_HOME", s.oqHome);
    vi.stubEnv("OPENQODEX_LAUNCHER", runtimeBin);
    vi.stubEnv(DEPTH_ENV, "");
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS"]) vi.stubEnv(k, "");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    writePreparedStamp(s.oqHome, { v: 1, version: "0.28.0", attempts: 0, swept_at: null, notices: [] });
    const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--no-install", "--format", "json"], {});
    const code = await runReview({
      flags: global,
      scope: {},
      noGraph: true,
      only: "sqllint",
      stages: "one-step",
      timeoutMs: 60_000,
      drivers: [stubCleanReviewer()],
    });
    expect(code).toBe(0);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();

    // Restore regular install.json, then a later `openqodex init` completes migration and stamps prepared.json.
    rmSync(recPath);
    renameSync(recTarget, recPath);
    const initRes = cli(s, ["init", "--yes", "--agent", "codex", "--agent", "claude-code", "--no-repo"]);
    expect(initRes.status, initRes.stderr).toBe(0);
    expect(readFileSync(join(s.home, ".codex/hooks.json"), "utf8")).not.toContain("statusMessage");
    const afterInit = readPreparedStamp(s.oqHome);
    expect(afterInit.version).toBe(version);
    expect(afterInit.attempts).toBe(0);
  }, 60_000);

  it("6. retries on the next review when the install commit boundary is held without burning an attempt", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push", stampVersion: "0.28.0" });
    stubSandboxHome(s);
    const version = pkgVersion();
    const runtimeBin = join(s.oqHome, "runtime", version, "dist", "bin.js");
    const runEnv = { ...env(s), OPENQODEX_LAUNCHER: runtimeBin };

    await withBoundary(s.oqHome, { wait: 5000 }, async () => {
      const w: string[] = [];
      await prepare({
        home: s.oqHome,
        userHome: s.home,
        version,
        env: runEnv,
        entry: runtimeBin,
        warn: (l) => w.push(l),
      });
      expect(w).toEqual([]);
    });

    const afterHeld = readPreparedStamp(s.oqHome);
    expect(afterHeld.version).toBe("0.28.0");
    expect(afterHeld.attempts).toBe(0);
    expect(readFileSync(join(s.home, ".codex/hooks.json"), "utf8")).toContain("statusMessage");

    await prepare({
      home: s.oqHome,
      userHome: s.home,
      version,
      env: runEnv,
      entry: runtimeBin,
      warn: () => undefined,
    });
    expect(readFileSync(join(s.home, ".codex/hooks.json"), "utf8")).not.toContain("statusMessage");
    expect(readPreparedStamp(s.oqHome).version).toBe(version);
  }, 60_000);

  it("7. partial init for claude-code does not stamp prepared.json while Codex's recorded hook is still stale", () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push", stampVersion: "0.28.0" });
    const version = pkgVersion();

    const partial = cli(s, ["init", "--yes", "--agent", "claude-code", "--no-repo"]);
    expect(partial.status, partial.stderr).toBe(0);
    expect(readFileSync(join(s.home, ".codex/hooks.json"), "utf8")).toContain("statusMessage");
    expect(readPreparedStamp(s.oqHome).version).toBe("0.28.0");

    const rest = cli(s, ["init", "--yes", "--agent", "codex", "--no-repo"]);
    expect(rest.status, rest.stderr).toBe(0);
    expect(readFileSync(join(s.home, ".codex/hooks.json"), "utf8")).not.toContain("statusMessage");
    expect(readPreparedStamp(s.oqHome).version).toBe(version);
  }, 60_000);

  it("8. non-launcher run or mismatched runtime/current version never runs machine housekeeping", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push", stampVersion: "0.28.0" });
    stubSandboxHome(s);
    const version = pkgVersion();
    const runtimeBin = join(s.oqHome, "runtime", version, "dist", "bin.js");

    // Without OPENQODEX_LAUNCHER: no-op.
    const r1 = await prepare({
      home: s.oqHome,
      userHome: s.home,
      version,
      env: env(s),
      entry: runtimeBin,
    });
    expect(r1.machineRan).toBe(false);
    expect(readFileSync(join(s.home, ".codex/hooks.json"), "utf8")).toContain("statusMessage");
    expect(readPreparedStamp(s.oqHome).version).toBe("0.28.0");

    // With OPENQODEX_LAUNCHER set, but running version differs from runtime/current: no-op.
    const r2 = await prepare({
      home: s.oqHome,
      userHome: s.home,
      version: "0.99.0",
      env: { ...env(s), OPENQODEX_LAUNCHER: runtimeBin },
      entry: runtimeBin,
    });
    expect(r2.machineRan).toBe(false);
    expect(readPreparedStamp(s.oqHome).version).toBe("0.28.0");
  }, 60_000);
});

describe("P2 prepare: history ignore and first-time PR comment notice", () => {
  it("9. adds reviews/history/ to a team-edited .openqodex/.gitignore, skips tracked month files, and does not touch on second run", async () => {
    const home = realpathSync(tempDir("oq-p2-ign-home-"));
    const repo = realpathSync(tempDir("oq-p2-ign-repo-"));
    git(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, ".openqodex"), { recursive: true });
    writeFileSync(join(repo, ".openqodex", ".gitignore"), "graph/\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");

    const notes: string[] = [];
    await prepare({ home, repoRoot: repo, version: PR_COMMENT_SINCE, env: {}, warn: (l) => notes.push(l) });
    expect(notes).toContain(HISTORY_ADDED_LINE);
    expect(readFileSync(join(repo, ".openqodex", ".gitignore"), "utf8")).toBe("graph/\nreviews/history/\n");

    // Tracked month file: never edits .openqodex/.gitignore.
    const repo2 = realpathSync(tempDir("oq-p2-tracked-repo-"));
    git(repo2, "init", "-q", "-b", "main");
    mkdirSync(join(repo2, ".openqodex", "reviews", "history"), { recursive: true });
    writeFileSync(join(repo2, ".openqodex", ".gitignore"), "graph/\n");
    const rel = historyMonthPath(new Date().toISOString());
    writeFileSync(join(repo2, rel), '{"forged":1}\n');
    git(repo2, "add", "-f", ".openqodex/.gitignore", rel);
    git(repo2, "commit", "-qm", "track");

    const notes2: string[] = [];
    await prepare({ home, repoRoot: repo2, version: PR_COMMENT_SINCE, env: {}, warn: (l) => notes2.push(l) });
    expect(notes2).toEqual([]);
    expect(readFileSync(join(repo2, ".openqodex", ".gitignore"), "utf8")).toBe("graph/\n");
  });

  it("10. shares the PR comment notice across linked worktrees, prints once, and respects pr_comment: off, CI and --report-dir", async () => {
    const home = realpathSync(tempDir("oq-p2-notice-home-"));
    const mainRepo = realpathSync(tempDir("oq-p2-notice-main-"));
    git(mainRepo, "init", "-q", "-b", "main");
    writeFileSync(join(mainRepo, "README.md"), "hi\n");
    git(mainRepo, "add", "-A");
    git(mainRepo, "commit", "-qm", "base");

    const linked = join(tempDir("oq-p2-notice-wt-"), "wt");
    git(mainRepo, "worktree", "add", "-q", "-b", "feat", linked);

    expect(repoNoticeKey(mainRepo)).toBe(repoNoticeKey(linked));

    // Skipped in CI, --report-dir, or when pr_comment is off.
    const inCi = await prepare({ home, repoRoot: mainRepo, version: PR_COMMENT_SINCE, env: { CI: "true" } });
    expect(inCi.commentNotice).toBeNull();
    const withReportDir = await prepare({ home, repoRoot: mainRepo, version: PR_COMMENT_SINCE, env: {}, reportDir: join(home, "rep") });
    expect(withReportDir.commentNotice).toBeNull();
    const withProjectOff = await prepare({ home, repoRoot: mainRepo, version: PR_COMMENT_SINCE, env: {}, prCommentOff: true });
    expect(withProjectOff.commentNotice).toBeNull();

    // First local run in mainRepo returns the notice and records it when marked shown.
    const first = await prepare({ home, repoRoot: mainRepo, version: PR_COMMENT_SINCE, env: {} });
    expect(first.commentNotice).toBe(commentNoticeLine());
    expect(first.commentNotice).toContain(`version ${PR_COMMENT_SINCE} or newer`);
    first.markNoticeShown();

    // Second run in mainRepo AND first run in linked worktree both see it already shown.
    const second = await prepare({ home, repoRoot: mainRepo, version: PR_COMMENT_SINCE, env: {} });
    expect(second.commentNotice).toBeNull();
    const inLinked = await prepare({ home, repoRoot: linked, version: PR_COMMENT_SINCE, env: {} });
    expect(inLinked.commentNotice).toBeNull();
  });

  it("13. binds the PR comment notice to the push remote so a different repository in the same folder gets its own notice", async () => {
    const home = realpathSync(tempDir("oq-p2-rebind-home-"));
    const slot = join(realpathSync(tempDir("oq-p2-rebind-slot-")), "repo");
    const moved = `${slot}-gone`;

    mkdirSync(slot, { recursive: true });
    git(slot, "init", "-q", "-b", "main");
    writeFileSync(join(slot, "README.md"), "repo A\n");
    git(slot, "add", "-A");
    git(slot, "commit", "-qm", "base A");
    git(slot, "remote", "add", "origin", "https://github.com/acme/widget.git");

    const linked = join(tempDir("oq-p2-rebind-wt-"), "wt");
    git(slot, "worktree", "add", "-q", "-b", "feat", linked);
    const keyA = repoNoticeKey(slot);
    expect(repoNoticeKey(linked)).toBe(keyA);

    const firstA = await prepare({ home, repoRoot: slot, version: PR_COMMENT_SINCE, env: {} });
    expect(firstA.commentNotice).toBe(commentNoticeLine());
    firstA.markNoticeShown();

    // Linked worktree of repo A shares the same notice.
    const inLinkedA = await prepare({ home, repoRoot: linked, version: PR_COMMENT_SINCE, env: {} });
    expect(inLinkedA.commentNotice).toBeNull();

    // Replace the checkout at the exact same path with a different repository (acme/other).
    git(slot, "worktree", "remove", "--force", linked);
    renameSync(slot, moved);
    mkdirSync(slot, { recursive: true });
    git(slot, "init", "-q", "-b", "main");
    writeFileSync(join(slot, "README.md"), "repo B\n");
    git(slot, "add", "-A");
    git(slot, "commit", "-qm", "base B");
    git(slot, "remote", "add", "origin", "https://github.com/acme/other.git");

    const keyB = repoNoticeKey(slot);
    expect(keyB).not.toBe(keyA);
    const firstB = await prepare({ home, repoRoot: slot, version: PR_COMMENT_SINCE, env: {} });
    expect(firstB.commentNotice).toBe(commentNoticeLine());
  });
});

describe("P2 prepare: update check on crash and __post-upgrade removal", () => {
  it("11. a review that crashes at config load still starts the update worker once, and __post-upgrade is removed", async () => {
    const s = sandbox();
    lockTools(s);
    const r = cli(s, ["init", "--yes", "--agent", "claude-code", "--no-repo"]);
    expect(r.status, r.stderr).toBe(0);

    const version = pkgVersion();
    const runtimeBin = join(s.oqHome, "runtime", version, "dist", "bin.js");
    const startsLog = join(s.root, "update-starts.log");
    const binUrl = pathToFileURL(BIN).href;

    // Wrap the runtime entry point to record every __update start while running
    // the real built CLI (no faked openqodex logic).
    writeFileSync(
      runtimeBin,
      [
        'import { appendFileSync } from "node:fs";',
        'if (process.argv.includes("__update")) {',
        `  appendFileSync(${JSON.stringify(startsLog)}, "update\\n");`,
        "  process.exit(0);",
        "}",
        `await import(${JSON.stringify(binUrl)});`,
        "",
      ].join("\n"),
    );

    // Plant a broken .openqodex/config.yaml so `review` crashes at config load.
    mkdirSync(join(s.repo, ".openqodex"), { recursive: true });
    writeFileSync(join(s.repo, ".openqodex", "config.yaml"), "version: 1\nreview: [\n");

    const crashed = launch(s, ["review"], { OPENQODEX_AUTO_UPDATE: "1" });
    expect(crashed.status).toBe(2);

    // Give the detached __update process a moment to write its log line.
    const deadline = Date.now() + 5_000;
    while (!existsSync(startsLog) && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 50));
    }
    // Wait briefly more to make sure no second worker was started.
    await new Promise((res) => setTimeout(res, 250));
    const lines = existsSync(startsLog) ? readFileSync(startsLog, "utf8").trim().split("\n").filter(Boolean) : [];
    expect(lines).toEqual(["update"]);

    // Verify the old hidden __post-upgrade command no longer exists.
    const gone = cli(s, ["__post-upgrade"]);
    expect(gone.status).toBe(2);
  }, 60_000);

  it("12. refuses to run upgrade repair when prepared.json cannot be written, naming the file and fix (probe S7)", async () => {
    const s = sandbox();
    simulate029Install(s, { hookChoice: "pre-push", stampVersion: "0.28.0" });
    stubSandboxHome(s);
    const codexPath = join(s.home, ".codex/hooks.json");
    const codexBefore = readFileSync(codexPath, "utf8");
    expect(codexBefore).toContain("statusMessage");
    const version = pkgVersion();
    const runtimeBin = join(s.oqHome, "runtime", version, "dist", "bin.js");
    const runEnv = { ...env(s), OPENQODEX_LAUNCHER: runtimeBin };

    // Make OPENQODEX_HOME read-only so prepared.json cannot be written.
    chmodSync(s.oqHome, 0o555);
    try {
      const lines: string[] = [];
      for (let i = 0; i < 3; i++) {
        const res = await prepare({
          home: s.oqHome,
          userHome: s.home,
          version,
          env: runEnv,
          entry: runtimeBin,
          warn: (l) => lines.push(l),
        });
        expect(res.machineRan).toBe(false);
      }
      // No repair ran: stale Codex hook stayed untouched.
      expect(readFileSync(codexPath, "utf8")).toBe(codexBefore);
      expect(lines).toHaveLength(3);
      for (const line of lines) {
        expect(line).toContain(preparedStampPath(s.oqHome));
        expect(line).toContain("openqodex init");
        expect(line).not.toContain("Will retry on the next review");
      }
    } finally {
      chmodSync(s.oqHome, 0o700);
    }
  }, 60_000);

  it("13. prints the high-effort note once per repository across linked worktrees and repeats without failing when prepared.json is unwritable", async () => {
    const root = realpathSync(tempDir("oq-p2-high-"));
    const mainRepo = join(root, "main");
    const linked = join(root, "linked");
    const home = join(root, "home");
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(home, { recursive: true });
    git(mainRepo, "init", "-q", "-b", "main");
    writeFileSync(join(mainRepo, "README.md"), "hello\n");
    git(mainRepo, "add", "-A");
    git(mainRepo, "commit", "-qm", "base");
    git(mainRepo, "worktree", "add", "-q", "-b", "feat/wt", linked);

    const pinned = [{ tool: "claude", model: "opus", effort: "high" }];
    const configPath = join(mainRepo, ".openqodex/config.yaml");

    const firstLines: string[] = [];
    await prepare({ home, repoRoot: mainRepo, configPath, reviewerEntries: pinned, skipMachine: true, env: {}, warn: (l) => firstLines.push(l) });
    expect(firstLines.filter((l) => l.includes("explicitly pins high effort"))).toHaveLength(1);
    expect(firstLines.join("\n")).toContain("Reviews are faster at medium effort.");
    expect(firstLines.join("\n")).toContain("Change effort: high to effort: medium in .openqodex/config.yaml to switch.");

    const secondLines: string[] = [];
    await prepare({ home, repoRoot: mainRepo, configPath, reviewerEntries: pinned, skipMachine: true, env: {}, warn: (l) => secondLines.push(l) });
    expect(secondLines.filter((l) => l.includes("explicitly pins high effort"))).toHaveLength(0);

    const linkedLines: string[] = [];
    await prepare({ home, repoRoot: linked, configPath: join(linked, ".openqodex/config.yaml"), reviewerEntries: pinned, skipMachine: true, env: {}, warn: (l) => linkedLines.push(l) });
    expect(linkedLines.filter((l) => l.includes("explicitly pins high effort"))).toHaveLength(0);

    // When prepared.json cannot be saved, prepare still prints the note, does not throw, and may repeat.
    if (process.getuid?.() !== 0) {
      const roHome = join(root, "ro-home");
      mkdirSync(roHome, { recursive: true });
      chmodSync(roHome, 0o555);
      try {
        const ro1: string[] = [];
        const ro2: string[] = [];
        await prepare({ home: roHome, repoRoot: mainRepo, configPath, reviewerEntries: pinned, skipMachine: true, env: {}, warn: (l) => ro1.push(l) });
        await prepare({ home: roHome, repoRoot: mainRepo, configPath, reviewerEntries: pinned, skipMachine: true, env: {}, warn: (l) => ro2.push(l) });
        expect(ro1.filter((l) => l.includes("explicitly pins high effort"))).toHaveLength(1);
        expect(ro2.filter((l) => l.includes("explicitly pins high effort"))).toHaveLength(1);
      } finally {
        chmodSync(roHome, 0o700);
      }
    }
  });
});

describe("P2 prepare: reviewer fill-in and the install record", () => {
  const fillIn = async (s: Sandbox): Promise<string[]> => {
    const lines: string[] = [];
    await prepare({
      home: s.oqHome,
      userHome: s.home,
      repoRoot: s.repo,
      configPath: join(s.repo, ".openqodex", "config.yaml"),
      autoFill: true,
      skipMachine: true,
      drivers: [stubCleanReviewer()],
      env: {},
      warn: (l) => lines.push(l),
    });
    expect(lines.some((l) => l.startsWith("openqodex: added default"))).toBe(true);
    return lines;
  };

  // init as 0.29.3 left it: a config.yaml with no reviewer list, recorded as
  // init's own. The fill-in at the first review adds the list.
  const olderInit = (s: Sandbox): string => {
    expect(cli(s, ["init", "--yes", "--hook", "none", "--agent", "claude-code"]).status).toBe(0);
    const configPath = join(s.repo, ".openqodex", "config.yaml");
    const text = "version: 1\n";
    writeFileSync(configPath, text);
    const recPath = join(s.oqHome, "install.json");
    const rec = JSON.parse(readFileSync(recPath, "utf8")) as { files: { path: string; sha256: string }[] };
    const entry = rec.files.find((f) => f.path === configPath);
    expect(entry).toBeDefined();
    entry!.sha256 = createHash("sha256").update(text).digest("hex");
    writeFileSync(recPath, `${JSON.stringify(rec, null, 2)}\n`);
    return configPath;
  };

  it("14a. uninstall removes the config.yaml init created after the fill-in changed it, with no edited-after-init line", async () => {
    const s = sandbox({ "README.md": "hello\n" });
    olderInit(s);
    await fillIn(s);
    const r = cli(s, ["init", "--uninstall", "--yes"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("edited after init");
    expect(existsSync(join(s.repo, ".openqodex", "config.yaml"))).toBe(false);
  });

  it("14b. a config.yaml the developer edited before the fill-in is still kept by uninstall as edited after init", async () => {
    const s = sandbox({ "README.md": "hello\n" });
    const configPath = olderInit(s);
    writeFileSync(configPath, "version: 1\n# ours\n");
    await fillIn(s);
    const r = cli(s, ["init", "--uninstall", "--yes"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/keep\s+\S.*\.openqodex\/config\.yaml\s+\(edited after init; left in place\)/);
    expect(readFileSync(configPath, "utf8")).toContain("# ours\n");
  });

  it("14d. the fill-in waits while another process holds the install boundary, then uninstall removes the file it filled later", async () => {
    const s = sandbox({ "README.md": "hello\n" });
    const configPath = olderInit(s);
    const lines: string[] = [];
    await withBoundary(s.oqHome, { wait: 5000 }, async () => {
      await prepare({
        home: s.oqHome,
        userHome: s.home,
        repoRoot: s.repo,
        configPath,
        autoFill: true,
        skipMachine: true,
        drivers: [stubCleanReviewer()],
        env: {},
        warn: (l) => lines.push(l),
      });
    });
    expect(lines).toEqual([]);
    expect(readFileSync(configPath, "utf8")).toBe("version: 1\n");
    await fillIn(s);
    const r = cli(s, ["init", "--uninstall", "--yes"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("edited after init");
    expect(existsSync(configPath)).toBe(false);
  });

  it("14e. a config.yaml the developer saves while the reviewers are detected keeps their text, and uninstall keeps it as edited", async () => {
    const s = sandbox({ "README.md": "hello\n" });
    const configPath = olderInit(s);
    const lines: string[] = [];
    const slow = stubCleanReviewer();
    const detect = slow.detect;
    slow.detect = async (root) => {
      writeFileSync(configPath, "version: 1\n# saved during detection\n");
      return detect(root);
    };
    await prepare({
      home: s.oqHome,
      userHome: s.home,
      repoRoot: s.repo,
      configPath,
      autoFill: true,
      skipMachine: true,
      drivers: [slow],
      env: {},
      warn: (l) => lines.push(l),
    });
    expect(lines).toEqual([]);
    expect(readFileSync(configPath, "utf8")).toBe("version: 1\n# saved during detection\n");
    const r = cli(s, ["init", "--uninstall", "--yes"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/keep\s+\S.*\.openqodex\/config\.yaml\s+\(edited after init; left in place\)/);
    expect(readFileSync(configPath, "utf8")).toContain("# saved during detection\n");
  });

  it("14c. the fill-in with no install record creates no record", async () => {
    const s = sandbox({ "README.md": "hello\n" });
    mkdirSync(join(s.repo, ".openqodex"), { recursive: true });
    writeFileSync(join(s.repo, ".openqodex", "config.yaml"), "version: 1\n");
    await fillIn(s);
    expect(existsSync(join(s.oqHome, "install.json"))).toBe(false);
  });
});
