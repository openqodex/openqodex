// `openqodex init` for Antigravity CLI (agy), run as the real built CLI in
// temp homes and temp repos. agy is not run here: these tests hold what init
// writes to the files Antigravity's documentation names, and what the push
// hook answers in Antigravity's hook shape. A real agy 1.5.13 run that loads
// these files is recorded in templates/README.md.
//
// Ways it could fail, written before the code:
//  1. `--agent antigravity` is refused, `--agent all` leaves it out, or the
//     unknown-agent error and the no-agent list do not name it.
//  2. Antigravity is not found by agy on PATH or by ~/.gemini/antigravity-cli,
//     or is found by ~/.gemini alone, which Gemini CLI also makes.
//  3. An install writes a file beyond its skill, rules section, hook and MCP
//     server, in either scope, or a second init rewrites a file.
//  4. The developer's own hooks, servers or rules in those files are lost,
//     on install or on uninstall; or the empty mcp_config.json agy creates
//     on its first run makes init refuse the file.
//  5. Uninstall leaves one of init's files or entries behind.
//  6. The hook, given Antigravity's PreToolUse input, lets an unreviewed push
//     through in a repo that blocks, denies a command that is not a push,
//     prints no decision (Antigravity requires one), or exits non-zero.
//  7. With Codex and Antigravity both installed in user scope, uninstalling
//     one changes or removes a file of the other.
//  8. A hook an earlier version wrote, still as recorded, is not counted as
//     a file init refreshes, or init adds a second hook beside it.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { agentFreePath, cli, env, git, sandbox, snapshot, type Sandbox } from "./init-helpers.js";
import { globalSection, instructionSection } from "../src/agents/targets.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const gemini = (s: Sandbox, ...p: string[]): string => join(s.home, ".gemini", ...p);
const userFiles = (s: Sandbox) => ({
  skill: gemini(s, "config/skills/openqodex/SKILL.md"),
  rules: gemini(s, "AGENTS.md"),
  hooks: gemini(s, "config/hooks.json"),
  mcp: gemini(s, "config/mcp_config.json"),
});
const launcher = (s: Sandbox): string => join(s.oqHome, "bin/openqodex");

function user(s: Sandbox, args: string[]) {
  return cli(s, ["init", "--yes", ...args], { cwd: s.home });
}

function project(s: Sandbox, args: string[]) {
  return cli(s, ["init", "--yes", "--project", "--hook", "none", ...args]);
}

// Paths that differ between two snapshots, less ~/.openqodex and the repo's
// .git and .openqodex folders, which every init touches whatever the agent.
function changed(before: Record<string, string>, after: Record<string, string>): string[] {
  const own = /^(home dir\/\.openqodex\/|the repo\/\.git\/|the repo\/\.openqodex\/)/;
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths].filter((p) => before[p] !== after[p] && !own.test(p)).sort();
}

const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

describe("1. naming Antigravity", () => {
  it("--agent antigravity and --agent all plan its files; an unknown agent's error names antigravity", () => {
    const s = sandbox();
    const one = cli(s, ["init", "--dry-run", "--agent", "antigravity"], { cwd: s.home });
    expect(one.status, one.stderr).toBe(0);
    expect(one.stdout).toContain(userFiles(s).hooks);
    const all = cli(s, ["init", "--dry-run", "--agent", "all"], { cwd: s.home });
    expect(all.stdout).toContain(userFiles(s).skill);
    const bad = cli(s, ["init", "--dry-run", "--agent", "agy"], { cwd: s.home });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("Choose claude-code, cursor, codex, cline, goose, antigravity or all.");
  });
});

describe("2. finding Antigravity", () => {
  it("by agy on PATH, or by ~/.gemini/antigravity-cli, never by ~/.gemini alone", () => {
    const s = sandbox();
    mkdirSync(gemini(s, "config"), { recursive: true });
    const geminiOnly = cli(s, ["init", "--dry-run"], { cwd: s.home });
    expect(geminiOnly.stdout + geminiOnly.stderr).not.toContain(userFiles(s).hooks);
    const bin = tempDir("oq-agy-bin-");
    writeFileSync(join(bin, "agy"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "agy"), 0o755);
    const byPath = cli(s, ["init", "--dry-run"], { cwd: s.home, env: { PATH: [bin, agentFreePath()].join(delimiter) } });
    expect(byPath.stdout).toContain(userFiles(s).hooks);
    mkdirSync(gemini(s, "antigravity-cli"));
    const byFolder = cli(s, ["init", "--dry-run"], { cwd: s.home });
    expect(byFolder.status, byFolder.stderr).toBe(0);
    expect(byFolder.stdout).toContain(userFiles(s).hooks);
  });
});

describe("3. what init writes for Antigravity", () => {
  it("user scope: the skill stub, the one-line rules section, the hook and the MCP server under ~/.gemini, nothing else; a second run changes nothing", () => {
    const s = sandbox();
    const before = snapshot(s);
    const r = user(s, ["--agent", "antigravity"]);
    expect(r.status, r.stderr).toBe(0);
    const after = snapshot(s);
    expect(changed(before, after)).toEqual([
      "home dir/.gemini/AGENTS.md",
      "home dir/.gemini/config/hooks.json",
      "home dir/.gemini/config/mcp_config.json",
      "home dir/.gemini/config/skills/openqodex/SKILL.md",
    ]);
    const f = userFiles(s);
    expect(readFileSync(f.rules, "utf8")).toBe(`${globalSection()}\n`);
    expect(readFileSync(f.skill, "utf8")).toContain(`'${launcher(s)}' guide skill`);
    expect(json(f.hooks)).toEqual({
      openqodex: { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: `'${launcher(s)}' hook check --agent antigravity` }] }] },
    });
    expect(json(f.mcp)).toEqual({ mcpServers: { openqodex: { command: launcher(s), args: ["mcp"] } } });
    const again = user(s, ["--agent", "antigravity"]);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain("Nothing to change");
    expect(snapshot(s)).toEqual(after);
  });

  it("project scope: the pinned skill, the instruction section, the hook and the MCP server under .agents, nothing else; a second run changes nothing", () => {
    const s = sandbox();
    const before = snapshot(s);
    const r = project(s, ["--agent", "antigravity"]);
    expect(r.status, r.stderr).toBe(0);
    const after = snapshot(s);
    expect(changed(before, after)).toEqual([
      "the repo/.agents/AGENTS.md",
      "the repo/.agents/hooks.json",
      "the repo/.agents/mcp_config.json",
      "the repo/.agents/skills/openqodex/SKILL.md",
    ]);
    expect(readFileSync(join(s.repo, ".agents/AGENTS.md"), "utf8")).toBe(`${instructionSection()}\n`);
    expect(readFileSync(join(s.repo, ".agents/hooks.json"), "utf8")).toMatch(/"command": "npx -y openqodex@\d+\.\d+\.\d+[^"]* hook check --agent antigravity"/);
    expect(json(join(s.repo, ".agents/mcp_config.json"))).toMatchObject({ mcpServers: { openqodex: { command: "npx" } } });
    expect(project(s, ["--agent", "antigravity"]).status).toBe(0);
    expect(snapshot(s)).toEqual(after);
  });
});

describe("4 and 5. the developer's own settings", () => {
  it("keeps their hooks, servers and rules through install and uninstall, and removes every entry init added", () => {
    const s = sandbox();
    const f = userFiles(s);
    mkdirSync(gemini(s, "config"), { recursive: true });
    const theirHooks = { "my-linter": { PostToolUse: [{ matcher: "write_to_file", hooks: [{ command: "./lint.sh" }] }] } };
    const theirServers = { mcpServers: { sqlite: { command: "node", args: ["/srv/sqlite.js"] } } };
    writeFileSync(f.hooks, `${JSON.stringify(theirHooks, null, 2)}\n`);
    writeFileSync(f.mcp, `${JSON.stringify(theirServers, null, 2)}\n`);
    writeFileSync(f.rules, "Use TypeScript.\n");
    const r = user(s, ["--agent", "antigravity"]);
    expect(r.status, r.stderr).toBe(0);
    expect(json(f.hooks)).toMatchObject({ ...theirHooks, openqodex: {} });
    expect(json(f.mcp)).toMatchObject({ mcpServers: { ...theirServers.mcpServers, openqodex: { command: launcher(s) } } });
    expect(readFileSync(f.rules, "utf8")).toBe(`Use TypeScript.\n\n${globalSection()}\n`);
    const un = user(s, ["--uninstall", "--agent", "antigravity"]);
    expect(un.status, un.stderr).toBe(0);
    expect(json(f.hooks)).toEqual(theirHooks);
    expect(json(f.mcp)).toEqual(theirServers);
    expect(readFileSync(f.rules, "utf8")).toBe("Use TypeScript.\n");
    expect(existsSync(f.skill)).toBe(false);
  });

  it("merges into the empty mcp_config.json agy leaves on its first run, and uninstall removes every file init created", () => {
    const s = sandbox();
    const f = userFiles(s);
    mkdirSync(gemini(s, "config"), { recursive: true });
    writeFileSync(f.mcp, "");
    const r = user(s, ["--agent", "antigravity"]);
    expect(r.status, r.stderr).toBe(0);
    expect(json(f.mcp)).toEqual({ mcpServers: { openqodex: { command: launcher(s), args: ["mcp"] } } });
    const un = user(s, ["--uninstall", "--agent", "antigravity"]);
    expect(un.status, un.stderr).toBe(0);
    for (const p of [f.skill, f.rules, f.hooks]) expect(existsSync(p), p).toBe(false);
    expect(json(f.mcp)).toEqual({});
  });
});

describe("6. the push hook in Antigravity's shape", () => {
  // A repo that blocks a push without a review, with an unreviewed commit
  // ahead of its remote: `git push` sends it.
  function blocking(s: Sandbox): void {
    writeFileSync(join(s.repo, ".openqodex.yaml"), "review:\n  block_on_severity: major\n");
    git(s.repo, "add", "-A");
    git(s.repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "config");
    const remote = tempDir("oq-agy-remote-");
    git(s.repo, "init", "-q", "--bare", remote);
    git(s.repo, "remote", "add", "origin", remote);
    git(s.repo, "push", "-q", "-u", "origin", git(s.repo, "symbolic-ref", "--short", "HEAD").trim());
    writeFileSync(join(s.repo, "a.txt"), "change\n");
    git(s.repo, "add", "-A");
    git(s.repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "change");
  }
  const call = (s: Sandbox, toolCall: unknown) => {
    const input = JSON.stringify({ toolCall, stepIdx: 3, conversationId: "c", workspacePaths: [s.repo] });
    const r = cli(s, ["hook", "check", "--agent", "antigravity"], { input });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as { decision: string; reason?: string };
  };

  it("denies an unreviewed git push with the reason, and allows every other command and tool", () => {
    const s = sandbox({ "README.md": "hello\n" });
    blocking(s);
    const push = call(s, { name: "run_command", args: { CommandLine: "git push", Cwd: s.repo, WaitMsBeforeAsync: 5000 } });
    expect(push.decision).toBe("deny");
    expect(push.reason).toContain("OpenQodex has not reviewed this change");
    // No Cwd: the workspace folder is where the command runs.
    expect(call(s, { name: "run_command", args: { CommandLine: "git push" } }).decision).toBe("deny");
    expect(call(s, { name: "run_command", args: { CommandLine: "git status", Cwd: s.repo } })).toEqual({ decision: "allow" });
    expect(call(s, { name: "write_to_file", args: { TargetFile: join(s.repo, "x"), CodeContent: "git push" } })).toEqual({ decision: "allow" });
  });

  it("answers allow and exits 0 on input it cannot read", () => {
    const s = sandbox();
    for (const input of ["not json", "[]", ""]) {
      const r = cli(s, ["hook", "check", "--agent", "antigravity"], { input });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ decision: "allow" });
    }
  });
});

describe("7. Codex and Antigravity installed together", () => {
  it.each(["codex", "antigravity"] as const)("user scope: uninstalling %s leaves every file of the other as it was", (removed) => {
    const s = sandbox();
    const codex = [join(s.home, ".agents/skills/openqodex/SKILL.md"), join(s.home, ".codex/AGENTS.md"), join(s.home, ".codex/hooks.json"), join(s.home, ".codex/config.toml")];
    const agy = Object.values(userFiles(s));
    expect(user(s, ["--agent", "codex", "--agent", "antigravity"]).status).toBe(0);
    const kept = removed === "codex" ? agy : codex;
    const keptBefore = Object.fromEntries(kept.map((p) => [p, readFileSync(p, "utf8")]));
    const un = user(s, ["--uninstall", "--agent", removed]);
    expect(un.status, un.stderr).toBe(0);
    expect(Object.fromEntries(kept.map((p) => [p, readFileSync(p, "utf8")]))).toEqual(keptBefore);
    for (const p of removed === "codex" ? codex : agy) expect(existsSync(p), p).toBe(false);
  });
});

describe("8. a hook an earlier version wrote", () => {
  it("is counted as a file init refreshes, and init replaces it in place, keeping the developer's hooks", () => {
    const s = sandbox();
    const f = userFiles(s);
    expect(user(s, ["--agent", "antigravity"]).status).toBe(0);
    const current = json(f.hooks) as { openqodex: { PreToolUse: unknown[] } };
    const older = { matcher: "run_command", hooks: [{ type: "command", command: `'${launcher(s)}' hook check` }] };
    const theirs = { PostToolUse: [{ matcher: "", hooks: [{ command: "./log.sh" }] }] };
    writeFileSync(f.hooks, `${JSON.stringify({ openqodex: { PreToolUse: [older] }, mine: theirs }, null, 2)}\n`);
    const recordPath = join(s.oqHome, "install.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as { hooks: { path: string; entry: unknown }[] };
    for (const h of record.hooks) if (h.path === f.hooks) h.entry = older;
    writeFileSync(recordPath, JSON.stringify(record, null, 2));
    const status = spawnSync("sh", [launcher(s), "update", "--status"], { encoding: "utf8", env: env(s), cwd: s.home });
    expect(status.stdout).toMatch(/^agent files +1 OpenQodex wrote is from an older version/m);
    expect(user(s, ["--agent", "antigravity"]).status).toBe(0);
    expect(json(f.hooks)).toEqual({ openqodex: current.openqodex, mine: theirs });
    const after = spawnSync("sh", [launcher(s), "update", "--status"], { encoding: "utf8", env: env(s), cwd: s.home });
    expect(after.stdout).toMatch(/^agent files +up to date$/m);
  });
});
