// The Claude Code driver's stream reader, fed a real recorded run. The
// fixture (fixtures/claude-stream.jsonl) is the stream-json output of one
// short real `claude -p` run with the driver's flags (Claude Code 2.1.289):
// a read inside the folder, a read of /etc/hosts that dontAsk refused, and
// the final answer with its usage. The snapshot path is written as
// __SNAPSHOT__ and put back at run time. The process that prints it is the
// model provider stand-in: a script that replays recorded lines, started by
// the real driver, read by the real parser.
//
// Ways it could fail, written before the code:
//  1. A tool call in the stream is lost, or a read loses what it delivered.
//  2. A tool call the agent's rules refused counts as a successful read.
//  3. The final answer or its usage is not read from the result event.
//  4. One event line with no end, or a huge one, is buffered without a
//     bound, so the review runs out of memory instead of reporting incomplete.
//  5. An answer over the limit, or a trace that keeps growing, is held in
//     memory before any check runs.
//  6. The process group is left running after the driver gives up on it.
//  7. A hook runs inside the reviewer session (a wrapper around the agent
//     or a managed setting adds one) and the review still counts as isolated.
//  8. The output Claude Code saved for the session (a long search result,
//     text of the reviewed code) stays in its configuration folder after the
//     session ends, whether the turn succeeded or failed (issue 95).
//  9. That cleanup removes something that is not this session's output:
//     another session's folder for the same snapshot, a folder of another
//     working folder, a folder whose name only starts like the snapshot's,
//     or what a link in the projects folder points to.
// 10. A model the login cannot use (one that does not exist), a rate limit
//     or an overload reads as any other error, so a project's reviewer list
//     never moves on to its next entry; or a plain error reads as one of
//     them, so the list starts a second full review for nothing. The
//     fixture claude-stream-bad-model.jsonl is the assistant and result
//     events of a real `claude -p --model bogus-model-xyz` run (Claude Code
//     2.1.331, 2026-11-24), its init event left out.
// 11. The start-up event never arrives, or lists its tools or MCP servers
//     in a shape the driver cannot read, so no tool, MCP or memory check
//     runs, and the review still counts. A real run of Claude Code 2.1.336
//     with the driver's flags (2026-12-04) sent the start-up event first on
//     each turn, its MCP servers as a list, as the recordings of 2.1.289 and
//     2.1.296 do.
// 12. A session reads its own saved result back and the read counts as one
//     outside the snapshot, so a large review stops (issue 645). Claude Code
//     2.1.323 and later save under a folder id no event names; only the
//     file's name, the id of the call it holds, ties it to the session (seen
//     with 2.1.358, 2026-12-25). The same when the call was in an earlier turn.
// 13. That exemption reaches past this session's own results: the file of a
//     call id this session never made (also one a result's text or a result
//     with no call names), of a call whose result was not back when the read
//     was asked for, or of the read itself; the same file under another
//     working folder; a transcript, the login, the tool-results folder, a
//     path below a saved file; a link that leads elsewhere, a `..` step, a
//     name with `$`, or with `%` that stands for no call of the session; or a
//     snapshot whose project name Claude Code cuts.
// 14. A killed session leaves the reviewed code under that folder id, which
//     Claude Code itself removes only on a normal exit; or a normal exit
//     leaves the snapshot's empty project folder.
// 15. That cleanup takes the folder of another session on the same snapshot,
//     also when the provider numbers its call ids per session so both hold
//     the same id; or one it reaches through a link.
// 16. A provider's call id holds a character Claude Code encodes in the
//     file's name (`functions.Grep:0` is saved as `functions.Grep%3A0.txt`),
//     or the result is a page WebFetch saved, which is named by no call id:
//     the read back stops the review, and a killed session leaves the file
//     (both seen with 2.1.358, 2026-12-25). A page's name that reaches the
//     read before any WebFetch result of the session is back stays outside.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { cannotServe, claudeDriver, classify, codexEnv, reviewerEnv } from "@openqodex/review";
import { agyEnv } from "../../review/src/agents/antigravity.js";
import { scannerEnv } from "../../scanners/src/exec.js";
import { smallEnv } from "../../scanners/src/toolchain/fetch.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const here = dirname(fileURLToPath(import.meta.url));
const RECORDED = readFileSync(join(here, "fixtures/claude-stream.jsonl"), "utf8");
// The two events a real run printed when a terminal wrapper added a
// SessionStart hook to the reviewer (recorded before hooks were switched off).
const RECORDED_HOOK = readFileSync(join(here, "fixtures/claude-stream-hook.jsonl"), "utf8");
const RECORDED_BAD_MODEL = readFileSync(join(here, "fixtures/claude-stream-bad-model.jsonl"), "utf8");
// Real stream-json output of `claude -p --include-partial-messages` (Claude Code 2.1.346):
// includes stream_event chunks (message_start, content_block_start, input_json_delta,
// text_delta, content_block_stop, message_delta, message_stop) beside the normal
// assistant, user and result events.
const RECORDED_PARTIAL = readFileSync(join(here, "fixtures/claude-stream-partial.jsonl"), "utf8");

// A stand-in `claude` that prints `body` for each message on stdin (a
// JavaScript expression of the lines, evaluated in the stand-in, where
// `turn` counts the messages from 1), and stays alive with a child of its own
// until it is killed.
function standIn(body: string): string {
  const dir = tempDir("oq-stand-in-");
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    [
      `#!${process.execPath}`,
      "const { spawn } = require('node:child_process');",
      "const { realpathSync, writeFileSync } = require('node:fs');",
      "const snapshot = realpathSync(process.cwd());",
      "let turn = 0;",
      "process.stdin.on('data', () => {",
      "  if (++turn === 1) {",
      "    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "    writeFileSync(__filename + '.pids', `${process.pid} ${child.pid}`);",
      "  }",
      `  const out = ${body};`,
      "  process.stdout.write(out);",
      "});",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return bin;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function runOnce(bin: string) {
  const snapshotDir = realpathSync(tempDir("oq-stream-snap-"));
  const session = claudeDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false });
  const turn = await session.send("Review this.");
  await session.close();
  await new Promise((done) => setTimeout(done, 200));
  const pids = readFileSync(`${bin}.pids`, "utf8").split(" ").map(Number);
  return { turn, snapshotDir, pids };
}

describe("the Claude Code stream reader, on a recorded run", () => {
  it("1, 2, 3. reads every tool call, what each read delivered, the refusal, the answer and the usage", async () => {
    const bin = standIn(`${JSON.stringify(RECORDED)}.split('__SNAPSHOT__').join(snapshot)`);
    const { turn, snapshotDir, pids } = await runOnce(bin);
    expect(turn.failure).toBeNull();
    expect(turn.finalText).toBe('{"ok":true}');
    expect(turn.calls.map((c) => [c.tool, c.ok])).toEqual([
      ["Read", true],
      ["Read", false],
    ]);
    expect(turn.calls[0]!.read).toEqual({ path: join(snapshotDir, "calc.py"), start: 1, lines: 3 });
    expect(turn.calls[1]!.read).toBeNull();
    expect(classify(snapshotDir, turn.calls[0]!)).toMatchObject({ path: "calc.py", inside: true, range: [1, 3], ok: true });
    expect(classify(snapshotDir, turn.calls[1]!)).toMatchObject({ path: "/etc/hosts", inside: false, ok: false });
    expect(turn.usage).toEqual({
      turns: 3,
      input_tokens: 4 + 8379 + 938,
      output_tokens: 127,
      fresh_input_tokens: 4,
      cache_read_tokens: 8379,
      cache_write_tokens: 938,
      cost_usd: 0.011735800000000001,
    });
    expect(turn.sessionId).toBe("36382685-600b-4b4a-963e-5930debfca89");
    expect(pids.filter(alive)).toEqual([]);
  });

  it("Claim 7: stream_event partial chunks leave findings, tool calls, reads, usage, turn counts and cost identical", async () => {
    const allLines = RECORDED_PARTIAL.trim().split("\n");
    const partialLines = allLines.filter((line) => (JSON.parse(line) as { type?: string }).type === "stream_event");
    expect(partialLines.length).toBeGreaterThan(0);
    const stripped = `${allLines.filter((line) => (JSON.parse(line) as { type?: string }).type !== "stream_event").join("\n")}\n`;

    const snapshotDir = realpathSync(tempDir("oq-stream-partial-snap-"));
    const runWith = async (raw: string) => {
      const bin = standIn(`${JSON.stringify(raw)}.split('__SNAPSHOT__').join(snapshot)`);
      const session = claudeDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false });
      const turn = await session.send("Review this.");
      await session.close();
      return turn;
    };

    const [withPartials, withoutPartials] = await Promise.all([
      runWith(RECORDED_PARTIAL),
      runWith(stripped),
    ]);

    expect(withPartials.failure).toBeNull();
    expect(withPartials.finalText).toBe('{"ok":true}');
    expect(withPartials.calls).toHaveLength(1);
    expect(withPartials.calls[0]!.tool).toBe("Read");
    expect(withPartials.calls[0]!.ok).toBe(true);
    expect(withPartials.calls[0]!.read).toEqual({ path: join(snapshotDir, "calc.py"), start: 1, lines: 3 });
    expect(withPartials.usage).toEqual({
      turns: 2,
      input_tokens: 1227 + 9110 + 2620,
      output_tokens: 110,
      fresh_input_tokens: 1227,
      cache_read_tokens: 9110,
      cache_write_tokens: 2620,
      cost_usd: 0.0007928,
    });
    expect(withPartials).toEqual(withoutPartials);
  }, 15_000);

  it("R2.17 a read whose line came back cut records the bytes it returned", async () => {
    const cut = RECORDED.replace('"content":"def add(a, b):\\n    return a + b\\n"', `"content":"${"x".repeat(2000)}\\nshort\\n"`);
    expect(cut).not.toBe(RECORDED);
    const { turn, snapshotDir } = await runOnce(standIn(`${JSON.stringify(cut)}.split('__SNAPSHOT__').join(snapshot)`));
    expect(turn.calls[0]!.read).toEqual({ path: join(snapshotDir, "calc.py"), start: 1, lines: 3, byteRanges: [{ line: 1, from: 1, to: 2000 }] });
    expect(classify(snapshotDir, turn.calls[0]!)).toMatchObject({ path: "calc.py", range: [1, 3], byteRanges: [{ line: 1, from: 1, to: 2000 }] });
  });
  it("7. a hook event in the stream ends the turn as a failure: the reviewer was not isolated", async () => {
    const bin = standIn(`${JSON.stringify(RECORDED_HOOK + RECORDED)}.split('__SNAPSHOT__').join(snapshot)`);
    const { turn, pids } = await runOnce(bin);
    expect(turn.failure).toMatch(/a hook ran in the reviewer session/);
    expect(turn.finalText).toBe("");
    expect(pids.filter(alive)).toEqual([]);
  });

  it("10. a model that does not exist is a failure the next list entry may take over, with Claude Code's own words", async () => {
    const { turn, pids } = await runOnce(standIn(JSON.stringify(RECORDED_BAD_MODEL)));
    expect(turn.finalText).toBe("");
    expect(turn.failure).toMatch(/^the reviewer's model cannot serve this review: it does not exist or this login has no access to it \(There's an issue with the selected model \(bogus-model-xyz\)\. It may not exist or you may not have access to it\. model_not_found not_found_error\)$/);
    expect(cannotServe(turn.failure)).toBe(true);
    expect(pids.filter(alive)).toEqual([]);
  });

  it("10. a rejected rate limit and an overload are failures the next entry may take over; a plain error is not", async () => {
    const result = (text: string, type: string | null) => JSON.stringify({ type: "result", subtype: "success", is_error: true, num_turns: 1, result: text, ...(type ? { api_error_type: type } : {}) });
    // The result's own text names no limit: the rejected event alone must.
    const limited = [JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } }), result("Request failed", null), ""].join("\n");
    expect((await runOnce(standIn(JSON.stringify(limited)))).turn.failure).toMatch(/^the reviewer hit a rate limit \(/);
    const overloaded = [result("API Error: 529 Overloaded", "overloaded_error"), ""].join("\n");
    const turn = (await runOnce(standIn(JSON.stringify(overloaded)))).turn;
    expect(turn.failure).toMatch(/^the reviewer's model cannot serve this review: it is overloaded/);
    expect(cannotServe(turn.failure)).toBe(true);
    const plain = [result("Execution error", null), ""].join("\n");
    const other = (await runOnce(standIn(JSON.stringify(plain)))).turn;
    expect(other.failure).toMatch(/^the reviewer stopped with an error \(Execution error/);
    expect(cannotServe(other.failure)).toBe(false);
  });

  // The recorded run with its first line, the start-up event, taken out.
  const [INIT, ...REST] = RECORDED.split("\n");
  const NO_INIT = REST.join("\n");

  it("11. an answer with no start-up event ends the turn as a failure", async () => {
    const answerOnly = REST.filter((l) => l.includes('"type":"result"')).join("\n") + "\n";
    expect(answerOnly).toContain('"is_error":false');
    const { turn, pids } = await runOnce(standIn(`${JSON.stringify(answerOnly)}.split('__SNAPSHOT__').join(snapshot)`));
    expect(turn.failure).toMatch(/^the reviewer's start-up could not be checked/);
    expect(turn.finalText).toBe("");
    expect(pids.filter(alive)).toEqual([]);
  });

  it("11. a tool call before any start-up event ends the turn at that call", async () => {
    const { turn, pids } = await runOnce(standIn(`${JSON.stringify(NO_INIT)}.split('__SNAPSHOT__').join(snapshot)`));
    expect(turn.failure).toMatch(/^the reviewer's start-up could not be checked/);
    expect(turn.calls).toEqual([]);
    expect(turn.finalText).toBe("");
    expect(pids.filter(alive)).toEqual([]);
  });

  it("11. a start-up event whose tool list is not a list ends the turn as a failure", async () => {
    const init = JSON.parse(INIT!) as Record<string, unknown>;
    const odd = [JSON.stringify({ ...init, tools: "Glob,Grep,Read" }), NO_INIT].join("\n");
    const { turn, pids } = await runOnce(standIn(`${JSON.stringify(odd)}.split('__SNAPSHOT__').join(snapshot)`));
    expect(turn.failure).toMatch(/^the reviewer's start-up could not be checked/);
    expect(turn.finalText).toBe("");
    expect(pids.filter(alive)).toEqual([]);
  });

  it("11. a start-up event with no MCP server list ends the turn as a failure that says what to do", async () => {
    const { mcp_servers: _gone, ...init } = JSON.parse(INIT!) as Record<string, unknown>;
    const odd = [JSON.stringify(init), NO_INIT].join("\n");
    const { turn, pids } = await runOnce(standIn(`${JSON.stringify(odd)}.split('__SNAPSHOT__').join(snapshot)`));
    expect(turn.failure).toMatch(/^the reviewer's start-up could not be checked/);
    expect(turn.failure).toContain("Update OpenQodex with openqodex update, and check your Claude Code version with claude --version.");
    expect(turn.calls).toEqual([]);
    expect(turn.finalText).toBe("");
    expect(pids.filter(alive)).toEqual([]);
  });

  it("4, 6. an event line past the limit ends the turn as a failure and kills the group", async () => {
    const bin = standIn(`'{"type":"assistant","message":{"content":[{"type":"text","text":"' + 'a'.repeat(40 * 1024 * 1024)`);
    const { turn, pids } = await runOnce(bin);
    expect(turn.failure).toMatch(/event line over/);
    expect(pids.filter(alive)).toEqual([]);
  }, 60_000);

  it("5, 6. an answer past the limit ends the turn as a failure and kills the group", async () => {
    const bin = standIn(`JSON.stringify({ type: 'result', is_error: false, num_turns: 1, result: 'a'.repeat(3 * 1024 * 1024) }) + '\\n'`);
    const { turn, pids } = await runOnce(bin);
    expect(turn.failure).toMatch(/answer over/);
    expect(turn.finalText).toBe("");
    expect(pids.filter(alive)).toEqual([]);
  }, 60_000);

  it("5, 6. a trace that keeps growing past the limit ends the turn as a failure and kills the group", async () => {
    // The recorded start-up event first, so the tool calls get past its check.
    const bin = standIn(`${JSON.stringify(`${INIT}\n`)}.split('__SNAPSHOT__').join(snapshot) + ` + "Array.from({ length: 200 }, (_, i) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't' + i, name: 'Grep', input: { pattern: 'x'.repeat(64 * 1024) } }] } })).join('\\n') + '\\n'");
    const { turn, pids } = await runOnce(bin);
    expect(turn.failure).toMatch(/trace over/);
    expect(pids.filter(alive)).toEqual([]);
  }, 60_000);
});

// Claude Code's name for a working folder under <configuration folder>/projects,
// as its 2.1.296 code writes it: every character other than a letter or a
// digit becomes "-". The stand-in saves there the way Claude Code does.
const claudeProjectName = (path: string) => path.replace(/[^a-zA-Z0-9]/g, "-");
const SESSION = "36382685-600b-4b4a-963e-5930debfca89";
const SAVE = [
  "(() => {",
  "  const { mkdirSync } = require('node:fs');",
  "  const dir = require('node:path').join(process.env.CLAUDE_CONFIG_DIR, 'projects', snapshot.replace(/[^a-zA-Z0-9]/g, '-'), " + JSON.stringify(SESSION) + ", 'tool-results');",
  "  mkdirSync(dir, { recursive: true });",
  "  writeFileSync(require('node:path').join(dir, 'toolu_1.txt'), 'def add(a, b):');",
  "})()",
].join("\n");

// A configuration folder and a home folder of the test's own, never the developer's.
function config(): string {
  const home = tempDir("oq-claude-home-");
  const dir = join(home, "claude-config");
  mkdirSync(join(dir, "projects"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
  return dir;
}

describe("the output Claude Code saved for the session", () => {
  afterEach(() => vi.unstubAllEnvs());

  const keep = (path: string) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "keep.txt"), "not this session's");
    return join(path, "keep.txt");
  };

  it("8. is removed with the snapshot's project folder when the session closes", async () => {
    const cfg = config();
    const bin = standIn(`(${SAVE}, ${JSON.stringify(RECORDED)}.split('__SNAPSHOT__').join(snapshot))`);
    const { turn, snapshotDir } = await runOnce(bin);
    expect(turn.failure).toBeNull();
    expect(turn.sessionId).toBe(SESSION);
    expect(existsSync(join(cfg, "projects", claudeProjectName(snapshotDir)))).toBe(false);
    expect(existsSync(join(cfg, "projects"))).toBe(true);
  });

  it("8. is removed from a relative CLAUDE_CONFIG_DIR, which the agent reads from the snapshot", async () => {
    config();
    vi.stubEnv("CLAUDE_CONFIG_DIR", "relative-config");
    const bin = standIn(`(${SAVE}, ${JSON.stringify(RECORDED)}.split('__SNAPSHOT__').join(snapshot))`);
    const { turn, snapshotDir } = await runOnce(bin);
    expect(turn.failure).toBeNull();
    expect(existsSync(join(snapshotDir, "relative-config", "projects")), "the stand-in saved there").toBe(true);
    expect(existsSync(join(snapshotDir, "relative-config", "projects", claudeProjectName(snapshotDir)))).toBe(false);
  });

  it("8. is removed also when the turn failed", async () => {
    const cfg = config();
    const failed = RECORDED.replace('"is_error":false,"num_turn', '"is_error":true,"num_turn');
    expect(failed).not.toBe(RECORDED);
    const bin = standIn(`(${SAVE}, ${JSON.stringify(failed)}.split('__SNAPSHOT__').join(snapshot))`);
    const { turn, snapshotDir } = await runOnce(bin);
    expect(turn.failure).toMatch(/the reviewer stopped with an error/);
    expect(existsSync(join(cfg, "projects", claudeProjectName(snapshotDir), SESSION))).toBe(false);
  });

  it("8. is removed also when the review is interrupted: kill alone, before the host exits", async () => {
    const cfg = config();
    const bin = standIn(`(${SAVE}, ${JSON.stringify(RECORDED)}.split('__SNAPSHOT__').join(snapshot))`);
    const snapshotDir = realpathSync(tempDir("oq-stream-snap-"));
    const session = claudeDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false });
    const turn = await session.send("Review this.");
    expect(existsSync(join(cfg, "projects", claudeProjectName(snapshotDir), SESSION)), "the stand-in saved").toBe(true);
    // The stop handler calls kill and exits the process right after: no close runs.
    session.kill!();
    expect(turn.sessionId).toBe(SESSION);
    expect(existsSync(join(cfg, "projects", claudeProjectName(snapshotDir)))).toBe(false);
  });

  it("9. leaves another session's folder, another working folder's and a look-alike name", async () => {
    const cfg = config();
    const projects = join(cfg, "projects");
    const bin = standIn(`(${SAVE}, ${JSON.stringify(RECORDED)}.split('__SNAPSHOT__').join(snapshot))`);
    // The snapshot's folder name is known only once the run made it, so the
    // neighbours are made by the stand-in's first message, before it saves.
    const snapshotDir = realpathSync(tempDir("oq-stream-snap-"));
    const name = claudeProjectName(snapshotDir);
    const kept = [
      keep(join(projects, name, "another-session", "tool-results")),
      keep(join(projects, "-some-other-folder", SESSION, "tool-results")),
      keep(join(projects, `${name}-x`, SESSION, "tool-results")),
      keep(join(projects, name.slice(0, -1), SESSION, "tool-results")),
    ];
    const session = claudeDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false });
    const turn = await session.send("Review this.");
    await session.close();
    expect(turn.failure).toBeNull();
    expect(existsSync(join(projects, name, SESSION))).toBe(false);
    for (const path of kept) expect(existsSync(path), path).toBe(true);
  });

  it("9. leaves what a linked project folder points to", async () => {
    const cfg = config();
    const projects = join(cfg, "projects");
    const outside = tempDir("oq-claude-outside-");
    const kept = keep(join(outside, SESSION, "tool-results"));
    const snapshotDir = realpathSync(tempDir("oq-stream-snap-"));
    symlinkSync(outside, join(projects, claudeProjectName(snapshotDir)));
    // The stand-in saves through the link, as Claude Code would.
    const bin = standIn(`(${SAVE}, ${JSON.stringify(RECORDED)}.split('__SNAPSHOT__').join(snapshot))`);
    const session = claudeDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false });
    const turn = await session.send("Review this.");
    await session.close();
    expect(turn.failure).toBeNull();
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(join(outside, SESSION, "tool-results", "toolu_1.txt"))).toBe(true);
  });
});

describe("the output Claude Code 2.1.323 and later save under a folder id of their own", () => {
  afterEach(() => vi.unstubAllEnvs());

  const FOLDER = "3325232f-ab56-4ab4-b9a7-57029ebebb1b";
  const GREP = "toolu_01GrepGrepGrepGrepGrep";
  const INIT = RECORDED.split("\n")[0]!;
  const lines = (...events: (string | object)[]) => events.map((e) => (typeof e === "string" ? e : JSON.stringify(e)) + "\n").join("");
  const asks = (id: string, name = "Grep", input: object = { pattern: "needle" }) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  const gets = (id: string, content = "served") => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
  const ANSWER = { type: "result", is_error: false, num_turns: 1, result: '{"ok":true}' };
  const file = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "corpus.txt:1:def add(a, b):\n");
    return path;
  };
  const start = (snapshotDir: string, bin: string) => claudeDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false });
  // A snapshot, Claude Code's project folder for it and the one that holds this session's saved results.
  function layout(snapshotDir = realpathSync(tempDir("oq-stream-snap-"))) {
    const cfg = config();
    const project = join(cfg, "projects", claudeProjectName(snapshotDir));
    return { cfg, snapshotDir, project, saved: join(project, FOLDER, "tool-results") };
  }

  it("12, 13. a read of the session's own saved result is its own, and every other path stays outside", async () => {
    const { cfg, snapshotDir, project, saved } = layout();
    const other = join(cfg, "projects", "-some-other-folder");
    const login = file(join(cfg, ".credentials.json"));
    file(join(saved, `${GREP}.txt`));
    symlinkSync(login, join(saved, "toolu_01Linked.txt"));
    file(join(other, FOLDER, "tool-results", `${GREP}.txt`));
    symlinkSync(join(other, FOLDER), join(project, "linked-folder"));
    file(join(saved, "call$1.txt"));
    file(join(saved, "call%3A1.txt"));
    // Each path, and whether it is this session's own saved output.
    const paths: [string, boolean][] = [
      [join(saved, `${GREP}.txt`), true],
      [join(saved, `${GREP}.json`), true],
      [join(project, SESSION, "tool-results", "toolu_1.txt"), true],
      [join(saved, "toolu_01NamedInText.txt"), false],
      [join(saved, "toolu_01NeverAsked.txt"), false],
      [join(saved, "toolu_01Late.txt"), false],
      [join(saved, "toolu_01ReadItself.txt"), false],
      [join(saved, `${GREP}.txt.bak`), false],
      [join(saved, `x${GREP}.txt`), false],
      [join(other, FOLDER, "tool-results", `${GREP}.txt`), false],
      [join(`${project}-x`, FOLDER, "tool-results", `${GREP}.txt`), false],
      [join(other, SESSION, "tool-results", `${GREP}.txt`), false],
      [join(project, `${FOLDER}.jsonl`), false],
      [join(project, `${SESSION}.jsonl`), false],
      [join(project, FOLDER, `${GREP}.txt`), false],
      [join(project, FOLDER, "memory", `${GREP}.txt`), false],
      [join(cfg, FOLDER, "tool-results", `${GREP}.txt`), false],
      [login, false],
      [saved, false],
      [join(saved, GREP, "page-1.txt"), false],
      [join(saved, "toolu_01Linked.txt"), false],
      [join(project, "linked-folder", "tool-results", `${GREP}.txt`), false],
      [`${saved}/../tool-results/${GREP}.txt`, false],
      [`${saved}/../../../../.credentials.json`, false],
      [join(saved, "call$1.txt"), false],
      [join(saved, "call%3A1.txt"), false],
      [`$CLAUDE_CONFIG_DIR/projects/${claudeProjectName(snapshotDir)}/${FOLDER}/tool-results/${GREP}.txt`, false],
    ];
    const id = (path: string, i: number) => (path.includes("ReadItself") ? "toolu_01ReadItself" : `toolu_01Read${i}`);
    const text = lines(
      INIT,
      ...[GREP, "toolu_01Linked", "call$1", "call%3A1"].flatMap((call) => [asks(call), gets(call, `Full output saved to: ${join(saved, "toolu_01NamedInText.txt")}`)]),
      gets("toolu_01NeverAsked"),
      asks("toolu_01Late"),
      ...paths.flatMap(([path], i) => [asks(id(path, i), "Read", { file_path: path }), gets(id(path, i))]),
      gets("toolu_01Late"),
      // A listing of the saved results: of the folder named by the session id, as before; never of another.
      asks("toolu_01GlobSession", "Glob", { pattern: `${join(project, SESSION)}/tool-results/*.txt` }),
      asks("toolu_01GlobFolder", "Glob", { pattern: `${saved}/*.txt` }),
      asks("toolu_01GlobProjects", "Glob", { pattern: `${cfg}/projects/*/${SESSION}/tool-results/*.txt` }),
      ANSWER,
    );
    const session = start(snapshotDir, standIn(JSON.stringify(text)));
    const turn = await session.send("Review this.");
    const entries = turn.calls.map((call) => classify(snapshotDir, call, turn.own));
    session.kill!();
    expect(turn.failure).toBeNull();
    const reads = entries.filter((e) => e.tool === "Read");
    expect(reads.map((e) => [e.path, e.own === true])).toEqual(paths);
    expect(reads.filter((e) => e.inside !== false)).toEqual([]);
    expect(entries.filter((e) => e.tool === "Glob").map((e) => [e.inside, e.own === true])).toEqual([[false, true], [false, false], [false, false]]);
  });

  it("12. a result saved in an earlier turn is still the session's own", async () => {
    const { snapshotDir, saved } = layout();
    const path = file(join(saved, `${GREP}.txt`));
    const first = lines(INIT, asks(GREP), gets(GREP), ANSWER);
    const second = lines(INIT, asks("toolu_01Read", "Read", { file_path: path }), gets("toolu_01Read"), ANSWER);
    const session = start(snapshotDir, standIn(`turn === 1 ? ${JSON.stringify(first)} : ${JSON.stringify(second)}`));
    await session.send("Review this.");
    const turn = await session.send("Correct this.");
    const entry = classify(snapshotDir, turn.calls[0]!, turn.own);
    session.kill!();
    expect(entry).toMatchObject({ tool: "Read", path, inside: false, own: true, ok: true });
  });

  it("16. a result whose call id Claude Code encodes, and a page WebFetch saved, are the session's own and go when it is killed", async () => {
    const { snapshotDir, project, saved } = layout();
    const page = file(join(saved, "webfetch-1798179741508-3iuxdc.pdf"));
    const encoded = file(join(saved, "functions.Grep%3A0.txt"));
    file(join(saved, "functions.Grep%3A1.txt"));
    file(join(saved, "%E0%A4%A.txt"));
    file(join(saved, "%00WebFetch"));
    const reads: [string, boolean][] = [
      [page, false],
      [page, true],
      [encoded, true],
      [join(saved, "functions.Grep%3A1.txt"), false],
      [join(saved, "%E0%A4%A.txt"), false],
      [join(saved, "webfetch-1798179741508-3iuxdc.pdf.bak"), false],
      [join(saved, "webfetch-notes.txt"), false],
      [join(saved, "%00WebFetch"), false],
      [join(project, "webfetch-1798179741508-3iuxdc.pdf"), false],
    ];
    const read = (i: number) => [asks(`toolu_01Read${i}`, "Read", { file_path: reads[i]![0] }), gets(`toolu_01Read${i}`)];
    const text = lines(
      INIT,
      asks("functions.Grep:0"),
      gets("functions.Grep:0"),
      asks("functions.WebFetch:1", "WebFetch", { url: "https://example.com/a.pdf" }),
      ...read(0),
      gets("functions.WebFetch:1"),
      ...reads.slice(1).flatMap((_, i) => read(i + 1)),
      ANSWER,
    );
    const session = start(snapshotDir, standIn(JSON.stringify(text)));
    const turn = await session.send("Review this.");
    const entries = turn.calls.map((call) => classify(snapshotDir, call, turn.own)).filter((e) => e.tool === "Read");
    session.kill!();
    expect(entries.map((e) => [e.path, e.own === true])).toEqual(reads);
    expect(existsSync(project)).toBe(false);
  });

  it("16. a folder that holds only a page WebFetch saved goes with the session that fetched one, never while another that did still runs", async () => {
    const { snapshotDir, project } = layout();
    const first = file(join(project, "the-first-session", "tool-results", "webfetch-1798179741508-3iuxdc.pdf"));
    const text = JSON.stringify(lines(INIT, asks("toolu_01Web", "WebFetch", { url: "https://example.com/a.pdf" }), gets("toolu_01Web"), ANSWER));
    const [one, two, none] = [start(snapshotDir, standIn(text)), start(snapshotDir, standIn(text)), start(snapshotDir, standIn(JSON.stringify(lines(INIT, asks(GREP), gets(GREP), ANSWER))))];
    for (const session of [one, two, none]) await session.send("Review this.");
    one.kill!();
    expect(existsSync(first)).toBe(true);
    two.kill!();
    expect(existsSync(project)).toBe(false);
    file(first);
    none.kill!();
    expect(existsSync(first)).toBe(true);
  });

  it("13. in a snapshot whose project name passes 200 characters, which Claude Code cuts, the read stays outside", async () => {
    const parent = realpathSync(tempDir("oq-stream-long-"));
    const long = join(parent, "x".repeat(210 - parent.length));
    mkdirSync(long);
    const { snapshotDir, saved } = layout(long);
    const path = file(join(saved, `${GREP}.txt`));
    const session = start(snapshotDir, standIn(JSON.stringify(lines(INIT, asks(GREP), gets(GREP), asks("toolu_01Read", "Read", { file_path: path }), gets("toolu_01Read"), ANSWER))));
    const turn = await session.send("Review this.");
    const entry = classify(snapshotDir, turn.calls[1]!, turn.own);
    session.kill!();
    expect(claudeProjectName(snapshotDir).length).toBeGreaterThan(200);
    expect(entry.path).toBe(path);
    expect(entry.own).toBeUndefined();
  });

  it("14. a session killed after it saved a result, before the result reached us, leaves none of it", async () => {
    const { cfg, snapshotDir, project, saved } = layout();
    const path = file(join(saved, `${GREP}.txt`));
    const bin = standIn(JSON.stringify(lines(INIT, asks(GREP), ANSWER)));
    const session = start(snapshotDir, bin);
    await session.send("Review this.");
    expect(existsSync(path)).toBe(true);
    session.kill!();
    expect(existsSync(project)).toBe(false);
    expect(existsSync(join(cfg, "projects"))).toBe(true);
  });

  it("14. a session whose saved results Claude Code removed itself leaves no empty project folder", async () => {
    const { cfg, snapshotDir, project } = layout();
    mkdirSync(project);
    const session = start(snapshotDir, standIn(JSON.stringify(lines(INIT, asks(GREP), gets(GREP), ANSWER))));
    await session.send("Review this.");
    await session.close();
    expect(existsSync(project)).toBe(false);
    expect(existsSync(join(cfg, "projects"))).toBe(true);
  });

  it("15. the cleanup leaves another session's folder and whatever a link leads to", async () => {
    const { cfg, snapshotDir, project, saved } = layout();
    const outside = tempDir("oq-claude-outside-");
    file(join(saved, `${GREP}.txt`));
    const kept = [
      file(join(project, "another-session", "tool-results", "toolu_01Another.txt")),
      file(join(project, "not-saved-results", `${GREP}.txt`)),
      file(join(cfg, "projects", `${claudeProjectName(snapshotDir)}-x`, FOLDER, "tool-results", `${GREP}.txt`)),
      file(join(outside, "folder", "tool-results", `${GREP}.txt`)),
      file(join(outside, `${GREP}.txt`)),
    ];
    symlinkSync(join(outside, "folder"), join(project, "linked-folder"));
    mkdirSync(join(project, "linked-results"));
    symlinkSync(join(outside, "folder", "tool-results"), join(project, "linked-results", "tool-results"));
    mkdirSync(join(project, "linked-file", "tool-results"), { recursive: true });
    symlinkSync(join(outside, `${GREP}.txt`), join(project, "linked-file", "tool-results", `${GREP}.txt`));
    const session = start(snapshotDir, standIn(JSON.stringify(lines(INIT, asks(GREP), gets(GREP), ANSWER))));
    await session.send("Review this.");
    await session.close();
    expect(existsSync(join(project, FOLDER))).toBe(false);
    for (const path of [...kept, join(project, "linked-folder"), join(project, "linked-results", "tool-results"), join(project, "linked-file", "tool-results", `${GREP}.txt`)]) expect(existsSync(path), path).toBe(true);
  });

  it("15. of two sessions on one snapshot whose provider gave both the same call id, the first to close leaves the other's folder", async () => {
    const { snapshotDir, project } = layout();
    const running = file(join(project, "the-running-session", "tool-results", "call_1.txt"));
    file(join(project, "the-closed-session", "tool-results", "call_1.txt"));
    const bin = standIn(JSON.stringify(lines(INIT, asks("call_1"), gets("call_1"), ANSWER)));
    const [first, second] = [start(snapshotDir, bin), start(snapshotDir, bin)];
    await Promise.all([first.send("Review this."), second.send("Review this.")]);
    await first.close();
    expect(existsSync(running)).toBe(true);
    await second.close();
    expect(existsSync(project)).toBe(false);
  });
});

describe("CLAUDE_CODE_OAUTH_TOKEN allowlist and error/trace redaction (T4, C1)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes CLAUDE_CODE_OAUTH_TOKEN only to reviewerEnv, never to codexEnv, agyEnv, scannerEnv or smallEnv", () => {
    const fakeToken = "sk-ant-oat01-fake-cloud-oauth-token-123456";
    const env = { PATH: "/usr/bin:/bin", HOME: "/tmp/home", CLAUDE_CODE_OAUTH_TOKEN: fakeToken };
    expect(reviewerEnv(env).CLAUDE_CODE_OAUTH_TOKEN).toBe(fakeToken);
    expect(codexEnv(env).CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(agyEnv("/usr/bin/agy", null, env).CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", fakeToken);
    expect(scannerEnv().CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(smallEnv().CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("redacts CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN from saved errors and non-path call fields without breaking path coverage (item 5)", async () => {
    const fakeOauth = "sk-ant-oat01-fake-oauth-leak-987654";
    const fakeApiKey = "src";
    const fakeAuth = "sk-ant-auth-fake-token-987654";
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", fakeOauth);
    vi.stubEnv("ANTHROPIC_API_KEY", fakeApiKey);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", fakeAuth);

    const errEvents = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-redact", tools: ["Read", "Grep", "Glob"], mcp_servers: [] }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "src/app.ts" } },
            { type: "tool_use", id: "toolu_2", name: "Grep", input: { pattern: `${fakeOauth} ${fakeAuth}`, path: "src/app.ts" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: false, content: "ok" }] },
        tool_use_result: { file: { filePath: "src/app.ts", startLine: 1, numLines: 3, content: "a\nb\nc\n" } },
      }),
      JSON.stringify({
        type: "result",
        subtype: "error",
        is_error: true,
        num_turns: 1,
        result: `Auth error with ${fakeOauth} and ${fakeAuth}`,
      }),
      "",
    ].join("\n");

    const { turn, snapshotDir } = await runOnce(standIn(JSON.stringify(errEvents)));
    mkdirSync(join(snapshotDir, "src"), { recursive: true });
    writeFileSync(join(snapshotDir, "src", "app.ts"), "a\nb\nc\n");
    expect(turn.failure).toBeTruthy();
    expect(turn.failure).not.toContain(fakeOauth);
    expect(turn.failure).not.toContain(fakeAuth);
    expect(turn.failure).toContain("[redacted]");

    // Short placeholder ANTHROPIC_API_KEY ("src") must not corrupt path classification/coverage.
    const readEntry = classify(snapshotDir, turn.calls[0]!, turn.own);
    expect(readEntry).toMatchObject({ tool: "Read", path: "src/app.ts", inside: true, range: [1, 3], ok: true });

    // Non-path strings (Grep.pattern, WebFetch.url, WebFetch.prompt) are redacted.
    const serializedCalls = JSON.stringify(turn.calls);
    expect(serializedCalls).not.toContain(fakeOauth);
    expect(serializedCalls).not.toContain(fakeAuth);
  });

  it("redacts and caps subtype fallback on is_error when result is empty", async () => {
    const fakeOauth = "sk-ant-oat01-fake-subtype-leak-987654";
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", fakeOauth);
    const longSubtype = `error_with_${fakeOauth}_${"x".repeat(250)}`;
    const errEvents = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-subtype", tools: ["Read", "Grep", "Glob"], mcp_servers: [] }),
      JSON.stringify({ type: "result", subtype: longSubtype, is_error: true, num_turns: 1, result: "" }),
      "",
    ].join("\n");
    const { turn } = await runOnce(standIn(JSON.stringify(errEvents)));
    expect(turn.failure).toBeTruthy();
    expect(turn.failure).not.toContain(fakeOauth);
    expect(turn.failure).toContain("[redacted]");
    const detail = /\((.*)\)$/.exec(turn.failure!)?.[1] ?? "";
    expect(detail.length).toBeLessThanOrEqual(200);
  });
});
