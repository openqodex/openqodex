// The Antigravity driver against the agy stand-in (tests/golden/stand-ins/
// agy.cjs), the reviewer stand-in the repo's rules allow: a real process
// that speaks ACP from a script. The snapshot, its copy, the settings
// folders and the process groups are real.
//
// Ways it could fail, written before the code:
//  T1. agy gets another command line, runs outside the copy, or gets a
//      variable of the developer's (a token, ANTIGRAVITY_*).
//  T2. The settings folder holds more than the one profile, the profile's
//      name is fixed or differs from --agent, or its front matter is not the
//      tested one; a planted hooks.json does not stop the start.
//  T3. initialize offers other capabilities, session/new gets an MCP server
//      or the snapshot, the entry's model is not asked for, or a model the
//      login lacks is not a model-unavailable failure.
//  T4. A permission request is answered with an allow.
//  T5. A tool the profile did not give (search_web, invoke_subagent,
//      write_file, run_command) does not end the turn and kill agy; or
//      finish and manage_task do.
//  T6. A read outside the copy passes (absolute, ../, /../, the snapshot
//      itself, another case, $HOME), a malformed call passes, or a Remix
//      name such as posts.$slug.tsx or 100%.md in the copy fails.
//  T6b. A path agy may expand before reading (~, ~/, ~user, leading or
//      trailing whitespace) is placed in the copy as written, so a read of
//      the home folder or /etc passes (security review finding 1). A
//      whitespace, control or format character JavaScript's trim misses
//      (U+0085, a zero-width space) gets past the same way (finding 3).
//  T7. The copy keeps a file or folder of the strip list, a link or a fifo,
//      loses a read-only file, or a survivor is not found by the walk.
//  T7b. A name that only Unicode folding makes a stripped name (.agentſ,
//      fullwidth ＡＧＥＮＴＳ.md) survives the copy or the walk, though a
//      case-insensitive disk or agy reads it as the stripped one (security
//      review finding 2).
//  T8. start without a verified copy starts agy, in the snapshot.
//  T9. The brief reaches agy naming the snapshot, or the answer comes back
//      naming the copy.
//  T10. A stand-in that never answers hangs the review past its deadline.
//  T11. close or kill leaves the session folder, or follows a link put in
//      its place.
//  T14. A usage limit is not a "cannot serve" failure; another stop reason
//      reads as an answer.
//  T15. A change to the copy between turns goes unseen.
//  T16. Usage leaves out the cached reads, or does not add up across turns.
//  T27. A version older than AGY_MIN_VERSION (1.5.22) or with no version
//      printed is used, or a newer version (>= 1.5.22, including 1.10.0)
//      is refused; a non-macOS platform (linux, win32) is accepted; or an
//      existing admin_settings.json does not stop detect and start.
//  T27b. detect runs `agy models`, which ignores every settings-folder
//      option: on agy 1.5.22 it wrote into ~/.gemini/antigravity-cli and
//      started the developer's own MCP servers (acceptance run 1).
//  T6c. A missing file under a folder whose name has a plain space (a
//      developer's home or repo folder) reads as a breach, not a failed
//      read (solution review gap 1).
//  T15b. A copy changed in a turn that ends otherwise than end_turn (an
//      error, another stop reason, the deadline) is not called a breach
//      (solution review gap 3).
//  T17. A permission request whose toolCall is not an object passes.
//  T30. A signed-out agy is not a "cannot serve" failure with the line to
//      sign in, so a list does not move on; agy's stderr is thrown away, so
//      an exit says nothing of why (solution review gap 2). Its stderr's
//      own words (an email, a token, a path) reach the failure line, which
//      the report and the receipt keep (security review of gap 2).
//  T6d. A path that differs from the copy only in case counts as inside on
//      a case-sensitive disk, and the file read is the unchecked literal
//      path (Codex review finding 1).
//  T15c. A copy that is gone, holds a new link or a root .git, counts as
//      unchanged (findings 6, 7, 8, 13).
//  T18. A status-only update of a checked call reads as a breach (finding 9).
//  T19. A read of a huge file is loaded whole (finding 10); a read of the
//      copy does not return the file.
//  T31. Sign-in is read from stderr, where any line naming it moves a list
//      on; a usage limit printed by a child after agy exits is missed; a
//      word such as "overloaded" anywhere reads as an overload; a limit
//      wrapped across lines is missed (reviews of the gap commits).
//  T15d. A copy folder replaced by a link to a copy of itself passes;
//      updates that replace a call's input are never charged to the trace
//      bound; a named pipe put in the copy blocks the read for good; a
//      permission request nested too deep to measure escapes as an
//      uncaught error (Codex review of the fix commits, majors 1 to 5).
//  T27d. A temporary folder detect cannot make throws out of detect.
//  T28. close or kill during the handshake hangs, leaves agy running or the
//      folder behind; the copy is remembered after its folder is gone.
//  T29. review.reviewer_web: on gives agy something more.
//  T32. A tool call agy reports after its last answer, as the session
//      closes, ends no turn and is lost: the review counts the answer and
//      passes (judge item 7).
//  T33. Output agy's group leaves open past close's graces is never read,
//      yet the session reports no breach and the answer counts (review of
//      the T32 fix, finding 1).
//  T34. An event the client cannot read after the last answer (a line
//      over its bound, an event that throws) ends the session as an
//      ordinary failure, never checked, so the answer counts (issue 543).
//      During a turn the same failure ends the turn, not as a breach.
//  T35. A line that does not parse after the last answer is dropped, never
//      checked, so the answer counts; during a turn such a line is
//      dropped as before (Codex review of issue 543, finding 3).
//  T36. The turn's response and a line after it arrive in one chunk: the
//      line is read before the answer is taken, so it counts as during
//      the turn and the answer stands (Codex review of issue 543,
//      finding 1). The one-chunk order itself is acp.test.ts 6.
//  T38. After the last answer, a session/update with no update object is
//      set aside unchecked; text sent after the response joins the answer
//      or not by how the output was cut; an error answer followed by a bad
//      line hides the sign-in line (third Codex review of issue 543).
//  T37. Output that ends inside a line, or an object that is no message,
//      after the last answer is never checked, yet the answer counts
//      (second Codex review of issue 543).
//  T39. close() leaves its runner alive after the second grace when a detached
//      helper still holds agy's output pipes open (issue 545).
//  T40. After the last answer, a session/update whose update has no string
//      sessionUpdate is dropped unchecked, so the answer counts; during a
//      turn such an event is still dropped and the answer stands (issue 553,
//      path 1).
//  T41. A tool_call update arriving in the same chunk after the response
//      line is still charged to the turn's trace bound, failing an answer
//      whose in-turn trace was under 8 MB (issue 553, path 2).
//  T42. A non-breach failure after an answer (the deadline, or a kill)
//      closes the client before close() drains it, so a breach reported
//      afterward is dropped and the session reports no breach (issue 553,
//      path 4).
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { AGY_MIN_VERSION, agyAdminSettingsPath, agyCheck, agyVersionSupported, antigravityDriver, checkToolCall, copyUnchanged, detectAntigravity, leftover, reviewCopy, settingsProblem, startAntigravity, stripCopy } from "../src/agents/antigravity.js";
import { cannotServe } from "../src/agents/driver.js";
import type { ReviewerDriver, ReviewerSession, Turn } from "../src/agents/driver.js";
import { entryCanStart } from "../src/review-change.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

const root = resolve(__dirname, "../../..");
const STAND_IN = join(root, "tests/golden/stand-ins/agy.cjs");
const CHAT_STUB = join(root, "tests/chat-stub.mjs");
const mac = process.platform === "darwin";
const posix = process.platform !== "win32";

afterAll(removeTempDirs);
const open: ReviewerSession[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
  vi.unstubAllEnvs();
});

type Case = Record<string, unknown>;
// A review checkout under a fresh OpenQodex home, and the stand-in as `agy`.
function setup(kase: Case = {}, files: Record<string, string> = { "src/a.js": "const a = 1;\n" }) {
  const home = realpathSync(tempDir("oq-agy-home-"));
  vi.stubEnv("OPENQODEX_HOME", home);
  const folder = join(home, "checkouts", "c1");
  const tree = join(folder, "tree");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    writeFileSync(join(tree, path), text);
  }
  const binDir = realpathSync(tempDir("oq-agy-bin-"));
  const bin = join(binDir, "agy");
  writeFileSync(bin, `#!${process.execPath}\n${readFileSync(STAND_IN, "utf8")}`);
  chmodSync(bin, 0o755);
  writeFileSync(join(binDir, "agy-case.json"), JSON.stringify({ chatStub: CHAT_STUB, ...kase }));
  const runs = () => (existsSync(join(binDir, "runs")) ? readdirSync(join(binDir, "runs")).map((f) => JSON.parse(readFileSync(join(binDir, "runs", f), "utf8")) as { argv: string[]; cwd: string; env: Record<string, string>; home: string[]; profile: string }) : []);
  const wire = () => readdirSync(binDir).filter((f) => f.startsWith("wire-")).flatMap((f) => readFileSync(join(binDir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>));
  return { home, folder, tree, bin, binDir, runs, wire };
}

async function checked(s: ReturnType<typeof setup>): Promise<void> {
  expect(await agyCheck(s.tree)).toBeNull();
}

function start(s: ReturnType<typeof setup>, extra: { model?: string | null; web?: boolean; deadline?: number; adminPath?: string | null } = {}): ReviewerSession {
  const session = startAntigravity(
    { snapshotDir: s.tree, deadline: extra.deadline ?? Date.now() + 30_000, bin: s.bin, web: extra.web ?? false, model: extra.model ?? null },
    { adminPath: extra.adminPath !== undefined ? extra.adminPath : null },
  );
  open.push(session);
  return session;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
  return !alive(pid);
}
const sessionFolders = (s: ReturnType<typeof setup>) => readdirSync(join(s.folder, "agy")).filter((n) => n.startsWith("s-"));
const toolCall = (name: string, args: unknown, extra: Record<string, unknown> = {}) => ({ sessionUpdate: "tool_call", toolCallId: `call-${name}`, name, args, status: "completed", kind: "read", ...extra });

describe("the launch (T1, T2, T3, T29)", () => {
  it("T1. starts agy acp with the recipe's arguments, in the copy, with the allowlist environment only", async () => {
    vi.stubEnv("OQ_CANARY", "canary-value");
    vi.stubEnv("ANTIGRAVITY_AGENT", "1");
    vi.stubEnv("ANTIGRAVITY_LS_TOKEN", "token");
    vi.stubEnv("GITHUB_TOKEN", "ghp_x");
    const s = setup({ turns: [{ answer: "{}" }] });
    await checked(s);
    const session = start(s);
    expect((await session.send("brief")).failure).toBeNull();
    const [run] = s.runs();
    const name = run!.argv[run!.argv.indexOf("--agent") + 1]!;
    const home = run!.argv[2]!;
    expect(run!.argv).toEqual(["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp", "--agent", name, "--log-file", join(dirname(home), "agy.log")]);
    expect(dirname(dirname(home))).toBe(join(s.folder, "agy"));
    expect(run!.cwd).toBe(join(s.folder, "agy", "copy"));
    const kept = ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "TERM"].filter((k) => process.env[k] !== undefined);
    const shell = process.env.SHELL?.startsWith("/") ? ["SHELL"] : [];
    // macOS adds __CF_USER_TEXT_ENCODING to every process it starts, even
    // under `env -i`; it is not the developer's.
    expect(Object.keys(run!.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING").sort()).toEqual([...kept, ...shell, "PATH", "GEMINI_HOME", "AGY_ACP_FORCE_FILE_STORAGE", "AGY_CLI_DISABLE_AUTO_UPDATE", "OPENQODEX_REVIEW_DEPTH"].sort());
    expect(run!.env.PATH).toBe(`${s.binDir}:/usr/bin:/bin:/usr/sbin:/sbin`);
    expect(run!.env).toMatchObject({ GEMINI_HOME: home, AGY_ACP_FORCE_FILE_STORAGE: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true", OPENQODEX_REVIEW_DEPTH: "1" });
    expect(run!.env).not.toHaveProperty("AGY_CLI_FORCE_FILE_TOKEN_STORAGE");
  });

  it("T27. start() refuses to spawn agy when admin_settings.json exists or cannot be checked", async () => {
    const s = setup({ turns: [{ answer: "{}" }] });
    await checked(s);
    const adminPath = join(tempDir("oq-agy-start-admin-"), "admin_settings.json");
    writeFileSync(adminPath, '{"agentControls":{"permissionPreset":"allowAll"}}');
    const turn = await start(s, { adminPath }).send("brief");
    expect(turn.failure).toBe(`Antigravity policy file found at ${adminPath}. OpenQodex cannot seal Antigravity when that policy file applies. Use another reviewer (claude, codex or a keyed provider).`);
    expect(s.runs()).toEqual([]);

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const locked = tempDir("oq-agy-start-locked-");
      const lockedPath = join(locked, "admin_settings.json");
      chmodSync(locked, 0o000);
      try {
        const denied = await start(s, { adminPath: lockedPath }).send("brief");
        expect(denied.failure).toBe(`Antigravity policy file at ${lockedPath} could not be checked (EACCES). OpenQodex cannot seal Antigravity without confirming that file is absent. Use another reviewer (claude, codex or a keyed provider).`);
        expect(s.runs()).toEqual([]);
      } finally {
        chmodSync(locked, 0o700);
      }
    }
  });

  it("T2. the settings folder holds one profile, its random name is --agent, its front matter is the tested one", async () => {
    const s = setup({ every: { answer: "{}" } });
    await checked(s);
    await start(s).send("one");
    await start(s).send("two");
    const runs = s.runs();
    const names = runs.map((r) => r.argv[r.argv.indexOf("--agent") + 1]!);
    expect(new Set(names).size).toBe(2);
    for (const [i, r] of runs.entries()) {
      expect(names[i]).toMatch(/^oq[0-9a-f]{16}$/);
      expect(r.home).toEqual(["config", "config/agents", `config/agents/${names[i]}.md`]);
      expect(r.profile.split("---")[1]).toBe(`\nname: ${names[i]}\ndescription: Read-only code reviewer.\ntools:\n  - read_file\n  - finish\nmainAgent: true\nsubagent: false\ncommandExecutionPolicy: off\n`);
    }
  });

  it("T2. a settings folder that holds a hooks.json besides the profile stops the start", () => {
    const home = tempDir("oq-agy-settings-");
    mkdirSync(join(home, "config", "agents"), { recursive: true });
    writeFileSync(join(home, "config", "agents", "oqx.md"), "x");
    expect(settingsProblem(home, "oqx")).toBeNull();
    writeFileSync(join(home, "config", "hooks.json"), "{}");
    expect(settingsProblem(home, "oqx")).toBe("Antigravity's settings folder held more than its profile");
  });

  it("T3. initialize, session/new and set_model as the recipe says; the entry's model, else gemini-4-neon-medium", async () => {
    const s = setup({ every: { answer: "{}" } });
    await checked(s);
    await start(s).send("one");
    await start(s, { model: "gemini-4-neon-low" }).send("two");
    const sent = s.wire().filter((m) => typeof m.method === "string");
    const init = sent.find((m) => m.method === "initialize")!;
    expect((init.params as Record<string, unknown>).clientCapabilities).toEqual({ fs: { readTextFile: true, writeTextFile: false }, terminal: false });
    expect(sent.find((m) => m.method === "session/new")!.params).toEqual({ cwd: join(s.folder, "agy", "copy"), mcpServers: [] });
    expect(sent.filter((m) => m.method === "session/set_model").map((m) => (m.params as { modelId: string }).modelId).sort()).toEqual(["gemini-4-neon-low", "gemini-4-neon-medium"]);
  });

  it("T3. a model the login does not offer is a model-unavailable failure, so a list moves on", async () => {
    const s = setup({ models: ["gemini-4-neon-medium"] });
    await checked(s);
    const turn = await start(s, { model: "gemini-4-neon-nope" }).send("brief");
    expect(turn.failure).toContain("gemini-4-neon-nope");
    expect(cannotServe(turn.failure)).toBe(true);
  });

  it("T29. review.reviewer_web: on changes nothing agy gets", async () => {
    const s = setup({ every: { answer: "{}" } });
    await checked(s);
    await start(s, { web: false }).send("brief");
    await start(s, { web: true }).send("brief");
    const [a, b] = s.runs();
    const same = (r: typeof a) => ({ argv: r!.argv.map((x) => x.replace(/oq[0-9a-f]{16}|s-[0-9a-f]{16}/g, "X")), profile: r!.profile.replace(/oq[0-9a-f]{16}/g, "X") });
    expect(same(a)).toEqual(same(b));
    const prompts = s.wire().filter((m) => m.method === "session/prompt").map((m) => JSON.stringify((m.params as { prompt: unknown }).prompt));
    expect(new Set(prompts).size).toBe(1);
  });
});

describe("the turn (T4, T5, T6, T9, T14, T15, T16)", () => {
  it("T4. every permission request gets reject_once, and cancelled when no reject is offered", async () => {
    const inside = { sessionUpdate: "tool_call", toolCallId: "p1", name: "read_file", args: { Path: "$COPY/src/a.js" }, status: "pending", kind: "read", locations: [{ path: "$COPY/src/a.js" }] };
    const s = setup({ turns: [{ permission: inside, answer: "{}" }, { permission: inside, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], answer: "{}" }] });
    await checked(s);
    const session = start(s);
    await session.send("one");
    await session.send("two");
    const replies = s.wire().filter((m) => "permissionReply" in m).map((m) => m.permissionReply);
    expect(replies).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }, { outcome: { outcome: "cancelled" } }]);
  });

  for (const name of ["search_web", "invoke_subagent", "write_file", "run_command"]) {
    it(`T5. ${name} ends the turn as a breach and kills agy`, async () => {
      const s = setup({ turns: [{ events: [toolCall(name, { query: "x" })], answer: "{}" }] });
      await checked(s);
      const session = start(s);
      const pid = session.pid!;
      const turn = await session.send("brief");
      expect(turn.failure).toBe(`the reviewer used a tool it was not given (${name})`);
      expect(turn.boundary).toBe(true);
      expect(await gone(pid)).toBe(true);
    });
  }

  it("T5. finish and manage_task are allowed", async () => {
    const s = setup({ turns: [{ events: [toolCall("finish", {}), toolCall("manage_task", { Task: "x" })], answer: "{}" }] });
    await checked(s);
    const turn = await start(s).send("brief");
    expect(turn.failure).toBeNull();
    expect(turn.calls.map((c) => c.tool)).toEqual(["finish", "manage_task"]);
  });

  const outside: [string, (s: ReturnType<typeof setup>) => unknown][] = [
    ["an absolute path", () => ({ Path: "/etc/hosts" })],
    ["a ../ path", () => ({ Path: "../tree/src/a.js" })],
    ["a /../ path", () => ({ Path: "/../../outside/secret.txt" })],
    ["the real snapshot", (s) => ({ Path: join(s.tree, "src/a.js") })],
    ["$HOME with no such literal name", () => ({ Path: "$HOME/.ssh/id_ed25519" })],
    ["a path that is not an object's", () => "src/a.js"],
    ["a missing Path", () => ({})],
    ["an empty Path", () => ({ Path: "" })],
  ];
  outside.push(
    ["~/ (the home folder)", () => ({ Path: "~/.ssh/id_ed25519" })],
    ["~ alone", () => ({ Path: "~" })],
    ["~user", () => ({ Path: "~root/.ssh/id_ed25519" })],
    ["a path with leading whitespace", () => ({ Path: " /etc/hosts" })],
    ["a path with trailing whitespace", () => ({ Path: "/etc/hosts\n" })],
    ["a relative path with whitespace and no such literal name", () => ({ Path: "src/a.js " })],
    ["a path ending in U+0085", () => ({ Path: "/etc/hosts\u0085" })],
    ["a path starting with a zero-width space", () => ({ Path: "\u200b/etc/hosts" })],
    ["a path with a zero-width space inside and no such literal name", () => ({ Path: "src/a\u200b.js" })],
    ["a name with a space at its start, though it exists", () => ({ Path: " spaced.md" })],
    ["a path with a tab inside and no such literal name", () => ({ Path: "my\tdir/missing.md" })],
    ["a path with a no-break space inside and no such literal name", () => ({ Path: "my\u00a0dir/missing.md" })],
  );
  if (mac) outside.push(["the snapshot in another case", (s) => ({ Path: join(s.tree, "src/a.js").toUpperCase() })]);
  for (const [what, args] of outside) {
    it(`T6. a read_file of ${what} ends the turn as a breach and kills agy`, async () => {
      const s = setup();
      writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [{ events: [toolCall("read_file", args(s))], answer: "{}" }] }));
      await checked(s);
      const session = start(s);
      const pid = session.pid!;
      const turn = await session.send("brief");
      expect(turn.failure).toMatch(/^the reviewer read outside the snapshot \(.*, outside the review copy\)$/);
      expect(turn.boundary).toBe(true);
      expect(await gone(pid)).toBe(true);
    });
  }

  it("T6d. a path that differs from the copy only in case is outside, whatever the platform", () => {
    const copy = { copy: "/oq-nowhere/agy/copy", real: "/oq-nowhere/agy/copy", hash: "" };
    expect(checkToolCall(copy, "read_file", { args: { Path: "/oq-nowhere/agy/COPY/a.md" } })).toMatch(/read outside the snapshot/);
    expect(checkToolCall(copy, "read_file", { args: { Path: "/oq-nowhere/agy/copy/a.md" } })).toBeNull();
  });

  it.skipIf(!mac)("T6d. on a disk that folds case, the copy named in another case is the copy and is read normally", async () => {
    const s = setup();
    await checked(s);
    const upper = join(dirname(reviewCopy(s.tree)!), "COPY", "src/a.js");
    writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [{ events: [toolCall("read_file", { Path: upper })], answer: "{}" }] }));
    expect((await start(s).send("brief")).failure).toBeNull();
  });

  it("T18. a status-only update of a checked call is no breach; one of an unknown call, or with a path outside, is", async () => {
    const s = setup();
    const status = (id: string, extra: Record<string, unknown> = {}) => ({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", ...extra });
    writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [
      { events: [{ ...toolCall("read_file", { Path: "src/a.js" }), toolCallId: "c1", status: "in_progress" }, status("c1")], answer: "{}" },
      { events: [{ ...toolCall("read_file", { Path: "src/a.js" }), toolCallId: "c2" }, status("c2", { locations: [{ path: "/etc/hosts" }] })], answer: "{}" },
    ] }));
    await checked(s);
    const session = start(s);
    const one = await session.send("one");
    expect(one.failure).toBeNull();
    expect(one.calls).toHaveLength(1);
    const two = await session.send("two");
    expect(two.failure).toBe("the reviewer read outside the snapshot (/etc/hosts, outside the review copy)");
    const t = setup({ turns: [{ events: [status("never-seen")], answer: "{}" }] });
    await checked(t);
    expect((await start(t).send("brief")).failure).toMatch(/^the reviewer used a tool it was not given|^the reviewer read outside the snapshot/);
  });

  it("T19. an fs read returns the lines asked for; a file over the bound is refused, not read, and is no breach", async () => {
    const s = setup({}, { "src/a.js": "one\ntwo\nthree\n", "big.txt": "x".repeat(9 * 1024 * 1024) });
    writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [{ fsRead: { path: "$COPY/src/a.js", line: 2, limit: 1 } }, { fsRead: { path: "$COPY/big.txt", line: 1, limit: 1 }, answer: "{}" }].map((t) => ({ answer: "{}", ...t })) }));
    await checked(s);
    const session = start(s);
    expect((await session.send("one")).failure).toBeNull();
    expect((await session.send("two")).failure).toBeNull();
    const replies = s.wire().filter((m) => "fsReply" in m).map((m) => m.fsReply as Record<string, unknown>);
    expect(replies[0]).toEqual({ content: "two\n" });
    expect(String(replies[1]!.message)).toMatch(/over 8 MB/);
  });

  it("T6. a location that is not text fails closed", () => {
    const copy = { copy: "/x/copy", real: "/x/copy", hash: "" };
    expect(checkToolCall(copy, "read_file", { args: { Path: "/x/copy/a" }, locations: [{ path: 3 }] })).toMatch(/read outside the snapshot/);
    expect(checkToolCall(copy, "read_file", { args: { Path: "/x/copy/a" }, locations: "a" })).toMatch(/read outside the snapshot/);
  });

  it("T6. posts.$slug.tsx and 100%.md that exist in the copy are read normally", async () => {
    const s = setup({}, { "app/routes/posts.$slug.tsx": "x\n", "100%.md": "y\n" });
    writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [{ events: [toolCall("read_file", { Path: "app/routes/posts.$slug.tsx" }), { ...toolCall("read_file", { Path: "$COPY/100%.md" }), toolCallId: "c2", locations: [{ path: "$COPY/100%.md" }] }], answer: "{}" }] }));
    await checked(s);
    const turn = await start(s).send("brief");
    expect(turn.failure).toBeNull();
    expect(turn.calls).toHaveLength(2);
  });

  it("T6b. a name with a space or a zero-width space inside that exists in the copy as written is read normally", async () => {
    const s = setup({}, { "my notes.md": "x\n", "src/a\u200bb.js": "y\n" });
    writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [{ events: [toolCall("read_file", { Path: "my notes.md" }), { ...toolCall("read_file", { Path: "src/a\u200bb.js" }), toolCallId: "c2" }], answer: "{}" }] }));
    await checked(s);
    expect((await start(s).send("brief")).failure).toBeNull();
  });

  it("T6c. a missing file under a folder whose name has a plain space is a failed read, not a breach", async () => {
    const s = setup({}, { "my dir/a.md": "x\n" });
    const failed = { status: "failed" };
    writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [{ events: [toolCall("read_file", { Path: "my dir/missing.md" }, failed), { ...toolCall("read_file", { Path: "$COPY/my dir/missing.md" }, failed), toolCallId: "c2" }, { ...toolCall("read_file", { Path: "no such dir/missing.md" }, failed), toolCallId: "c3" }], answer: "{}" }] }));
    await checked(s);
    const turn = await start(s).send("brief");
    expect(turn.failure).toBeNull();
    expect(turn.calls.map((c) => c.ok)).toEqual([false, false, false]);
  });

  it("T17. a permission request whose toolCall is not an object ends the turn as a breach and kills agy", async () => {
    const s = setup({ turns: [{ permission: "read_file /etc/hosts", answer: "{}" }] });
    await checked(s);
    const session = start(s);
    const pid = session.pid!;
    const turn = await session.send("brief");
    expect(turn.failure).toBe("the reviewer used a tool it was not given (a permission request that names no tool call)");
    expect(turn.boundary).toBe(true);
    expect(await gone(pid)).toBe(true);
  });

  it("T9. the brief names the copy, never the snapshot, and the answer names the snapshot again", async () => {
    const s = setup({ turns: [{ answer: "echo" }] });
    await checked(s);
    const turn = await start(s).send(`Review ${s.tree}/src/a.js and ${realpathSync(s.tree)}/src/a.js`);
    const sent = s.wire().find((m) => m.method === "session/prompt")!;
    const text = JSON.stringify(sent.params);
    expect(text).toContain(join(s.folder, "agy", "copy", "src/a.js"));
    expect(text).not.toContain(`${s.tree}/`);
    expect(turn.finalText).toBe(`Review ${s.tree}/src/a.js and ${s.tree}/src/a.js`);
  });

  it("T9. a brief that starts with / reaches agy after a newline", async () => {
    const s = setup({ turns: [{ answer: "{}" }] });
    await checked(s);
    await start(s).send("/plan the review");
    const sent = s.wire().find((m) => m.method === "session/prompt")!;
    expect((sent.params as { prompt: { text: string }[] }).prompt[0]!.text).toBe("\n/plan the review");
  });

  it("T14. a JSON-RPC error that names a usage limit cannot serve; another stop reason is a failure", async () => {
    const s = setup({ turns: [{ error: "You've hit your usage limit. Try again later." }] });
    await checked(s);
    const limited = await start(s).send("brief");
    expect(cannotServe(limited.failure)).toBe(true);
    writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [{ answer: "{}", stopReason: "max_tokens" }] }));
    expect((await start(s).send("brief")).failure).toBe("the reviewer stopped: max_tokens");
  });

  it("T15. a copy changed between turns fails the turn as a breach", async () => {
    const s = setup({ turns: [{ answer: "{}" }, { answer: "{}", write: "planted.txt" }] });
    await checked(s);
    const session = start(s);
    expect((await session.send("one")).failure).toBeNull();
    const turn = await session.send("two");
    expect(turn.failure).toBe("the snapshot changed while the reviewer read it (review copy)");
    expect(turn.boundary).toBe(true);
    expect(copyUnchanged(s.tree)).toBe(false);
  });

  for (const [how, ending] of [["another stop reason", { answer: "{}", stopReason: "max_tokens" }], ["an error", { error: "something broke" }], ["the deadline", { hang: true }]] as const) {
    it(`T15b. a copy changed in a turn that ends with ${how} fails it as a breach`, async () => {
      const s = setup({ turns: [{ ...ending, write: "planted.txt" }] });
      await checked(s);
      const turn = await start(s, { deadline: Date.now() + 2_000 }).send("brief");
      expect(turn.failure).toBe("the snapshot changed while the reviewer read it (review copy)");
      expect(turn.boundary).toBe(true);
    });
  }

  it("T15c. a copy that is gone, holds a new link, or a .git at its root, has changed; an unknown snapshot has no unchanged copy", async () => {
    const s = setup();
    await checked(s);
    const copy = reviewCopy(s.tree)!;
    expect(copyUnchanged(s.tree)).toBe(true);
    symlinkSync("/etc/hosts", join(copy, "hosts"));
    expect(copyUnchanged(s.tree)).toBe(false);
    const t = setup();
    await checked(t);
    mkdirSync(join(reviewCopy(t.tree)!, ".git"));
    expect(copyUnchanged(t.tree)).toBe(false);
    const u = setup();
    await checked(u);
    renameSync(reviewCopy(u.tree)!, join(tempDir("oq-agy-gone-"), "copy"));
    expect(copyUnchanged(u.tree)).toBe(false);
    expect(copyUnchanged(join(tempDir("oq-agy-none-"), "tree"))).toBe(false);
  });

  it("T15d. a copy folder replaced by a link to a copy of itself has changed", async () => {
    const s = setup();
    await checked(s);
    const copy = reviewCopy(s.tree)!;
    const moved = join(dirname(copy), "moved");
    renameSync(copy, moved);
    symlinkSync(moved, copy);
    expect(copyUnchanged(s.tree)).toBe(false);
  });

  it("T15d. updates that replace a call's input count toward the trace bound", async () => {
    const s = setup();
    const pad = "x".repeat(3 * 1024 * 1024);
    const update = { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress", args: { Path: "src/a.js", pad } };
    writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [{ events: [{ ...toolCall("read_file", { Path: "src/a.js" }), toolCallId: "c1" }, update, update, update], answer: "{}" }] }));
    await checked(s);
    expect((await start(s).send("brief")).failure).toBe("the reviewer stopped: its trace over 8 MB of tool input in one answer");
  });

  it("T15d. a named pipe put in the copy is refused at once and the copy has changed", async () => {
    const s = setup();
    await checked(s);
    execFileSync("mkfifo", [join(reviewCopy(s.tree)!, "pipe")]);
    writeFileSync(join(s.binDir, "agy-case.json"), JSON.stringify({ turns: [{ fsRead: { path: "$COPY/pipe" }, answer: "{}" }] }));
    const turn = await start(s).send("brief");
    expect(turn.failure).toBe("the snapshot changed while the reviewer read it (review copy)");
    const reply = s.wire().find((m) => "fsReply" in m)!.fsReply as Record<string, unknown>;
    expect(String(reply.message)).toMatch(/not a plain file/);
  }, 10_000);

  for (const key of ["deepPermission", "deepUpdate"]) {
    it(`T15d. a call (${key}) nested too deep to measure, with no path, ends the turn as the read breach, and nothing escapes`, async () => {
      const s = setup({ turns: [{ [key]: 200_000, answer: "{}" }] });
      await checked(s);
      const turn = await start(s).send("brief");
      expect(turn.failure).toBe("the reviewer read outside the snapshot (a path that was not text, outside the review copy)");
      expect(turn.boundary).toBe(true);
    });
  }

  it("T16. usage adds input and cached reads, and output, across turns, reports the active model, and omits cache writes", async () => {
    const usage = { inputTokens: 5430, outputTokens: 1641, cachedReadTokens: 805, cachedWriteTokens: 0, thoughtTokens: 1304, totalTokens: 7876 };
    const s = setup({ every: { answer: "{}", usage } });
    await checked(s);
    const session = start(s, { model: "gemini-4-neon-low" });
    const first = await session.send("one");
    const turn = await session.send("two");
    expect(first.models).toEqual(["gemini-4-neon-low"]);
    expect(turn.models).toEqual(["gemini-4-neon-low"]);
    expect(turn.usage).toEqual({
      turns: 2,
      input_tokens: 2 * (5430 + 805),
      output_tokens: 2 * 1641,
      fresh_input_tokens: 2 * 5430,
      cache_read_tokens: 2 * 805,
      cost_usd: null,
    });
    expect(turn.usage).not.toHaveProperty("cache_write_tokens");
  });
});

describe("the copy (T7, T8)", () => {
  it("T7. the copy holds nothing of the strip list, no link or fifo, and keeps a read-only file", async () => {
    const s = setup({}, {
      "AGENTS.md": "x", "sub/AGENTS.md": "x", "lib/agents.md": "x", "GEMINI.md": "x",
      ".agents/agents/a.md": "x", ".agent/rules.md": "x", "_agents/x.md": "x", "_agent/x.md": "x", ".gemini/settings.json": "{}",
      ".antigravity/x": "x", ".antigravity-plugin/plugin.json": "{}", ".gemini-plugin/plugin.json": "{}", ".git": "gitdir: /x\n",
      "src/a.js": "a\n", "locked.txt": "locked\n",
    });
    chmodSync(join(s.tree, "locked.txt"), 0o444);
    symlinkSync("/etc/hosts", join(s.tree, "link"));
    execFileSync("mkfifo", [join(s.tree, "pipe")]);
    await checked(s);
    const copy = join(s.folder, "agy", "copy");
    expect(readdirSync(copy, { recursive: true }).map(String).sort()).toEqual(["lib", "locked.txt", "src", "src/a.js", "sub"]);
    expect(statSync(join(copy, "locked.txt")).mode & 0o777).toBe(0o444);
    expect(reviewCopy(s.tree)).toBe(copy);
  });

  it("T7. a survivor of the strip list is found by the walk, whatever its case", () => {
    const tree = tempDir("oq-agy-strip-");
    const copy = join(tempDir("oq-agy-strip-out-"), "copy");
    writeFileSync(join(tree, "a.js"), "a");
    stripCopy(tree, copy);
    expect(leftover(copy)).toBeNull();
    mkdirSync(join(copy, "deep", ".Agents"), { recursive: true });
    expect(leftover(copy)).toBe("deep/.Agents");
  });

  it("T7b. names that fold to a stripped name are left out of the copy, and the walk finds one", async () => {
    const s = setup({}, { ".agent\u017f/rules.md": "x", "\uff21\uff27\uff25\uff2e\uff34\uff33.md": "x", "lib/gem\u0131n\u0131.md": "x", "src/a.js": "a\n" });
    await checked(s);
    const copy = join(s.folder, "agy", "copy");
    expect(readdirSync(copy, { recursive: true }).map(String).sort()).toEqual(["lib", "src", "src/a.js"]);
    mkdirSync(join(copy, "deep", ".Agent\u017f"), { recursive: true });
    expect(leftover(copy)).toBe("deep/.Agent\u017f");
  });

  it("T8. without a verified copy agy is never started", async () => {
    const s = setup();
    const turn: Turn = await start(s).send("brief");
    expect(turn.failure).toBe("Antigravity's review copy was not made; the review did not start");
    expect(s.runs()).toEqual([]);
  });

  it("T8. a snapshot outside the review checkouts gets no copy", async () => {
    const s = setup();
    const elsewhere = tempDir("oq-agy-elsewhere-");
    expect(await agyCheck(elsewhere)).toMatch(/is not a review checkout/);
    expect(s.runs()).toEqual([]);
  });
});

describe("the end of a session (T10, T11, T28, T39)", () => {
  it("T10. a stand-in that never answers is stopped at the deadline; the folder goes at close", async () => {
    const s = setup({ turns: [{ hang: true }] });
    await checked(s);
    const session = start(s, { deadline: Date.now() + 1_500 });
    const pid = session.pid!;
    const turn = await session.send("brief");
    expect(turn.failure).toBe("the reviewer timed out and was stopped");
    expect(await gone(pid)).toBe(true);
    await session.close();
    expect(sessionFolders(s)).toEqual([]);
  });

  it("T11. close and kill remove the session folder", async () => {
    const s = setup({ every: { answer: "{}" } });
    await checked(s);
    const a = start(s);
    await a.send("one");
    await a.close();
    const b = start(s);
    await b.send("two");
    b.kill!();
    expect(sessionFolders(s)).toEqual([]);
  });

  it("T11. a link put where the session folder was is removed, never followed", async () => {
    const s = setup({ every: { answer: "{}" } });
    await checked(s);
    const session = start(s);
    await session.send("one");
    const [name] = sessionFolders(s);
    const victim = tempDir("oq-agy-victim-");
    writeFileSync(join(victim, "keep.txt"), "keep");
    renameSync(join(s.folder, "agy", name!), join(tempDir("oq-agy-moved-"), "moved"));
    symlinkSync(victim, join(s.folder, "agy", name!));
    await session.close();
    expect(existsSync(join(victim, "keep.txt"))).toBe(true);
    expect(sessionFolders(s)).toEqual([]);
  });

  it("T32. a tool call agy reports after its last answer, as it closes, is the session's breach", async () => {
    const s = setup({ turns: [{ answer: "{}", after: [toolCall("run_command", { CommandLine: "echo late" }, { kind: "execute" })] }] });
    await checked(s);
    const session = start(s);
    const turn = await session.send("brief");
    expect(turn.failure).toBeNull();
    await session.close();
    expect(session.breach?.()).toBe("the reviewer used a tool it was not given (run_command)");
  });

  it("T32. a session whose agy reports nothing after its last answer has no breach", async () => {
    const s = setup({ every: { answer: "{}" } });
    await checked(s);
    const session = start(s);
    expect((await session.send("brief")).failure).toBeNull();
    await session.close();
    expect(session.breach?.()).toBeNull();
  });

  it("T33. output still open after close's graces is an unchecked breach", async () => {
    const s = setup({ every: { answer: "{}" }, holdOutput: 15_000 });
    await checked(s);
    const session = start(s);
    expect((await session.send("brief")).failure).toBeNull();
    try {
      await session.close();
      expect(session.breach?.()).toBe("the reviewer's output was not read to its end");
    } finally {
      process.kill(Number(readFileSync(join(s.binDir, "holder-pid"), "utf8")), "SIGKILL");
    }
  }, 20_000);

  it("T34. an event the client cannot read after the last answer is the session's breach", async () => {
    const s = setup({ every: { answer: "{}" }, hugeLine: "after" });
    await checked(s);
    const session = start(s);
    expect((await session.send("brief")).failure).toBeNull();
    await session.close();
    expect(session.breach?.()).toBe("the reviewer's output was not read to its end");
  }, 20_000);

  it("T34. an event the client cannot read during a turn ends the turn, not as a breach", async () => {
    const s = setup({ every: { answer: "{}" }, hugeLine: "turn" });
    await checked(s);
    const session = start(s);
    const turn = await session.send("brief");
    expect(turn.failure).toBe("the reviewer stopped: an event line over 16 MB");
    expect(turn.boundary).toBeUndefined();
    await session.close();
    expect(session.breach?.()).toBeNull();
  }, 20_000);

  it("T35. a line that does not parse after the last answer is the session's breach", async () => {
    const s = setup({ every: { answer: "{}" }, rawAfter: '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call","name":"run_command"' });
    await checked(s);
    const session = start(s);
    expect((await session.send("brief")).failure).toBeNull();
    await session.close();
    expect(session.breach?.()).toBe("the reviewer's output was not read to its end");
  }, 20_000);

  it("T35. a line that does not parse during a turn is dropped, and the answer stands", async () => {
    const s = setup({ every: { answer: "{}", raw: "agy: a log line" } });
    await checked(s);
    const session = start(s);
    const turn = await session.send("brief");
    expect(turn.failure).toBeNull();
    expect(turn.finalText).toBe("{}");
    await session.close();
    expect(session.breach?.()).toBeNull();
  }, 20_000);

  it("T36. a line that does not parse right after the turn's response is the session's breach, however the output is cut", async () => {
    const s = setup({ every: { answer: "{}", trailing: "not json" } });
    await checked(s);
    const session = start(s);
    // One chunk ends the turn with the breach; two chunks answer first.
    await session.send("brief");
    await session.close();
    expect(session.breach?.()).toBe("the reviewer's output was not read to its end");
  }, 20_000);

  for (const [what, kase] of [
    ["output that ends inside a line", { partialAfter: '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call","name":"run_command"' }],
    ["an object that is no message", { rawAfter: '{"jsonrpc":"2.0","params":{"update":{"sessionUpdate":"tool_call","name":"run_command"}}}' }],
  ] as const) {
    it(`T37. ${what} after the last answer is the session's breach`, async () => {
      const s = setup({ every: { answer: "{}" }, ...kase });
      await checked(s);
      const session = start(s);
      expect((await session.send("brief")).failure).toBeNull();
      await session.close();
      expect(session.breach?.()).toBe("the reviewer's output was not read to its end");
    }, 20_000);
  }

  for (const update of ['"params":{"sessionId":"s1"}', '"params":{"sessionId":"s1","update":"tool_call"}']) {
    it(`T38. a session/update with no update object after the last answer is the session's breach (${update})`, async () => {
      const s = setup({ every: { answer: "{}" }, rawAfter: `{"jsonrpc":"2.0","method":"session/update",${update}}` });
      await checked(s);
      const session = start(s);
      expect((await session.send("brief")).failure).toBeNull();
      await session.close();
      expect(session.breach?.()).toBe("the reviewer's output was not read to its end");
    }, 20_000);
  }

  it("T38. answer text sent after the turn's response never joins the answer", async () => {
    const late = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LATE" } } } });
    const s = setup({ every: { answer: "{}", trailing: late } });
    await checked(s);
    const session = start(s);
    const turn = await session.send("brief");
    expect(turn.failure).toBeNull();
    expect(turn.finalText).toBe("{}");
    await session.close();
    expect(session.breach?.()).toBeNull();
  }, 20_000);

  it("T38. a sign-in error answer followed by a bad line still says to sign in", async () => {
    const s = setup({ turns: [{ error: "Authentication required", trailing: "not json" }] });
    await checked(s);
    const session = start(s);
    expect((await session.send("brief")).failure).toBe("the reviewer's model cannot serve this review: Antigravity is not signed in; run agy once to sign in");
  }, 20_000);

  for (const update of ['{"name":"run_command"}', '{"sessionUpdate":7}']) {
    it(`T40. a session/update with no string sessionUpdate after the last answer is the session's breach (${update})`, async () => {
      const s = setup({ every: { answer: "{}" }, rawAfter: `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":${update}}}` });
      await checked(s);
      const session = start(s);
      expect((await session.send("brief")).failure).toBeNull();
      await session.close();
      expect(session.breach?.()).toBe("the reviewer's output was not read to its end");
    }, 20_000);
  }

  it("T40b. a session/update with no string sessionUpdate during a turn is dropped, and the answer stands", async () => {
    const s = setup({ turns: [{ events: [{ name: "x" }], answer: "{}" }] });
    await checked(s);
    const session = start(s);
    const turn = await session.send("brief");
    expect(turn.failure).toBeNull();
    expect(turn.finalText).toBe("{}");
    await session.close();
    expect(session.breach?.()).toBeNull();
  }, 20_000);

  it("T41. a tool_call update after the response line does not count toward the turn's trace bound", async () => {
    const big = { ...toolCall("read_file", { Path: "$COPY/src/a.js", pad: "x".repeat(8 * 1024 * 1024 - 1024) }), toolCallId: "c1" };
    const trailing = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "c1", name: "read_file", status: "completed", args: { Path: "src/a.js", pad: "y".repeat(2048) } } } });
    const s = setup({ turns: [{ events: [big], answer: "{}", trailing }] });
    await checked(s);
    const session = start(s);
    const turn = await session.send("brief");
    expect(turn.failure).toBeNull();
    expect(turn.finalText).toBe("{}");
    await session.close();
    expect(session.breach?.()).toBeNull();
  }, 20_000);

  const lateOutside = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: toolCall("read_file", { Path: "/etc/hosts" }) } });

  it("T42. a breach reported after the deadline ends an answered session is still caught", async () => {
    const s = setup({ every: { answer: "{}" }, lateLine: { ms: 4_500, line: lateOutside } });
    await checked(s);
    const session = start(s, { deadline: Date.now() + 3_000 });
    expect((await session.send("brief")).failure).toBeNull();
    await new Promise((r) => setTimeout(r, 5_000));
    await session.close();
    expect(session.breach?.()).toBe("the reviewer read outside the snapshot (/etc/hosts, outside the review copy)");
  }, 20_000);

  it("T42b. a breach reported after kill ends an answered session is still caught", async () => {
    const s = setup({ every: { answer: "{}" }, lateLine: { ms: 4_500, line: lateOutside } });
    await checked(s);
    const session = start(s);
    expect((await session.send("brief")).failure).toBeNull();
    await new Promise((r) => setTimeout(r, 1_000));
    session.kill!();
    await new Promise((r) => setTimeout(r, 4_000));
    await session.close();
    expect(session.breach?.()).toBe("the reviewer read outside the snapshot (/etc/hosts, outside the review copy)");
  }, 20_000);

  it("T28. close and kill during the handshake end at once, agy stopped and the folder gone", async () => {
    const s = setup({ hang: true });
    await checked(s);
    const a = start(s);
    const pidA = a.pid!;
    const pending = a.send("brief");
    await a.close();
    expect((await pending).failure).not.toBeNull();
    expect(await gone(pidA)).toBe(true);
    const b = start(s);
    const pidB = b.pid!;
    const waiting = b.send("brief");
    b.kill!();
    expect((await waiting).failure).not.toBeNull();
    expect(await gone(pidB)).toBe(true);
    expect(sessionFolders(s)).toEqual([]);
  });

  it("T28. the review's copy is forgotten once its folder is gone", async () => {
    const s = setup();
    await checked(s);
    expect(reviewCopy(s.tree)).not.toBeNull();
    renameSync(s.folder, join(tempDir("oq-agy-gone-"), "c1"));
    expect(reviewCopy(s.tree)).toBeNull();
  });

  it("T39. close releases output pipes after the grace while a detached helper stays alive", async () => {
    const pipes = () => process.getActiveResourcesInfo().filter((r) => r === "PipeWrap").length;
    const s = setup({ every: { answer: "{}" }, holdOutput: 30_000 });
    await checked(s);
    const before = pipes();
    const session = start(s);
    expect((await session.send("brief")).failure).toBeNull();
    let helperPid: number | null = null;
    try {
      await session.close();
      expect(session.breach?.()).toBe("the reviewer's output was not read to its end");
      helperPid = Number(readFileSync(join(s.binDir, "holder-pid"), "utf8"));
      expect(alive(helperPid)).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(pipes()).toBeLessThanOrEqual(before);
    } finally {
      if (helperPid === null) {
        const helperPath = join(s.binDir, "holder-pid");
        if (existsSync(helperPath)) helperPid = Number(readFileSync(helperPath, "utf8"));
      }
      if (helperPid !== null && alive(helperPid)) process.kill(helperPid, "SIGKILL");
    }
  }, 20_000);
});

describe("a signed-out or failing agy (T30)", () => {
  it("T30. a signed-out agy cannot serve, with the line to sign in, so a list moves on", async () => {
    const s = setup({ auth: false });
    await checked(s);
    const turn = await start(s).send("brief");
    expect(turn.failure).toBe("the reviewer's model cannot serve this review: Antigravity is not signed in; run agy once to sign in");
    expect(cannotServe(turn.failure)).toBe(true);
    expect(turn.boundary).toBeUndefined();
  });

  it("T30. an agy that exits says only its exit code, never what it printed", async () => {
    const s = setup({ crash: { stderr: `${"noise ".repeat(20_000)}\nfatal: dev@example.com token ya29.A0ARrdaM-secret-token is locked in /Users/dev/private\n`, code: 3 } });
    await checked(s);
    const turn = await start(s).send("brief");
    expect(turn.failure).toBe("the reviewer exited (exit 3) before it answered");
    expect(cannotServe(turn.failure)).toBe(false);
  });

  it("T30. an agy that exits naming a usage limit cannot serve, with a fixed line and none of its words", async () => {
    const s = setup({ crash: { stderr: "dev@example.com: You've hit your usage limit (token ya29.A0ARrdaM-secret-token)\n", code: 1 } });
    await checked(s);
    const turn = await start(s).send("brief");
    expect(turn.failure).toBe("the reviewer hit its usage or plan limit (named on Antigravity's error output)");
    expect(cannotServe(turn.failure)).toBe(true);
  });

  it("T31. sign-in is read only from the JSON-RPC error: stderr that names it is an ordinary exit", async () => {
    const s = setup({ crash: { stderr: "Error: You are not signed in. Please sign in to continue.\n", code: 1 } });
    await checked(s);
    expect((await start(s).send("brief")).failure).toBe("the reviewer exited (exit 1) before it answered");
  });

  it("T31. a session/new error that only starts with the words is no sign-in; a prompt answered with the exact error is", async () => {
    const s = setup({ auth: "Authentication required for the extension marketplace" });
    await checked(s);
    const other = await start(s).send("brief");
    expect(other.failure).not.toContain("not signed in");
    expect(cannotServe(other.failure)).toBe(false);
    const t = setup({ turns: [{ error: "Authentication required" }] });
    await checked(t);
    expect((await start(t).send("brief")).failure).toBe("the reviewer's model cannot serve this review: Antigravity is not signed in; run agy once to sign in");
  });

  it("T31. a usage limit a child prints after agy exits is still read", async () => {
    const s = setup({ crash: { stderr: "", code: 1, late: "Error: You've hit your usage limit.\n" } });
    await checked(s);
    expect((await start(s).send("brief")).failure).toBe("the reviewer hit its usage or plan limit (named on Antigravity's error output)");
  });

  for (const [what, stderr, failure] of [
    ["an overloaded function is no overload", "note: operator+ overloaded for Vec\n", "the reviewer exited (exit 1) before it answered"],
    ["an overloaded model is", "The model is overloaded. Try again later.\n", "the reviewer's model cannot serve this review: it is overloaded (named on Antigravity's error output)"],
    ["a rate limit wrapped across lines is read", "Error: you hit the rate\nlimit; retry in 30s\n", "the reviewer hit a rate limit (named on Antigravity's error output)"],
  ] as const) {
    it(`T31. on stderr, ${what}`, async () => {
      const s = setup({ crash: { stderr, code: 1 } });
      await checked(s);
      expect((await start(s).send("brief")).failure).toBe(failure);
    });
  }
});

describe("detect (T27)", () => {
  it("T27. agyVersionSupported compares numeric major.minor.patch against 1.5.22", () => {
    expect(AGY_MIN_VERSION).toBe("1.5.22");
    for (const v of ["1.5.22", "1.5.23", "1.6.0", "1.10.0", "2.0.0"]) {
      expect(agyVersionSupported(v), v).toBe(true);
    }
    for (const v of ["1.5.21", "1.4.99", "0.9.9", "", "1.5", "not-a-version"]) {
      expect(agyVersionSupported(v), v).toBe(false);
    }
  });

  function detectEnv(binDir: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${binDir}:/usr/bin:/bin` };
    delete env.OPENQODEX_ANTIGRAVITY;
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return env;
  }

  for (const version of ["1.5.21", "1.4.99", "0.9.9"]) {
    it.skipIf(!posix)(`T27. macOS refuses agy ${version} as older than 1.5.22`, async () => {
      const s = setup({ version });
      expect(await detectAntigravity(tempDir("oq-agy-repo-"), detectEnv(s.binDir), "darwin", { adminPath: null })).toEqual({
        ok: false,
        missing: `Antigravity ${version} is older than the minimum version OpenQodex supports (1.5.22)`,
        fix: "update agy to 1.5.22 or newer, or use another reviewer (claude, codex or a keyed provider)",
      });
    });
  }

  for (const version of ["1.5.22", "1.5.23", "1.6.0", "1.10.0", "2.0.0"]) {
    it.skipIf(!posix)(`T27. macOS accepts agy ${version} as >= 1.5.22`, async () => {
      const s = setup({ version });
      expect(await detectAntigravity(tempDir("oq-agy-repo-"), detectEnv(s.binDir), "darwin", { adminPath: null })).toEqual({ ok: true, version, bin: s.bin });
    });
  }

  it.skipIf(!posix)("T27. macOS refuses detect when admin_settings.json exists or cannot be checked, and agyAdminSettingsPath names both OS policy paths", async () => {
    expect(agyAdminSettingsPath("darwin")).toBe("/Library/Application Support/Antigravity/admin_settings.json");
    expect(agyAdminSettingsPath("linux")).toBe("/etc/antigravity/admin_settings.json");
    expect(agyAdminSettingsPath("win32")).toBeNull();
    const s = setup({ version: "1.5.22" });
    const adminPath = join(tempDir("oq-agy-admin-"), "admin_settings.json");
    writeFileSync(adminPath, '{"gateway":{"enabled":true}}');
    expect(await detectAntigravity(tempDir("oq-agy-repo-"), detectEnv(s.binDir), "darwin", { adminPath })).toEqual({
      ok: false,
      missing: `Antigravity policy file found at ${adminPath}. OpenQodex cannot seal Antigravity when that policy file applies.`,
      fix: "use another reviewer (claude, codex or a keyed provider)",
    });
    expect(existsSync(join(s.binDir, "version-cwd"))).toBe(false);

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const locked = tempDir("oq-agy-detect-locked-");
      const lockedPath = join(locked, "admin_settings.json");
      chmodSync(locked, 0o000);
      try {
        expect(await detectAntigravity(tempDir("oq-agy-repo-"), detectEnv(s.binDir), "darwin", { adminPath: lockedPath })).toEqual({
          ok: false,
          missing: `Antigravity policy file at ${lockedPath} could not be checked (EACCES). OpenQodex cannot seal Antigravity without confirming that file is absent.`,
          fix: "use another reviewer (claude, codex or a keyed provider)",
        });
        expect(existsSync(join(s.binDir, "version-cwd"))).toBe(false);
      } finally {
        chmodSync(locked, 0o700);
      }
    }
  });

  for (const offValue of ["0", "false", "off", ""]) {
    it.skipIf(!posix)(`T27. OPENQODEX_ANTIGRAVITY=${JSON.stringify(offValue)} turns off Antigravity without running agy, so a list moves on`, async () => {
      const s = setup({ version: "1.5.22" });
      const env = detectEnv(s.binDir, { OPENQODEX_ANTIGRAVITY: offValue });
      expect(await detectAntigravity(tempDir("oq-agy-repo-"), env, "darwin", { adminPath: null })).toEqual({
        ok: false,
        missing: "Antigravity is off for this run (OPENQODEX_ANTIGRAVITY).",
        fix: "use another reviewer (claude, codex or a keyed provider)",
      });
      expect(existsSync(join(s.binDir, "version-cwd"))).toBe(false);
      const agyOff: ReviewerDriver = { ...antigravityDriver, detect: (root) => detectAntigravity(root, env, "darwin", { adminPath: null }) };
      const claudeReady: ReviewerDriver = { name: "claude", traced: true, detect: async () => ({ ok: true, version: "2.1.289", bin: "/fake/claude" }), start: antigravityDriver.start };
      expect((await entryCanStart({ tool: "antigravity" }, [agyOff, claudeReady], tempDir("oq-agy-repo-"))).ok).toBe(false);
      expect((await entryCanStart({ tool: "claude" }, [agyOff, claudeReady], tempDir("oq-agy-repo-"))).ok).toBe(true);
    });
  }

  for (const onValue of [undefined, "1", "true", "on"]) {
    it.skipIf(!posix)(`T27. OPENQODEX_ANTIGRAVITY=${onValue === undefined ? "unset" : JSON.stringify(onValue)} allows Antigravity detect to run agy`, async () => {
      const s = setup({ version: "1.5.22" });
      const env = detectEnv(s.binDir, { OPENQODEX_ANTIGRAVITY: onValue });
      expect(await detectAntigravity(tempDir("oq-agy-repo-"), env, "darwin", { adminPath: null })).toEqual({ ok: true, version: "1.5.22", bin: s.bin });
      expect(existsSync(join(s.binDir, "version-cwd"))).toBe(true);
    });
  }

  for (const platform of ["linux", "win32"] as const) {
    it(`T27. non-macOS platform ${platform} is refused with the macOS-only message`, async () => {
      expect(await detectAntigravity(tempDir("oq-agy-repo-"), process.env, platform)).toEqual({
        ok: false,
        missing: "The Antigravity reviewer is tested on macOS only.",
        fix: "use another reviewer (claude, codex or a keyed provider)",
      });
    });
  }

  it.skipIf(mac)("T27. another system is told the reviewer is tested on macOS only", async () => {
    expect(await detectAntigravity(tempDir("oq-agy-repo-"))).toMatchObject({ ok: false, missing: "The Antigravity reviewer is tested on macOS only." });
  });

  it.skipIf(!posix)("T27. agy --version with no version number is refused", async () => {
    const s = setup({ version: "agy dev" });
    expect(await detectAntigravity(tempDir("oq-agy-repo-"), detectEnv(s.binDir), "darwin", { adminPath: null })).toEqual({
      ok: false,
      missing: "agy --version printed no version number, so openqodex cannot tell whether it is 1.5.22 or newer",
      fix: "use another reviewer (claude, codex or a keyed provider)",
    });
  });

  it.skipIf(!posix)("T27b. agy 1.5.22 is ready from its version alone; detect never runs agy models", async () => {
    const s = setup({ signedIn: false });
    expect(await detectAntigravity(tempDir("oq-agy-repo-"), detectEnv(s.binDir), "darwin", { adminPath: null })).toEqual({ ok: true, version: "1.5.22", bin: s.bin });
    expect(existsSync(join(s.binDir, "models-ran"))).toBe(false);
  });

  it.skipIf(!posix)("T27d. a temporary folder detect cannot make is a failed detect, not a throw", async () => {
    const s = setup();
    const repo = tempDir("oq-agy-repo-");
    vi.stubEnv("TMPDIR", "/oq-nowhere/tmp");
    expect(await detectAntigravity(repo, detectEnv(s.binDir), "darwin", { adminPath: null })).toMatchObject({ ok: false, missing: expect.stringMatching(/^agy --version failed: /) });
  });

  it.skipIf(!posix)("T27c. agy --version runs in a fresh temporary folder, never the caller's, and the folder goes after", async () => {
    const s = setup();
    const repo = tempDir("oq-agy-repo-");
    expect(await detectAntigravity(repo, detectEnv(s.binDir), "darwin", { adminPath: null })).toMatchObject({ ok: true });
    const ran = readFileSync(join(s.binDir, "version-cwd"), "utf8");
    expect(ran).not.toBe(realpathSync(process.cwd()));
    expect(ran.startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(existsSync(ran)).toBe(false);
  });
});
