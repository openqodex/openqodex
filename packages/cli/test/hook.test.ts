// `openqodex hook check` and `hook install|uninstall`, run as the real
// built CLI on temp repos.
//
// Ways it could fail, written before the code:
//  1. A command that is not a push (echo "git push", a here-document body,
//     git pushx, a commit message holding the word push) is treated as one.
//  2. A real push is missed: inside a compound command, a subshell, a
//     command substitution, an if block, behind VAR=value, after git's
//     global options, through a git alias, with a redirect attached.
//  3. The wrong repo is checked (-C, --git-dir, --work-tree, GIT_DIR, cd,
//     a cd inside parentheses leaking out), or only the first of two pushes.
//  4. Garbage on stdin, stdin left open, or a broken launcher exits non-zero,
//     hangs, or prints something.
//  5. It prints permissionDecision "allow" or "ask".
//  6. Warn mode denies; block mode with no review does not deny; a passing
//     review of the same change still warns.
//  7. OPENQODEX_SKIP=1 is ignored.
//  8. The git hook can block a push because the tool failed to start, lacks
//     the marker, overwrites a foreign hook or an earlier backup, ignores
//     core.hooksPath, or uninstall removes a hook that is not ours or that
//     the developer edited.
//  9. A scan after a finalized review of the same change makes the push
//     gate forget the review (the scan overwrote the review receipt).
// 10. The pre-push hook prints raw scanner findings or starts a full review.
// 11. The pre-push hook looks up the checked-out work instead of the pushed
//     commit, so a push of another branch counts as reviewed.
// 12. The agent hook blocks on an incomplete record of the moved change, or
//     stays silent about it instead of printing the one incomplete line.
// 13. The agent hook stays silent for an unreviewed change.
// 14. A legacy receipt (the old two-step protocol) counts as a complete
//     review, or blocks a push that it passed.
// 15. A record the repository carries (a force-added .openqodex/latest.json
//     and report for its own change) counts as a review: only the record in
//     the developer's own OpenQodex home may.
// 16. A legacy finalize writes no record in the home, so older installs are
//     suddenly blocked.
// 17. A branch reviewed with no upstream (measured from the merge base with
//     the default branch) and pushed over its remote tip counts as unreviewed
//     forever; or a review of another head covers the push.
// 18. A later review of other work, saved as the newest record, hides an
//     earlier complete review that contains the push.
// 19. The line printed for husky drops git's hook arguments, so a push to a
//     remote other than origin is looked up against origin.
// 20. The line printed for lefthook puts git's hook arguments into a shell
//     line: lefthook inserts {1} and {2} raw, so a remote URL holding
//     '$(id)' closes the quotes and runs.
// 21. A push whose net change touches only .openqodex/, which a review
//     leaves out and so never records, is denied in a blocking repo by
//     either hook (issue 279); or a push that also changes another file, or
//     whose base git cannot read, goes through without a review.
// 22. A change that looks like it touches only .openqodex/ passes while the
//     push sends unreviewed code: measured from a base only a local branch
//     holds, through a replace ref, or from a working tree that undoes a
//     commit the push sends.
// 23. A push that breaks the config in the work tree (a symbolic link for
//     .openqodex) makes the lookup fail, and the push goes through with no
//     review in a repo whose config sets block_on_severity (issue 339).
// 24. An agent's usual push line, `cd <folder> && git push 2>&1 | tail -2`,
//     is not recognised, so every push says it cannot tell (issue 346); or
//     it is judged in the session's folder instead of the `cd` folder; or a
//     line that hides something else (`$`, a second command, a pipe into a
//     shell, `cd -`, `~`) is recognised.
// 25. The agent hook speaks in a repository with no OpenQodex settings file,
//     which has not opted in; or stays silent in one that has, through
//     .openqodex/config.yaml or the legacy .openqodex.yaml.
// 26. On older Git, a foreign pre-push hook that drains stdin leaves the
//     OpenQodex marked block 0 ref lines, or OpenQodex consumes stdin so the
//     foreign hook gets none.
// 27. A work tree that chose a pre-push hook is silenced by a sibling work
//     tree that chose --hook none.
// 28. `hook uninstall` in one repository removes the global Git config hook
//     and turns the check off in every other repository.
// 29. A Husky or Lefthook repo with a pasted v0.29 `hook pre-push` line (no
//     OpenQodex marker) causes both the agent hook and the git hook to speak.
// 30. `--no-verify` on an earlier command (`git commit --no-verify && git push`)
//     is misread as `git push --no-verify`.
// 31. On any Git version, injecting a Git version below 2.54.0 selects the
//     per-repo hook instead of the global config hook.
// 32. Injecting a shell marked block into a foreign pre-push hook written in
//     another language (such as Python, with or without a trailing newline,
//     or a binary file) breaks pushes, repeats the message on later runs, or
//     silences the agent hook.
// 33. A foreign bash hook with `#!/bin/bash -e` and `set -euo pipefail` fails
//     under the marked block when `mktemp` fails, `TMPDIR` is unset, or the
//     launcher is missing.
// 34. A pre-push hook symbolic link pointing outside `.git/hooks` (into the
//     repository or home) is written through instead of refused by the guard.
// 35. The interpreter check misclassifies POSIX shells (sh, bash, dash, ksh,
//     zsh, direct or through env, with flags, space after `#!`, or CRLF) vs
//     other interpreters, empty shebangs, UTF-8 BOM, or non-text binaries.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  DEFAULT_CONFIG,
  DEFAULT_CONFIG_YAML,
  getChange,
  loadConfig,
  openReportDir,
  resolveInstructionFiles,
  scanReport,
  writeLatest,
  writeReportFiles,
  type Report,
  type ReportFinding,
} from "@openqodex/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BIN, cli, env, git, globalConfigHook, lockTools, oldGitPath, sandbox, type Sandbox } from "./init-helpers.js";
import { gateReceipt } from "@openqodex/core";
import { readHomeReceipt, writeHomeReceipt } from "../src/receipts.js";
import { pushFolders } from "../src/agents/push-command.js";
import { aliasOf, isPosixShellHookContent, isRepoHookOptedOut, plainLine, plainPush, planGitHook } from "../src/commands/hook.js";
import { emptyRecord } from "../src/agents/record.js";
import { Guard } from "../src/agents/guarded-fs.js";
import { gitDirs } from "../src/agents/git.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function check(s: Sandbox, command: string, opts: { env?: Record<string, string>; cwd?: string } = {}) {
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: opts.cwd ?? s.repo });
  const r = cli(s, ["hook", "check"], { input, env: opts.env });
  expect(r.status).toBe(0);
  expect(r.stdout).not.toMatch(/"permissionDecision":"(allow|ask)"/);
  return r;
}

const UNREVIEWED = "OpenQodex has not reviewed this change";
const COULD_NOT = "could not tell what this push sends";
const BLOCK = ".openqodex.yaml";
const BLOCK_YAML = "review:\n  block_on_severity: major\n";

describe("hook check: which commands are pushes", () => {
  let s: Sandbox;
  beforeAll(() => {
    s = sandbox({ "README.md": "hello\n", "sub/file.txt": "x\n", ".openqodex/config.yaml": DEFAULT_CONFIG_YAML });
    git(s.repo, "config", "alias.ship", "push origin HEAD");
    writeFileSync(join(s.repo, "README.md"), "changed\n");
  });

  // Every line but a plain `git push`, which the hook checks as the current
  // work; these the hook cannot tell, so it says so.
  const pushes = [
    "git -C sub push",
    "git -Csub push",
    "FOO=1 git push",
    "npm test && git push origin main",
    "git --no-pager -c push.default=current push",
    "git -c alias.publish=push publish",
    "git ship",
    "echo `git push`",
    'echo "$(git push)"',
    "git push>/tmp/openqodex-test-log",
    "if true; then git push; fi",
    "for r in a; do git push; done",
    "{ git push; }",
    "! git push",
    "cat <<EOF\nhello\nEOF\ngit push",
  ];
  const notPushes = [
    "git status",
    "echo git push",
    'git commit -m "push"',
    "git pushx",
    'echo "git push"',
    "echo 'git push && x'",
    "cat <<'EOF'\ngit push\nEOF",
    "git -c alias.publish=status publish",
  ];

  // The parser alone, in process (`pushFolders` finds the pushes, with git's
  // real alias lookup; `plainPush` tells a plain one). The three CLI runs
  // after the tables prove `hook check` answers by them.
  it.each(pushes)("treats %j as a push it cannot tell", async (command) => {
    expect(await pushFolders(command, s.repo, aliasOf)).not.toEqual([]);
    expect(plainPush(command)).toBeNull();
  });

  it.each(notPushes)("treats %j as not a push", async (command) => {
    expect(await pushFolders(command, s.repo, aliasOf)).toEqual([]);
  });

  // 24. The lines agents type: a leading `cd` and an output trim around a
  // plain push. [command, the folder of its `cd`, the refspec it names].
  const plainLines: [string, string | null, string][] = [
    ["git push 2>&1", null, ""],
    ["git push 2>/dev/null", null, ""],
    ["git push | tail -2", null, ""],
    ["git push | tail -n 20", null, ""],
    ["git push | head -1", null, ""],
    ["git push origin HEAD | head -n 3", null, "HEAD"],
    ["git push 2>&1 | tail -2", null, ""],
    ["git push 2>&1 | head -n 5", null, ""],
    ["cd ./sub && git push", "./sub", ""],
    ["cd /work/tree && git push 2>&1 | tail -2", "/work/tree", ""],
    ["cd ../other-tree && git push -u origin my-branch 2>&1 | tail -5", "../other-tree", "my-branch"],
    ['cd "/work/my tree" && git push', "/work/my tree", ""],
    ["cd '/work/my tree' && git push --force-with-lease origin HEAD 2>&1", "/work/my tree", "HEAD"],
  ];
  it.each(plainLines)("recognises %j, run in the folder its cd names", (command, folder, refspec) => {
    expect(plainLine(command)?.folder).toBe(folder);
    expect(plainPush(command)).toBe(refspec);
  });

  // 24. Lines around a push that still hide what runs, or where.
  const hidden = [
    "cd sub && git push",
    "cd sub/tree && git push",
    'cd "sub" && git push',
    "cd $HOME && git push",
    'cd "$DIR" && git push',
    "cd `pwd` && git push",
    "cd $(pwd) && git push",
    "cd ./sub && git push $REMOTE",
    "git push 2>&1 | tail -$N",
    "cd './sub'x && git push",
    'cd "./sub\\x" && git push',
    'cd "" && git push',
    "cd ./sub; git push",
    "cd ./sub\ngit push",
    "git push\necho done",
    "cd ./sub || git push",
    "git push || true",
    "cd ./sub && git push && gh pr create",
    "git push 2>&1 | tail -2 && gh pr create",
    "cd ./sub && git push && git push",
    "git push origin main:main",
    "git push origin +main",
    "git push --no-verify",
    "git push --tags",
    "cd ./sub && git -C sub push",
    "npm test && cd ./sub && git push",
    "cd ./sub && cd ./sub && git push",
    "cd - && git push",
    "cd -P sub && git push",
    "cd ~ && git push",
    "cd ~/sub && git push",
    'cd "~/sub" && git push',
    "cd ./sub&&git push",
    "git push | tail",
    "git push | tail -n x",
    "git push | grep main",
    "git push | tee push.log",
    "git push | sh",
    "git push | xargs echo",
    "git push 2>&1 | tail -2 | sh",
    "git push | tail -2 2>&1",
    "git push 2>&1 2>&1",
    "git push > push.log",
    "git push 2>/dev/null | tail -2",
    "git push &",
  ];
  it.each(hidden)("treats %j as a push it cannot tell", async (command) => {
    expect(await pushFolders(command, s.repo, aliasOf)).not.toEqual([]);
    expect(plainLine(command)).toBeNull();
    expect(plainPush(command)).toBeNull();
  });

  it("asks for a review of the current work on a plain git push", () => {
    expect(check(s, "git push").stdout).toContain(UNREVIEWED);
  });

  it("says it cannot tell what a push inside a compound line sends", () => {
    expect(check(s, "cd ./sub && git push && gh pr create").stdout).toContain(COULD_NOT);
  });

  it("prints nothing for a line that only names git push", () => {
    expect(check(s, "echo git push").stdout).toBe("");
  });

  it("garbage on stdin prints nothing and exits 0", () => {
    const r = cli(s, ["hook", "check"], { input: "not json at all" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("stdin left open ends within the deadline, exit 0, nothing printed", async () => {
    const child = spawn(process.execPath, [BIN, "hook", "check"], { cwd: s.repo, env: env(s) });
    child.stdin.write(JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push" }, cwd: s.repo }));
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const started = Date.now();
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    child.stdin.destroy();
    expect(code).toBe(0);
    expect(stdout).toBe("");
    // A crash also exits 0 with nothing on stdout; it names itself on stderr.
    expect(stderr).toBe("");
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it("OPENQODEX_SKIP=1 abstains and says so once in an opted-in repo without a git pre-push hook", () => {
    const r = check(s, "git push", { env: { OPENQODEX_SKIP: "1" } });
    expect(r.stdout).toContain("OpenQodex check skipped (OPENQODEX_SKIP is set)");
    expect(r.stdout).not.toContain("permissionDecision");
  });

  it("OPENQODEX_SKIP=1 prints nothing in a repository with no OpenQodex settings file", () => {
    const unopted = sandbox();
    const r = check(unopted, "git push", { env: { OPENQODEX_SKIP: "1" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("OPENQODEX_SKIP=1 prints nothing from hook check when a git pre-push hook is active, and speaks when --no-verify bypasses it", () => {
    const withHook = sandbox({ ".openqodex/config.yaml": "version: 1\n" });
    const inst = cli(withHook, ["hook", "install", "--yes"]);
    expect(inst.status, inst.stderr).toBe(0);

    const normal = check(withHook, "git push", { env: { OPENQODEX_SKIP: "1" } });
    expect(normal.status, normal.stderr).toBe(0);
    expect(normal.stdout).toBe("");

    const bypass = check(withHook, "git push --no-verify", { env: { OPENQODEX_SKIP: "1" } });
    expect(bypass.status, bypass.stderr).toBe(0);
    expect(bypass.stdout).toContain("OpenQodex check skipped (OPENQODEX_SKIP is set)");
  });
});

// Writes the files a complete passing review of the current change leaves in
// the repository, through the core functions: what a branch could carry.
// `status` "incomplete" writes the record of a review that did not finish.
async function repoRecord(repo: string, status: "complete" | "incomplete" = "complete"): Promise<{ report: Report; dir: string }> {
  const change = await getChange({ repoRoot: repo, scope: {}, exclude: [] });
  const report: Report = {
    ...scanReport({
      change,
      scan: { candidates: [], scanners: [], fixturesDropped: 0, secretFingerprints: [] },
      config: DEFAULT_CONFIG,
    }),
    kind: "review",
    // Judged under the repo's own threshold, as finalize does.
    block_on_severity: loadConfig(repo).config.blockOnSeverity,
    ...(status === "incomplete" ? { verdict: "incomplete" as const } : {}),
    completion: { status, missing: status === "complete" ? [] : ["the reviewer timed out and was stopped"] } as unknown as Report["completion"],
  };
  const dir = openReportDir(repo, change.shortId);
  writeReportFiles(repo, dir, { "report.json": JSON.stringify(report) });
  const done = status === "complete";
  writeLatest(repo, { dir: relative(repo, dir), change_id: change.id, kind: "review", finalized: done, verdict: done ? "passed" : null, completion: status });
  return { report, dir: relative(repo, dir) };
}

// The same review with its record in the developer's OpenQodex home, as
// `review` writes it at the end of a run.
async function finalizedPassingReview(oqHome: string, repo: string, status: "complete" | "incomplete" = "complete"): Promise<void> {
  const { report, dir } = await repoRecord(repo, status);
  writeHomeReceipt(oqHome, repo, gateReceipt(report, status, dir));
}

function blockingRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, BLOCK), BLOCK_YAML);
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "start");
  writeFileSync(join(repo, "a.txt"), "change\n");
  return repo;
}

// A bare remote holding the start commit as the branch's upstream, then the
// change in the work tree committed: `git push` sends exactly that change,
// the change a review of the committed work records.
function published(s: Sandbox, repo = s.repo): void {
  const remote = tempDir("oq-hook-remote-");
  git(repo, "init", "-q", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  const branch = git(repo, "symbolic-ref", "--short", "HEAD").trim();
  git(repo, "push", "-q", "-u", "origin", branch);
  commitAll(repo);
}

function commitAll(repo: string): void {
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "change");
}

function decision(stdout: string): string | undefined {
  return stdout === "" ? undefined : (JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision?: string } }).hookSpecificOutput.permissionDecision;
}

describe("hook check: decisions", () => {
  const PASS_LINE = "OpenQodex: push checked. Reviewed, 0 findings.";
  const expectPass = (stdout: string, label?: string) => {
    expect(stdout, label).not.toBe("");
    const parsed = JSON.parse(stdout) as { hookSpecificOutput: { hookEventName?: string; permissionDecision?: string; additionalContext?: string }; systemMessage?: string };
    expect(parsed.hookSpecificOutput.permissionDecision, label).toBeUndefined();
    expect(parsed.hookSpecificOutput.additionalContext, label).toBeUndefined();
    expect(parsed.systemMessage, label).toBe(PASS_LINE);
  };

  it("12. a finalized passing review passes with one screen line, stops covering it once committed change moves, and an incomplete record never blocks", async () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    writeFileSync(join(s.repo, "README.md"), "changed\n");
    published(s);
    await finalizedPassingReview(s.oqHome, s.repo);
    expectPass(check(s, "git push").stdout);
    // T14: editing an unrelated file in the working tree does not cause a false "not reviewed" warning.
    writeFileSync(join(s.repo, "unrelated-notes.txt"), "local scratch\n");
    expectPass(check(s, "git push").stdout, "dirty tree after review");
    writeFileSync(join(s.repo, "README.md"), "changed again\n");
    commitAll(s.repo);
    expect(decision(check(s, "git push").stdout)).toBe("deny");
    await finalizedPassingReview(s.oqHome, s.repo, "incomplete");
    const r = check(s, "git push");
    expect(decision(r.stdout)).toBeUndefined();
    const parsed = JSON.parse(r.stdout) as { hookSpecificOutput: { additionalContext?: string }; systemMessage?: string };
    // T15: one channel only (additionalContext for warnings, never duplicated on systemMessage).
    expect(parsed.hookSpecificOutput.additionalContext).toContain("incomplete");
    expect(parsed.systemMessage).toBeUndefined();
  });

  it("checks a plain push in the folder it runs in, and treats any other form as unresolved", async () => {
    const s = sandbox();
    const a = blockingRepo(s.root, "a");
    published(s, a);
    await finalizedPassingReview(s.oqHome, a);
    const at = (cwd: string, command: string) => check(s, command, { cwd }).stdout;
    expectPass(at(a, "git push"), "plain push");
    expectPass(at(a, "git push 2>&1 | tail -2"), "trimmed push");
    expectPass(at(s.root, "cd ./a && git push"), "cd push");
    for (const command of [
      "git -C a push",
      "(cd ./a && git push)",
      "GIT_DIR=a/.git git push",
      "cd ./a && git push && gh pr create",
      "cd ./a && git push 2>&1 | sh",
    ]) {
      const out = at(s.root, command);
      expect(decision(out), command).toBe("deny");
      expect(out, command).toContain(COULD_NOT);
    }
  });

  it("24. judges a push after cd in the cd folder: its branch, its config and its review, not the session folder's", async () => {
    // A root without spaces, so the unquoted `cd` path is one word.
    const s = sandbox({}, "oq-hook-cd-");
    // The session's folder: a reviewed checkout on its own branch.
    const session = blockingRepo(s.root, "session");
    published(s, session);
    await finalizedPassingReview(s.oqHome, session);
    // The cd folder: another checkout, on branch feature, not reviewed yet.
    const other = blockingRepo(s.root, "other");
    git(other, "checkout", "-q", "-b", "feature");
    published(s, other);
    const line = "git push -u origin feature 2>&1 | tail -5";
    // Judged in the session folder the branch would not match (cannot tell)
    // and its review would pass; judged in `other` it is unreviewed.
    for (const command of [`cd ${other} && ${line}`, `cd ../other && ${line}`, `cd "${other}" && ${line}`]) {
      const out = check(s, command, { cwd: session }).stdout;
      expect(decision(out), command).toBe("deny");
      expect(out, command).toContain(UNREVIEWED);
      expect(out, command).not.toContain(COULD_NOT);
    }
    await finalizedPassingReview(s.oqHome, other);
    expectPass(check(s, `cd ${other} && ${line}`, { cwd: session }).stdout);
    // The session folder's own branch is not what this line pushes.
    expect(check(s, `cd ${session} && ${line}`, { cwd: other }).stdout).toContain(COULD_NOT);
  });

  it("stays completely silent (no double voice, no false CANNOT_TELL) when a Git-level hook is active for the repo", async () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    writeFileSync(join(s.repo, "README.md"), "changed\n");
    published(s);
    // Write a repo pre-push hook with our marker directly.
    const hookFile = join(s.repo, ".git/hooks/pre-push");
    writeFileSync(hookFile, "#!/bin/sh\n# openqodex pre-push hook: openqodex hook uninstall removes it\nexit 0\n", { mode: 0o755 });
    expect(check(s, "git push").stdout).toBe("");
    expect(check(s, "cd ./the\\ repo && git push && gh pr create").stdout).toBe("");
    // --no-verify bypasses Git hooks, so the agent hook still checks.
    expect(decision(check(s, "git push --no-verify").stdout)).toBe("deny");
  });

  it("24. says it cannot tell when the cd folder is missing or not a checkout", () => {
    const s = sandbox();
    mkdirSync(join(s.root, "plain"));
    for (const command of ["cd ./missing && git push 2>&1 | tail -2", "cd ./plain && git push"]) {
      const out = check(s, command, { cwd: s.root }).stdout;
      expect(out, command).toContain(COULD_NOT);
      expect(decision(out), command).toBeUndefined();
    }
  });
});

describe("hook check in a repository that has not opted in", () => {
  it("25. prints nothing without a settings file, and speaks once .openqodex/config.yaml or .openqodex.yaml is there", () => {
    const s = sandbox({ "README.md": "hello\n" });
    writeFileSync(join(s.repo, "README.md"), "changed\n");
    expect(check(s, "git push").stdout).toBe("");
    expect(check(s, "cd ./sub && git push && gh pr create").stdout).toBe("");
    writeFileSync(join(s.repo, BLOCK), DEFAULT_CONFIG_YAML);
    expect(check(s, "git push").stdout).toContain(UNREVIEWED);
    rmSync(join(s.repo, BLOCK));
    mkdirSync(join(s.repo, ".openqodex"));
    writeFileSync(join(s.repo, ".openqodex/config.yaml"), BLOCK_YAML);
    expect(decision(check(s, "git push").stdout)).toBe("deny");
  });
});

describe("hook check through the launcher", () => {
  it("exits 0 with one repair line when no node can be found or the CLI cannot start", () => {
    const s = sandbox();
    expect(cli(s, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    const launcher = join(s.oqHome, "bin/openqodex");
    const text = readFileSync(launcher, "utf8");
    const emptyPath = tempDir("oq empty path ");
    const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push" }, cwd: s.repo });

    writeFileSync(launcher, text.replace(/^node=.*$/m, "node='/nonexistent/node'"));
    const noNode = spawnSync("/bin/sh", [launcher, "hook", "check"], { input, encoding: "utf8", env: { ...env(s), PATH: emptyPath } });
    expect(noNode.status).toBe(0);
    expect(noNode.stdout).toBe("");
    expect(noNode.stderr).toContain("openqodex");

    // Every runtime path, so the runtime/current pointer cannot find one either.
    writeFileSync(launcher, text.replace(/dist\/bin\.js/g, "dist/missing.js"));
    const broken = spawnSync("/bin/sh", [launcher, "hook", "check"], { input, encoding: "utf8", env: env(s) });
    expect(broken.status).toBe(0);
    expect(broken.stderr).toContain("openqodex");
  });
});

describe("hook install and uninstall (per-repo hook file on Git < 2.54.0)", () => {
  const oldEnv = () => ({ PATH: oldGitPath() });

  it("installs the runtime and launcher when missing, and the hook calls the launcher, not npx", () => {
    const s = sandbox();
    expect(cli(s, ["hook", "install"], { env: oldEnv() }).status).toBe(0);
    const hook = join(s.repo, ".git/hooks/pre-push");
    expect(statSync(hook).mode & 0o111).not.toBe(0);
    const text = readFileSync(hook, "utf8");
    expect(text).not.toContain("npx");
    expect(text).toContain(join(s.oqHome, "bin/openqodex"));
    expect(existsSync(join(s.oqHome, "bin/openqodex"))).toBe(true);
    expect(cli(s, ["hook", "uninstall"], { env: oldEnv() }).status).toBe(0);
    expect(existsSync(hook)).toBe(false);
  });

  it("a scan that fails to run never blocks the push", () => {
    // A blocking repository and an unreviewed commit: the hook blocks this
    // push while it can start, so the pass below is the failed start's.
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    writeFileSync(join(s.repo, "README.md"), "changed\n");
    published(s);
    expect(cli(s, ["hook", "install"], { env: oldEnv() }).status).toBe(0);
    const branch = git(s.repo, "symbolic-ref", "--short", "HEAD").trim();
    const line = `refs/heads/${branch} ${git(s.repo, "rev-parse", "HEAD").trim()} refs/heads/${branch} ${git(s.repo, "rev-parse", "@{upstream}").trim()}\n`;
    const remote = git(s.repo, "remote", "get-url", "origin").trim();
    const prePush = () => spawnSync(join(s.repo, ".git/hooks/pre-push"), ["origin", remote], { cwd: s.repo, env: env(s), input: line, encoding: "utf8" });
    const blocked = prePush();
    expect(blocked.status, blocked.stderr).toBe(1);
    expect(blocked.stderr).toContain(UNREVIEWED);
    // The runtime copy is gone: the scan cannot start at all.
    rmSync(join(s.oqHome, "runtime"), { recursive: true });
    expect(prePush().status).toBe(0);
  });

  it("refuses a foreign hook without --force or --yes; --force twice keeps both earlier hooks", () => {
    const s = sandbox();
    const hook = join(s.repo, ".git/hooks/pre-push");
    writeFileSync(hook, "#!/bin/sh\necho first\n");
    expect(cli(s, ["hook", "install"], { env: oldEnv() }).status).toBe(2);
    expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\necho first\n");

    expect(cli(s, ["hook", "install", "--force"], { env: oldEnv() }).status).toBe(0);
    expect(cli(s, ["hook", "uninstall"], { env: oldEnv() }).status).toBe(0);
    expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\necho first\n");
    writeFileSync(hook, "#!/bin/sh\necho second\n");
    expect(cli(s, ["hook", "install", "--force"], { env: oldEnv() }).status).toBe(0);
    writeFileSync(hook, "#!/bin/sh\necho third\n");
    expect(cli(s, ["hook", "install", "--force"], { env: oldEnv() }).status).toBe(0);
    const kept = readdirSync(join(s.repo, ".git/hooks"))
      .filter((n) => n.startsWith("pre-push.openqodex.bak"))
      .map((n) => readFileSync(join(s.repo, ".git/hooks", n), "utf8"));
    expect(kept.sort()).toEqual(["#!/bin/sh\necho second\n", "#!/bin/sh\necho third\n"]);
  });

  it("uninstall leaves a hook the developer edited after install", () => {
    const s = sandbox();
    expect(cli(s, ["hook", "install"], { env: oldEnv() }).status).toBe(0);
    const hook = join(s.repo, ".git/hooks/pre-push");
    const edited = `${readFileSync(hook, "utf8")}echo my own check\n`;
    writeFileSync(hook, edited);
    expect(cli(s, ["hook", "uninstall"], { env: oldEnv() }).status).toBe(0);
    expect(readFileSync(hook, "utf8")).toBe(edited);
  });

  it("honours core.hooksPath", () => {
    const s = sandbox();
    mkdirSync(join(s.repo, "my-hooks"));
    git(s.repo, "config", "core.hooksPath", "my-hooks");
    expect(cli(s, ["hook", "install"], { env: oldEnv() }).status).toBe(0);
    expect(existsSync(join(s.repo, "my-hooks/pre-push"))).toBe(true);
  });
});

// A real review through the CLI: the brief, an empty submission, finalize.
function reviewAndFinalize(s: Sandbox): void {
  expect(cli(s, ["review", "--agent", "--no-install"]).status).toBe(0);
  const latest = JSON.parse(readFileSync(join(s.repo, ".openqodex/latest.json"), "utf8")) as { dir: string; change_id: string };
  const findings = { version: 1, change_id: latest.change_id, summary: "Checked.", reviewer: "subagent", findings: [] };
  writeFileSync(join(s.repo, latest.dir, "agent-findings.json"), JSON.stringify(findings));
  const r = cli(s, ["review", "--finalize"]);
  expect(r.status, r.stderr).toBe(0);
}

const LEGACY = "reviewed by the coding agent you are using";

describe("the record the hooks trust", () => {
  it("15. a complete passing record the repository carries counts as no review", async () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: DEFAULT_CONFIG_YAML });
    writeFileSync(join(s.repo, "README.md"), "changed\n");
    published(s);
    await repoRecord(s.repo);
    const warn = check(s, "git push").stdout;
    expect(warn).toContain(UNREVIEWED);
    expect(decision(warn)).toBeUndefined();
    writeFileSync(join(s.repo, BLOCK), BLOCK_YAML);
    await repoRecord(s.repo);
    expect(decision(check(s, "git push").stdout)).toBe("deny");
  });
});

describe("the review receipt", () => {
  it("9, 14. a legacy review lets a blocking repo push with one line, through the agent hook and the pre-push hook, and a later scan does not make either forget the review", () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    writeFileSync(join(s.repo, "README.md"), "changed\n");
    published(s);
    reviewAndFinalize(s);
    const first = check(s, "git push").stdout;
    expect(decision(first)).toBeUndefined();
    expect(first).toContain(LEGACY);
    expect(cli(s, ["scan", "--no-install"]).status).toBe(0);
    expect(check(s, "git push").stdout).toBe(first);
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    const r = push(s);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(LEGACY);
  }, 60_000);
});

function withRemote(s: Sandbox): void {
  git(s.root, "init", "-q", "--bare", join(s.root, "remote.git"));
  git(s.repo, "remote", "add", "origin", join(s.root, "remote.git"));
  git(s.repo, "push", "-q", "origin", "main");
}

function push(s: Sandbox, ...args: string[]) {
  const r = spawnSync("git", ["push", ...args], { cwd: s.repo, env: env(s), encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("the pre-push hook looks up the review of what the push sends", () => {
  it("10. with no review it prints one line, no scanner output, starts no review and lets the push through; with no settings file it prints nothing", () => {
    // Trap T6: without a settings file, hook pre-push exits 0 silently.
    const unconfigured = sandbox({ "README.md": "hello\n" });
    withRemote(unconfigured);
    writeFileSync(join(unconfigured.repo, "deploy.sh"), "#!/bin/sh\necho $1\n");
    commitAll(unconfigured.repo);
    const head = git(unconfigured.repo, "rev-parse", "HEAD").trim();
    const base = git(unconfigured.repo, "rev-parse", "HEAD~1").trim();
    const silent = cli(unconfigured, ["hook", "pre-push", "origin"], { input: `refs/heads/main ${head} refs/heads/main ${base}\n` });
    expect(silent.status).toBe(0);
    expect(silent.stdout).toBe("");
    expect(silent.stderr).toBe("");

    const s = sandbox({ "README.md": "hello\n", ".openqodex/config.yaml": DEFAULT_CONFIG_YAML });
    withRemote(s);
    writeFileSync(join(s.repo, "deploy.sh"), "#!/bin/sh\necho $1\n");
    git(s.repo, "add", "-A");
    git(s.repo, "commit", "-q", "-m", "a script");
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    const r = push(s, "origin", "main");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(UNREVIEWED);
    expect(r.out).not.toMatch(/shellcheck|semgrep|gitleaks|raw finding|candidates to check|Reviewer/);
    expect(existsSync(join(s.repo, ".openqodex/latest-scan.json"))).toBe(false);
    expect(existsSync(join(s.repo, ".openqodex/reviews"))).toBe(false);
  }, 60_000);

  it("B2. a passed review then push prints exactly one vocal OpenQodex line", async () => {
    const s = sandbox({ "README.md": "hello\n", ".openqodex/config.yaml": DEFAULT_CONFIG_YAML });
    writeFileSync(join(s.repo, "README.md"), "changed\n");
    published(s);
    await finalizedPassingReview(s.oqHome, s.repo);
    const head = git(s.repo, "rev-parse", "HEAD").trim();
    const base = git(s.repo, "rev-parse", "@{upstream}").trim();
    const r = cli(s, ["hook", "pre-push", "origin"], { input: `refs/heads/main ${head} refs/heads/main ${base}\n` });
    expect(r.status, r.stderr).toBe(0);
    const oqLines = r.stderr.trim().split("\n").filter((l) => l.includes("OpenQodex"));
    expect(oqLines).toEqual(["OpenQodex: push checked. Reviewed, 0 findings."]);
  });

  // A branch the remote already has, reviewed with no upstream set: the
  // review measured from the merge base with the default branch, the push
  // from the remote branch's tip.
  async function reviewedFeature(s: Sandbox): Promise<void> {
    withRemote(s);
    git(s.repo, "remote", "set-head", "origin", "main");
    git(s.repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(s.repo, "one.txt"), "one\n");
    commitAll(s.repo);
    git(s.repo, "push", "-q", "origin", "feature");
    writeFileSync(join(s.repo, "two.txt"), "two\n");
    commitAll(s.repo);
    await finalizedPassingReview(s.oqHome, s.repo);
    expect(cli(s, ["hook", "install"]).status).toBe(0);
  }

  it("17, 18. a review of a branch with no upstream covers a push of that branch over its remote tip, and a later incomplete review of other work does not hide it", async () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    await reviewedFeature(s);
    writeFileSync(join(s.repo, "other.txt"), "other work\n");
    await finalizedPassingReview(s.oqHome, s.repo, "incomplete");
    expect(readHomeReceipt(s.oqHome, s.repo, "latest")?.kind).toBe("incomplete");
    const r = push(s, "origin", "feature");
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain(UNREVIEWED);
  }, 60_000);

  it("17. that review does not cover a push of a different head", async () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    await reviewedFeature(s);
    writeFileSync(join(s.repo, "three.txt"), "three\n");
    commitAll(s.repo);
    const r = push(s, "origin", "feature");
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(UNREVIEWED);
    // The hint names the pushed branch, quoted, not the branch checked out.
    expect(r.out).toContain("git branch --set-upstream-to 'origin/feature' 'feature'");
  }, 60_000);

  it("11. a branch that is not checked out is looked up by its own commit, not the reviewed work in place", () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    withRemote(s);
    git(s.repo, "remote", "set-head", "origin", "main");
    git(s.repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(s.repo, "deploy.sh"), "#!/bin/sh\necho hi\n");
    git(s.repo, "add", "-A");
    git(s.repo, "commit", "-q", "-m", "a script");
    git(s.repo, "checkout", "-q", "main");
    writeFileSync(join(s.repo, "notes.txt"), "one\n");
    reviewAndFinalize(s);
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    const r = push(s, "origin", "feature");
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(UNREVIEWED);
  }, 60_000);
});

// 21. A review leaves .openqodex/ out of every change, so a push that
// changes nothing else has nothing a review could record.
describe("a push that changes only .openqodex/", () => {
  const CONFIG = ".openqodex/config.yaml";
  const blockingConfig = () => sandbox({ "a.txt": "x\n", [CONFIG]: BLOCK_YAML });
  const editConfig = (s: Sandbox, line: string) => writeFileSync(join(s.repo, CONFIG), `${BLOCK_YAML}  ${line}\n`);

  it("21. the pre-push hook lets it through with no review, and still denies one that also changes another file", () => {
    const s = blockingConfig();
    withRemote(s);
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    editConfig(s, "severity_threshold: major");
    commitAll(s.repo);
    const state = push(s, "origin", "main");
    expect(state.status, state.out).toBe(0);
    expect(state.out).not.toContain(UNREVIEWED);
    editConfig(s, "severity_threshold: minor");
    writeFileSync(join(s.repo, "a.txt"), "y\n");
    commitAll(s.repo);
    const both = push(s, "origin", "main");
    expect(both.status).not.toBe(0);
    expect(both.out).toContain(UNREVIEWED);
  }, 60_000);

  it("21. the pre-push hook measures a new branch from the base it already uses, and denies one that also changes another file", () => {
    const s = blockingConfig();
    withRemote(s);
    git(s.repo, "remote", "set-head", "origin", "main");
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    git(s.repo, "checkout", "-q", "-b", "state");
    editConfig(s, "severity_threshold: major");
    commitAll(s.repo);
    const state = push(s, "origin", "state");
    expect(state.status, state.out).toBe(0);
    expect(state.out).not.toContain(UNREVIEWED);
    git(s.repo, "checkout", "-q", "-b", "code", "main");
    editConfig(s, "severity_threshold: major");
    writeFileSync(join(s.repo, "b.txt"), "code\n");
    commitAll(s.repo);
    const both = push(s, "origin", "code");
    expect(both.status).not.toBe(0);
    expect(both.out).toContain(UNREVIEWED);
  }, 60_000);

  it("21. the pre-push hook does not let it through when git cannot read the remote's commit", () => {
    const s = blockingConfig();
    editConfig(s, "severity_threshold: major");
    commitAll(s.repo);
    const head = git(s.repo, "rev-parse", "HEAD").trim();
    const r = cli(s, ["hook", "pre-push", "origin"], { input: `refs/heads/main ${head} refs/heads/main ${"f".repeat(40)}\n` });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(COULD_NOT);
  });

  it("21. the agent hook lets it through with no review, and still denies one that also changes another file", () => {
    const s = blockingConfig();
    editConfig(s, "severity_threshold: major");
    published(s);
    expect(check(s, "git push").stdout).toBe("");
    editConfig(s, "severity_threshold: minor");
    writeFileSync(join(s.repo, "a.txt"), "y\n");
    commitAll(s.repo);
    const both = check(s, "git push").stdout;
    expect(decision(both)).toBe("deny");
    expect(both).toContain(UNREVIEWED);
  });

  // A local trunk holding a code commit the remote does not have.
  function localTrunk(s: Sandbox): void {
    withRemote(s);
    git(s.repo, "checkout", "-q", "-b", "trunk");
    writeFileSync(join(s.repo, "b.txt"), "code\n");
    commitAll(s.repo);
  }

  it("22. the pre-push hook denies a new branch measured from a default base only a local branch holds", () => {
    const s = blockingConfig();
    editConfig(s, "default_base: trunk");
    commitAll(s.repo);
    localTrunk(s);
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    git(s.repo, "checkout", "-q", "-b", "newbr");
    const r = push(s, "origin", "newbr");
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(UNREVIEWED);
  }, 60_000);

  it("22. the pre-push hook denies a code commit a replace ref shows with the base's tree", () => {
    const s = blockingConfig();
    withRemote(s);
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    const base = git(s.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s.repo, "a.txt"), "code\n");
    commitAll(s.repo);
    const code = git(s.repo, "rev-parse", "HEAD").trim();
    const fake = git(s.repo, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "fake").trim();
    git(s.repo, "replace", code, fake);
    const r = push(s, "origin", "main");
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(UNREVIEWED);
  }, 60_000);

  it("22. the agent hook denies a code commit the working tree undoes", () => {
    const s = blockingConfig();
    writeFileSync(join(s.repo, "a.txt"), "code\n");
    published(s);
    writeFileSync(join(s.repo, "a.txt"), "x\n");
    const r = check(s, "git push").stdout;
    expect(decision(r)).toBe("deny");
    expect(r).toContain(UNREVIEWED);
  });

  it("22. the agent hook denies a branch whose upstream is a local branch holding code", () => {
    const s = blockingConfig();
    localTrunk(s);
    git(s.repo, "checkout", "-q", "--track", "-b", "feat", "trunk");
    editConfig(s, "severity_threshold: major");
    commitAll(s.repo);
    const r = check(s, "git push -u origin feat").stdout;
    expect(decision(r)).toBe("deny");
    expect(r).toContain(UNREVIEWED);
  });

  it("22. the agent hook denies a force push that drops code the remote branch holds", () => {
    const s = blockingConfig();
    withRemote(s);
    writeFileSync(join(s.repo, "b.txt"), "code\n");
    commitAll(s.repo);
    git(s.repo, "push", "-q", "origin", "main");
    git(s.repo, "reset", "-q", "--hard", "HEAD~1");
    git(s.repo, "branch", "-q", "-u", "origin/main");
    editConfig(s, "severity_threshold: major");
    commitAll(s.repo);
    const r = check(s, "git push -f origin main").stdout;
    expect(decision(r)).toBe("deny");
    expect(r).toContain(UNREVIEWED);
  });

  it("22. the agent hook denies a push that sends another branch too (push.default matching)", () => {
    const s = blockingConfig();
    withRemote(s);
    git(s.repo, "branch", "-q", "-u", "origin/main");
    git(s.repo, "checkout", "-q", "-b", "other");
    git(s.repo, "push", "-q", "origin", "other");
    writeFileSync(join(s.repo, "b.txt"), "code\n");
    commitAll(s.repo);
    git(s.repo, "checkout", "-q", "main");
    editConfig(s, "severity_threshold: major");
    commitAll(s.repo);
    git(s.repo, "config", "push.default", "matching");
    const r = check(s, "git push").stdout;
    expect(decision(r)).toBe("deny");
    expect(r).toContain(UNREVIEWED);
  });
});

describe("a push that breaks the config", () => {
  it("23. the pre-push hook stops a push that makes .openqodex a symbolic link and changes code, in a blocking repo", () => {
    const s = sandbox({ "a.txt": "x\n", ".openqodex/config.yaml": BLOCK_YAML });
    withRemote(s);
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    const before = git(s.repo, "rev-parse", "origin/main").trim();
    rmSync(join(s.repo, ".openqodex"), { recursive: true });
    symlinkSync("elsewhere", join(s.repo, ".openqodex"));
    writeFileSync(join(s.repo, "a.txt"), "code\n");
    commitAll(s.repo);
    const r = push(s, "origin", "main");
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(".openqodex is a symbolic link");
    expect(git(join(s.root, "remote.git"), "rev-parse", "main").trim()).toBe(before);
  }, 60_000);
});

// 19. The line printed for a hook manager drops git's arguments, so a push
// to a remote other than origin is looked up against origin.
describe("the line printed for a hook manager", () => {
  // A repo whose only remote is "upstream", with a branch the remote has and
  // a new commit on it that no review covers.
  function upstreamFeature(managerFile: string): Sandbox {
    const s = sandbox({ "README.md": "hello\n", ".openqodex/config.yaml": DEFAULT_CONFIG_YAML, [managerFile]: "pre-push:\n  commands: {}\n" });
    git(s.root, "init", "-q", "--bare", join(s.root, "remote.git"));
    git(s.repo, "remote", "add", "upstream", join(s.root, "remote.git"));
    git(s.repo, "push", "-q", "upstream", "main");
    git(s.repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(s.repo, "one.txt"), "one\n");
    commitAll(s.repo);
    git(s.repo, "push", "-q", "upstream", "feature");
    writeFileSync(join(s.repo, "two.txt"), "two\n");
    commitAll(s.repo);
    return s;
  }

  // The printed line, with the built CLI in place of the published one,
  // written as the repo's pre-push hook the way husky runs it (sh -e).
  // Install itself writes no hook beside a hook manager.
  function installLine(s: Sandbox, toHook: (line: string) => string): void {
    const r = cli(s, ["hook", "install"], { env: { PATH: oldGitPath() } });
    expect(r.status).toBe(0);
    expect(existsSync(join(s.repo, ".git/hooks/pre-push"))).toBe(false);
    const line = r.stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("npx -y openqodex@"));
    expect(line).toBeDefined();
    const local = line!.replace(/^npx -y openqodex@\S+/, `${JSON.stringify(process.execPath)} ${JSON.stringify(BIN)}`);
    writeFileSync(join(s.repo, ".git/hooks/pre-push"), `#!/bin/sh\nset -e\n${toHook(local)}\n`, { mode: 0o755 });
  }

  it("19. the husky line passes the remote, so the hint names upstream", () => {
    const s = upstreamFeature(".husky/pre-commit");
    installLine(s, (line) => line);
    const r = push(s, "upstream", "feature");
    expect(r.out).toContain("git branch --set-upstream-to 'upstream/feature' 'feature'");
  }, 60_000);

  it("20. the lefthook line carries no git argument, so no remote name or URL reaches a shell line", () => {
    const s = sandbox({ "README.md": "hello\n", "lefthook.yml": "pre-push:\n  commands: {}\n" });
    const r = cli(s, ["hook", "install"], { env: { PATH: oldGitPath() } });
    expect(r.status).toBe(0);
    const line = r.stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("npx -y openqodex@"));
    expect(line).toMatch(/hook pre-push \|\| \[ \$\? -ne 1 \]$/);
    expect(line).not.toContain("{");
    expect(line).not.toContain("$@");
  }, 60_000);
});

// Piece B5: Git 2.54.0+ machine-wide config hook (Traps T1-T7, T13).
const gitVer = /git version (\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout);
const hasGit254 = gitVer !== null && (Number(gitVer[1]) > 2 || (Number(gitVer[1]) === 2 && Number(gitVer[2]) >= 54));

describe.skipIf(!hasGit254)("Piece B5: Git 2.54.0+ machine-wide config hook", () => {
  it("checks a Husky repo never initialized once, is silent without a settings file, fails open when launcher is deleted, and still blocks on exit 1", async () => {
    const s = sandbox({ "README.md": "hello\n", ".openqodex/config.yaml": DEFAULT_CONFIG_YAML });
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    const cmd = globalConfigHook(s);
    expect(cmd).toContain("hook pre-push-global");
    expect(cmd).toContain("|| [ $? -ne 1 ]");

    // 1. A separate Husky repository that was NEVER initialized, with .openqodex/config.yaml:
    //    checked ONCE by the config hook on real git push (Trap T5).
    const husky = sandbox({ "README.md": "hello\n", ".openqodex/config.yaml": DEFAULT_CONFIG_YAML, ".husky/pre-push": "#!/bin/sh\necho husky-ran >&2\n" });
    husky.home = s.home;
    husky.oqHome = s.oqHome;
    git(husky.repo, "config", "core.hooksPath", ".husky");
    chmodSync(join(husky.repo, ".husky/pre-push"), 0o755);
    writeFileSync(join(husky.repo, "README.md"), "changed\n");
    published(husky);
    await finalizedPassingReview(husky.oqHome, husky.repo);
    const huskyPush = push(husky, "origin", "main");
    expect(huskyPush.status, huskyPush.out).toBe(0);
    expect(huskyPush.out).toContain("husky-ran");
    const huskyOqLines = huskyPush.out.split("\n").filter((l) => l.includes("OpenQodex"));
    expect(huskyOqLines).toEqual(["OpenQodex: push checked. Reviewed, 0 findings."]);

    // 2. Unconfigured repository (no .openqodex/config.yaml): completely silent (Trap T6).
    const plain = sandbox({ "README.md": "hello\n" });
    plain.home = s.home;
    plain.oqHome = s.oqHome;
    writeFileSync(join(plain.repo, "README.md"), "changed\n");
    published(plain);
    const plainPush = push(plain, "origin", "main");
    expect(plainPush.status, plainPush.out).toBe(0);
    expect(plainPush.out).not.toContain("OpenQodex");

    // 3. Blocking repo with unreviewed commit: config hook exits 1 and stops the push (Trap T3).
    const blocked = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    blocked.home = s.home;
    blocked.oqHome = s.oqHome;
    writeFileSync(join(blocked.repo, "README.md"), "unreviewed\n");
    published(blocked);
    const stopped = push(blocked, "origin", "main");
    expect(stopped.status).not.toBe(0);
    expect(stopped.out).toContain(UNREVIEWED);

    // 4. Trap T4: config hook + installed per-repo .git/hooks/pre-push NEVER prints twice.
    expect(cli(blocked, ["hook", "install"], { env: { PATH: oldGitPath() } }).status).toBe(0);
    expect(existsSync(join(blocked.repo, ".git/hooks/pre-push"))).toBe(true);
    const both = push(blocked, "origin", "main");
    expect(both.status).not.toBe(0);
    expect(both.out.split("\n").filter((l) => l.includes("OpenQodex has not reviewed"))).toHaveLength(1);

    // 5. Trap T2: deleted launcher fails open with exit 0 and zero shell error,
    //    prints one stderr line in repos with a settings file, and stays silent without one.
    rmSync(join(blocked.repo, ".git/hooks/pre-push"));
    rmSync(join(s.oqHome, "bin/openqodex"));
    const failOpen = push(blocked, "origin", "main");
    expect(failOpen.status, failOpen.out).toBe(0);
    expect(failOpen.out).not.toContain("No such file or directory");
    expect(failOpen.out).toContain("This push was not checked because OpenQodex is not installed. Run npx openqodex init to install it.");

    const legacyCfg = sandbox({ "README.md": "hello\n", ".openqodex.yaml": BLOCK_YAML });
    legacyCfg.home = s.home;
    legacyCfg.oqHome = s.oqHome;
    writeFileSync(join(legacyCfg.repo, "README.md"), "legacy-unreviewed\n");
    published(legacyCfg);
    const legacyMissing = push(legacyCfg, "origin", "main");
    expect(legacyMissing.status, legacyMissing.out).toBe(0);
    expect(legacyMissing.out).toContain("This push was not checked because OpenQodex is not installed. Run npx openqodex init to install it.");

    writeFileSync(join(plain.repo, "README.md"), "plain-after-delete\n");
    commitAll(plain.repo);
    const plainMissing = push(plain, "origin", "main");
    expect(plainMissing.status, plainMissing.out).toBe(0);
    expect(plainMissing.out).not.toContain("OpenQodex");
  }, 60_000);

  it("prints the pasteable launcher path on warn and block lines, says the push goes on when unblocked, and says stopped when blocked", () => {
    const s = sandbox({ "README.md": "hello\n", ".openqodex/config.yaml": DEFAULT_CONFIG_YAML });
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    // sandbox() puts spaces in its home dir, so launcherRunner() shell-quotes the path.
    const launcher = `'${join(s.oqHome, "bin/openqodex")}'`;

    writeFileSync(join(s.repo, "README.md"), "unreviewed-warn\n");
    published(s);
    const warned = push(s, "origin", "main");
    expect(warned.status, warned.out).toBe(0);
    expect(warned.out).toContain("The push goes on.");
    expect(warned.out).toContain(`Run ${launcher} review to review it.`);
    expect(warned.out).not.toContain("before pushing");

    const blocked = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    blocked.home = s.home;
    blocked.oqHome = s.oqHome;
    writeFileSync(join(blocked.repo, "README.md"), "unreviewed-block\n");
    published(blocked);
    const stopped = push(blocked, "origin", "main");
    expect(stopped.status).not.toBe(0);
    expect(stopped.out).toContain("Push stopped (block_on_severity: major).");
    expect(stopped.out).toContain(`Run ${launcher} review, then push again.`);

    // Agent hook (hook check) also prints the pasteable launcher path: on --no-verify (cannotTell) and on plain git push when the Git hook is off for this repo.
    const agentNoVerify = check(blocked, "git push --no-verify");
    expect(agentNoVerify.status).toBe(0);
    expect(agentNoVerify.stdout).toContain(`Run ${launcher} review and push with plain git push.`);

    git(blocked.repo, "config", "--local", "hook.openqodex.enabled", "false");
    const agentBlocked = check(blocked, "git push");
    expect(agentBlocked.status).toBe(0);
    expect(agentBlocked.stdout).toContain(`Run ${launcher} review, then push again.`);
    expect(agentBlocked.stdout).toContain("Push stopped (block_on_severity: major).");
  }, 60_000);

  it("Trap T7: --hook none silences the config hook in both the opted-out repo and a second linked worktree", () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    lockTools(s);
    // Install global config hook via another repo on the same home.
    const other = sandbox({ "README.md": "hello\n" });
    other.home = s.home;
    other.oqHome = s.oqHome;
    expect(cli(other, ["hook", "install"]).status).toBe(0);
    expect(globalConfigHook(s)).not.toBeNull();

    // Opt out `s.repo` with --hook none.
    expect(cli(s, ["init", "--yes", "--hook", "none", "--no-repo", "--agent", "claude-code"]).status).toBe(0);
    writeFileSync(join(s.repo, "README.md"), "unreviewed\n");
    published(s);
    const optOutPush = push(s, "origin", "main");
    expect(optOutPush.status, optOutPush.out).toBe(0);
    expect(optOutPush.out).not.toContain("OpenQodex");

    // Second linked worktree of `s.repo`: also silent!
    const wt = join(s.root, "wt2");
    git(s.repo, "worktree", "add", "-q", "-b", "wt-branch", wt);
    writeFileSync(join(wt, "README.md"), "wt change\n");
    commitAll(wt);
    const wtPush = spawnSync("git", ["push", "origin", "wt-branch"], { cwd: wt, env: env(s), encoding: "utf8" });
    expect(wtPush.status, `${wtPush.stdout}${wtPush.stderr}`).toBe(0);
    expect(`${wtPush.stdout}${wtPush.stderr}`).not.toContain("OpenQodex");
  }, 60_000);

  it("27. a work tree's own pre-push choice wins over a sibling work tree's --hook none, in either order", () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    lockTools(s);
    withRemote(s);
    git(s.repo, "remote", "set-head", "origin", "main");
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    expect(globalConfigHook(s)).not.toBeNull();

    // Linked work tree wt2 shares the same git common dir.
    const wt = join(s.root, "wt-opposite");
    git(s.repo, "worktree", "add", "-q", "-b", "wt-opp", wt);

    // Order 1: main repo opts out (--hook none), sibling wt2 chooses pre-push.
    expect(cli(s, ["init", "--yes", "--hook", "none", "--no-repo", "--agent", "claude-code"]).status).toBe(0);
    expect(cli(s, ["hook", "install"], { cwd: wt }).status).toBe(0);

    writeFileSync(join(s.repo, "README.md"), "main unreviewed\n");
    commitAll(s.repo);
    const mainPush = push(s, "origin", "main");
    expect(mainPush.status, mainPush.out).toBe(0);
    expect(mainPush.out).not.toContain("OpenQodex");

    writeFileSync(join(wt, "README.md"), "wt unreviewed\n");
    commitAll(wt);
    const wtPush = spawnSync("git", ["push", "origin", "wt-opp"], { cwd: wt, env: env(s), encoding: "utf8" });
    expect(wtPush.status, `${wtPush.stdout}${wtPush.stderr}`).not.toBe(0);
    expect(`${wtPush.stdout}${wtPush.stderr}`).toContain(UNREVIEWED);

    // Order 2: now flip choices: main chooses pre-push, wt2 chooses --hook none.
    expect(cli(s, ["hook", "install"]).status).toBe(0);
    expect(cli(s, ["init", "--yes", "--hook", "none", "--no-repo", "--agent", "claude-code"], { cwd: wt }).status).toBe(0);

    writeFileSync(join(s.repo, "README.md"), "main unreviewed 2\n");
    commitAll(s.repo);
    const mainBlocked = push(s, "origin", "main");
    expect(mainBlocked.status, mainBlocked.out).not.toBe(0);
    expect(mainBlocked.out).toContain(UNREVIEWED);

    const wtSilent = spawnSync("git", ["push", "origin", "wt-opp"], { cwd: wt, env: env(s), encoding: "utf8" });
    expect(wtSilent.status, `${wtSilent.stdout}${wtSilent.stderr}`).toBe(0);
    expect(`${wtSilent.stdout}${wtSilent.stderr}`).not.toContain("OpenQodex");
  }, 60_000);

  it("28. Trap T13: hook uninstall turns off only the current repository, while init --uninstall and update --rollback remove hook.openqodex.*", () => {
    // hook uninstall in repo A keeps global config hook intact for repo B.
    const a = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    withRemote(a);
    expect(cli(a, ["hook", "install"]).status).toBe(0);
    expect(globalConfigHook(a)).not.toBeNull();

    const b = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    b.home = a.home;
    b.oqHome = a.oqHome;
    withRemote(b);

    expect(cli(a, ["hook", "uninstall"]).status).toBe(0);
    // Machine-wide config hook stays installed.
    expect(globalConfigHook(a)).not.toBeNull();

    // Repo A is silenced.
    writeFileSync(join(a.repo, "README.md"), "unreviewed a\n");
    commitAll(a.repo);
    const pushA = push(a, "origin", "main");
    expect(pushA.status, pushA.out).toBe(0);
    expect(pushA.out).not.toContain("OpenQodex");

    // Repo B is still checked and blocked.
    writeFileSync(join(b.repo, "README.md"), "unreviewed b\n");
    commitAll(b.repo);
    const pushB = push(b, "origin", "main");
    expect(pushB.status, pushB.out).not.toBe(0);
    expect(pushB.out).toContain(UNREVIEWED);

    // init --uninstall removes hook.openqodex.*
    const u = sandbox();
    lockTools(u);
    expect(cli(u, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    expect(globalConfigHook(u)).not.toBeNull();
    expect(cli(u, ["init", "--yes", "--uninstall", "--agent", "claude-code"]).status).toBe(0);
    expect(globalConfigHook(u)).toBeNull();

    // update --rollback removes hook.openqodex.*
    const c = sandbox();
    lockTools(c);
    expect(cli(c, ["init", "--yes", "--agent", "claude-code"]).status).toBe(0);
    expect(globalConfigHook(c)).not.toBeNull();
    const version = (JSON.parse(readFileSync(join(BIN, "..", "..", "package.json"), "utf8")) as { version: string }).version;
    const prevDir = join(c.oqHome, "runtime", "0.29.0");
    mkdirSync(join(prevDir, "dist"), { recursive: true });
    writeFileSync(join(prevDir, "dist", "bin.js"), "process.exit(0);\n");
    writeFileSync(join(prevDir, "package.json"), JSON.stringify({ name: "openqodex", version: "0.29.0", openqodex: { agentContract: 3, configFormat: 1 } }));
    writeFileSync(join(c.oqHome, "runtime", "current"), `${version}\n0.29.0\n`);
    const rb = spawnSync("sh", [join(c.oqHome, "bin/openqodex"), "update", "--rollback"], { cwd: c.repo, env: env(c), encoding: "utf8" });
    expect(rb.status, rb.stderr).toBe(0);
    expect(globalConfigHook(c)).toBeNull();
  }, 60_000);
});

describe("Piece B7: older Git (< 2.54.0) Husky and foreign hook marked blocks", () => {
  const oldEnv = () => ({ PATH: oldGitPath() });

  it("adds and removes only the marked block in .husky/pre-push via hook install --yes and init --yes", () => {
    const original = "#!/bin/sh\necho my-husky-check\n";
    const s = sandbox({ "README.md": "hello\n", ".husky/pre-push": original });
    lockTools(s);
    const huskyPath = join(s.repo, ".husky/pre-push");
    expect(cli(s, ["hook", "install", "--yes"], { env: oldEnv() }).status).toBe(0);
    const afterInstall = readFileSync(huskyPath, "utf8");
    expect(afterInstall).toContain("echo my-husky-check");
    expect(afterInstall).toContain("# openqodex:start");
    expect(afterInstall).toContain("# openqodex:end");
    expect(afterInstall).toContain("hook pre-push");

    expect(cli(s, ["hook", "uninstall"], { env: oldEnv() }).status).toBe(0);
    expect(readFileSync(huskyPath, "utf8")).toBe(original);

    // Same through init --yes and init --uninstall (passing --hook pre-push
    // because hook uninstall above recorded the per-repo off choice).
    expect(cli(s, ["init", "--yes", "--hook", "pre-push", "--agent", "claude-code"], { env: oldEnv() }).status).toBe(0);
    expect(readFileSync(huskyPath, "utf8")).toContain("# openqodex:start");
    expect(cli(s, ["init", "--yes", "--uninstall", "--agent", "claude-code"], { env: oldEnv() }).status).toBe(0);
    expect(readFileSync(huskyPath, "utf8")).toBe(original);
  }, 60_000);

  it("appends and removes only the marked block in a foreign .git/hooks/pre-push", () => {
    const original = "#!/bin/sh\necho my-custom-hook\n";
    const s = sandbox({ "README.md": "hello\n" });
    const hookPath = join(s.repo, ".git/hooks/pre-push");
    writeFileSync(hookPath, original, { mode: 0o755 });

    expect(cli(s, ["hook", "install", "--yes"], { env: oldEnv() }).status).toBe(0);
    const afterInstall = readFileSync(hookPath, "utf8");
    expect(afterInstall).toContain("echo my-custom-hook");
    expect(afterInstall).toContain("# openqodex:start");
    expect(afterInstall).toContain("# openqodex:end");
    expect(afterInstall).toContain(join(s.oqHome, "bin/openqodex"));

    expect(cli(s, ["hook", "uninstall"], { env: oldEnv() }).status).toBe(0);
    expect(readFileSync(hookPath, "utf8")).toBe(original);
  }, 60_000);

  it("26. a foreign pre-push hook that drains stdin still lets OpenQodex check the push and still receives git's ref lines", async () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    const stdinLog = join(s.root, "foreign-stdin.txt");
    const foreign = `#!/bin/sh\ncat > '${stdinLog}'\necho foreign-ran >&2\n`;
    const hookPath = join(s.repo, ".git/hooks/pre-push");
    writeFileSync(hookPath, foreign, { mode: 0o755 });

    // Create remote with upstream tracking and commit an unreviewed change.
    writeFileSync(join(s.repo, "README.md"), "unreviewed\n");
    published(s);
    rmSync(stdinLog, { force: true });

    expect(cli(s, ["hook", "install", "--yes"], { env: oldEnv() }).status).toBe(0);

    // Unreviewed commit in blocking repo: OpenQodex sees the ref lines and stops the push.
    const blocked = push(s, "origin", "main");
    expect(blocked.status, blocked.out).not.toBe(0);
    expect(blocked.out).toContain(UNREVIEWED);
    expect(existsSync(stdinLog)).toBe(false);

    // After passing review: OpenQodex passes AND the foreign hook receives git's exact ref lines.
    await finalizedPassingReview(s.oqHome, s.repo);
    const passed = push(s, "origin", "main");
    expect(passed.status, passed.out).toBe(0);
    expect(passed.out).toContain("OpenQodex: push checked. Reviewed, 0 findings.");
    expect(passed.out).toContain("foreign-ran");
    const received = readFileSync(stdinLog, "utf8");
    const head = git(s.repo, "rev-parse", "HEAD").trim();
    expect(received).toContain(`refs/heads/main ${head}`);

    // Fail-open: deleting the launcher lets the push pass and replays stdin to the foreign hook.
    rmSync(stdinLog);
    rmSync(join(s.oqHome, "bin/openqodex"));
    writeFileSync(join(s.repo, "README.md"), "after-delete\n");
    commitAll(s.repo);
    const failOpen = push(s, "origin", "main");
    expect(failOpen.status, failOpen.out).toBe(0);
    expect(failOpen.out).toContain("foreign-ran");
    const head2 = git(s.repo, "rev-parse", "HEAD").trim();
    expect(readFileSync(stdinLog, "utf8")).toContain(`refs/heads/main ${head2}`);
  }, 60_000);

  it("Claim 6: when mktemp fails in the marked block, skips OpenQodex with one stderr line and leaves stdin intact for later hooks", () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    const stdinLog = join(s.root, "foreign-stdin-notmp.txt");
    const foreign = `#!/bin/sh\ncat > '${stdinLog}'\necho foreign-ran >&2\n`;
    const hookPath = join(s.repo, ".git/hooks/pre-push");
    writeFileSync(hookPath, foreign, { mode: 0o755 });

    writeFileSync(join(s.repo, "README.md"), "unreviewed-notmp\n");
    published(s);
    rmSync(stdinLog, { force: true });

    expect(cli(s, ["hook", "install", "--yes"], { env: oldEnv() }).status).toBe(0);

    // Point TMPDIR at a missing directory so mktemp fails inside the marked block.
    const res = spawnSync("git", ["push", "origin", "main"], {
      cwd: s.repo,
      env: { ...env(s), TMPDIR: join(s.root, "missing-tmp-dir") },
      encoding: "utf8",
    });
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
    expect(res.stderr).toContain("OpenQodex: skipped pre-push check because a temporary file could not be created.");
    expect(res.stderr).toContain("foreign-ran");
    const head = git(s.repo, "rev-parse", "HEAD").trim();
    expect(readFileSync(stdinLog, "utf8")).toContain(`refs/heads/main ${head}`);
  }, 60_000);

  it("29 & Claim 3: silences the agent hook only when Husky or Lefthook is actually wired into Git", () => {
    // Husky v9 repo with pasted v0.29 line, NOT wired into Git (core.hooksPath unset, fresh clone):
    // Git will never run .husky/pre-push, so the agent hook MUST speak (deny).
    const husky = sandbox({
      "README.md": "hello\n",
      [BLOCK]: BLOCK_YAML,
      ".husky/pre-push": 'npx -y openqodex@0.29.3 hook pre-push "$@" || [ $? -ne 1 ]\n',
    });
    writeFileSync(join(husky.repo, "README.md"), "changed\n");
    published(husky);
    expect(decision(check(husky, "git push", { env: oldEnv() }).stdout)).toBe("deny");

    // Setting core.hooksPath=.husky/_ without .husky/_/pre-push and h still does NOT silence the agent hook.
    git(husky.repo, "config", "core.hooksPath", ".husky/_");
    expect(decision(check(husky, "git push", { env: oldEnv() }).stdout)).toBe("deny");

    // Once Husky v9's executable .husky/_/pre-push and .husky/_/h are installed, Git runs Husky -> agent stays silent.
    mkdirSync(join(husky.repo, ".husky/_"), { recursive: true });
    writeFileSync(join(husky.repo, ".husky/_/pre-push"), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n', { mode: 0o755 });
    writeFileSync(join(husky.repo, ".husky/_/h"), '#!/usr/bin/env sh\nsh -e "$(dirname "$(dirname "$0")")/$(basename "$0")" "$@"\n');
    expect(check(husky, "git push", { env: oldEnv() }).stdout).toBe("");

    // HUSKY=0 disables Husky, so the agent hook speaks again.
    expect(decision(check(husky, "git push", { env: { ...oldEnv(), HUSKY: "0" } }).stdout)).toBe("deny");

    // Commented-out pasted line in wired Husky does NOT silence the agent hook.
    writeFileSync(join(husky.repo, ".husky/pre-push"), '# npx -y openqodex@0.29.3 hook pre-push "$@"\n');
    expect(decision(check(husky, "git push", { env: oldEnv() }).stdout)).toBe("deny");

    // Husky v8 (core.hooksPath=.husky): non-executable .husky/pre-push does NOT silence; executable DOES.
    git(husky.repo, "config", "core.hooksPath", ".husky");
    writeFileSync(join(husky.repo, ".husky/pre-push"), '#!/bin/sh\nnpx -y openqodex@0.29.3 hook pre-push "$@" || [ $? -ne 1 ]\n', { mode: 0o644 });
    expect(decision(check(husky, "git push", { env: oldEnv() }).stdout)).toBe("deny");
    chmodSync(join(husky.repo, ".husky/pre-push"), 0o755);
    expect(check(husky, "git push", { env: oldEnv() }).stdout).toBe("");
    expect(decision(check(husky, "git push", { env: { ...oldEnv(), HUSKY: "0" } }).stdout)).toBe("deny");

    // Lefthook repo with pasted v0.29 line under pre-push, NOT installed in .git/hooks/pre-push:
    // Git will never run Lefthook, so the agent hook MUST speak (deny).
    const lefthook = sandbox({
      "README.md": "hello\n",
      [BLOCK]: BLOCK_YAML,
      "lefthook.yml": "pre-push:\n  commands:\n    openqodex:\n      run: npx -y openqodex@0.29.3 hook pre-push || [ $? -ne 1 ]\n",
    });
    writeFileSync(join(lefthook.repo, "README.md"), "changed\n");
    published(lefthook);
    expect(decision(check(lefthook, "git push", { env: oldEnv() }).stdout)).toBe("deny");

    // A non-Lefthook .git/hooks/pre-push does NOT silence the agent hook.
    const lhHookPath = join(lefthook.repo, ".git/hooks/pre-push");
    writeFileSync(lhHookPath, "#!/bin/sh\necho unrelated\n", { mode: 0o755 });
    expect(decision(check(lefthook, "git push", { env: oldEnv() }).stdout)).toBe("deny");

    // A non-executable Lefthook hook does NOT silence the agent hook.
    const lhScript = '#!/bin/sh\ncall_lefthook run "pre-push" "$@"\n';
    writeFileSync(lhHookPath, lhScript);
    chmodSync(lhHookPath, 0o644);
    expect(decision(check(lefthook, "git push", { env: oldEnv() }).stdout)).toBe("deny");

    // Executable Lefthook hook wired into .git/hooks/pre-push silences the agent hook.
    chmodSync(lhHookPath, 0o755);
    expect(check(lefthook, "git push", { env: oldEnv() }).stdout).toBe("");

    // LEFTHOOK=0 disables Lefthook, so the agent hook speaks again.
    expect(decision(check(lefthook, "git push", { env: { ...oldEnv(), LEFTHOOK: "0" } }).stdout)).toBe("deny");

    // Lefthook with openqodex only under pre-commit does NOT silence the agent hook.
    writeFileSync(
      join(lefthook.repo, "lefthook.yml"),
      "pre-commit:\n  commands:\n    openqodex:\n      run: npx -y openqodex@0.29.3 hook pre-push || [ $? -ne 1 ]\n",
    );
    expect(decision(check(lefthook, "git push", { env: oldEnv() }).stdout)).toBe("deny");
  }, 60_000);

  it("30. matches --no-verify only on git push arguments, never on an earlier command such as git commit --no-verify", () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    writeFileSync(join(s.repo, "README.md"), "changed\n");
    published(s);
    expect(cli(s, ["hook", "install"], { env: oldEnv() }).status).toBe(0);

    // Earlier command has --no-verify, git push does not: agent hook stays silent for the git hook.
    const commitNoVerify = check(s, 'git commit --no-verify -m "wip" && git push', { env: oldEnv() });
    expect(commitNoVerify.stdout).toBe("");

    // git push itself has --no-verify: agent hook must speak because the git hook is bypassed.
    const pushNoVerify = check(s, 'git commit -m "wip" && git push --no-verify', { env: oldEnv() });
    expect(decision(pushNoVerify.stdout)).toBe("deny");
  }, 60_000);

  it("31. on any Git version, injecting a Git version below 2.54.0 selects the per-repo hook instead of the global config hook", async () => {
    const s = sandbox({ "README.md": "hello\n" });
    const guard = new Guard({ repoRoot: s.repo, gitFolders: await gitDirs(s.repo), roots: [s.oqHome] });
    // planGitHook runs in this process: let its git read the sandbox's global
    // config only. A core.hooksPath from ~/.gitconfig, the system's config or
    // a `git -c` above this run would move the hook file.
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(s.home, ".gitconfig"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_PARAMETERS", undefined);
    vi.stubEnv("GIT_CONFIG_COUNT", undefined);
    try {
      const older = await planGitHook(s.repo, emptyRecord(), s.oqHome, false, guard, { gitVersion: [2, 53, 9] });
      expect(older.configHook).toBe(false);
      expect(older.path).toBe(join(s.repo, ".git/hooks/pre-push"));
      expect(older.action.verb).toBe("create");

      // Verify the 2.54.0 boundary selects the global config hook.
      const newer = await planGitHook(s.repo, emptyRecord(), s.oqHome, false, guard, { gitVersion: [2, 54, 0] });
      expect(newer.configHook).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }

    // Also prove worktree opt-out precedence on any Git version (two worktrees, opposite choices).
    const wt = join(s.root, "wt-any-git");
    git(s.repo, "worktree", "add", "-q", "-b", "wt-any", wt);
    const rec = emptyRecord();
    rec.hookChoices.push({ repo: s.repo, hook: "none" }, { repo: wt, hook: "pre-push" });
    expect(await isRepoHookOptedOut(rec, s.repo)).toBe(true);
    expect(await isRepoHookOptedOut(rec, wt)).toBe(false);
  });

  it("32. leaves a Python pre-push hook byte-identical, prints one line naming it once, lets pushes succeed, and keeps the agent hook speaking", () => {
    const version = (JSON.parse(readFileSync(join(BIN, "..", "..", "package.json"), "utf8")) as { version: string }).version;
    const expectedCmd = `npx -y openqodex@${version} hook pre-push "$@" || [ $? -ne 1 ]`;

    // With trailing newline, via `hook install`.
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    const pyHook = "#!/usr/bin/env python3\nimport sys\nsys.exit(0)\n";
    const hookPath = join(s.repo, ".git/hooks/pre-push");
    writeFileSync(hookPath, pyHook, { mode: 0o755 });
    writeFileSync(join(s.repo, "README.md"), "unreviewed\n");
    published(s);

    const first = cli(s, ["hook", "install"], { env: oldEnv() });
    expect(first.status, first.stderr).toBe(0);
    expect(readFileSync(hookPath)).toEqual(Buffer.from(pyHook));
    const lines = first.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(hookPath);
    expect(lines[0]).toContain("another language");
    expect(lines[0]).toContain(expectedCmd);

    // Second run does not print again and still leaves the file untouched.
    const second = cli(s, ["hook", "install", "--yes"], { env: oldEnv() });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout.trim()).toBe("");
    expect(readFileSync(hookPath)).toEqual(Buffer.from(pyHook));

    // Push succeeds because the Python hook was not corrupted.
    const pushed = push(s, "origin", "main");
    expect(pushed.status, pushed.out).toBe(0);

    // Agent hook still speaks for this repository since no git hook is active.
    writeFileSync(join(s.repo, "README.md"), "unreviewed-2\n");
    commitAll(s.repo);
    expect(decision(check(s, "git push", { env: oldEnv() }).stdout)).toBe("deny");

    // Same for a Python hook with no trailing newline (via `hook install --yes`).
    const noNl = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    const pyNoNl = "#!/usr/bin/env python3\nimport sys\nsys.exit(0)";
    const noNlPath = join(noNl.repo, ".git/hooks/pre-push");
    writeFileSync(noNlPath, pyNoNl, { mode: 0o755 });
    writeFileSync(join(noNl.repo, "README.md"), "change\n");
    published(noNl);

    const rNoNl = cli(noNl, ["hook", "install", "--yes"], { env: oldEnv() });
    expect(rNoNl.status, rNoNl.stderr).toBe(0);
    expect(readFileSync(noNlPath)).toEqual(Buffer.from(pyNoNl));
    expect(rNoNl.stdout.trim().split("\n")).toHaveLength(1);
    expect(rNoNl.stdout).toContain(noNlPath);
    expect(rNoNl.stdout).toContain(expectedCmd);
    const pushedNoNl = push(noNl, "origin", "main");
    expect(pushedNoNl.status, pushedNoNl.out).toBe(0);

    // Same through `init --yes`: file stays byte-identical and second init does not repeat the note.
    const initBox = sandbox({ "README.md": "hello\n" });
    lockTools(initBox);
    const initHookPath = join(initBox.repo, ".git/hooks/pre-push");
    writeFileSync(initHookPath, pyHook, { mode: 0o755 });
    const init1 = cli(initBox, ["init", "--yes", "--agent", "claude-code"], { env: oldEnv() });
    expect(init1.status, init1.stderr).toBe(0);
    expect(readFileSync(initHookPath)).toEqual(Buffer.from(pyHook));
    expect(init1.stdout).toContain(initHookPath);
    expect(init1.stdout).toContain(expectedCmd);
    const init2 = cli(initBox, ["init", "--yes", "--agent", "claude-code"], { env: oldEnv() });
    expect(init2.status, init2.stderr).toBe(0);
    expect(init2.stdout).not.toContain("another language");
    expect(readFileSync(initHookPath)).toEqual(Buffer.from(pyHook));

    // Binary (non-text) pre-push hook is left byte-identical too.
    const binBox = sandbox({ "README.md": "hello\n" });
    const binBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
    const binPath = join(binBox.repo, ".git/hooks/pre-push");
    writeFileSync(binPath, binBytes, { mode: 0o755 });
    const binRes = cli(binBox, ["hook", "install", "--yes"], { env: oldEnv() });
    expect(binRes.status, binRes.stderr).toBe(0);
    expect(readFileSync(binPath)).toEqual(binBytes);
    expect(binRes.stdout.trim().split("\n")).toHaveLength(1);
    expect(binRes.stdout).toContain(binPath);
    expect(binRes.stdout).toContain(expectedCmd);
  }, 60_000);

  it("33. writes the marked block into a #!/bin/bash -e hook with set -euo pipefail and stays safe when TMPDIR is unset, mktemp fails, or the launcher is missing", async () => {
    const s = sandbox({ "README.md": "hello\n", [BLOCK]: BLOCK_YAML });
    const foreign = "#!/bin/bash -e\nset -euo pipefail\necho foreign-bash-ran >&2\n";
    const hookPath = join(s.repo, ".git/hooks/pre-push");
    writeFileSync(hookPath, foreign, { mode: 0o755 });
    writeFileSync(join(s.repo, "README.md"), "change-1\n");
    published(s);

    const installed = cli(s, ["hook", "install", "--yes"], { env: oldEnv() });
    expect(installed.status, installed.stderr).toBe(0);
    const afterInstall = readFileSync(hookPath, "utf8");
    expect(afterInstall.startsWith("#!/bin/bash -e\n# openqodex:start\n")).toBe(true);
    expect(afterInstall).toContain("set -euo pipefail");

    // Reviewed push succeeds and foreign hook runs, even with TMPDIR pointing to a missing dir (mktemp fails).
    await finalizedPassingReview(s.oqHome, s.repo);
    const pushed = spawnSync("git", ["push", "origin", "main"], {
      cwd: s.repo,
      env: { ...env(s), TMPDIR: join(s.root, "no-such-tmp") },
      encoding: "utf8",
    });
    expect(pushed.status, `${pushed.stdout}${pushed.stderr}`).toBe(0);
    expect(`${pushed.stdout}${pushed.stderr}`).toContain("foreign-bash-ran");

    // Reviewed push succeeds with TMPDIR unset under #!/bin/bash -eu (set -u active before the block).
    const unsetEnv = { ...env(s) };
    delete unsetEnv.TMPDIR;
    writeFileSync(hookPath, afterInstall.replace("#!/bin/bash -e\n", "#!/bin/bash -eu\n"), { mode: 0o755 });
    writeFileSync(join(s.repo, "README.md"), "change-unset\n");
    commitAll(s.repo);
    await finalizedPassingReview(s.oqHome, s.repo);
    const pushedUnset = spawnSync("git", ["push", "origin", "main"], { cwd: s.repo, env: unsetEnv, encoding: "utf8" });
    expect(pushedUnset.status, `${pushedUnset.stdout}${pushedUnset.stderr}`).toBe(0);
    expect(`${pushedUnset.stdout}${pushedUnset.stderr}`).toContain("foreign-bash-ran");
    writeFileSync(hookPath, afterInstall, { mode: 0o755 });

    // Missing launcher under #!/bin/bash -e must fail open (macOS bash 3.2 -e turns missing-path 127 into 1 without a guard).
    rmSync(join(s.oqHome, "bin/openqodex"));
    writeFileSync(join(s.repo, "README.md"), "change-2\n");
    commitAll(s.repo);
    const failOpen = push(s, "origin", "main");
    expect(failOpen.status, failOpen.out).toBe(0);
    expect(failOpen.out).toContain("foreign-bash-ran");

    // Uninstall restores the exact original bytes.
    expect(cli(s, ["hook", "uninstall"], { env: oldEnv() }).status).toBe(0);
    expect(readFileSync(hookPath, "utf8")).toBe(foreign);
  }, 60_000);

  it("34. refuses to write a marked block through a pre-push symbolic link pointing outside .git/hooks", () => {
    const s = sandbox({ "README.md": "hello\n", "scripts/pre-push": "#!/bin/sh\necho repo-script\n" });
    const target = join(s.repo, "scripts/pre-push");
    chmodSync(target, 0o755);
    const hookPath = join(s.repo, ".git/hooks/pre-push");
    symlinkSync(target, hookPath);

    const r = cli(s, ["hook", "install", "--yes"], { env: oldEnv() });
    expect(r.status).not.toBe(0);
    expect(readFileSync(target, "utf8")).toBe("#!/bin/sh\necho repo-script\n");
  }, 60_000);

  const interpreterCases: [string, Buffer | string, boolean][] = [
    ["empty file (no shebang)", "", true],
    ["plain shell without shebang", "echo ok\n", true],
    ["plain shell without shebang or trailing newline", "echo ok", true],
    ["#!/bin/sh", "#!/bin/sh\necho ok\n", true],
    ["#!/bin/sh without trailing newline", "#!/bin/sh", true],
    ["#! /bin/sh with space after #!", "#! /bin/sh\necho ok\n", true],
    ["#!/bin/sh with CRLF", "#!/bin/sh\r\necho ok\r\n", true],
    ["#!/bin/bash -e", "#!/bin/bash -e\nset -euo pipefail\n", true],
    ["#!/usr/bin/env bash", "#!/usr/bin/env bash\necho ok\n", true],
    ["#!/usr/bin/env bash with CRLF", "#!/usr/bin/env bash\r\necho ok\r\n", true],
    ["#!/usr/bin/env -S bash -eu", "#!/usr/bin/env -S bash -eu\necho ok\n", true],
    ["#!/bin/dash", "#!/bin/dash\necho ok\n", true],
    ["#!/usr/bin/env dash", "#!/usr/bin/env dash\necho ok\n", true],
    ["#!/bin/ksh", "#!/bin/ksh\necho ok\n", true],
    ["#!/usr/bin/env ksh", "#!/usr/bin/env ksh\necho ok\n", true],
    ["#!/bin/zsh", "#!/bin/zsh\necho ok\n", true],
    ["#!/usr/bin/env zsh", "#!/usr/bin/env zsh\necho ok\n", true],
    ["#!/usr/bin/env python3", "#!/usr/bin/env python3\nimport sys\n", false],
    ["#!/usr/bin/env python3 without trailing newline", "#!/usr/bin/env python3", false],
    ["#!/usr/bin/env python3 with CRLF", "#!/usr/bin/env python3\r\nimport sys\r\n", false],
    ["#!/usr/bin/env node", "#!/usr/bin/env node\nprocess.exit(0)\n", false],
    ["#!/usr/bin/env ruby", "#!/usr/bin/env ruby\nexit 0\n", false],
    ["#!/usr/bin/perl", "#!/usr/bin/perl\nexit 0;\n", false],
    ["#!/usr/bin/env fish", "#!/usr/bin/env fish\nexit 0\n", false],
    ["#!/opt/homebrew/bin/fish", "#!/opt/homebrew/bin/fish\nexit 0\n", false],
    ["#!/usr/bin/env pwsh", "#!/usr/bin/env pwsh\nexit 0\n", false],
    ["#!/usr/bin/env powershell", "#!/usr/bin/env powershell\nexit 0\n", false],
    ["#!/usr/bin/env -S python3 -u", "#!/usr/bin/env -S python3 -u\nimport sys\n", false],
    ["empty shebang #!", "#!\necho ok\n", false],
    ["env with no interpreter", "#!/usr/bin/env\n", false],
    ["ELF binary with NUL byte", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), false],
    ["Mach-O binary (invalid UTF-8)", Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), false],
    ["UTF-8 BOM before shebang", Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68, 0x0a]), false],
  ];

  it.each(interpreterCases)("35. interpreter check: %s", (_name, content, expected) => {
    expect(isPosixShellHookContent(content)).toBe(expected);
  });
});

describe("trustworthy push receipts: scratch files, excluded files, policy binding, and canceled intermediate edits", () => {
  async function writeReviewedReceipt(
    s: Sandbox,
    opts: { findings?: ReportFinding[]; base?: string; only?: ("semgrep" | "oxlint")[]; skip?: ("semgrep" | "oxlint")[] } = {},
  ): Promise<void> {
    const cfg = loadConfig(s.repo).config;
    const change = await getChange({ repoRoot: s.repo, scope: opts.base ? { base: opts.base } : {}, exclude: cfg.exclude, defaultBase: cfg.defaultBase });
    const ownersPath = join(s.repo, ".openqodex", "custom-instructions.md");
    const owners = existsSync(ownersPath) ? readFileSync(ownersPath, "utf8") : "";
    const instructions = await resolveInstructionFiles({ repoRoot: s.repo, paths: cfg.instructionsFiles ?? [], owners, source: "work tree" });
    const findings = opts.findings ?? [];
    const blocked =
      cfg.blockOnSeverity !== null &&
      findings.some((f) => {
        const order = ["info", "nitpick", "minor", "major", "critical"];
        return order.indexOf(f.severity) >= order.indexOf(cfg.blockOnSeverity!);
      });
    const report: Report = {
      ...scanReport({
        change,
        scan: { candidates: [], scanners: [], fixturesDropped: 0, secretFingerprints: [] },
        config: cfg,
      }),
      kind: "review",
      verdict: blocked ? "blocked" : "passed",
      block_on_severity: cfg.blockOnSeverity,
      findings,
      completion: { status: "complete", missing: [] } as unknown as Report["completion"],
    };
    const dir = openReportDir(s.repo, change.shortId);
    writeReportFiles(s.repo, dir, { "report.json": JSON.stringify(report) });
    const html = join(dir, "report.html");
    writeHomeReceipt(
      s.oqHome,
      s.repo,
      gateReceipt(report, "complete", relative(s.repo, dir), html, cfg, {
        change,
        policyInstructions: { instructionsHash: instructions.hash, only: opts.only, skip: opts.skip },
      }),
    );
  }

  function makeFinding(filePath: string, severity: ReportFinding["severity"] = "major"): ReportFinding {
    return {
      origin: "agent",
      severity,
      category: "bug",
      confidence: 0.9,
      file_path: filePath,
      line_number: 1,
      line_end: 1,
      title: `Defect in ${filePath}`,
      description: "Defect.",
      suggested_change: null,
      source: null,
      candidate: null,
      notes: [],
    };
  }

  function setupRemoteRepo(configYaml = BLOCK_YAML, files: Record<string, string> = { "app.ts": "export const x = 1;\n" }): Sandbox {
    const s = sandbox({ ...files, [BLOCK]: configYaml });
    const remote = tempDir("oq-hook-remote-");
    git(s.repo, "init", "-q", "--bare", remote);
    git(s.repo, "remote", "add", "origin", remote);
    const branch = git(s.repo, "symbolic-ref", "--short", "HEAD").trim();
    git(s.repo, "push", "-q", "-u", "origin", branch);
    return s;
  }

  function prePush(s: Sandbox, localRef: string, localSha: string, remoteRef: string, remoteSha: string) {
    return cli(s, ["hook", "pre-push", "origin"], { input: `${localRef} ${localSha} ${remoteRef} ${remoteSha}\n` });
  }

  it("handles clean tree, untracked scratch files, paths.exclude files, and newly committed source files", async () => {
    // 1. Clean tree -> reviewed
    const s = setupRemoteRepo("review:\n  block_on_severity: major\n  paths:\n    exclude:\n      - 'generated/**'\n");
    const remoteSha = git(s.repo, "rev-parse", "HEAD").trim();
    const branch = git(s.repo, "symbolic-ref", "--short", "HEAD").trim();
    writeFileSync(join(s.repo, "app.ts"), "export const x = 2;\n");
    commitAll(s.repo);
    const commitSha = git(s.repo, "rev-parse", "HEAD").trim();
    await writeReviewedReceipt(s);
    const cleanPush = prePush(s, `refs/heads/${branch}`, commitSha, `refs/heads/${branch}`, remoteSha);
    expect(cleanPush.status, cleanPush.stderr).toBe(0);
    expect(cleanPush.stderr).toContain("Reviewed, 0 findings.");

    // 2. 1 untracked scratch file during review, then push commits -> reviewed with untracked note
    const s2 = setupRemoteRepo();
    const base2 = git(s2.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s2.repo, "app.ts"), "export const x = 3;\n");
    commitAll(s2.repo);
    const head2 = git(s2.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s2.repo, "scratch.tmp.md"), "wip notes\n");
    await writeReviewedReceipt(s2);
    const scratchPush = prePush(s2, `refs/heads/${branch}`, head2, `refs/heads/${branch}`, base2);
    expect(scratchPush.status, scratchPush.stderr).toBe(0);
    expect(scratchPush.stderr).toContain("Reviewed, 0 findings on pushed files (1 untracked file left out of this push).");

    // 3. 1 paths.exclude file during review, then push commits -> reviewed
    const s3 = setupRemoteRepo("review:\n  block_on_severity: major\n  paths:\n    exclude:\n      - 'generated/**'\n");
    const base3 = git(s3.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s3.repo, "app.ts"), "export const x = 4;\n");
    commitAll(s3.repo);
    const head3 = git(s3.repo, "rev-parse", "HEAD").trim();
    mkdirSync(join(s3.repo, "generated"), { recursive: true });
    writeFileSync(join(s3.repo, "generated/out.js"), "console.log(1);\n");
    await writeReviewedReceipt(s3);
    const exclPush = prePush(s3, `refs/heads/${branch}`, head3, `refs/heads/${branch}`, base3);
    expect(exclPush.status, exclPush.stderr).toBe(0);
    expect(exclPush.stderr).toContain("Reviewed");

    // 4. New source file untracked during review, then git add && git commit and push -> reviewed!
    const s4 = setupRemoteRepo();
    const base4 = git(s4.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s4.repo, "new-feature.ts"), "export const y = 42;\n");
    await writeReviewedReceipt(s4);
    commitAll(s4.repo);
    const head4 = git(s4.repo, "rev-parse", "HEAD").trim();
    const newFilePush = prePush(s4, `refs/heads/${branch}`, head4, `refs/heads/${branch}`, base4);
    expect(newFilePush.status, newFilePush.stderr).toBe(0);
    expect(newFilePush.stderr).toContain("Reviewed");
  });

  it("scopes blocking to pushed files (untracked Major does not block; pushed Major still blocks) and rejects later tracked edits", async () => {
    const s = setupRemoteRepo();
    const branch = git(s.repo, "symbolic-ref", "--short", "HEAD").trim();
    const base = git(s.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s.repo, "app.ts"), "export const x = 10;\n");
    commitAll(s.repo);
    const head = git(s.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s.repo, "scratch.ts"), "eval(userInput);\n");

    // 5. Major finding in untracked scratch.ts does NOT block push of app.ts
    await writeReviewedReceipt(s, { findings: [makeFinding("scratch.ts", "major")] });
    const pass = prePush(s, `refs/heads/${branch}`, head, `refs/heads/${branch}`, base);
    expect(pass.status, pass.stderr).toBe(0);
    expect(pass.stderr).toContain("0 findings on pushed files");
    expect(pass.stderr).toContain("1 untracked file left out of this push");

    // 6. Major finding in pushed app.ts STILL blocks
    await writeReviewedReceipt(s, { findings: [makeFinding("app.ts", "major")] });
    const blocked = prePush(s, `refs/heads/${branch}`, head, `refs/heads/${branch}`, base);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("OpenQodex blocks this push");

    // 7. Later edit to tracked app.ts after clean review -> NOT reviewed (edited content)
    const s2 = setupRemoteRepo();
    const base2 = git(s2.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s2.repo, "app.ts"), "export const x = 20;\n");
    commitAll(s2.repo);
    await writeReviewedReceipt(s2);
    writeFileSync(join(s2.repo, "app.ts"), "export const x = 21;\n");
    commitAll(s2.repo);
    const editedHead = git(s2.repo, "rev-parse", "HEAD").trim();
    const editedPush = prePush(s2, `refs/heads/${branch}`, editedHead, `refs/heads/${branch}`, base2);
    expect(editedPush.status).toBe(1);
    expect(editedPush.stderr).toContain("the last review was of an earlier version");
  });

  it("rejects stricter policy changes (paths.exclude removed, disabledRules changed, instruction file changed) with policy mismatch message", async () => {
    const s = setupRemoteRepo(
      "review:\n  block_on_severity: major\n  paths:\n    exclude:\n      - 'vendor/**'\n  disabled_rules:\n    - 'ruff:E501'\n  instructions_files:\n    - 'AGENTS.md'\n",
      { "app.ts": "export const x = 1;\n", "AGENTS.md": "Rule 1: keep code clean.\n" },
    );
    const branch = git(s.repo, "symbolic-ref", "--short", "HEAD").trim();
    const base = git(s.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s.repo, "app.ts"), "export const x = 2;\n");
    commitAll(s.repo);
    const head = git(s.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s.repo, "scratch.md"), "untracked\n");
    await writeReviewedReceipt(s);

    // Same policy passes even with scratch.md present
    const ok = prePush(s, `refs/heads/${branch}`, head, `refs/heads/${branch}`, base);
    expect(ok.status, ok.stderr).toBe(0);

    // Removing paths.exclude -> policy mismatch
    writeFileSync(join(s.repo, BLOCK), "review:\n  block_on_severity: major\n  disabled_rules:\n    - 'ruff:E501'\n  instructions_files:\n    - 'AGENTS.md'\n");
    const exclRemoved = prePush(s, `refs/heads/${branch}`, head, `refs/heads/${branch}`, base);
    expect(exclRemoved.status).toBe(1);
    expect(exclRemoved.stderr).toContain("under the current review policy");

    // Changing disabled_rules -> policy mismatch
    writeFileSync(join(s.repo, BLOCK), "review:\n  block_on_severity: major\n  paths:\n    exclude:\n      - 'vendor/**'\n  instructions_files:\n    - 'AGENTS.md'\n");
    const rulesChanged = prePush(s, `refs/heads/${branch}`, head, `refs/heads/${branch}`, base);
    expect(rulesChanged.status).toBe(1);
    expect(rulesChanged.stderr).toContain("under the current review policy");

    // Restoring config but editing AGENTS.md -> policy mismatch
    writeFileSync(
      join(s.repo, BLOCK),
      "review:\n  block_on_severity: major\n  paths:\n    exclude:\n      - 'vendor/**'\n  disabled_rules:\n    - 'ruff:E501'\n  instructions_files:\n    - 'AGENTS.md'\n",
    );
    writeFileSync(join(s.repo, "AGENTS.md"), "Rule 1: keep code clean.\nRule 2: no raw SQL.\n");
    const instrChanged = prePush(s, `refs/heads/${branch}`, head, `refs/heads/${branch}`, base);
    expect(instrChanged.status).toBe(1);
    expect(instrChanged.stderr).toContain("under the current review policy");
  });

  it("refuses to credit a containing receipt when an intermediate remote commit edit was canceled", async () => {
    // Commit A: foo=v1, bar=v1
    const s = setupRemoteRepo(BLOCK_YAML, { "foo.ts": "v1\n", "bar.ts": "v1\n" });
    const branch = git(s.repo, "symbolic-ref", "--short", "HEAD").trim();
    const commitA = git(s.repo, "rev-parse", "HEAD").trim();

    // Commit B (pushed to remote): foo=v2
    writeFileSync(join(s.repo, "foo.ts"), "v2\n");
    commitAll(s.repo);
    const commitB = git(s.repo, "rev-parse", "HEAD").trim();
    git(s.repo, "push", "-q", "origin", branch);

    // Commit C: reverts foo back to v1 (canceling A->B!) and modifies bar=v2
    writeFileSync(join(s.repo, "foo.ts"), "v1\n");
    writeFileSync(join(s.repo, "bar.ts"), "v2\n");
    commitAll(s.repo);
    const commitC = git(s.repo, "rev-parse", "HEAD").trim();

    // Review measured from commit A to commit C never sees foo.ts!
    await writeReviewedReceipt(s, { base: commitA });

    // Pushing B..C includes reverting foo.ts (v2 -> v1), so A..C must NOT satisfy B..C!
    const pushBC = prePush(s, `refs/heads/${branch}`, commitC, `refs/heads/${branch}`, commitB);
    expect(pushBC.status).toBe(1);
    expect(pushBC.stderr).toContain(UNREVIEWED);
  });

  it("omits reviewed_entries gracefully when serializing it would exceed the 64 KB receipt cap", () => {
    const s = sandbox({ [BLOCK]: BLOCK_YAML });
    const hugeEntries = Array.from({ length: 600 }, (_, i) => ({
      path: `packages/very/long/nested/directory/structure/file-${String(i).padStart(4, "0")}.ts`,
      mode: "100644",
      blob: "a".repeat(40),
    }));
    const changeId = "b".repeat(64);
    writeHomeReceipt(s.oqHome, s.repo, {
      version: 1,
      change_id: changeId,
      kind: "complete",
      verdict: "passed",
      block_on_severity: "major",
      base: { ref: "main", sha: "c".repeat(40) },
      report: ".openqodex/reviews/x/report.md",
      counts: null,
      missing: null,
      written_at: new Date().toISOString(),
      reviewed_entries: hugeEntries,
    });
    const read = readHomeReceipt(s.oqHome, s.repo, changeId);
    expect(read).not.toBeNull();
    expect(read?.change_id).toBe(changeId);
    expect(read?.reviewed_entries).toBeUndefined();
  });

  it("pre-push hook distinguishes retryable, non-retryable, and legacy incomplete receipts", async () => {
    const s = setupRemoteRepo(BLOCK_YAML);
    const branch = git(s.repo, "symbolic-ref", "--short", "HEAD").trim();
    const baseSha = git(s.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(s.repo, "app.ts"), "export const x = 2;\n");
    commitAll(s.repo);
    const headSha = git(s.repo, "rev-parse", "HEAD").trim();

    const cfg = loadConfig(s.repo).config;
    const change = await getChange({ repoRoot: s.repo, scope: { base: baseSha }, exclude: cfg.exclude, defaultBase: cfg.defaultBase });
    const dir = openReportDir(s.repo, change.shortId);
    const html = join(dir, "report.html");
    const makeIncompleteReport = (completion: Record<string, unknown>): Report => ({
      ...scanReport({ change, scan: { candidates: [], scanners: [], fixturesDropped: 0, secretFingerprints: [] }, config: cfg }),
      kind: "review",
      verdict: "incomplete",
      block_on_severity: cfg.blockOnSeverity,
      completion: { status: "incomplete", ...completion } as unknown as Report["completion"],
    });

    // 1. Retryable incomplete review (timeout): rerun may help.
    const retryableReceipt = gateReceipt(makeIncompleteReport({ missing: ["the reviewer timed out and was stopped"] }), "incomplete", relative(s.repo, dir), html, cfg, { change });
    writeHomeReceipt(s.oqHome, s.repo, retryableReceipt);
    expect(readHomeReceipt(s.oqHome, s.repo, change.id)?.retryable).toBe(true);
    const retryPush = prePush(s, `refs/heads/${branch}`, headSha, `refs/heads/${branch}`, baseSha);
    expect(retryPush.status).toBe(0);
    expect(retryPush.stderr).toContain("A rerun may help:");

    // 2. Non-retryable incomplete review (boundary breach): rerun will not help.
    const nonRetryableReceipt = gateReceipt(makeIncompleteReport({ boundary: true, missing: ["the reviewer left its boundary"] }), "incomplete", relative(s.repo, dir), html, cfg, { change });
    writeHomeReceipt(s.oqHome, s.repo, nonRetryableReceipt);
    expect(readHomeReceipt(s.oqHome, s.repo, change.id)?.retryable).toBe(false);
    const nonRetryPush = prePush(s, `refs/heads/${branch}`, headSha, `refs/heads/${branch}`, baseSha);
    expect(nonRetryPush.status).toBe(0);
    expect(nonRetryPush.stderr).toContain("A rerun will not help until this is fixed.");
    expect(nonRetryPush.stderr).not.toContain("A rerun may help");

    // 3. Backwards compatibility: older incomplete receipt without retryable.
    const legacyReceipt = { ...retryableReceipt };
    delete legacyReceipt.retryable;
    writeHomeReceipt(s.oqHome, s.repo, legacyReceipt);
    const readLegacy = readHomeReceipt(s.oqHome, s.repo, change.id);
    expect(readLegacy).not.toBeNull();
    expect(readLegacy?.retryable).toBeUndefined();
    const legacyPush = prePush(s, `refs/heads/${branch}`, headSha, `refs/heads/${branch}`, baseSha);
    expect(legacyPush.status).toBe(0);
    expect(legacyPush.stderr).toContain("was incomplete");
    expect(legacyPush.stderr).toContain("To finish it,");
  });
});
