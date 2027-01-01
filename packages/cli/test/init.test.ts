// `openqodex init`, run as the real built CLI in temp homes and temp repos.
//
// Ways it could fail, written before the code:
//  1. A user-scope install changes the repo's `git status`.
//  2. A second run rewrites a file or adds a second hook entry.
//  3. Merging into an existing settings.json drops other keys or hooks, or
//     touches a developer's own handler that merely mentions openqodex.
//  4. A settings file that does not parse, or cannot be read, is replaced.
//  5. The hook command breaks when the home path holds a space or `$&`.
//  6. `--project` uses the absolute launcher path in files a team commits.
//  7. Uninstall removes what the developer edited or owned: an edited skill
//     or section, an exclude line that was there before, a line another
//     worktree still needs, unrelated files under runtime/, a launcher still
//     called by a hook it could not remove.
//  8. Init overwrites a launcher it did not write.
//  9. A symlinked dotfile becomes a regular file; a symlink inside the repo
//     sends a write outside it.
// 10. A merge widens a private settings file's permissions.
// 11. `--dry-run`, or no terminal without --yes, writes something.
// 12. Init fails, or hides it, when the scanner installs cannot start.
// 13. The pre-push hook is not added on --yes, is added on --hook none, or a
//     second init asks the hook question again.
// 14. Uninstall leaves the global instruction section behind, or removes the
//     developer's own text around it.
// 15. --project leaves the section out of the repo's CLAUDE.md or AGENTS.md.
// 16. With CLAUDE_CONFIG_DIR or CODEX_HOME set, init reports success but puts
//     the skill, instructions or push hook in a folder the agent does not
//     read, or does not find an agent known only by that folder.
// 17. A skill `npx skills add` copied over the stub (any version's shipped
//     text) is kept as the developer's, so it never updates; or a copy the
//     developer edited is replaced.
// 18. Init asks more than once in a terminal (the hook, the team section,
//     then the files), the plan does not say which files are the
//     developer's and which the team's, an agent's shell (no terminal) can
//     never install without --yes, or a shell with no terminal and no agent
//     writes something or stops without the plan and the flags to choose with.
// 20. The global instruction files of every repo get the whole review
//     procedure instead of one line; an install made by an earlier version
//     keeps its long section; or init ends without saying what it wrote for
//     the developer (with the undo) and for the team, and that --project
//     keeps everything inside the repo.
// 28. A write compares places by their spelling while the filesystem acts on
//     identity: a repo with no letter in its name, a name in the other
//     Unicode normalisation (on a volume that keeps case or normalisation,
//     the other spelling is another folder, never the repository), a common
//     git folder that holds the work tree
//     exempting its links, OpenQodex's own install.json or runtime folder
//     as a link that sends a write or a delete outside, a terminal run that
//     changes the record without asking, or a skill holding the placeholder
//     text taken for a shipped copy.
// 27. A write decides from the path's spelling, not where it really lands:
//     `.` and `..` folded before the links on the way are followed, a work
//     tree name that starts with two dots taken for outside the repository,
//     the repository spelled in another case on a volume that folds case (on
//     one that keeps case, another folder, never the repository), a
//     sibling folder sharing a root's name prefix taken for inside it, or a
//     path that lands outside every folder init may write.
// 26. A file init writes outside the repository's rules follows a link the
//     repository holds: an agent folder set inside the repository
//     (CLAUDE_CONFIG_DIR) with a committed link, a link inside the repository
//     on the way to a folder named from outside it, or a link swapped in
//     between the plan and the write.
// 25. init says --project keeps everything inside the repository, while the
//     scanners, the record and any launcher stay under ~/.openqodex.
// 24. init says every push from the repo is checked when it wrote no hook:
//     husky runs the repo's hooks, or a pre-push hook it did not write is in
//     the way, and the developer is not told what to add.
// 23. --yes overrides a choice this repo recorded before (--no-repo, --hook
//     none), or it does not take the defaults in a repo that recorded none.
// 22. The scanner downloads init starts miss a file type that only an
//     untracked file has, or download a scanner the config switches off.
// 21. A command init prints for the developer to run next (the review, the
//     undo) names a bare `openqodex`, which an npx install never puts on PATH,
//     so pasting it exits 127.
// 19. With no agent found, init stops with a flag list although a terminal
//     could ask which agents to install into; or, with no terminal, it asks
//     or installs instead of exiting 2 with that list; or Cursor is not
//     found by its folder in the home, ~/.cursor.
// 29. The scanners init downloads ignore the repo's config (scanners.disable,
//     review.paths.exclude), take a React Native app's CocoaPods Gemfile for
//     a Rails app, give no reason line per scanner, or --dry-run downloads.
// 30. Uninstalling one agent removes a file another agent still set up
//     needs (the project skill Codex and Cursor share, issue 343), whether
//     both were set up in one init or in two, or on a teammate's machine
//     that has no record; or the file stays once neither agent is set up;
//     or a named pipe at a file of the agent that stays hangs the uninstall.
// 31. Uninstalling one agent removes the repo setup another agent still uses
//     (issue 343): the team files in .openqodex/, the git pre-push hook, the
//     team sections, or the recorded --hook none, --no-repo and --no-mcp,
//     with the other agent in the same scope or the other one; or it keeps
//     them once no agent is set up; or one scope's uninstall removes the
//     other scope's Cursor rule or the team section; or a foreign file, an
//     edited file left by an earlier uninstall, or a link counts as an agent
//     set up; or a keep line names a file that is not there.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BIN, cli, env, git, globalConfigHook, inTerminal, lockTools, oldGitPath, promptsAsked, sandbox, snapshot, status, tree, type Sandbox } from "./init-helpers.js";
import { gitDirs } from "../src/agents/git.js";
import { Guard } from "../src/agents/guarded-fs.js";
import { isShippedSkill, teamSection } from "../src/agents/targets.js";
import { adoptTempDir, removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// What the volume does with another spelling of an existing folder, by the
// evidence the write check itself uses: whether that spelling reaches the
// same folder by identity (device and inode). macOS volumes fold case and
// Unicode normalisation by default; Linux ext4 and a case-sensitive APFS
// image keep them, and there the other spelling is another folder.
function sameFolder(a: string, b: string): boolean {
  const x = lstatSync(a, { throwIfNoEntry: false });
  const y = lstatSync(b, { throwIfNoEntry: false });
  return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino;
}

// After an init whose agent folder was another spelling of the repository:
// on a folding volume that is the repository, and its link to `outside` is
// refused (exit 2); on one that keeps the spelling it is a folder of its own
// outside the repository, the folder Claude Code reads there, and init
// writes the skill into it (exit 0). Either way nothing lands through the
// repository's link, which is left as it was.
function expectSpelling(r: ReturnType<typeof cli>, folds: boolean, agentFolder: string, link: string, outside: string): void {
  if (folds) {
    expect(r.status, r.stderr).toBe(2);
  } else {
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(agentFolder, "skills/openqodex/SKILL.md"))).toBe(true);
  }
  expect(readdirSync(outside)).toEqual([]);
  expect(readlinkSync(link)).toBe(outside);
}

const version = (JSON.parse(readFileSync(join(BIN, "..", "..", "package.json"), "utf8")) as { version: string }).version;
const isRoot = process.getuid?.() === 0;

type Settings = { hooks: { PreToolUse: { matcher?: string; hooks: { command: string; if?: string }[] }[] } };

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function ourCommands(path: string): string[] {
  return readJson<Settings>(path)
    .hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command))
    .filter((c) => c.endsWith(" hook check"));
}

// What a first init or scan adds to git status: the folder's .gitignore and
// the two team files, meant to be committed.
const REPO_FOLDER_STATUS = "?? .openqodex/.gitignore\n?? .openqodex/config.yaml\n?? .openqodex/custom-instructions.md\n";

// A command as the developer would paste it into a shell in the repo.
function paste(s: Sandbox, command: string): ReturnType<typeof spawnSync> & { stdout: string; stderr: string } {
  return spawnSync("sh", ["-c", command], { cwd: s.repo, env: env(s), encoding: "utf8" });
}

describe("init, user scope, all agents", () => {
  // One install that the cases below only read, until the last one removes it.
  let s: Sandbox;
  let statusBefore: string;
  let first: ReturnType<typeof cli>;

  beforeAll(() => {
    expect(existsSync(BIN), "build the CLI first (pnpm build)").toBe(true);
    s = sandbox();
    statusBefore = status(s);
    first = cli(s, ["init", "--yes", "--agent", "all"]);
    expect(first.status, first.stderr).toBe(0);
  });

  it("writes hook commands that run through sh from a home path with a space", () => {
    for (const f of [join(s.home, ".claude/settings.json"), join(s.home, ".codex/hooks.json")]) {
      const [command] = ourCommands(f);
      expect(command).not.toContain("npx");
      // When the Git pre-push hook is active, the agent hook stays silent on plain git push.
      const silent = spawnSync("sh", ["-c", command], {
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push" }, cwd: s.repo }),
        encoding: "utf8",
        env: env(s),
        cwd: s.repo,
      });
      expect(silent.status, silent.stderr).toBe(0);
      expect(silent.stdout).toBe("");
      // --no-verify bypasses Git hooks, so the agent hook runs through sh and speaks.
      const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push --no-verify" }, cwd: s.repo });
      const r = spawnSync("sh", ["-c", command], { input, encoding: "utf8", env: env(s), cwd: s.repo });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("could not tell what this push sends");
    }
  });

  it("20. writes no global instruction file on a fresh install", () => {
    for (const file of [
      join(s.home, ".claude/CLAUDE.md"),
      join(s.home, ".codex/AGENTS.md"),
      join(s.home, ".config/goose/.goosehints"),
      join(s.home, "Documents/Cline/Rules/openqodex.md"),
    ]) {
      expect(existsSync(file), file).toBe(false);
    }
  });

  it("writes Cline and Cursor rules inside the repo and keeps them out of git without editing .git/info/exclude", () => {
    expect(existsSync(join(s.repo, ".cursor/rules/openqodex.mdc"))).toBe(true);
    expect(existsSync(join(s.repo, ".clinerules/openqodex.md"))).toBe(true);
    expect(readFileSync(join(s.repo, ".git/info/exclude"), "utf8")).not.toContain("openqodex");
    const st = status(s);
    expect(st).not.toContain(".cursor/rules");
    expect(st).not.toContain(".clinerules");
  });

  it("20. ends by naming what it wrote for you, with the undo, and for the team, and init --project", () => {
    const end = first.stdout.slice(first.stdout.lastIndexOf("is installed for"));
    const mine = end.indexOf("Written for you");
    const team = end.indexOf("Written for the team");
    expect(mine).toBeGreaterThan(-1);
    expect(team).toBeGreaterThan(mine);
    expect(end.slice(mine, team)).toContain("~/.claude/skills/openqodex/SKILL.md");
    // The home path holds a space, so the launcher is written in single quotes.
    expect(end.slice(mine, team)).toContain(`'${join(s.oqHome, "bin/openqodex")}' init --uninstall`);
    expect(end.slice(team)).toContain(".openqodex/config.yaml");
    expect(end.slice(team)).toContain("CLAUDE.md");
    expect(end).toContain("init --project");
    // 25. --project moves the agent files only: the scanners and init's own
    // record stay on this machine, and the line must not say otherwise.
    expect(end).not.toMatch(/keep everything inside/i);
    expect(end).toMatch(/init --project[^\n]*~\/\.openqodex/);
  });

  it("13. --yes adds the pre-push hook; a second run without --yes asks nothing and changes nothing", () => {
    const hookText = existsSync(join(s.repo, ".git/hooks/pre-push"))
      ? readFileSync(join(s.repo, ".git/hooks/pre-push"), "utf8")
      : (globalConfigHook(s) ?? "");
    expect(hookText).toContain(join(s.oqHome, "bin/openqodex"));
    expect(first.stdout).toContain("Every push from this repo is now checked for a review");
    const before = snapshot(s);
    // No terminal and no --yes: a run that had to ask or write would exit 2.
    const second = cli(s, ["init", "--agent", "all"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("Nothing to change");
    expect(second.stdout).not.toContain("pre-push hook: not asked");
    expect(snapshot(s)).toEqual(before);
  });

  it("21. the next review init prints runs from a shell with no openqodex on PATH", () => {
    const next = /^Next: .* or run (.+)$/m.exec(first.stdout)?.[1];
    expect(next, first.stdout).toBeDefined();
    // In a repository of its own: the review writes its folder there, which
    // the uninstall below would leave in this one.
    const other = { ...s, repo: join(s.root, "other repo") };
    mkdirSync(other.repo);
    git(other.repo, "init", "-q", "-b", "main");
    expect(paste(other, "command -v openqodex").status).not.toBe(0);
    // What fails is the program name. The flags keep the test from
    // downloading scanners.
    const review = paste(other, `${next!} --no-install --offline`);
    expect(review.status, review.stderr).not.toBe(127);
    expect(review.stderr).not.toMatch(/not found/);
  });

  // Last: it removes the install the cases above read.
  it("21. the undo init prints runs as pasted, and restores the starting state", () => {
    const undo = /To undo: (.+)$/m.exec(first.stdout)?.[1];
    expect(undo, first.stdout).toBeDefined();
    // --yes stands in for the answer in a terminal.
    const r = paste(s, `${undo!} --yes`);
    expect(r.status, r.stderr).toBe(0);
    expect(status(s)).toBe(statusBefore);
    expect(readFileSync(join(s.repo, ".git/info/exclude"), "utf8")).not.toContain("openqodex");
    expect(Object.keys(snapshot(s)).filter((p) => p.startsWith("home dir"))).toEqual([]);
  });
});

describe("init, settings files", () => {
  it("keeps other keys and the developer's own handlers, even one naming openqodex, and uninstall puts the file back byte for byte", () => {
    const s = sandbox();
    const settings = join(s.home, ".claude/settings.json");
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    const original = `${JSON.stringify(
      {
        model: "x",
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo openqodex hook check" }] }],
          Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }],
        },
      },
      null,
      4,
    )}\n`;
    writeFileSync(settings, original);

    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    const merged = readJson<Settings & { model: string }>(settings);
    expect(merged.model).toBe("x");
    expect(merged.hooks.PreToolUse).toHaveLength(2);
    expect(merged.hooks.PreToolUse[0].hooks[0].command).toBe("echo openqodex hook check");
    expect(merged.hooks.PreToolUse[1].hooks[0].if).toBe("Bash(git push*)");

    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).stdout).toContain("Nothing to change");
    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "claude-code"]).status).toBe(0);
    expect(readFileSync(settings, "utf8")).toBe(original);
    expect(readdirSync(join(s.home, ".claude")).filter((n) => n.includes(".bak"))).toEqual([]);
  });

  it("leaves a settings file that does not parse byte-identical, installs the other agent, exits 2", () => {
    const s = sandbox();
    const settings = join(s.home, ".claude/settings.json");
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    writeFileSync(settings, "{ not json,\n");
    const r = cli(s, ["init", "--yes", "--agent", "claude-code", "--agent", "codex"]);
    expect(r.status).toBe(2);
    expect(readFileSync(settings, "utf8")).toBe("{ not json,\n");
    expect(ourCommands(join(s.home, ".codex/hooks.json"))).toHaveLength(1);
  });

  it.skipIf(isRoot)("leaves an unreadable settings file in place and exits 2", () => {
    const s = sandbox();
    const settings = join(s.home, ".claude/settings.json");
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    writeFileSync(settings, '{"model":"x"}\n');
    chmodSync(settings, 0o000);
    const r = cli(s, ["init", "--yes", "--agent", "claude-code", "--agent", "codex"]);
    chmodSync(settings, 0o600);
    expect(r.status).toBe(2);
    expect(readFileSync(settings, "utf8")).toBe('{"model":"x"}\n');
    expect(existsSync(join(s.home, ".codex/hooks.json"))).toBe(true);
  });

  it("keeps a private settings file private, and its backup too", () => {
    const s = sandbox();
    const settings = join(s.home, ".claude/settings.json");
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    writeFileSync(settings, '{"model":"x"}\n', { mode: 0o600 });
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    expect(statSync(settings).mode & 0o777).toBe(0o600);
    const backups = readdirSync(join(s.home, ".claude")).filter((n) => n.includes(".bak"));
    expect(backups).toHaveLength(1);
    expect(statSync(join(s.home, ".claude", backups[0])).mode & 0o777).toBe(0o600);
  });

  it("writes through a symlinked settings file and leaves the link a link", () => {
    const s = sandbox();
    // The developer's dotfiles, in the home folder: a folder init may write.
    const dotfiles = join(s.home, "dotfiles");
    mkdirSync(dotfiles);
    writeFileSync(join(dotfiles, "settings.json"), '{"model":"x"}\n');
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    symlinkSync(join(dotfiles, "settings.json"), join(s.home, ".claude/settings.json"));
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    expect(lstatSync(join(s.home, ".claude/settings.json")).isSymbolicLink()).toBe(true);
    expect(ourCommands(join(dotfiles, "settings.json"))).toHaveLength(1);
  });

  it("puts a home path holding $& into the hook command literally", () => {
    const s = sandbox({}, "oq $& test ");
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    const [command] = ourCommands(join(s.home, ".claude/settings.json"));
    expect(command).toContain(join(s.oqHome, "bin/openqodex"));
  });
});

describe("init, files the developer owns or edited", () => {
  it("keeps an edited skill on a second run and on uninstall, and says so", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    const skill = join(s.home, ".claude/skills/openqodex/SKILL.md");
    const edited = `${readFileSync(skill, "utf8")}\nCompany rule: also check the changelog.\n`;
    writeFileSync(skill, edited);
    const again = cli(s, ["init", "--yes", "--agent", "claude-code"]);
    expect(readFileSync(skill, "utf8")).toBe(edited);
    expect(again.stdout).toContain("edited");
    const u = cli(s, ["init", "--uninstall", "--yes"]);
    expect(readFileSync(skill, "utf8")).toBe(edited);
    expect(u.stdout).toContain("edited");
  });

  it("17. replaces a copy of the shipped skill (npx skills add) with the stub and records it", () => {
    const shipped = readFileSync(join(BIN, "..", "..", "skills/openqodex/SKILL.md"), "utf8");
    const s = sandbox();
    const skill = join(s.home, ".claude/skills/openqodex/SKILL.md");
    mkdirSync(join(skill, ".."), { recursive: true });
    writeFileSync(skill, shipped);
    const r = cli(s, ["init", "--yes", "--agent", "claude-code"]);
    expect(r.status, r.stderr).toBe(0);
    const now = readFileSync(skill, "utf8");
    expect(now).toContain("guide skill");
    expect(now).not.toContain("openqodex@");
    const record = readJson<{ files: { path: string; sha256: string }[] }>(join(s.oqHome, "install.json"));
    const sha = createHash("sha256").update(now).digest("hex");
    expect(record.files).toContainEqual(expect.objectContaining({ path: skill, sha256: sha }));
  });

  // Which skill texts init takes for a shipped copy it may replace, and which
  // for the developer's, kept. The run above proves init asks this question.
  describe("17 and 28. a shipped copy or the developer's edit", () => {
    const shipped = readFileSync(join(BIN, "..", "..", "skills/openqodex/SKILL.md"), "utf8");
    const runner = "'/home/dev/.openqodex/bin/openqodex'";
    const pins = /npx -y openqodex@\d+\.\d+\.\d+/g;
    const paragraph = /^When the file `~\/\.openqodex\/bin\/openqodex` exists[^\n]*/m;
    it.each([
      ["the file as this version shipped it", shipped, true],
      ["the file as an earlier version shipped it", shipped.replace(/openqodex@\d+\.\d+\.\d+/g, "openqodex@0.7.1"), true],
      ["the full skill an earlier user-scope init wrote, the launcher in place of npx", shipped.replace(/^When the file `~\/\.openqodex\/bin\/openqodex` exists[^\n]*\n\n/m, "").replace(pins, runner), true],
      ["a shipped copy the developer added a line to", `${shipped}\nCompany rule: also check the changelog.\n`, false],
      ["a shipped copy whose launcher paragraph the developer edited", shipped.replace(paragraph, (p) => `${p} Company rule: use the launcher in CI too.`), false],
      ["a skill that holds a placeholder for the runner literally", shipped.replace(pins, "<runner>"), false],
      ["a skill that spells out the key's own runner placeholder", shipped.replace(pins, "\u0000runner\u0000"), false],
    ])("%s: shipped is %s", (_name, text, isShipped) => {
      expect(isShippedSkill(text, runner)).toBe(isShipped);
    });
  });

  it("does not overwrite or remove a foreign rule file with the same name", () => {
    const s = sandbox();
    const rule = join(s.repo, ".clinerules/openqodex.md");
    mkdirSync(join(rule, ".."), { recursive: true });
    writeFileSync(rule, "my own rule\n");
    expect(cli(s, ["init", "--yes", "--agent", "cline"]).status).toBe(0);
    expect(readFileSync(rule, "utf8")).toBe("my own rule\n");
    const un = cli(s, ["init", "--uninstall", "--yes"]);
    expect(un.status, un.stderr).toBe(0);
    expect(readFileSync(rule, "utf8")).toBe("my own rule\n");
  });

  it("appends to an existing rule folder .gitignore and removes only its own line on uninstall", () => {
    const s = sandbox();
    const ignore = join(s.repo, ".cursor/rules/.gitignore");
    mkdirSync(join(ignore, ".."), { recursive: true });
    writeFileSync(ignore, "local.mdc\n");
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(ignore, "utf8")).toBe("local.mdc\n/openqodex.mdc\n");
    expect(readFileSync(join(s.repo, ".git/info/exclude"), "utf8")).not.toContain("openqodex");
    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(ignore, "utf8")).toBe("local.mdc\n");
  });

  it("removes generated rule .gitignore files when switching from user scope to project scope", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cline", "--agent", "cursor"]).status).toBe(0);
    expect(existsSync(join(s.repo, ".clinerules/.gitignore"))).toBe(true);
    expect(existsSync(join(s.repo, ".cursor/rules/.gitignore"))).toBe(true);

    expect(cli(s, ["init", "--yes", "--project", "--agent", "cline", "--agent", "cursor"]).status).toBe(0);
    expect(existsSync(join(s.repo, ".clinerules/.gitignore"))).toBe(false);
    expect(existsSync(join(s.repo, ".cursor/rules/.gitignore"))).toBe(false);
    const rec1 = readJson<{ files: { path: string }[]; excludes: { file: string }[] }>(join(s.oqHome, "install.json"));
    expect(rec1.files.some((f) => f.path === join(s.repo, ".clinerules/.gitignore") || f.path === join(s.repo, ".cursor/rules/.gitignore"))).toBe(false);
    expect(rec1.excludes).toEqual([]);
    git(s.repo, "add", "-A");
    const staged1 = git(s.repo, "diff", "--cached", "--name-only").trim().split("\n");
    expect(staged1).toContain(".clinerules/openqodex.md");
    expect(staged1).toContain(".cursor/rules/openqodex.mdc");
  });

  it("removes only its appended rule .gitignore line and legacy .git/info/exclude line when switching to project scope", () => {
    // Developer's own .gitignore with an appended installer line keeps only the developer's lines.
    const a = sandbox();
    const ignore = join(a.repo, ".cursor/rules/.gitignore");
    mkdirSync(dirname(ignore), { recursive: true });
    writeFileSync(ignore, "local.mdc\n");
    expect(cli(a, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    expect(cli(a, ["init", "--yes", "--project", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(ignore, "utf8")).toBe("local.mdc\n");
    expect(readJson<{ excludes: unknown[] }>(join(a.oqHome, "install.json")).excludes).toEqual([]);
    git(a.repo, "add", "-A");
    expect(git(a.repo, "diff", "--cached", "--name-only").trim().split("\n")).toContain(".cursor/rules/openqodex.mdc");

    // Legacy .git/info/exclude line recorded by an older version is also removed on switch to project scope.
    const l = sandbox();
    expect(cli(l, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    unlinkSync(join(l.repo, ".cursor/rules/.gitignore"));
    const exclude = join(l.repo, ".git/info/exclude");
    const legacyLine = "/.cursor/rules/openqodex.mdc";
    writeFileSync(exclude, `${legacyLine}\n`);
    const recPath = join(l.oqHome, "install.json");
    const recL = readJson<{ files: { path: string }[]; excludes: { file: string; line: string; repo: string }[] }>(recPath);
    recL.files = recL.files.filter((f) => f.path !== join(l.repo, ".cursor/rules/.gitignore"));
    recL.excludes.push({ file: exclude, line: legacyLine, repo: l.repo });
    writeFileSync(recPath, `${JSON.stringify(recL, null, 2)}\n`);

    expect(cli(l, ["init", "--yes", "--project", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(exclude, "utf8")).not.toContain(legacyLine);
    expect(readJson<{ excludes: unknown[] }>(recPath).excludes).toEqual([]);
    git(l.repo, "add", "-A");
    expect(git(l.repo, "diff", "--cached", "--name-only").trim().split("\n")).toContain(".cursor/rules/openqodex.mdc");
  });

  it("anchors generated and appended rule .gitignore patterns so files of the same name in subfolders stay visible to git", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor", "--agent", "cline"]).status).toBe(0);
    expect(readFileSync(join(s.repo, ".cursor/rules/.gitignore"), "utf8")).toBe("/.gitignore\n/openqodex.mdc\n");
    expect(readFileSync(join(s.repo, ".clinerules/.gitignore"), "utf8")).toBe("/.gitignore\n/openqodex.md\n");

    mkdirSync(join(s.repo, ".cursor/rules/sub"), { recursive: true });
    writeFileSync(join(s.repo, ".cursor/rules/sub/openqodex.mdc"), "team nested rule\n");
    writeFileSync(join(s.repo, ".cursor/rules/sub/.gitignore"), "tmp\n");
    mkdirSync(join(s.repo, ".clinerules/sub"), { recursive: true });
    writeFileSync(join(s.repo, ".clinerules/sub/openqodex.md"), "team nested cline rule\n");
    writeFileSync(join(s.repo, ".clinerules/sub/.gitignore"), "tmp\n");

    const st = status(s);
    expect(st).toContain("?? .cursor/rules/sub/openqodex.mdc\n");
    expect(st).toContain("?? .cursor/rules/sub/.gitignore\n");
    expect(st).toContain("?? .clinerules/sub/openqodex.md\n");
    expect(st).toContain("?? .clinerules/sub/.gitignore\n");
    expect(st).not.toContain("?? .cursor/rules/openqodex.mdc\n");
    expect(st).not.toContain("?? .clinerules/openqodex.md\n");

    // Appended pattern is anchored too and recorded as /openqodex.mdc.
    const a = sandbox();
    const ignore = join(a.repo, ".cursor/rules/.gitignore");
    mkdirSync(join(a.repo, ".cursor/rules/sub"), { recursive: true });
    writeFileSync(ignore, "local.mdc\n");
    writeFileSync(join(a.repo, ".cursor/rules/sub/openqodex.mdc"), "team nested rule\n");
    expect(cli(a, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(ignore, "utf8")).toBe("local.mdc\n/openqodex.mdc\n");
    expect(status(a)).toContain("?? .cursor/rules/sub/openqodex.mdc\n");
    expect(status(a)).not.toContain("?? .cursor/rules/openqodex.mdc\n");
    expect(readJson<{ excludes: { file: string; line: string }[] }>(join(a.oqHome, "install.json")).excludes).toContainEqual(
      expect.objectContaining({ file: ignore, line: "/openqodex.mdc" }),
    );
  });

  it("asks git instead of scanning .gitignore text when a broad negation makes the rule visible", () => {
    const b = sandbox();
    const bIgnore = join(b.repo, ".cursor/rules/.gitignore");
    mkdirSync(dirname(bIgnore), { recursive: true });
    writeFileSync(bIgnore, "openqodex.mdc\n!*.mdc\n");
    expect(cli(b, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(bIgnore, "utf8")).toBe("openqodex.mdc\n!*.mdc\n/openqodex.mdc\n");
    expect(status(b)).not.toContain(".cursor/rules/openqodex.mdc");
    const second = cli(b, ["init", "--yes", "--no-repo", "--agent", "cursor"]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("Nothing to change");
    expect(readFileSync(bIgnore, "utf8")).toBe("openqodex.mdc\n!*.mdc\n/openqodex.mdc\n");
    expect(cli(b, ["init", "--uninstall", "--yes", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(bIgnore, "utf8")).toBe("openqodex.mdc\n!*.mdc\n");
  });

  it("does not fight an explicit negation for the rule in .gitignore", () => {
    for (const content of ["*.mdc\n!openqodex.mdc\n", "/openqodex.mdc\n!/openqodex.mdc\n"]) {
      const e = sandbox();
      const eIgnore = join(e.repo, ".cursor/rules/.gitignore");
      mkdirSync(dirname(eIgnore), { recursive: true });
      writeFileSync(eIgnore, content);
      const dry = cli(e, ["init", "--dry-run", "--no-repo", "--agent", "cursor"]);
      expect(dry.status).toBe(0);
      expect(dry.stdout).not.toContain("openqodex.mdc already ignored by git");
      expect(cli(e, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
      expect(readFileSync(eIgnore, "utf8")).toBe(content);
    }
  });

  it("writes the local rule .gitignore past a broad negation in .git/info/exclude, and still leaves an explicit negation there alone", () => {
    const b = sandbox();
    writeFileSync(join(b.repo, ".git/info/exclude"), "*.mdc\n!*.mdc\n");
    expect(cli(b, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(join(b.repo, ".cursor/rules/.gitignore"), "utf8")).toBe("/.gitignore\n/openqodex.mdc\n");
    expect(status(b)).not.toContain(".cursor/rules/openqodex.mdc");

    const e = sandbox();
    writeFileSync(join(e.repo, ".git/info/exclude"), "*.mdc\n!openqodex.mdc\n");
    expect(cli(e, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    expect(existsSync(join(e.repo, ".cursor/rules/.gitignore"))).toBe(false);
    expect(status(e)).toContain("?? .cursor/rules/openqodex.mdc\n");
  });

  it("clears the stale whole-file .gitignore record when reinstall appends to a developer-replaced .gitignore, so uninstall removes the appended line", () => {
    const s = sandbox();
    const ignore = join(s.repo, ".cursor/rules/.gitignore");
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    writeFileSync(ignore, "local.mdc\n");
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(ignore, "utf8")).toBe("local.mdc\n/openqodex.mdc\n");
    const rec = readJson<{ files: { path: string }[]; excludes: { file: string; line: string }[] }>(join(s.oqHome, "install.json"));
    expect(rec.files.some((f) => f.path === ignore)).toBe(false);
    expect(rec.excludes).toContainEqual(expect.objectContaining({ file: ignore, line: "/openqodex.mdc" }));

    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(ignore, "utf8")).toBe("local.mdc\n");
    expect(existsSync(join(s.oqHome, "install.json"))).toBe(false);
  });

  it("writes a local rule .gitignore when the rule is only ignored by the installer's own legacy .git/info/exclude line", () => {
    const s = sandbox();
    const other = join(s.root, "other worktree");
    git(s.repo, "worktree", "add", "-q", "-b", "other", other);
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);

    // Simulate an older install in the main worktree using .git/info/exclude instead of a local .gitignore.
    unlinkSync(join(s.repo, ".cursor/rules/.gitignore"));
    const exclude = join(s.repo, ".git/info/exclude");
    const legacyLine = "/.cursor/rules/openqodex.mdc";
    writeFileSync(exclude, `${legacyLine}\n`);
    const recPath = join(s.oqHome, "install.json");
    const rec = readJson<{ files: { path: string }[]; excludes: { file: string; line: string; repo: string }[] }>(recPath);
    rec.files = rec.files.filter((f) => f.path !== join(s.repo, ".cursor/rules/.gitignore"));
    rec.excludes.push({ file: exclude, line: legacyLine, repo: s.repo });
    writeFileSync(recPath, `${JSON.stringify(rec, null, 2)}\n`);

    // Installing in the second worktree still writes a local .gitignore there and is idempotent on rerun.
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"], { cwd: other }).status).toBe(0);
    expect(readFileSync(join(other, ".cursor/rules/.gitignore"), "utf8")).toBe("/.gitignore\n/openqodex.mdc\n");
    const rerun = cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"], { cwd: other });
    expect(rerun.status).toBe(0);
    expect(rerun.stdout).toContain("Nothing to change");

    // Uninstalling the main worktree removes the shared legacy exclude line, but the second worktree stays clean.
    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(exclude, "utf8")).not.toContain(legacyLine);
    expect(git(other, "status", "--porcelain", "--untracked-files=all")).toBe(REPO_FOLDER_STATUS);

    // Uninstalling the second worktree cleans up its rule, .gitignore and empty folders.
    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "cursor"], { cwd: other }).status).toBe(0);
    expect(existsSync(join(other, ".cursor"))).toBe(false);
    expect(existsSync(recPath)).toBe(false);
  });

  it("second init changes nothing and uninstall leaves no rule file, no empty folder and no record entry", () => {
    const s = sandbox();
    const startStatus = status(s);
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor", "--agent", "cline"]).status).toBe(0);
    const before = snapshot(s);
    const second = cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor", "--agent", "cline"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("Nothing to change");
    expect(snapshot(s)).toEqual(before);

    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "cursor", "--agent", "cline"]).status).toBe(0);
    expect(existsSync(join(s.repo, ".cursor"))).toBe(false);
    expect(existsSync(join(s.repo, ".clinerules"))).toBe(false);
    expect(existsSync(join(s.repo, ".openqodex"))).toBe(false);
    expect(existsSync(join(s.oqHome, "install.json"))).toBe(false);
    expect(status(s)).toBe(startStatus);
  });

  it("keeps a recorded project-scope rule in place and writes no .gitignore when user-scope init runs", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--project", "--hook", "none", "--agent", "cline", "--agent", "cursor"]).status).toBe(0);
    const clineRule = readFileSync(join(s.repo, ".clinerules/openqodex.md"), "utf8");
    const cursorRule = readFileSync(join(s.repo, ".cursor/rules/openqodex.mdc"), "utf8");
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cline", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(join(s.repo, ".clinerules/openqodex.md"), "utf8")).toBe(clineRule);
    expect(readFileSync(join(s.repo, ".cursor/rules/openqodex.mdc"), "utf8")).toBe(cursorRule);
    expect(existsSync(join(s.repo, ".clinerules/.gitignore"))).toBe(false);
    expect(existsSync(join(s.repo, ".cursor/rules/.gitignore"))).toBe(false);
    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "cline", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(join(s.repo, ".clinerules/openqodex.md"), "utf8")).toBe(clineRule);
    expect(readFileSync(join(s.repo, ".cursor/rules/openqodex.mdc"), "utf8")).toBe(cursorRule);
  });

  it("keeps a teammate's committed project-scope rule in place and writes no .gitignore when user-scope init runs", () => {
    const mate = sandbox();
    expect(cli(mate, ["init", "--yes", "--project", "--hook", "none", "--agent", "cline", "--agent", "cursor"]).status).toBe(0);
    git(mate.repo, "add", "-A");
    git(mate.repo, "commit", "-q", "-m", "team rules");
    const teamCline = readFileSync(join(mate.repo, ".clinerules/openqodex.md"), "utf8");
    const teamCursor = readFileSync(join(mate.repo, ".cursor/rules/openqodex.mdc"), "utf8");
    const dev = { ...mate, home: join(mate.root, "dev home"), oqHome: join(mate.root, "dev home", ".openqodex") };
    mkdirSync(dev.home);
    lockTools(dev);
    const r = cli(dev, ["init", "--yes", "--no-repo", "--agent", "cline", "--agent", "cursor"]);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(dev.repo, ".clinerules/openqodex.md"), "utf8")).toBe(teamCline);
    expect(readFileSync(join(dev.repo, ".cursor/rules/openqodex.mdc"), "utf8")).toBe(teamCursor);
    expect(existsSync(join(dev.repo, ".clinerules/.gitignore"))).toBe(false);
    expect(existsSync(join(dev.repo, ".cursor/rules/.gitignore"))).toBe(false);
  });

  it("skips only the Cline rule when .clinerules is a file and still installs and uninstalls the rest in both scopes", () => {
    const u = sandbox();
    const uFile = join(u.repo, ".clinerules");
    writeFileSync(uFile, "team single-file rules\n");
    const uInstall = cli(u, ["init", "--yes", "--no-repo", "--agent", "cline"]);
    expect(uInstall.status, uInstall.stderr).toBe(0);
    expect(uInstall.stdout).toContain(".clinerules");
    expect(existsSync(join(u.home, ".cline/skills/openqodex/SKILL.md"))).toBe(true);
    expect(readFileSync(uFile, "utf8")).toBe("team single-file rules\n");
    const uRemove = cli(u, ["init", "--uninstall", "--yes", "--agent", "cline"]);
    expect(uRemove.status, uRemove.stderr).toBe(0);
    expect(existsSync(join(u.home, ".cline/skills/openqodex/SKILL.md"))).toBe(false);
    expect(readFileSync(uFile, "utf8")).toBe("team single-file rules\n");

    const p = sandbox();
    const pFile = join(p.repo, ".clinerules");
    writeFileSync(pFile, "team single-file rules\n");
    const pInstall = cli(p, ["init", "--yes", "--project", "--hook", "none", "--agent", "cline"]);
    expect(pInstall.status, pInstall.stderr).toBe(0);
    expect(existsSync(join(p.repo, ".cline/skills/openqodex/SKILL.md"))).toBe(true);
    expect(readFileSync(pFile, "utf8")).toBe("team single-file rules\n");
    const pRemove = cli(p, ["init", "--uninstall", "--yes", "--project", "--agent", "cline"]);
    expect(pRemove.status, pRemove.stderr).toBe(0);
    expect(existsSync(join(p.repo, ".cline/skills/openqodex/SKILL.md"))).toBe(false);
    expect(readFileSync(pFile, "utf8")).toBe("team single-file rules\n");
  });

  it("does not append duplicate ignore lines or create a .gitignore for a git-tracked rule", () => {
    const s = sandbox();
    lockTools(s);
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    git(s.repo, "add", "-f", ".cursor/rules/openqodex.mdc");
    git(s.repo, "commit", "-q", "-m", "track rule");
    const ignore = join(s.repo, ".cursor/rules/.gitignore");
    const r1 = cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]);
    expect(r1.status, r1.stderr).toBe(0);
    expect(r1.stdout).toContain("Nothing to change");
    expect(readFileSync(ignore, "utf8")).toBe("/.gitignore\n/openqodex.mdc\n");

    unlinkSync(ignore);
    const r2 = cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]);
    expect(r2.status, r2.stderr).toBe(0);
    expect(existsSync(ignore)).toBe(false);
  });

  it("removes only the installer's lines from an edited generated rule .gitignore when switching to project scope", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    const ignore = join(s.repo, ".cursor/rules/.gitignore");
    writeFileSync(ignore, `${readFileSync(ignore, "utf8")}my-local.mdc\n`);
    expect(cli(s, ["init", "--yes", "--project", "--agent", "cursor"]).status).toBe(0);
    expect(readFileSync(ignore, "utf8")).toBe("my-local.mdc\n");
    const rec = readJson<{ files: { path: string }[] }>(join(s.oqHome, "install.json"));
    expect(rec.files.some((f) => f.path === ignore)).toBe(false);
    git(s.repo, "add", "-A");
    expect(git(s.repo, "diff", "--cached", "--name-only").trim().split("\n")).toContain(".cursor/rules/openqodex.mdc");
  });

  it.skipIf(isRoot)("skips rule .gitignore and legacy exclude removal when that agent fails earlier during project-scope switch", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    const ignore = join(s.repo, ".cursor/rules/.gitignore");
    const rulePath = join(s.repo, ".cursor/rules/openqodex.mdc");
    const userRule = readFileSync(rulePath, "utf8");
    const exclude = join(s.repo, ".git/info/exclude");
    const legacyLine = "/.cursor/rules/openqodex.mdc";
    writeFileSync(exclude, `${legacyLine}\n`);
    const recPath = join(s.oqHome, "install.json");
    const rec = readJson<{ excludes: { file: string; line: string; repo: string }[] }>(recPath);
    rec.excludes.push({ file: exclude, line: legacyLine, repo: s.repo });
    writeFileSync(recPath, `${JSON.stringify(rec, null, 2)}\n`);

    const skillsDir = join(s.repo, ".agents/skills");
    mkdirSync(skillsDir, { recursive: true });
    chmodSync(skillsDir, 0o555);
    try {
      const r = cli(s, ["init", "--yes", "--project", "--hook", "none", "--agent", "cursor"]);
      expect(r.status).toBe(2);
      expect(readFileSync(rulePath, "utf8")).toBe(userRule);
      expect(existsSync(ignore)).toBe(true);
      expect(readFileSync(exclude, "utf8")).toContain(legacyLine);
    } finally {
      chmodSync(skillsDir, 0o755);
    }
  });

  it("leaves a legacy global Cline rule untouched on init and removes it on uninstall", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cline"]).status).toBe(0);
    const legacyRule = join(s.home, "Documents/Cline/Rules/openqodex.md");
    mkdirSync(join(legacyRule, ".."), { recursive: true });
    const legacyText = "legacy global cline rule\n";
    writeFileSync(legacyRule, legacyText);
    const recPath = join(s.oqHome, "install.json");
    const rec = readJson<{ files: { path: string; sha256: string; usesLauncher: boolean }[] }>(recPath);
    rec.files.push({ path: legacyRule, sha256: createHash("sha256").update(legacyText).digest("hex"), usesLauncher: true });
    writeFileSync(recPath, `${JSON.stringify(rec, null, 2)}\n`);
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cline"]).status).toBe(0);
    expect(readFileSync(legacyRule, "utf8")).toBe(legacyText);
    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "cline"]).status).toBe(0);
    expect(existsSync(legacyRule)).toBe(false);
  });

  it("keeps an exclude line that was there before init", () => {
    const s = sandbox();
    const exclude = join(s.repo, ".git/info/exclude");
    writeFileSync(exclude, "/.cursor/rules/openqodex.mdc\n");
    expect(cli(s, ["init", "--yes", "--agent", "cursor"]).status).toBe(0);
    expect(cli(s, ["init", "--uninstall", "--yes"]).status).toBe(0);
    expect(readFileSync(exclude, "utf8")).toBe("/.cursor/rules/openqodex.mdc\n");
  });

  it("keeps the exclude line while another worktree's rule still needs it", () => {
    const s = sandbox();
    const other = join(s.root, "other worktree");
    git(s.repo, "worktree", "add", "-q", "-b", "other", other);
    // --no-repo: only the rule's exclude line is under test here.
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"]).status).toBe(0);
    expect(cli(s, ["init", "--yes", "--no-repo", "--agent", "cursor"], { cwd: other }).status).toBe(0);
    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "cursor"]).status).toBe(0);
    expect(git(other, "status", "--porcelain", "--untracked-files=all")).toBe(REPO_FOLDER_STATUS);
  });

  it("refuses a launcher it did not write, and writes no hook that would call it", () => {
    const s = sandbox();
    mkdirSync(join(s.oqHome, "bin"), { recursive: true });
    writeFileSync(join(s.oqHome, "bin/openqodex"), "#!/bin/sh\necho mine\n");
    const r = cli(s, ["init", "--yes", "--agent", "claude-code"]);
    expect(r.status).toBe(2);
    expect(readFileSync(join(s.oqHome, "bin/openqodex"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(existsSync(join(s.home, ".claude/settings.json"))).toBe(false);
  });

  it("uninstall leaves files it did not write under runtime/", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    writeFileSync(join(s.oqHome, "runtime", "notes.txt"), "mine\n");
    expect(cli(s, ["init", "--uninstall", "--yes"]).status).toBe(0);
    expect(readFileSync(join(s.oqHome, "runtime", "notes.txt"), "utf8")).toBe("mine\n");
    expect(existsSync(join(s.oqHome, "runtime", version))).toBe(false);
  });

  it("keeps the launcher while a settings file it cannot parse may still call it", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    const settings = join(s.home, ".claude/settings.json");
    writeFileSync(settings, `${readFileSync(settings, "utf8")},broken`);
    expect(cli(s, ["init", "--uninstall", "--yes"]).status).toBe(2);
    const launcher = join(s.oqHome, "bin/openqodex");
    expect(spawnSync(launcher, ["--version"], { encoding: "utf8", env: env(s) }).stdout.trim()).toBe(version);
  });
});

describe("init, project scope", () => {
  it("uses the pinned npx command, and a teammate without a record can uninstall what is unchanged", () => {
    const s = sandbox({ "AGENTS.md": "# Agents\n\nBe nice.\n" });
    expect(cli(s, ["init", "--yes", "--project", "--agent", "all"]).status).toBe(0);
    expect(ourCommands(join(s.repo, ".claude/settings.json"))).toEqual([`npx -y openqodex@${version} hook check`]);
    expect(existsSync(join(s.repo, ".clinerules/openqodex.md"))).toBe(true);
    git(s.repo, "add", "-A");
    git(s.repo, "commit", "-q", "-m", "openqodex");

    // The teammate: same repo, a fresh home with no installation record.
    const teammate = { ...s, home: join(s.root, "teammate"), oqHome: join(s.root, "teammate", ".openqodex") };
    mkdirSync(teammate.home);
    expect(cli(teammate, ["init", "--uninstall", "--yes", "--project"]).status).toBe(0);
    expect(readFileSync(join(s.repo, "AGENTS.md"), "utf8")).toBe("# Agents\n\nBe nice.\n");
    expect(git(s.repo, "ls-files", "--deleted")).not.toBe("");
    expect(existsSync(join(s.repo, ".claude/settings.json"))).toBe(false);
  });

  const SHARED_SKILL = ".agents/skills/openqodex/SKILL.md";
  const project = (s: Sandbox, ...args: string[]) => {
    const r = cli(s, ["init", "--yes", "--project", "--hook", "none", ...args]);
    expect(r.status, r.stderr).toBe(0);
  };

  it("30. uninstalling Codex or Cursor keeps the skill the other still uses, set up in one init or in two", () => {
    for (const [setup, first, second] of [
      [[["--agent", "codex", "--agent", "cursor"]], "codex", "cursor"],
      [[["--agent", "codex", "--agent", "cursor"]], "cursor", "codex"],
      [[["--agent", "codex"], ["--agent", "cursor"]], "cursor", "codex"],
      [[["--agent", "cursor"], ["--agent", "codex"]], "codex", "cursor"],
    ] as const) {
      const s = sandbox();
      for (const args of setup) project(s, ...args);
      const skill = join(s.repo, SHARED_SKILL);
      expect(existsSync(skill)).toBe(true);
      project(s, "--uninstall", "--agent", first);
      expect(existsSync(skill), `${second} still set up after ${first} was removed, its skill`).toBe(true);
      project(s, "--uninstall", "--agent", second);
      expect(existsSync(skill), `both removed, the skill`).toBe(false);
    }
  });

  it("30. on a teammate's machine with no record, uninstalling Codex keeps the skill Cursor still uses", () => {
    const s = sandbox();
    project(s, "--agent", "codex", "--agent", "cursor");
    git(s.repo, "add", "-A");
    git(s.repo, "commit", "-q", "-m", "openqodex");
    const teammate = { ...s, home: join(s.root, "teammate"), oqHome: join(s.root, "teammate", ".openqodex") };
    mkdirSync(teammate.home);
    const skill = join(s.repo, SHARED_SKILL);
    project(teammate, "--uninstall", "--agent", "codex");
    expect(existsSync(skill), "Cursor still set up, its skill").toBe(true);
    expect(existsSync(join(s.repo, ".codex/hooks.json")), "Codex's own hook file").toBe(false);
    project(teammate, "--uninstall", "--agent", "cursor");
    expect(existsSync(skill), "both removed, the skill").toBe(false);
  });

  it("30. a named pipe at a file of the agent that stays never hangs the uninstall, and keeps the shared skill", () => {
    const s = sandbox();
    project(s, "--agent", "codex", "--agent", "cursor");
    // Cursor's rule gone, so the uninstall has to read its MCP file to tell
    // whether Cursor is still set up; that file is a named pipe with no writer.
    renameSync(join(s.repo, ".cursor/rules/openqodex.mdc"), join(s.root, "rule.mdc"));
    const mcp = join(s.repo, ".cursor/mcp.json");
    renameSync(mcp, join(s.root, "mcp.json"));
    expect(spawnSync("mkfifo", [mcp]).status).toBe(0);
    const r = spawnSync(process.execPath, [BIN, "init", "--yes", "--project", "--uninstall", "--agent", "codex", "--no-review"], { cwd: s.repo, env: env(s), encoding: "utf8", timeout: 15_000 });
    expect(r.error, "the uninstall did not finish in 15 seconds").toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(s.repo, SHARED_SKILL)), "a pipe there counts as Cursor still set up").toBe(true);
  }, 30_000);

  it("30. the team section in AGENTS.md never counts as Codex set up, so uninstalling Cursor removes the skill", () => {
    const s = sandbox();
    const agents = join(s.repo, "AGENTS.md");
    writeFileSync(agents, `${teamSection("0.12.0")}\n`);
    project(s, "--agent", "cursor");
    const skill = join(s.repo, SHARED_SKILL);
    expect(existsSync(skill)).toBe(true);
    project(s, "--uninstall", "--agent", "cursor");
    expect(existsSync(skill), "only Cursor was set up, its skill").toBe(false);
    expect(readFileSync(agents, "utf8")).toBe(`${teamSection("0.12.0")}\n`);
  });

  it("30. a file reached through a folder link the repository holds never counts as Cursor set up", () => {
    const s = sandbox();
    project(s, "--agent", "codex");
    const outside = join(s.root, "outside-cursor");
    mkdirSync(join(outside, "rules"), { recursive: true });
    writeFileSync(join(outside, "rules", "openqodex.mdc"), "not ours\n");
    symlinkSync(outside, join(s.repo, ".cursor"));
    project(s, "--uninstall", "--agent", "codex");
    expect(existsSync(join(s.repo, SHARED_SKILL)), "Cursor's files lie behind a link init never writes through, the skill").toBe(false);
    expect(readFileSync(join(outside, "rules", "openqodex.mdc"), "utf8")).toBe("not ours\n");
  });

  it("keeps an AGENTS.md section the developer edited", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--project", "--agent", "codex"]).status).toBe(0);
    const agents = join(s.repo, "AGENTS.md");
    const edited = readFileSync(agents, "utf8").replace("review the change", "review the change our way");
    writeFileSync(agents, edited);
    const again = cli(s, ["init", "--yes", "--project", "--agent", "codex"]);
    expect(again.status, again.stderr).toBe(0);
    expect(readFileSync(agents, "utf8")).toBe(edited);
    const un = cli(s, ["init", "--uninstall", "--yes", "--project"]);
    expect(un.status, un.stderr).toBe(0);
    expect(readFileSync(agents, "utf8")).toBe(edited);
  });
});

// Each case runs init several times in a row.
describe("31. uninstalling one agent keeps the repo setup another agent still uses", { timeout: 120_000 }, () => {
  const SHARED_SKILL = ".agents/skills/openqodex/SKILL.md";
  const MARK = "<!-- openqodex:start -->";
  const foreignHook = `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo openqodex hook check" }] }] } }, null, 2)}\n`;

  function init(s: Sandbox, args: string[], cwd?: string): ReturnType<typeof cli> {
    const r = cli(s, ["init", "--yes", ...args], cwd === undefined ? {} : { cwd });
    expect(r.status, `init ${args.join(" ")}\n${r.stdout}\n${r.stderr}`).toBe(0);
    return r;
  }
  function maybe(path: string): string | null {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }
  function put(root: string, files: Record<string, string>): void {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), text);
    }
  }
  // The choices the record keeps for the repo or the machine.
  function choices(s: Sandbox): { hookChoices: unknown[]; teamChoices: unknown[]; mcpOff: unknown[] } {
    const path = join(s.oqHome, "install.json");
    if (!existsSync(path)) return { hookChoices: [], teamChoices: [], mcpOff: [] };
    const r = readJson<{ hookChoices: unknown[]; teamChoices: unknown[]; mcpOff: unknown[] }>(path);
    return { hookChoices: r.hookChoices, teamChoices: r.teamChoices, mcpOff: r.mcpOff };
  }
  // The team files and the git pre-push hook: one per repo (or global on Git 2.54+), whatever agents use them.
  function repoWide(s: Sandbox): { folder: Record<string, string>; hook: string | null } {
    return { folder: tree(join(s.repo, ".openqodex")), hook: maybe(join(s.repo, ".git/hooks/pre-push")) ?? globalConfigHook(s) };
  }
  // The repo's two instruction files, where user scope writes the team section.
  function sections(s: Sandbox): { claude: string | null; agents: string | null } {
    return { claude: maybe(join(s.repo, "CLAUDE.md")), agents: maybe(join(s.repo, "AGENTS.md")) };
  }
  function expectRepoSetupGone(s: Sandbox, why: string): void {
    expect(tree(join(s.repo, ".openqodex")), `${why}: the team files`).toEqual({});
    expect(existsSync(join(s.repo, ".git/hooks/pre-push")), `${why}: the git hook file`).toBe(false);
    expect(globalConfigHook(s), `${why}: the global git config hook`).toBeNull();
  }

  it("31. user scope: removing Codex keeps the team files, git hook, team sections and choices Claude Code uses; removing Claude Code then removes them", () => {
    const s = sandbox();
    const start = status(s);
    init(s, ["--agent", "claude-code", "--agent", "codex"]);
    const before = { ...repoWide(s), ...sections(s) };
    expect(before.hook).not.toBeNull();
    expect(before.claude).toContain(MARK);
    expect(Object.keys(before.folder)).toContain("config.yaml");
    const rec = choices(s);
    expect(rec.hookChoices).toHaveLength(1);
    expect(rec.teamChoices).toHaveLength(1);
    init(s, ["--uninstall", "--agent", "codex"]);
    expect(existsSync(join(s.home, ".agents/skills/openqodex/SKILL.md")), "Codex's own skill").toBe(false);
    expect({ ...repoWide(s), ...sections(s) }, "Claude Code still set up").toEqual(before);
    expect(choices(s)).toEqual(rec);
    init(s, ["--uninstall", "--agent", "claude-code"]);
    expect(status(s)).toBe(start);
    expectRepoSetupGone(s, "no agent left");
    expect(choices(s)).toEqual({ hookChoices: [], teamChoices: [], mcpOff: [] });
  });

  it("31. project scope: removing Codex keeps the shared skill, team files and git hook Cursor uses, removing Goose keeps those Claude Code uses, and removing the last removes them", () => {
    for (const [first, last] of [
      ["codex", "cursor"],
      ["goose", "claude-code"],
    ] as const) {
      const s = sandbox();
      const start = status(s);
      init(s, ["--project", "--agent", first, "--agent", last]);
      const before = repoWide(s);
      expect(before.hook, first).not.toBeNull();
      const skill = maybe(join(s.repo, SHARED_SKILL));
      init(s, ["--project", "--uninstall", "--agent", first]);
      expect(repoWide(s), `${last} still set up after ${first} went`).toEqual(before);
      expect(maybe(join(s.repo, SHARED_SKILL)), `${last} still set up, the shared skill`).toBe(skill);
      init(s, ["--project", "--uninstall", "--agent", last]);
      expect(status(s), `${last} gone too`).toBe(start);
      expectRepoSetupGone(s, `${last} gone too`);
    }
  });

  it("31. removing an agent that was never set up, while another is, removes nothing and says so", () => {
    for (const scope of [[], ["--project"]]) {
      const s = sandbox();
      init(s, [...scope, "--agent", "codex"]);
      const before = snapshot(s);
      const r = init(s, [...scope, "--uninstall", "--agent", "cline"]);
      expect(r.stdout, scope.join(" ")).toContain("Nothing to remove.");
      expect(snapshot(s), scope.join(" ")).toEqual(before);
    }
  });

  it("31. a recorded --no-mcp, --hook none and --no-repo stay while another agent is set up, in a repo or outside one, and go with the last", () => {
    const none = { hookChoices: [], teamChoices: [], mcpOff: [] };
    const s = sandbox();
    init(s, ["--agent", "claude-code", "--agent", "codex", "--no-mcp", "--hook", "none", "--no-repo"]);
    const rec = choices(s);
    expect(rec).toEqual({ hookChoices: [{ repo: s.repo, hook: "none" }], teamChoices: [{ repo: s.repo, write: false }], mcpOff: [{ repo: null }] });
    init(s, ["--uninstall", "--agent", "codex"]);
    expect(choices(s), "Claude Code still set up").toEqual(rec);
    init(s, ["--uninstall", "--agent", "claude-code"]);
    expect(choices(s), "no agent left").toEqual(none);

    const o = sandbox();
    const plain = join(o.root, "plain");
    mkdirSync(plain);
    init(o, ["--agent", "claude-code", "--agent", "codex", "--no-mcp"], plain);
    expect(choices(o).mcpOff).toEqual([{ repo: null }]);
    init(o, ["--uninstall", "--agent", "codex"], plain);
    expect(choices(o).mcpOff, "outside a repo, Claude Code still set up").toEqual([{ repo: null }]);
    init(o, ["--uninstall", "--agent", "claude-code"], plain);
    expect(choices(o), "outside a repo, no agent left").toEqual(none);
  });

  it("31. --agent all, or no --agent, removes all of the repo setup when no agent stays", () => {
    for (const args of [["--agent", "all"], []]) {
      const s = sandbox();
      const start = status(s);
      init(s, ["--agent", "claude-code", "--agent", "codex"]);
      init(s, ["--uninstall", ...args]);
      expect(status(s), args.join(" ")).toBe(start);
      expectRepoSetupGone(s, args.join(" ") || "no --agent");
      expect(choices(s)).toEqual({ hookChoices: [], teamChoices: [], mcpOff: [] });
    }
  });

  it("31. mixed scopes: removing the project-scope Cursor keeps the team files, git hook, choice and team sections the user-scope Claude Code uses", () => {
    for (const args of [["--agent", "cursor"], []]) {
      const s = sandbox();
      init(s, ["--agent", "claude-code"]);
      init(s, ["--project", "--agent", "cursor"]);
      const before = { ...repoWide(s), ...sections(s) };
      expect(before.hook).not.toBeNull();
      expect(before.claude).toContain(MARK);
      const rec = choices(s);
      init(s, ["--project", "--uninstall", ...args]);
      const why = `--project --uninstall ${args.join(" ")}`;
      expect(existsSync(join(s.repo, ".cursor/rules/openqodex.mdc")), `${why}: the Cursor rule`).toBe(false);
      expect(existsSync(join(s.repo, SHARED_SKILL)), `${why}: the Cursor skill`).toBe(false);
      expect({ ...repoWide(s), ...sections(s) }, `${why}: Claude Code still set up in user scope`).toEqual(before);
      expect(choices(s).hookChoices, why).toEqual(rec.hookChoices);
    }
  });

  it("31. mixed scopes: removing the user-scope Claude Code removes its files and the team sections, and keeps the team files, git hook and launcher the project-scope Cursor uses", () => {
    const s = sandbox();
    const start = status(s);
    const launcher = join(s.oqHome, "bin/openqodex");
    init(s, ["--agent", "claude-code"]);
    init(s, ["--project", "--agent", "cursor"]);
    const before = repoWide(s);
    const rec = choices(s);
    const partial = init(s, ["--uninstall", "--agent", "claude-code"]);
    // The keep lines name the agent that is set up, not one sharing its paths.
    expect(partial.stdout).toContain("Cursor (project scope) is still set up");
    expect(partial.stdout).not.toContain("Codex");
    expect(existsSync(join(s.home, ".claude/skills/openqodex/SKILL.md")), "Claude Code's own skill").toBe(false);
    expect(sections(s), "the team sections").toEqual({ claude: null, agents: null });
    expect(repoWide(s), "Cursor still set up in project scope").toEqual(before);
    expect(choices(s).hookChoices).toEqual(rec.hookChoices);
    expect(existsSync(launcher), "the git hook still calls the launcher").toBe(true);
    init(s, ["--project", "--uninstall", "--agent", "cursor"]);
    expect(status(s)).toBe(start);
    expectRepoSetupGone(s, "no agent left");
    expect(choices(s).hookChoices).toEqual([]);
    // A project-scope uninstall leaves the launcher; the next user-scope one removes it.
    init(s, ["--uninstall"]);
    expect(existsSync(launcher)).toBe(false);
  });

  it("31. mixed scopes: neither scope's uninstall counts or removes the other scope's Cursor rule", () => {
    const rule = (s: Sandbox): string | null => maybe(join(s.repo, ".cursor/rules/openqodex.mdc"));
    const s = sandbox();
    init(s, ["--agent", "cursor", "--no-repo"]);
    init(s, ["--project", "--agent", "codex"]);
    const userRule = rule(s);
    expect(userRule).toContain(join(s.oqHome, "bin/openqodex"));
    const before = repoWide(s);
    init(s, ["--project", "--uninstall", "--agent", "codex"]);
    expect(existsSync(join(s.repo, SHARED_SKILL)), "no Cursor in project scope, the skill").toBe(false);
    expect(repoWide(s), "Cursor still set up in user scope").toEqual(before);
    expect(rule(s)).toBe(userRule);
    init(s, ["--project", "--uninstall"]);
    expect(rule(s), "--project --uninstall, the user-scope rule").toBe(userRule);

    const p = sandbox();
    init(p, ["--project", "--agent", "cursor"]);
    const projectRule = rule(p);
    const kept = repoWide(p);
    init(p, ["--uninstall", "--agent", "cursor"]);
    expect(rule(p), "user-scope --uninstall, the project-scope rule").toBe(projectRule);
    expect(existsSync(join(p.repo, SHARED_SKILL)), "Cursor still set up in project scope, its skill").toBe(true);
    expect(repoWide(p), "Cursor still set up in project scope").toEqual(kept);
  });

  it("31. on a teammate's machine with no record, removing Codex keeps the skill and git hook Cursor uses, of this version or 0.12.0", () => {
    for (const old of [false, true]) {
      const s = sandbox();
      init(s, ["--project", "--agent", "codex", "--agent", "cursor"]);
      if (old) {
        const rule = readFileSync(join(BIN, "..", "..", "templates/previous/rules/cursor-0.9.0.mdc"), "utf8").replaceAll("{{VERSION}}", "0.12.0");
        writeFileSync(join(s.repo, ".cursor/rules/openqodex.mdc"), rule);
        writeFileSync(join(s.repo, ".cursor/mcp.json"), `${JSON.stringify({ mcpServers: { openqodex: { type: "stdio", command: "npx", args: ["-y", "openqodex@0.12.0", "mcp"] } } }, null, 2)}\n`);
      }
      // The hook calls this home's launcher, as a teammate's own init wrote it.
      unlinkSync(join(s.oqHome, "install.json"));
      const why = old ? "Cursor of 0.12.0" : "Cursor of this version";
      init(s, ["--project", "--uninstall", "--agent", "codex"]);
      expect(existsSync(join(s.repo, SHARED_SKILL)), `${why} still set up, the skill`).toBe(true);
      expect(maybe(join(s.repo, ".git/hooks/pre-push")) ?? globalConfigHook(s), `${why} still set up, the git hook`).not.toBeNull();
      if (old) continue;
      // The team files are not in a record here, so they stay, as on main.
      init(s, ["--project", "--uninstall", "--agent", "cursor"]);
      expect(existsSync(join(s.repo, SHARED_SKILL)), "no agent left, the skill").toBe(false);
      expect(maybe(join(s.repo, ".git/hooks/pre-push")) ?? globalConfigHook(s), "no agent left, the git hook").toBeNull();
    }
  });

  it("31. a foreign file at another agent's path never counts as that agent set up, and is left as it is", () => {
    const entry = JSON.stringify({ mcpServers: { openqodex: { type: "stdio", command: "npx", args: ["-y", `openqodex@${version}`, "mcp"] } } }, null, 2);
    const cases: { installed: "codex" | "cursor"; files: Record<string, string> }[] = [
      // A rule of the developer's own, and the exact entry in a JSON file with a comment.
      { installed: "codex", files: { ".cursor/rules/openqodex.mdc": "My own rule.\n", ".cursor/mcp.json": `// mine\n${entry}\n` } },
      // A folder where the rule goes, and a JSON file that does not parse.
      { installed: "codex", files: { ".cursor/rules/openqodex.mdc/notes.md": "mine\n", ".cursor/mcp.json": '{ "mcpServers":\n' } },
      // A server named openqodex that runs something else, a hook that only
      // mentions openqodex, and a start marker with no end.
      {
        installed: "codex",
        files: {
          ".cursor/mcp.json": `${JSON.stringify({ mcpServers: { openqodex: { command: "my-own-openqodex" } } })}\n`,
          ".claude/settings.json": foreignHook,
          "CLAUDE.md": `${MARK}\nMy notes, never closed.\n`,
        },
      },
      { installed: "cursor", files: { ".codex/config.toml": '# openqodex:start\n[mcp_servers.openqodex]\ncommand = "mine"\n', ".codex/hooks.json": foreignHook, "AGENTS.md": `${MARK}\nMy notes, never closed.\n` } },
    ];
    for (const c of cases) {
      const s = sandbox();
      init(s, ["--project", "--agent", c.installed]);
      put(s.repo, c.files);
      const why = `${c.installed} beside ${Object.keys(c.files).join(", ")}`;
      init(s, ["--project", "--uninstall", "--agent", c.installed]);
      expect(existsSync(join(s.repo, SHARED_SKILL)), `${why}: the skill`).toBe(false);
      expectRepoSetupGone(s, why);
      for (const [p, text] of Object.entries(c.files)) expect(readFileSync(join(s.repo, p), "utf8"), `${why}: ${p}`).toBe(text);
    }
  });

  it("31. a file or section left in place as edited by an earlier uninstall never counts as that agent set up", () => {
    const s = sandbox();
    const start = status(s);
    init(s, ["--agent", "claude-code", "--agent", "codex"]);
    const skill = join(s.home, ".claude/skills/openqodex/SKILL.md");
    writeFileSync(skill, `${readFileSync(skill, "utf8")}\nMy own step.\n`);
    init(s, ["--uninstall", "--agent", "claude-code"]);
    expect(maybe(skill), "the edited skill").toContain("My own step.");
    init(s, ["--uninstall", "--agent", "codex"]);
    expect(status(s), "user scope").toBe(start);
    expectRepoSetupGone(s, "user scope, an edited Claude Code left");

    for (const [edited, first, second, extra] of [
      [".cursor/rules/openqodex.mdc", "cursor", "codex", ["--no-mcp"]],
      ["CLAUDE.md", "claude-code", "codex", []],
    ] as const) {
      const p = sandbox();
      const pStart = status(p);
      init(p, ["--project", "--agent", first, "--agent", second, ...extra]);
      const file = join(p.repo, edited);
      const text = `${readFileSync(file, "utf8").replace(MARK, `${MARK}\nOur own line.`)}`;
      writeFileSync(file, text);
      init(p, ["--project", "--uninstall", "--agent", first]);
      expect(maybe(file), `${edited}, edited`).toBe(text);
      init(p, ["--project", "--uninstall", "--agent", second]);
      expect(status(p), `an edited ${edited} left`).toBe(`${pStart}?? ${edited}\n`);
      expectRepoSetupGone(p, `an edited ${edited} left`);
    }
  });

  it("31. a settings file linked from a dotfiles folder keeps Claude Code set up, and a foreign link, broken link or rule does not", () => {
    const s = sandbox();
    const dotfiles = join(s.home, "dotfiles");
    mkdirSync(dotfiles);
    mkdirSync(join(s.home, ".claude"));
    writeFileSync(join(dotfiles, "claude-settings.json"), "{}\n");
    symlinkSync(join(dotfiles, "claude-settings.json"), join(s.home, ".claude/settings.json"));
    init(s, ["--agent", "claude-code", "--agent", "codex"]);
    // Only the hook in the linked settings file is left of Claude Code.
    for (const p of [".claude/skills/openqodex/SKILL.md", ".claude.json"]) unlinkSync(join(s.home, p));
    const before = { ...repoWide(s), ...sections(s) };
    init(s, ["--uninstall", "--agent", "codex"]);
    expect({ ...repoWide(s), ...sections(s) }, "Claude Code set up through the link").toEqual(before);

    const o = sandbox();
    const oStart = status(o);
    init(o, ["--agent", "codex"]);
    put(o.home, { "dotfiles/settings.json": foreignHook, "Documents/Cline/Rules/openqodex.md": "My own rule.\n" });
    mkdirSync(join(o.home, ".claude"));
    symlinkSync(join(o.home, "dotfiles/settings.json"), join(o.home, ".claude/settings.json"));
    symlinkSync(join(o.home, "nowhere.md"), join(o.home, ".claude/CLAUDE.md"));
    init(o, ["--uninstall", "--agent", "codex"]);
    expect(status(o)).toBe(oStart);
    expectRepoSetupGone(o, "only foreign files left");
    expect(readFileSync(join(o.home, ".claude/settings.json"), "utf8")).toBe(foreignHook);
    expect(readlinkSync(join(o.home, ".claude/CLAUDE.md"))).toBe(join(o.home, "nowhere.md"));
  });

  it("31. while an agent stays, a committed team file is not called kept for it, and a linked CLAUDE.md does not fail the uninstall", () => {
    const s = sandbox();
    init(s, ["--agent", "claude-code", "--agent", "codex"]);
    git(s.repo, "add", ".openqodex");
    git(s.repo, "commit", "-q", "-m", "team files");
    const r = init(s, ["--uninstall", "--agent", "codex"]);
    const lines = r.stdout.split("\n").filter((l) => l.includes(join(".openqodex", "config.yaml")));
    expect(lines.filter((l) => l.includes("still set up")), r.stdout).toEqual([]);

    const l = sandbox();
    init(l, ["--agent", "claude-code", "--agent", "codex"]);
    const real = join(l.root, "CLAUDE.real.md");
    renameSync(join(l.repo, "CLAUDE.md"), real);
    const text = readFileSync(real, "utf8");
    symlinkSync(real, join(l.repo, "CLAUDE.md"));
    init(l, ["--uninstall", "--agent", "codex"]);
    expect(readFileSync(real, "utf8")).toBe(text);
    expect(readlinkSync(join(l.repo, "CLAUDE.md"))).toBe(real);
  });

  it("31. a user-scope agent installed outside this repo never keeps the repo setup a project-scope uninstall removes", () => {
    const s = sandbox();
    const start = status(s);
    const plain = join(s.root, "plain");
    mkdirSync(plain);
    init(s, ["--agent", "claude-code"], plain);
    init(s, ["--project", "--agent", "cursor"]);
    init(s, ["--project", "--uninstall"]);
    expect(status(s)).toBe(start);
    expectRepoSetupGone(s, "Claude Code was never set up for this repo");
    expect(choices(s).hookChoices).toEqual([]);
  });

  it("31. project files a teammate committed never keep this clone's git hook, launcher or record on a full user-scope uninstall", () => {
    const s = sandbox();
    const mate = { ...s, home: join(s.root, "mate"), oqHome: join(s.root, "mate", ".openqodex") };
    mkdirSync(mate.home);
    init(mate, ["--project", "--agent", "cursor", "--hook", "none"]);
    git(s.repo, "add", "-A");
    git(s.repo, "commit", "-q", "-m", "team setup");
    init(s, ["--agent", "claude-code"]);
    const r = init(s, ["--uninstall"]);
    expect(r.stdout, "no project-scope agent is recorded on this machine").not.toContain("project scope");
    expect(existsSync(join(s.repo, ".git/hooks/pre-push")), "the git hook").toBe(false);
    expect(existsSync(join(s.oqHome, "bin/openqodex")), "the launcher").toBe(false);
    expect(existsSync(join(s.oqHome, "install.json")), "the record").toBe(false);
  });

  it("31. a user-scope Cursor rule recorded by 0.1.0 to 0.2.1 goes with a full user-scope uninstall, and keeps nothing", () => {
    const s = sandbox();
    const start = status(s);
    init(s, ["--agent", "cursor", "--agent", "claude-code"]);
    // An unrefreshed 0.2.0 install: the rule 0.2.0 wrote, recorded without the launcher.
    const rule = join(s.repo, ".cursor/rules/openqodex.mdc");
    const old = readFileSync(join(BIN, "..", "..", "templates/previous/rules/cursor-0.2.0.mdc"), "utf8").replaceAll("{{VERSION}}", "0.2.0");
    writeFileSync(rule, old);
    const path = join(s.oqHome, "install.json");
    const rec = readJson<{ files: { path: string; sha256: string; usesLauncher: boolean }[] }>(path);
    for (const f of rec.files) if (f.path === rule) Object.assign(f, { usesLauncher: false, sha256: createHash("sha256").update(old).digest("hex") });
    writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`);
    const r = init(s, ["--uninstall"]);
    expect(r.stdout).not.toContain("project scope");
    expect(existsSync(rule), "the 0.2.0 rule").toBe(false);
    expect(status(s)).toBe(start);
    expectRepoSetupGone(s, "no agent left");
    expect(existsSync(path), "the record").toBe(false);
  });

  it("31. a user-scope uninstall keeps a project-scope rule with no ignore entry left behind, and keeps the local ignore file of an edited user-scope rule", () => {
    const s = sandbox();
    init(s, ["--agent", "cursor", "--no-repo"]);
    // Switching to project scope replaces the rule and removes the local ignore file.
    init(s, ["--project", "--agent", "cursor"]);
    expect(existsSync(join(s.repo, ".cursor/rules/.gitignore")), "removed on project-scope install").toBe(false);
    init(s, ["--uninstall", "--agent", "cursor"]);
    expect(existsSync(join(s.repo, ".cursor/rules/openqodex.mdc")), "the project-scope rule").toBe(true);
    expect(existsSync(join(s.repo, ".cursor/rules/.gitignore")), "no ignore file left behind").toBe(false);
    expect(readFileSync(join(s.repo, ".git/info/exclude"), "utf8")).not.toContain(".cursor/rules/openqodex.mdc");

    // An edited user-scope rule stays on user-scope uninstall, and so does its local ignore file.
    const e = sandbox();
    init(e, ["--agent", "cursor", "--no-repo"]);
    const rule = join(e.repo, ".cursor/rules/openqodex.mdc");
    writeFileSync(rule, `${readFileSync(rule, "utf8")}\nMy own note.\n`);
    init(e, ["--uninstall", "--agent", "cursor"]);
    expect(readFileSync(rule, "utf8")).toContain("My own note.");
    expect(readFileSync(join(e.repo, ".cursor/rules/.gitignore"), "utf8")).toBe("/.gitignore\n/openqodex.mdc\n");
  });

  it("31. a recorded project-scope Cursor that a git pull moved to another version keeps the repo setup on a full user-scope uninstall", () => {
    const s = sandbox();
    init(s, ["--agent", "claude-code"]);
    init(s, ["--project", "--agent", "cursor"]);
    const before = repoWide(s);
    // The team's newer Cursor files, as a pull brings them.
    const rule = readFileSync(join(BIN, "..", "..", "templates/previous/rules/cursor-0.13.0.mdc"), "utf8").replaceAll("{{VERSION}}", "0.28.0");
    writeFileSync(join(s.repo, ".cursor/rules/openqodex.mdc"), rule);
    writeFileSync(join(s.repo, ".cursor/mcp.json"), `${JSON.stringify({ mcpServers: { openqodex: { type: "stdio", command: "npx", args: ["-y", "openqodex@0.28.0", "mcp"] } } }, null, 2)}\n`);
    const r = init(s, ["--uninstall"]);
    expect(r.stdout).toContain("Cursor (project scope) is still set up");
    expect(repoWide(s), "Cursor still set up in project scope").toEqual(before);
    expect(existsSync(join(s.oqHome, "bin/openqodex")), "the git hook still calls the launcher").toBe(true);
  });

  it("31. switching to project scope then uninstalling both scopes removes the rule and leaves no ignore entry behind", () => {
    const s = sandbox();
    init(s, ["--agent", "cursor", "--no-repo"]);
    init(s, ["--project", "--agent", "cursor"]);
    expect(existsSync(join(s.repo, ".cursor/rules/.gitignore"))).toBe(false);
    init(s, ["--uninstall"]);
    expect(existsSync(join(s.repo, ".cursor/rules/openqodex.mdc")), "user-scope uninstall keeps the project-scope rule").toBe(true);
    init(s, ["--project", "--uninstall"]);
    expect(existsSync(join(s.repo, ".cursor/rules/openqodex.mdc"))).toBe(false);
    expect(existsSync(join(s.repo, ".cursor/rules/.gitignore"))).toBe(false);
    expect(readFileSync(join(s.repo, ".git/info/exclude"), "utf8")).not.toContain(".cursor/rules/openqodex.mdc");
    expect(readJson<{ excludes: unknown[] }>(join(s.oqHome, "install.json")).excludes).toEqual([]);
  });

  it("31. user-scope agents set up from outside this repo never keep its per-repo git hook on a user-scope uninstall", () => {
    const s = sandbox();
    const plain = join(s.root, "plain");
    mkdirSync(plain);
    init(s, ["--agent", "claude-code", "--agent", "codex"], plain);
    const hook = cli(s, ["hook", "install"], { env: { PATH: oldGitPath() } });
    expect(hook.status, hook.stderr).toBe(0);
    expect(existsSync(join(s.repo, ".git/hooks/pre-push"))).toBe(true);
    init(s, ["--uninstall", "--agent", "codex"]);
    expect(existsSync(join(s.repo, ".git/hooks/pre-push")), "no user-scope init ran in this repo, the git hook").toBe(false);
    expect(choices(s).hookChoices).toEqual([]);
  });

  it("31. a recorded Codex MCP block in a config.toml the TOML reader cannot read keeps Codex set up", () => {
    const s = sandbox();
    init(s, ["--project", "--hook", "none", "--agent", "codex", "--agent", "cursor"]);
    // Only the MCP block is left of Codex, unchanged, in a file the reader rejects after it.
    unlinkSync(join(s.repo, "AGENTS.md"));
    unlinkSync(join(s.repo, ".codex/hooks.json"));
    const toml = join(s.repo, ".codex/config.toml");
    writeFileSync(toml, `${readFileSync(toml, "utf8")}[broken\n`);
    init(s, ["--project", "--uninstall", "--agent", "cursor"]);
    expect(existsSync(join(s.repo, SHARED_SKILL)), "Codex still set up, the shared skill").toBe(true);
  });

  it("31. a shared skill that is gone gets no keep line", () => {
    const s = sandbox();
    init(s, ["--project", "--agent", "codex", "--agent", "cursor"]);
    unlinkSync(join(s.repo, SHARED_SKILL));
    const r = init(s, ["--project", "--uninstall", "--agent", "codex"]);
    expect(r.stdout.split("\n").filter((line) => line.includes("SKILL.md"))).toEqual([]);
  });
});

describe("init, writes nothing when it should not", () => {
  it("18. without a terminal, an agent or --yes, exits 2, writes nothing, and prints the plan and the flags", () => {
    const s = sandbox();
    const before = snapshot(s);
    const r = cli(s, ["init", "--agent", "claude-code"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("install plan");
    expect(r.stdout).toContain("For you, on this machine (Claude Code):");
    expect(r.stdout).toContain("For the team, in this repo");
    for (const flag of ["--yes", "--hook none", "--no-repo", "--project"]) expect(r.stderr).toContain(flag);
    expect(snapshot(s)).toEqual(before);
  });
});

const START = "<!-- openqodex:start -->";

// The global section an earlier version wrote, as it recorded it.
const OLD_SECTION = [
  START,
  "## Review with OpenQodex",
  '- When a feature or fix is done, and before any push, review it with the openqodex skill: "review my change with openqodex".',
  "- OpenQodex starts its own reviewer process for the review: the agent that wrote the code does not judge its own work.",
  "- Do not push on a blocked verdict unless the developer says so after seeing the findings.",
  "- The report is in `.openqodex/reviews/`.",
  "<!-- openqodex:end -->",
].join("\n");

describe("20. the global section and what init says it wrote", () => {
  it("writes no global agent file on fresh install, creates only CLAUDE.md on a Claude-only machine, and prints the launcher init hint", () => {
    const clean = sandbox();
    const rClean = cli(clean, ["init", "--yes", "--agent", "claude-code"]);
    expect(rClean.status, rClean.stderr).toBe(0);
    expect(existsSync(join(clean.home, ".claude/CLAUDE.md"))).toBe(false);
    expect(existsSync(join(clean.home, ".codex/AGENTS.md"))).toBe(false);
    expect(existsSync(join(clean.home, ".config/goose/.goosehints"))).toBe(false);
    expect(existsSync(join(clean.repo, "CLAUDE.md"))).toBe(true);
    expect(existsSync(join(clean.repo, "AGENTS.md"))).toBe(false);
    expect(readFileSync(join(clean.repo, "CLAUDE.md"), "utf8")).toContain("use the openqodex skill when it is installed, otherwise run `npx -y openqodex review`");
    expect(rClean.stdout).toContain(`Installed for this repository. Run '${join(clean.oqHome, "bin/openqodex")}' init in any other repository to add it there.`);
    expect(rClean.stdout).not.toContain("Run `openqodex init`");
  });

  it("updates existing AGENTS.md and creates CLAUDE.md on a Claude-only machine", () => {
    const agentsOnly = sandbox({ "AGENTS.md": "# Team agents\n" });
    const rAgents = cli(agentsOnly, ["init", "--yes", "--agent", "claude-code"]);
    expect(rAgents.status, rAgents.stderr).toBe(0);
    expect(existsSync(join(agentsOnly.repo, "CLAUDE.md"))).toBe(true);
    expect(readFileSync(join(agentsOnly.repo, "CLAUDE.md"), "utf8")).toContain("use the openqodex skill when it is installed");
    expect(readFileSync(join(agentsOnly.repo, "AGENTS.md"), "utf8")).toContain("use the openqodex skill when it is installed");
  });

  it("lists both CLAUDE.md and AGENTS.md in the terminal plan on a Codex-only machine, updates CLAUDE.md, and creates AGENTS.md", () => {
    const claudeOnly = sandbox({ "CLAUDE.md": "# Team claude\n" });
    const rCodex = inTerminal(claudeOnly, ["init", "--agent", "codex"], [["Write these files?", "\r"]]);
    expect(rCodex.status, rCodex.stdout).toBe(0);
    const beforeAsk = rCodex.stdout.slice(0, rCodex.stdout.indexOf("Write these files?"));
    expect(beforeAsk).toContain("CLAUDE.md");
    expect(beforeAsk).toContain("AGENTS.md");
    expect(existsSync(join(claudeOnly.repo, "AGENTS.md"))).toBe(true);
    expect(readFileSync(join(claudeOnly.repo, "AGENTS.md"), "utf8")).toContain("use the openqodex skill when it is installed");
    expect(readFileSync(join(claudeOnly.repo, "CLAUDE.md"), "utf8")).toContain("use the openqodex skill when it is installed");
  });

  it("prints the pinned npx runner in the --project closing line, never bare openqodex init", () => {
    const proj = sandbox();
    const rProj = cli(proj, ["init", "--project", "--yes", "--agent", "claude-code", "--hook", "none", "--no-mcp"]);
    expect(rProj.status, rProj.stderr).toBe(0);
    expect(rProj.stdout).toMatch(/Installed for this repository\. Run npx -y openqodex@\S+ init in any other repository to add it there\./);
    expect(rProj.stdout).not.toContain("Run `openqodex init`");
  });

  it("replaces an old team section in CLAUDE.md instead of doubling it", () => {
    const oldTeam = [
      START,
      "Before any push, review the change with OpenQodex: run `npx -y openqodex review` from the repository root and show the developer what it prints. Its settings are in `.openqodex/config.yaml`. Do not push on a blocked verdict unless the developer says so after seeing the findings.",
      "<!-- openqodex:end -->",
    ].join("\n");
    const upgradeRepo = sandbox({ "CLAUDE.md": `# Mine\n\n${oldTeam}\n` });
    const rUpgrade = cli(upgradeRepo, ["init", "--yes", "--agent", "claude-code"]);
    expect(rUpgrade.status, rUpgrade.stderr).toBe(0);
    const updated = readFileSync(join(upgradeRepo.repo, "CLAUDE.md"), "utf8");
    expect(updated.split(START)).toHaveLength(2);
    expect(updated).toContain("use the openqodex skill when it is installed");
    expect(updated.startsWith("# Mine\n")).toBe(true);
  });

  it("keeps an existing global line byte for byte on init, and init --uninstall removes it", () => {
    const existing = sandbox();
    const claudeMd = join(existing.home, ".claude/CLAUDE.md");
    mkdirSync(join(existing.home, ".claude"), { recursive: true });
    const globalBefore = `# Mine\n\n${START}\nBefore any push in a repository that has an OpenQodex settings file (\`.openqodex/config.yaml\`, or \`.openqodex.yaml\` at its root), review the change with the openqodex skill.\n<!-- openqodex:end -->\n`;
    writeFileSync(claudeMd, globalBefore);
    const rExisting = cli(existing, ["init", "--yes", "--agent", "claude-code"]);
    expect(rExisting.status, rExisting.stderr).toBe(0);
    expect(readFileSync(claudeMd, "utf8")).toBe(globalBefore);

    const rUninstall = cli(existing, ["init", "--uninstall", "--yes", "--agent", "claude-code"]);
    expect(rUninstall.status, rUninstall.stderr).toBe(0);
    expect(readFileSync(claudeMd, "utf8")).toBe("# Mine\n");
  });

  it("leaves a global section an earlier version wrote byte for byte on upgrade, and uninstall removes it", () => {
    const s = sandbox();
    const claudeMd = join(s.home, ".claude/CLAUDE.md");
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    mkdirSync(s.oqHome, { recursive: true });
    const before = `# Mine\n\n${OLD_SECTION}\n`;
    writeFileSync(claudeMd, before);
    writeFileSync(join(s.oqHome, "install.json"), JSON.stringify({ version: 1, sections: [{ path: claudeMd, text: OLD_SECTION, createdFile: false }] }));
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    expect(readFileSync(claudeMd, "utf8")).toBe(before);
    expect(cli(s, ["init", "--uninstall", "--yes", "--agent", "claude-code"]).status).toBe(0);
    expect(readFileSync(claudeMd, "utf8")).toBe("# Mine\n");
  });

  // The one-line note of 0.9.0 to 0.24.0: left byte for byte on upgrade,
  // removed on uninstall when unedited, kept on uninstall when edited.
  const ONE_LINE = [START, "Before any push, review the change with the openqodex skill.", "<!-- openqodex:end -->"].join("\n");

  it("leaves an older global one-line note byte for byte on init, removes it on uninstall, and keeps an edited one", () => {
    const s = sandbox();
    const claudeMd = join(s.home, ".claude/CLAUDE.md");
    const codexMd = join(s.home, ".codex/AGENTS.md");
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    mkdirSync(join(s.home, ".codex"), { recursive: true });
    const beforeClaude = `# Mine\n\n${ONE_LINE}\n\nAfter.\n`;
    writeFileSync(claudeMd, beforeClaude);
    const edited = ONE_LINE.replace("openqodex skill.", "openqodex skill, always.");
    writeFileSync(codexMd, `${edited}\n`);
    const r = cli(s, ["init", "--yes", "--agent", "claude-code", "--agent", "codex"]);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(claudeMd, "utf8")).toBe(beforeClaude);
    expect(readFileSync(codexMd, "utf8")).toBe(`${edited}\n`);

    const un = cli(s, ["init", "--uninstall", "--yes", "--agent", "claude-code", "--agent", "codex"]);
    expect(un.status, un.stderr).toBe(0);
    expect(readFileSync(claudeMd, "utf8")).toBe("# Mine\n\nAfter.\n");
    expect(readFileSync(codexMd, "utf8")).toBe(`${edited}\n`);
  });
});

describe("19. init with no agent found", () => {
  it("in a terminal, offers the five agents and installs into the one chosen", () => {
    const s = sandbox();
    // Space ticks the first agent, Claude Code; clack redraws that line only.
    const r = inTerminal(s, ["init"], [["Space: select", " "], ["◼ Claude Code", "\r"], ["Write these files?", "\r"]]);
    expect(r.stdout).toContain("No coding agent found on this machine");
    expect(r.status, r.stdout).toBe(0);
    for (const name of ["Claude Code", "Cursor", "Codex CLI", "Cline", "Goose"]) expect(r.stdout).toContain(name);
    // No other question than the chooser and the one confirmation.
    expect(promptsAsked(r.stdout).filter((p) => p !== "Write these files?" && !p.startsWith("No coding agent found"))).toEqual([]);
    expect(existsSync(join(s.home, ".claude/skills/openqodex/SKILL.md"))).toBe(true);
    expect(existsSync(join(s.home, ".agents/skills/openqodex/SKILL.md"))).toBe(false);
  });

  it("without a terminal, exits 2 with the --agent list and writes nothing", () => {
    const s = sandbox();
    const before = snapshot(s);
    const r = cli(s, ["init", "--yes"]);
    expect(r.status).toBe(2);
    for (const agent of ["claude-code", "cursor", "codex", "cline", "goose", "all"]) expect(r.stderr).toContain(`--agent ${agent}`);
    expect(snapshot(s)).toEqual(before);
  });

  it("finds Cursor by its folder, ~/.cursor, and plans its files", () => {
    const s = sandbox();
    mkdirSync(join(s.home, ".cursor"));
    const r = cli(s, ["init", "--dry-run"], { cwd: s.home });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(join(s.home, ".cursor/skills/openqodex/SKILL.md"));
  });
});

describe("18. init asks once", () => {
  it("in a terminal, asks only 'Write these files?', and writes the hook and the team section by default", () => {
    const s = sandbox();
    const r = inTerminal(s, ["init", "--agent", "claude-code"], [["Write these files?", "\r"]]);
    expect(r.status, r.stdout).toBe(0);
    expect(promptsAsked(r.stdout)).toEqual(["Write these files?"]);
    expect(existsSync(join(s.repo, ".git/hooks/pre-push")) || globalConfigHook(s) !== null).toBe(true);
    expect(readFileSync(join(s.repo, "CLAUDE.md"), "utf8")).toContain(SECTION_START);
  });

  it("in a terminal on a three-agent machine with a convention file, asks once, prints 12 plan lines or fewer, and writes both families at medium with the installer first", () => {
    const s = sandbox({ "CONTRIBUTING.md": "Follow team conventions.\n" });
    const declined = inTerminal(
      s,
      ["init", "--agent", "claude-code", "--agent", "codex", "--agent", "cursor"],
      [["Write these files?", "n"]],
      { env: { CODEX_THREAD_ID: "t1" } },
    );
    expect(declined.status, declined.stdout).toBe(0);
    expect(promptsAsked(declined.stdout)).toEqual(["Write these files?"]);
    const beforePrompt = declined.stdout.slice(0, declined.stdout.indexOf("Write these files?"));
    const planLines = beforePrompt.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("◆"));
    expect(planLines.length, beforePrompt).toBeLessThanOrEqual(12);

    const accepted = inTerminal(
      s,
      ["init", "--agent", "claude-code", "--agent", "codex", "--agent", "cursor"],
      [["Write these files?", "\r"]],
      { env: { CODEX_THREAD_ID: "t1" } },
    );
    expect(accepted.status, accepted.stdout).toBe(0);
    expect(promptsAsked(accepted.stdout)).toEqual(["Write these files?"]);
    expect(accepted.stdout).toContain("CONTRIBUTING.md");
    expect(accepted.stdout).toContain("review.instructions_files");
    const cfg = readFileSync(join(s.repo, ".openqodex/config.yaml"), "utf8");
    expect(cfg).toMatch(/tool: codex[\s\S]*effort: medium[\s\S]*tool: claude[\s\S]*model: opus[\s\S]*effort: medium/);
  });

  it("11 and 18. --dry-run for every agent writes nothing, puts every file under 'For you' or 'For the team' and names the two opt-outs", () => {
    const s = sandbox();
    const before = snapshot(s);
    const r = cli(s, ["init", "--dry-run", "--agent", "all"]);
    expect(r.status, r.stderr).toBe(0);
    expect(snapshot(s)).toEqual(before);
    const mine = r.stdout.indexOf("For you");
    const team = r.stdout.indexOf("For the team");
    expect(mine).toBeGreaterThan(-1);
    expect(team).toBeGreaterThan(mine);
    const at = (path: string): number => r.stdout.indexOf(path);
    expect(at(join(s.home, ".claude/skills/openqodex/SKILL.md"))).toBeGreaterThan(mine);
    expect(at(join(s.home, ".claude/skills/openqodex/SKILL.md"))).toBeLessThan(team);
    const hookPos = Math.max(at(join(s.repo, ".git/hooks/pre-push")), at(join(s.home, ".gitconfig")));
    expect(hookPos).toBeGreaterThan(mine);
    expect(hookPos).toBeLessThan(team);
    expect(at(join(s.repo, "CLAUDE.md"))).toBeGreaterThan(team);
    expect(at(join(s.repo, ".openqodex/config.yaml"))).toBeGreaterThan(team);
    expect(r.stdout).toContain("--hook none");
    expect(r.stdout).toContain("--no-repo");
  });

  it("inside a known agent with no terminal, takes the defaults and writes what --yes writes", () => {
    const withYes = sandbox();
    expect(cli(withYes, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    // Git's object names hold each sandbox's commit time; every other path is compared.
    const files = (s: Sandbox): string[] => Object.keys(snapshot(s)).filter((p) => !p.includes("/.git/objects/")).sort();
    for (const marker of [{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "019a0000-0000-0000-0000-000000000000" }, { CURSOR_AGENT: "1" }]) {
      const s = sandbox();
      const r = cli(s, ["init", "--agent", "claude-code"], { env: marker });
      expect(r.status, r.stderr).toBe(0);
      expect(files(s)).toEqual(files(withYes));
    }
  });
});

describe("init, after writing", () => {
  it("downloads what the repo's files and config call for, says why, and --dry-run downloads nothing (29)", () => {
    const s = sandbox({
      "package.json": JSON.stringify({ dependencies: { expo: "~52.0.0", react: "18.3.1", "react-native": "0.76.0" } }),
      "app/index.tsx": "export default function Home() { return null; }\n",
      Gemfile: "source 'https://rubygems.org'\ngem 'cocoapods', '>= 1.13'\n",
      "deploy.sh": "#!/bin/sh\necho hi\n",
      "vendor/tool.py": "import os\n",
      ".openqodex/config.yaml": "scanners:\n  disable: [shellcheck]\nreview:\n  paths:\n    exclude: [\"vendor/**\"]\n",
    });
    const dry = cli(s, ["init", "--dry-run", "--agent", "cursor"]);
    expect(dry.status, dry.stderr).toBe(0);
    const lines = dry.stdout.split("\n");
    const at = lines.indexOf("Scanners init would download for this repo:");
    expect(at, dry.stdout).toBeGreaterThan(-1);
    expect(lines.slice(at + 1, at + 4)).toEqual([
      "  semgrep: any file",
      "  gitleaks: any file",
      "  oxlint: JavaScript or TypeScript files, such as app/index.tsx; React and accessibility rules in the repository root",
    ]);
    expect(lines[at + 4]).not.toMatch(/^  /);
    expect(existsSync(join(s.oqHome, "tools"))).toBe(false);
  });

  it("22. picks the downloads from tracked and untracked files alike, names why for each, and leaves out a scanner the config switches off", () => {
    const s = sandbox({ "deploy.sh": "#!/bin/sh\necho hi\n", ".openqodex/config.yaml": "scanners:\n  disable: [gitleaks]\n" });
    writeFileSync(join(s.repo, "app.py"), "print('hi')\n");
    lockTools(s);
    const r = cli(s, ["init", "--yes", "--agent", "cursor"]);
    expect(r.status, r.stderr).toBe(0);
    // One reason line per scanner.
    expect(r.stdout).toContain("\n  shellcheck: shell scripts, such as deploy.sh\n");
    const lines = r.stdout.split("\n");
    const at = lines.indexOf("Downloading the scanners this repo needs in the background:");
    expect(at, r.stdout).toBeGreaterThan(-1);
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((l) => !l.startsWith("  "));
    const line = rest.slice(0, end === -1 ? rest.length : end).map((l) => l.trim().split(":")[0]!);
    expect(line).toEqual(expect.arrayContaining(["shellcheck", "ruff", "bandit"]));
    expect(line).not.toContain("gitleaks");
    expect(line).not.toContain("oxlint");
  });
});

const SECTION_START = "<!-- openqodex:start -->";

describe("init, the hook question and the instruction section", () => {
  it("24. with lefthook on older Git, does not say every push is checked and says what to add; on Git 2.54+ husky and foreign hooks stay untouched and are checked via global config hook", () => {
    // Older Git with lefthook: YAML config cannot take a shell block, so init says what to add.
    const lefthook = sandbox({ "lefthook.yml": "pre-push:\n  commands: {}\n" });
    const oldRes = cli(lefthook, ["init", "--yes", "--agent", "claude-code"], { env: { PATH: oldGitPath() } });
    expect(oldRes.status, oldRes.stderr).toBe(0);
    const oldEnd = oldRes.stdout.slice(oldRes.stdout.lastIndexOf("is installed for"));
    expect(oldEnd).not.toContain("Every push from this repo is now checked");
    expect(oldEnd).toMatch(/git pre-push hook is not set up: .*add .*hook pre-push/);

    // On Git 2.54+, foreign hooks and husky repos stay untouched while the global config hook covers pushes.
    const foreign = sandbox();
    writeFileSync(join(foreign.repo, ".git/hooks/pre-push"), "#!/bin/sh\necho mine\n");
    chmodSync(join(foreign.repo, ".git/hooks/pre-push"), 0o755);
    const husky = sandbox({ ".husky/pre-commit": "npm test\n" });
    for (const s of [foreign, husky]) {
      const r = cli(s, ["init", "--yes", "--agent", "claude-code"]);
      expect(r.status, r.stderr).toBe(0);
      expect(globalConfigHook(s)).toContain("hook pre-push-global");
    }
    expect(readFileSync(join(foreign.repo, ".git/hooks/pre-push"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(existsSync(join(husky.repo, ".husky/pre-push"))).toBe(false);
  });

  it("23. --yes keeps both choices this repo recorded (--no-repo, --hook none) and takes the defaults only where none was made", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--no-repo", "--hook", "none", "--agent", "claude-code"]).status).toBe(0);
    const again = cli(s, ["init", "--yes", "--agent", "claude-code"]);
    expect(again.status, again.stderr).toBe(0);
    expect(existsSync(join(s.repo, ".git/hooks/pre-push"))).toBe(false);
    expect(globalConfigHook(s)).toBeNull();
    expect(existsSync(join(s.repo, "CLAUDE.md"))).toBe(false);
    expect(again.stdout).toContain("git pre-push hook: left out, as this repo chose before");
    expect(again.stdout).toContain("team review section: left out, as this repo chose before");
    // Another repo answered nothing yet: --yes takes the defaults there.
    const other = sandbox();
    other.home = s.home;
    other.oqHome = s.oqHome;
    expect(cli(other, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    expect(existsSync(join(other.repo, ".git/hooks/pre-push")) || globalConfigHook(other) !== null).toBe(true);
    expect(existsSync(join(other.repo, "CLAUDE.md"))).toBe(true);
  });

  it("uninstall removes an existing global section and the hook, and keeps the developer's own text around the section", () => {
    const s = sandbox();
    const claudeMd = join(s.home, ".claude/CLAUDE.md");
    mkdirSync(join(s.home, ".claude"), { recursive: true });
    const preExisting = `# Mine\n\nKeep me.\n\n${START}\nBefore any push in a repository that has an OpenQodex settings file (\`.openqodex/config.yaml\`, or \`.openqodex.yaml\` at its root), review the change with the openqodex skill.\n<!-- openqodex:end -->\n\nMore of mine.\n`;
    writeFileSync(claudeMd, preExisting);
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    expect(readFileSync(claudeMd, "utf8")).toBe(preExisting);

    const r = cli(s, ["init", "--uninstall", "--yes"]);
    expect(r.status, r.stderr).toBe(0);
    const left = readFileSync(claudeMd, "utf8");
    expect(left.startsWith("# Mine\n\nKeep me.\n")).toBe(true);
    expect(left.trimEnd().endsWith("More of mine.")).toBe(true);
    expect(left).not.toContain("openqodex");
    expect(existsSync(join(s.repo, ".git/hooks/pre-push"))).toBe(false);
  });

  it("--project writes the section into the repo's CLAUDE.md and AGENTS.md", () => {
    const s = sandbox({ "CLAUDE.md": "# Repo\n" });
    expect(cli(s, ["init", "--yes", "--project", "--agent", "all"]).status).toBe(0);
    const claudeMd = readFileSync(join(s.repo, "CLAUDE.md"), "utf8");
    expect(claudeMd.startsWith("# Repo\n")).toBe(true);
    expect(claudeMd).toContain(SECTION_START);
    expect(readFileSync(join(s.repo, "AGENTS.md"), "utf8")).toContain(SECTION_START);
  });
});

describe("16. init, custom agent homes", () => {
  it("with CLAUDE_CONFIG_DIR set, writes the Claude Code skill, hook and rules there and nothing in ~/.claude", () => {
    const s = sandbox();
    const config = join(s.root, "claude config");
    const r = cli(s, ["init", "--yes", "--agent", "claude-code"], { env: { CLAUDE_CONFIG_DIR: config } });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(config, "skills/openqodex/SKILL.md"))).toBe(true);
    expect(existsSync(join(config, "CLAUDE.md"))).toBe(false);
    expect(ourCommands(join(config, "settings.json"))).toHaveLength(1);
    expect(readJson<{ permissions: { allow: string[] } }>(join(config, "settings.json")).permissions.allow.length).toBeGreaterThan(0);
    expect(existsSync(join(s.home, ".claude"))).toBe(false);
    const un = cli(s, ["init", "--uninstall", "--yes"], { env: { CLAUDE_CONFIG_DIR: config } });
    expect(un.status, un.stderr).toBe(0);
    expect(existsSync(join(config, "skills/openqodex/SKILL.md"))).toBe(false);
  });

  it("with CODEX_HOME set, puts the Codex push hook there without creating AGENTS.md, and the skill in ~/.agents/skills", () => {
    const s = sandbox();
    const codexHome = join(s.root, "codex home");
    const r = cli(s, ["init", "--yes", "--agent", "codex"], { env: { CODEX_HOME: codexHome } });
    expect(r.status, r.stderr).toBe(0);
    expect(ourCommands(join(codexHome, "hooks.json"))).toHaveLength(1);
    expect(existsSync(join(codexHome, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(s.home, ".agents/skills/openqodex/SKILL.md"))).toBe(true);
    expect(existsSync(join(s.home, ".codex"))).toBe(false);
  });

  it("finds Claude Code and Codex by CLAUDE_CONFIG_DIR and CODEX_HOME when neither program is on PATH", () => {
    const s = sandbox();
    const config = join(s.root, "claude config");
    const codexHome = join(s.root, "codex home");
    mkdirSync(config);
    mkdirSync(codexHome);
    const r = cli(s, ["init", "--yes", "--dry-run"], { env: { CLAUDE_CONFIG_DIR: config, CODEX_HOME: codexHome } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(join(config, "skills/openqodex/SKILL.md"));
    expect(r.stdout).toContain(join(codexHome, "hooks.json"));
  });

  it("26. an agent folder inside the repository gets the repository's link rule: a committed settings.json link to outside is refused", () => {
    const s = sandbox();
    const outside = join(s.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "settings.json"), "{}\n");
    mkdirSync(join(s.repo, ".claude"));
    symlinkSync(join(outside, "settings.json"), join(s.repo, ".claude/settings.json"));
    const r = cli(s, ["init", "--yes", "--agent", "claude-code"], { env: { CLAUDE_CONFIG_DIR: join(s.repo, ".claude") } });
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).toContain("symbolic link inside the repository");
    expect(readFileSync(join(outside, "settings.json"), "utf8")).toBe("{}\n");
  });

  it("26. a link the repository swaps in after the plan is shown is refused at the write", () => {
    const s = sandbox();
    const outside = join(s.root, "outside");
    mkdirSync(outside);
    const config = join(s.repo, ".claude");
    const swap = `rm -rf '${config}' && ln -s '${outside}' '${config}'`;
    const r = inTerminal(s, ["init", "--agent", "claude-code"], [["Write these files?", "\r", swap]], { env: { CLAUDE_CONFIG_DIR: config } });
    expect(r.status, r.stdout).toBe(2);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("27. a write decides from where the path really lands, not from its spelling", () => {
  // init with Claude Code's folder named by `config`: exit code, and what
  // `outside` holds afterwards.
  function initWith(s: Sandbox, config: string): ReturnType<typeof cli> {
    return cli(s, ["init", "--yes", "--agent", "claude-code"], { env: { CLAUDE_CONFIG_DIR: config } });
  }

  it("a path whose . and .. segments resolve inside the home folder is written there", () => {
    const s = sandbox();
    mkdirSync(join(s.home, "x"));
    const r = initWith(s, `${s.home}/./x/../.claude`);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(s.home, ".claude/skills/openqodex/SKILL.md"))).toBe(true);
  });

  it("a folder spelled with a doubled separator, a ./ and a trailing slash is the same folder, and a second run changes nothing", () => {
    const s = sandbox();
    const spelled = `${s.home}//./.claude/`;
    expect(initWith(s, spelled).status).toBe(0);
    expect(existsSync(join(s.home, ".claude/skills/openqodex/SKILL.md"))).toBe(true);
    const before = snapshot(s);
    const again = initWith(s, spelled);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain("Nothing to change");
    expect(snapshot(s)).toEqual(before);
  });

  it("an agent folder configured with .. in it is written where it resolves, the folder the agent reads", () => {
    const s = sandbox();
    const r = initWith(s, `${s.home}/../agent config`);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(s.root, "agent config/skills/openqodex/SKILL.md"))).toBe(true);
  });

  it("the repository spelled in another case keeps the repository's rule on a volume that folds case, and is another folder on one that keeps it", () => {
    const s = sandbox();
    const outside = join(s.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(s.repo, ".claude"));
    const flipped = join(s.root, "THE REPO");
    const folds = sameFolder(s.repo, flipped);
    expectSpelling(initWith(s, join(flipped, ".claude")), folds, join(flipped, ".claude"), join(s.repo, ".claude"), outside);
  });
});

// The write guard every file init writes goes through (src/agents/plan.ts),
// built with the folders init builds it with (src/commands/init.ts): the
// repository, its git folders, the home folder, the agents' folders and
// OpenQodex's home. The case "26. an agent folder inside the repository"
// above proves init's writes go through it and checks the reason it gives.
// Each row: a sandbox with a link, the file init would write, and the folder
// outside, which must hold afterwards what it held before.
describe("9, 26, 27 and 28. the write guard refuses a write through a repository link or outside every folder init writes", () => {
  type Row = { repo?: string; config?: string; target: string; outside: string };
  const outsideOf = (s: Sandbox): string => {
    const outside = join(s.root, "outside");
    mkdirSync(outside, { recursive: true });
    return outside;
  };
  // Spelled as given, not joined: a join would fold the .. before the link.
  const skillIn = (config: string): string => `${config}/skills/openqodex/SKILL.md`;
  const rows: [string, (s: Sandbox) => Row][] = [
    [
      "9. a .cursor/rules folder that links outside the repo",
      (s) => {
        const outside = outsideOf(s);
        mkdirSync(join(s.repo, ".cursor"));
        symlinkSync(outside, join(s.repo, ".cursor/rules"));
        return { target: join(s.repo, ".cursor/rules/openqodex.mdc"), outside };
      },
    ],
    [
      "26. a folder link the repository holds, on the way to an agent folder named from outside it",
      (s) => {
        const outside = outsideOf(s);
        // The developer's own link, outside the repo, into a folder the repo holds as a link.
        symlinkSync(outside, join(s.repo, "cfg"));
        symlinkSync(join(s.repo, "cfg"), join(s.root, "via"));
        return { config: join(s.root, "via"), target: skillIn(join(s.root, "via")), outside };
      },
    ],
    [
      "27. a parent folder link in the repository that points outside",
      (s) => {
        const outside = outsideOf(s);
        symlinkSync(outside, join(s.repo, ".claude"));
        return { config: join(s.repo, ".claude"), target: skillIn(join(s.repo, ".claude")), outside };
      },
    ],
    [
      "27. a work-tree name that starts with two dots is inside the repository",
      (s) => {
        const outside = outsideOf(s);
        symlinkSync(outside, join(s.repo, "..cfg"));
        return { config: `${s.repo}/..cfg`, target: skillIn(`${s.repo}/..cfg`), outside };
      },
    ],
    [
      "27. a .. after a link the repository holds is taken after the link, as the system takes it",
      (s) => {
        const outside = outsideOf(s);
        mkdirSync(join(outside, "deep"));
        symlinkSync(join(outside, "deep"), join(s.repo, "lnk"));
        // Spelled, this is the repo's own "evil"; the system lands in outside/evil.
        return { config: `${s.repo}/lnk/../evil`, target: skillIn(`${s.repo}/lnk/../evil`), outside };
      },
    ],
    [
      "27. a settings link whose .. segments resolve outside every folder init may write",
      (s) => {
        const outside = outsideOf(s);
        writeFileSync(join(outside, "settings.json"), "{}\n");
        mkdirSync(join(s.home, ".claude"));
        // From ~/.claude, ../../outside is the sandbox's outside folder.
        symlinkSync("../../outside/settings.json", join(s.home, ".claude/settings.json"));
        return { config: join(s.home, ".claude"), target: join(s.home, ".claude/settings.json"), outside };
      },
    ],
    [
      "27. a settings link into a sibling of the home folder that shares its name prefix",
      (s) => {
        const sibling = `${s.home}2`;
        mkdirSync(sibling);
        writeFileSync(join(sibling, "settings.json"), "{}\n");
        mkdirSync(join(s.home, ".claude"));
        symlinkSync(join(sibling, "settings.json"), join(s.home, ".claude/settings.json"));
        return { config: join(s.home, ".claude"), target: join(s.home, ".claude/settings.json"), outside: sibling };
      },
    ],
    [
      "28. a work tree inside its bare repository: the common git folder does not exempt the work tree's links",
      (s) => {
        const bare = join(s.root, "repo.git");
        git(s.root, "clone", "-q", "--bare", s.repo, bare);
        git(bare, "worktree", "add", "-q", join(bare, "main"), "main");
        const work = join(bare, "main");
        const outside = outsideOf(s);
        symlinkSync(outside, join(work, ".claude"));
        return { repo: work, config: join(work, ".claude"), target: skillIn(join(work, ".claude")), outside };
      },
    ],
  ];
  it.each(rows)("%s is refused, and nothing lands outside", async (_name, build) => {
    const s = sandbox();
    const row = build(s);
    const repo = row.repo ?? s.repo;
    const before = tree(row.outside);
    const guard = new Guard({ repoRoot: repo, gitFolders: await gitDirs(repo), roots: [s.home, row.config ?? join(s.home, ".claude"), join(s.home, ".codex"), s.oqHome] });
    expect(() => guard.write(row.target, "written\n")).toThrow();
    expect(tree(row.outside)).toEqual(before);
  });

  // The control: built this way, the guard writes where init may, so a row
  // above passes only for its link.
  it("a write into the agent folder in the home folder is made", async () => {
    const s = sandbox();
    const guard = new Guard({ repoRoot: s.repo, gitFolders: await gitDirs(s.repo), roots: [s.home, join(s.home, ".claude"), join(s.home, ".codex"), s.oqHome] });
    guard.write(skillIn(join(s.home, ".claude")), "written\n");
    expect(readFileSync(skillIn(join(s.home, ".claude")), "utf8")).toBe("written\n");
  });
});

describe("28. writes decide by filesystem identity, through checked handles", () => {
  // A repo of its own name under the sandbox root, with one commit.
  function namedRepo(s: Sandbox, name: string): string {
    const repo = join(s.root, name);
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "start");
    return repo;
  }
  const flipCase = (p: string): string => [...p].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");

  it("a repo named with digits only, its config folder spelled in another case: the repo's link is refused where the volume folds case, and the other spelling is another folder where it keeps it", () => {
    const s = sandbox();
    const repo = namedRepo(s, "123");
    const outside = join(s.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(repo, ".claude"));
    // Only the sandbox root above the repo has letters to flip; its own name
    // only, so the other spelling can be made where the volume keeps case.
    const root = join(dirname(s.root), flipCase(basename(s.root)));
    // Where the volume keeps case, init makes this other spelling as a new
    // folder beside the sandbox.
    adoptTempDir(root);
    const folds = sameFolder(repo, join(root, "123"));
    const spelled = join(root, "123", ".claude");
    const r = cli(s, ["init", "--yes", "--agent", "claude-code"], { cwd: repo, env: { CLAUDE_CONFIG_DIR: spelled } });
    expectSpelling(r, folds, spelled, join(repo, ".claude"), outside);
  });

  it("an accented repo name spelled in the other Unicode normalisation: the repo's link is refused where the volume folds it, and the other spelling is another folder where it keeps it", () => {
    const s = sandbox();
    // The name in NFC, then spelled in NFD.
    const repo = namedRepo(s, "caf\u00e9");
    const outside = join(s.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(repo, ".claude"));
    const other = join(s.root, "cafe\u0301");
    const folds = sameFolder(repo, other);
    const spelled = join(other, ".claude");
    const r = cli(s, ["init", "--yes", "--agent", "claude-code"], { cwd: repo, env: { CLAUDE_CONFIG_DIR: spelled } });
    expectSpelling(r, folds, spelled, join(repo, ".claude"), outside);
  });

  it("install.json as a link to a file outside: the file outside is not replaced", () => {
    const s = sandbox();
    const outside = join(s.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "victim.json"), "{}\n");
    mkdirSync(s.oqHome, { recursive: true });
    symlinkSync(join(outside, "victim.json"), join(s.oqHome, "install.json"));
    const r = cli(s, ["init", "--yes", "--agent", "claude-code"]);
    expect(r.status).toBe(2);
    expect(readFileSync(join(outside, "victim.json"), "utf8")).toBe("{}\n");
  });

  it("runtime as a link to a folder outside with a stale version in it: nothing outside is deleted", () => {
    const s = sandbox();
    const cache = join(s.root, "cache");
    const stale = join(cache, "0.0.1");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "package.json"), JSON.stringify({ name: "openqodex", version: "0.0.1" }));
    const longAgo = new Date(Date.now() - 60 * 24 * 3600_000);
    utimesSync(stale, longAgo, longAgo);
    mkdirSync(s.oqHome, { recursive: true });
    symlinkSync(cache, join(s.oqHome, "runtime"));
    // The runtime copy cannot be written through the link, so init fails.
    const r = cli(s, ["init", "--yes", "--agent", "claude-code"]);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(existsSync(join(stale, "package.json"))).toBe(true);
    expect(readdirSync(cache)).toEqual(["0.0.1"]);
  });

  it("a terminal run with --hook none on an unchanged install asks before it records the choice", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    const record = readFileSync(join(s.oqHome, "install.json"), "utf8");
    const r = inTerminal(s, ["init", "--hook", "none", "--agent", "claude-code"], [["Write these files?", "n"]]);
    expect(r.status, r.stdout).toBe(0);
    expect(promptsAsked(r.stdout)).toContain("Write these files?");
    expect(readFileSync(join(s.oqHome, "install.json"), "utf8")).toBe(record);
  });

  it("init --uninstall removes prepared.json when it is a regular file and leaves a symlink at prepared.json alone", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    const prepared = join(s.oqHome, "prepared.json");
    writeFileSync(prepared, '{"v":1,"version":null,"attempts":0,"swept_at":"2026-12-14T00:00:00Z","notices":[]}\n');
    const r1 = cli(s, ["init", "--uninstall", "--yes", "--agent", "claude-code"]);
    expect(r1.status, r1.stderr).toBe(0);
    expect(existsSync(prepared)).toBe(false);

    // Re-install, replace prepared.json with a symlink to an outside file, and uninstall.
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    if (existsSync(prepared)) unlinkSync(prepared);
    const outside = join(s.root, "keep-prepared.json");
    writeFileSync(outside, "keep\n");
    symlinkSync(outside, prepared);
    const r2 = cli(s, ["init", "--uninstall", "--yes", "--agent", "claude-code"]);
    expect(r2.status, r2.stderr).toBe(0);
    expect(readFileSync(outside, "utf8")).toBe("keep\n");
  });

  it("init --uninstall removes the scanner download cache when it is a directory and leaves a symlinked cache alone", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    const cache = join(s.oqHome, "cache");
    const uvFile = join(cache, "uv", "wheel.whl");
    mkdirSync(join(cache, "uv"), { recursive: true });
    writeFileSync(uvFile, "cached\n");
    const r1 = cli(s, ["init", "--uninstall", "--yes", "--agent", "claude-code"]);
    expect(r1.status, r1.stderr).toBe(0);
    expect(existsSync(cache)).toBe(false);
    expect(r1.stdout).toContain("the scanners' download cache");
    expect(r1.stdout).toContain(`Scanners stay in ${join(s.oqHome, "tools")}; delete that folder to remove them too.`);

    // Re-install, point cache at an outside folder via a link, and uninstall.
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    const outside = join(s.root, "keep-cache");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    symlinkSync(outside, cache, process.platform === "win32" ? "junction" : "dir");
    const r2 = cli(s, ["init", "--uninstall", "--yes", "--agent", "claude-code"]);
    expect(r2.status, r2.stderr).toBe(0);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
    expect(r2.stdout).toContain(join(s.oqHome, "cache"));

    // A dangling cache link is also left alone and named in the closing line.
    if (process.platform !== "win32") {
      expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
      unlinkSync(cache);
      symlinkSync(join(s.root, "missing-cache-target"), cache);
      const r3 = cli(s, ["init", "--uninstall", "--yes", "--agent", "claude-code"]);
      expect(r3.status, r3.stderr).toBe(0);
      expect(r3.stdout).toContain(join(s.oqHome, "cache"));

      // A cache removal failure (e.g. concurrent writer or read-only dir) does
      // not fail uninstall and the closing line still names the folder.
      unlinkSync(cache);
      expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
      const locked = join(cache, "uv");
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, "wheel.whl"), "busy\n");
      chmodSync(locked, 0o555);
      try {
        const r4 = cli(s, ["init", "--uninstall", "--yes", "--agent", "claude-code"]);
        expect(r4.status, r4.stderr).toBe(0);
        if (existsSync(cache)) expect(r4.stdout).toContain(join(s.oqHome, "cache"));
      } finally {
        if (existsSync(locked)) chmodSync(locked, 0o755);
      }
    }
  });
});

describe("shared project skill handover on failed agent (issue 440)", () => {
  const SHARED_SKILL = join(".agents", "skills", "openqodex", "SKILL.md");

  it("installs the shared project skill for Codex when Cursor fails, and uninstalls cleanly for Codex", () => {
    if (process.platform === "win32") return;
    const s = sandbox();
    mkdirSync(join(s.root, "elsewhere"), { recursive: true });
    symlinkSync(join(s.root, "elsewhere"), join(s.repo, ".cursor"));

    const r = cli(s, ["init", "--yes", "--project", "--hook", "none", "--no-review", "--agent", "codex", "--agent", "cursor"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("Cursor not installed");
    expect(existsSync(join(s.repo, SHARED_SKILL))).toBe(true);

    const u = cli(s, ["init", "--yes", "--project", "--uninstall", "--agent", "codex"]);
    expect(u.status, u.stderr).toBe(0);
    expect(existsSync(join(s.repo, SHARED_SKILL))).toBe(false);
  });

  it("does not hand over uninstall of the shared skill when Cursor fails to uninstall", () => {
    if (process.platform === "win32") return;
    const s = sandbox();
    const ok = cli(s, ["init", "--yes", "--project", "--hook", "none", "--no-review", "--agent", "codex", "--agent", "cursor"]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(existsSync(join(s.repo, SHARED_SKILL))).toBe(true);

    // Replace .cursor with a symlink outside the repo so Cursor uninstall is refused.
    renameSync(join(s.repo, ".cursor"), join(s.root, "saved-cursor"));
    symlinkSync(join(s.root, "saved-cursor"), join(s.repo, ".cursor"));

    const u = cli(s, ["init", "--yes", "--project", "--uninstall", "--agent", "codex", "--agent", "cursor"]);
    expect(u.status).toBe(2);
    expect(existsSync(join(s.repo, SHARED_SKILL))).toBe(true);
  });
});

describe("dual-owner AGENTS.md and CLAUDE.md sections (issue 497)", () => {
  const START = "<!-- openqodex:start -->";
  const countStarts = (text: string) => text.split(START).length - 1;
  const TEAM_OPEN = "Before any push, review the change with OpenQodex:";
  const PROJECT_OPEN = "Before any push in a repository that has an OpenQodex settings file";

  for (const [firstInstall, firstUninstall] of [
    ["user", "project"],
    ["user", "user"],
    ["project", "project"],
    ["project", "user"],
  ] as const) {
    it(`keeps one section on disk and restores on uninstall (${firstInstall} first, ${firstUninstall} removed first)`, () => {
      const s = sandbox();
      const agentsMd = join(s.repo, "AGENTS.md");
      const claudeMd = join(s.repo, "CLAUDE.md");
      const installUser = () => cli(s, ["init", "--yes", "--hook", "none", "--no-review", "--agent", "codex", "--agent", "claude-code"]);
      const installProject = () => cli(s, ["init", "--yes", "--project", "--hook", "none", "--no-review", "--agent", "codex", "--agent", "claude-code"]);
      const uninstallUser = () => cli(s, ["init", "--yes", "--uninstall", "--agent", "codex", "--agent", "claude-code"]);
      const uninstallProject = () => cli(s, ["init", "--yes", "--project", "--uninstall", "--agent", "codex", "--agent", "claude-code"]);

      if (firstInstall === "user") {
        expect(installUser().status).toBe(0);
        expect(installProject().status).toBe(0);
      } else {
        expect(installProject().status).toBe(0);
        expect(installUser().status).toBe(0);
      }

      // Team section wins on disk, exactly once, in both AGENTS.md and CLAUDE.md.
      for (const file of [agentsMd, claudeMd]) {
        const text = readFileSync(file, "utf8");
        expect(countStarts(text), file).toBe(1);
        expect(text, file).toContain(TEAM_OPEN);
      }

      // A repeat project install is a no-op and leaves the team section intact.
      const repeat = installProject();
      expect(repeat.status).toBe(0);
      expect(readFileSync(agentsMd, "utf8")).toContain(TEAM_OPEN);

      if (firstUninstall === "project") {
        expect(uninstallProject().status).toBe(0);
        for (const file of [agentsMd, claudeMd]) {
          const text = readFileSync(file, "utf8");
          expect(countStarts(text), file).toBe(1);
          expect(text, file).toContain(TEAM_OPEN);
        }
        expect(uninstallUser().status).toBe(0);
      } else {
        expect(uninstallUser().status).toBe(0);
        for (const file of [agentsMd, claudeMd]) {
          const text = readFileSync(file, "utf8");
          expect(countStarts(text), file).toBe(1);
          expect(text, file).toContain(PROJECT_OPEN);
        }
        expect(uninstallProject().status).toBe(0);
      }

      // Last owner out removes files that init created.
      expect(existsSync(agentsMd)).toBe(false);
      expect(existsSync(claudeMd)).toBe(false);
    });
  }

  it("restores pre-existing user text byte-for-byte after both uninstalls, and preserves an edited team section", () => {
    const s = sandbox();
    const agentsMd = join(s.repo, "AGENTS.md");
    const original = "# Mine\n\nBe nice.\n";
    writeFileSync(agentsMd, original);

    expect(cli(s, ["init", "--yes", "--hook", "none", "--no-review", "--agent", "codex"]).status).toBe(0);
    expect(cli(s, ["init", "--yes", "--project", "--hook", "none", "--no-review", "--agent", "codex"]).status).toBe(0);
    expect(cli(s, ["init", "--yes", "--uninstall", "--agent", "codex"]).status).toBe(0);
    expect(readFileSync(agentsMd, "utf8")).toContain(PROJECT_OPEN);
    expect(cli(s, ["init", "--yes", "--project", "--uninstall", "--agent", "codex"]).status).toBe(0);
    expect(readFileSync(agentsMd, "utf8")).toBe(original);

    // Edited team section survives project install and project uninstall.
    expect(cli(s, ["init", "--yes", "--hook", "none", "--no-review", "--agent", "codex"]).status).toBe(0);
    const edited = readFileSync(agentsMd, "utf8").replace("Before any push, review the change with OpenQodex:", "Before any push, review the change with OpenQodex: (team custom)");
    writeFileSync(agentsMd, edited);
    expect(cli(s, ["init", "--yes", "--project", "--hook", "none", "--no-review", "--agent", "codex"]).status).toBe(0);
    expect(readFileSync(agentsMd, "utf8")).toBe(edited);
    expect(cli(s, ["init", "--yes", "--project", "--uninstall", "--agent", "codex"]).status).toBe(0);
    expect(readFileSync(agentsMd, "utf8")).toBe(edited);
  });
});
