// The 5-minute (300-second) silence watchdog across all three agent drivers
// (Claude Code, Codex, Antigravity) and the retry-once behaviour in both
// staged and one-step review paths. Real stand-in scripts stand in for the
// agent binaries; the drivers, process groups, snapshots and review loops are
// real.
//
// Ways it could fail, written before the code:
//  1. SILENCE_TIMEOUT_MS is not 300,000 ms (5 minutes), or SILENCE_TIMED_OUT
//     reads as cannotServe, a boundary breach or the total-deadline TIMED_OUT.
//  2. Claude driver: a hanging stand-in that emits zero bytes is not stopped
//     at silenceTimeoutMs, leaves its child process alive, or omits the
//     silence failure string.
//  3. Claude driver: a streaming stand-in emitting stdout or stderr chunks
//     every 100 ms past silenceTimeoutMs is wrongly killed instead of
//     completing cleanly.
//  4. Codex driver: a hanging stand-in that emits zero bytes is not stopped
//     at silenceTimeoutMs, leaves its child process alive, or omits the
//     silence failure string.
//  5. Codex driver: a streaming stand-in emitting stdout or stderr chunks
//     every 100 ms past silenceTimeoutMs is wrongly killed instead of
//     completing cleanly.
//  6. Antigravity driver: a hanging stand-in (during session/prompt or during
//     startup with zero output) is not stopped at silenceTimeoutMs, leaves
//     its child process alive, or omits the silence failure string.
//  7. Antigravity driver: a streaming stand-in emitting thought chunks on
//     stdout or progress chunks on stderr every 100 ms past silenceTimeoutMs
//     is wrongly killed instead of completing cleanly.
//  8. Staged review: a finder, verifier or verifier assembly correction
//     stopped on silence is not retried once when time remains, or succeeds
//     on retry yet still marks the review timed out/incomplete, or retries
//     more than once when attempt 2 also goes silent.
//  9. One-step review: an agent session stopped on silence is not retried
//     once when time remains, retries when the deadline has already passed,
//     retries more than once when attempt 2 also goes silent, or triggers
//     reviewer-list fallback instead of surfacing the failure cleanly.
// 10. createSilenceWatchdog leaves pending timers behind after disarm() or
//     after firing on silence.
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "@openqodex/core";
import type { FindAnswer, ReviewUnit, VerifyAnswer, VerifyBatch } from "@openqodex/core";
import { agyCheck, antigravityDriver } from "../src/agents/antigravity.js";
import { claudeArgs, claudeDriver } from "../src/agents/claude.js";
import { codexDriver } from "../src/agents/codex.js";
import { SILENCE_TIMED_OUT, SILENCE_TIMEOUT_MS, TIMED_OUT, cannotServe, createSilenceWatchdog } from "../src/agents/driver.js";
import type { ReviewerDriver, ReviewerSession, Turn } from "../src/agents/driver.js";
import { runReviewCore } from "../src/review-change.js";
import type { Snapshot, SnapshotMaker } from "../src/review-change.js";
import { runStagedReview } from "../src/stages.js";
import type { StagedArgs } from "../src/stages.js";
import { changeRepo } from "./repos.js";
import { candidate, cleanupFixtures, fixture, scanner, verdict } from "./staged-fixture.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

// A busy machine can take over a second to start a stand-in, which is silence
// too. One that streams does so for longer than this.
const SILENCE_MS = 3_000;
const STREAM_CHUNKS = SILENCE_MS / 100 + 2;

const openSessions: ReviewerSession[] = [];

// Stub host-agent environment variables before each test to avoid test flakiness
// when run in a host-agent shell (CODEX_THREAD_ID, CLAUDECODE, CURSOR_AGENT)
beforeEach(() => {
  vi.stubEnv("CODEX_THREAD_ID", "");
  vi.stubEnv("CLAUDECODE", "");
  vi.stubEnv("CURSOR_AGENT", "");
});

afterEach(async () => {
  vi.useRealTimers();
  for (const s of openSessions.splice(0)) await s.close();
  vi.unstubAllEnvs();
});
afterAll(() => {
  cleanupFixtures();
  removeTempDirs();
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function allGone(pids: number[]): Promise<boolean> {
  for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 20));
  return pids.every((p) => !alive(p));
}

function writeScript(prefix: string, name: string, lines: string[]): string {
  const dir = realpathSync(tempDir(prefix));
  const bin = join(dir, name);
  writeFileSync(bin, [`#!${process.execPath}`, ...lines, ""].join("\n"));
  chmodSync(bin, 0o755);
  return bin;
}

const CLAUDE_INIT = JSON.stringify({
  type: "system",
  subtype: "init",
  session_id: "silence-test-session",
  tools: ["Glob", "Grep", "Read"],
  mcp_servers: [],
});
const CLAUDE_RESULT = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 1,
  result: '{"ok":true}',
  total_cost_usd: 0.001,
  modelUsage: { "claude-opus-5-5": { inputTokens: 10, outputTokens: 5 } },
});

function claudeHangStandIn(): string {
  return writeScript("oq-claude-hang-", "claude", [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "process.stdin.once('data', () => {",
    "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "  writeFileSync(__filename + '.pids', `${process.pid} ${child.pid}`);",
    "});",
    "setInterval(() => {}, 1000);",
  ]);
}

function claudeStreamStandIn(stream: "stdout" | "stderr"): string {
  const tickLine =
    stream === "stdout"
      ? "process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'tick ' + count }] } }) + '\\n');"
      : "process.stderr.write('progress ' + count + '\\n');";
  return writeScript(`oq-claude-stream-${stream}-`, "claude", [
    "process.stdin.once('data', () => {",
    `  process.stdout.write(${JSON.stringify(CLAUDE_INIT + "\n")});`,
    "  let count = 0;",
    "  const iv = setInterval(() => {",
    "    count++;",
    `    ${tickLine}`,
    `    if (count >= ${STREAM_CHUNKS}) {`,
    "      clearInterval(iv);",
    `      process.stdout.write(${JSON.stringify(CLAUDE_RESULT + "\n")});`,
    "    }",
    "  }, 100);",
    "});",
    "process.stdin.on('end', () => process.exit(0));",
  ]);
}

function codexHangStandIn(): string {
  return writeScript("oq-codex-hang-", "codex", [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "  writeFileSync(__filename + '.pids', `${process.pid} ${child.pid}`);",
    "});",
    "setInterval(() => {}, 1000);",
  ]);
}

function codexStreamStandIn(stream: "stdout" | "stderr"): string {
  const tickLine =
    stream === "stdout"
      ? "process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'step ' + count } }) + '\\n');"
      : "process.stderr.write('working ' + count + '\\n');";
  const answer = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"ok":true}' } });
  const done = JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } });
  return writeScript(`oq-codex-stream-${stream}-`, "codex", [
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    "  let count = 0;",
    "  const iv = setInterval(() => {",
    "    count++;",
    `    ${tickLine}`,
    `    if (count >= ${STREAM_CHUNKS}) {`,
    "      clearInterval(iv);",
    `      process.stdout.write(${JSON.stringify(answer + "\n" + done + "\n")}, () => process.exit(0));`,
    "    }",
    "  }, 100);",
    "});",
  ]);
}

async function agySetup(scriptLines: string[]): Promise<{ tree: string; bin: string }> {
  const home = realpathSync(tempDir("oq-agy-silence-home-"));
  vi.stubEnv("OPENQODEX_HOME", home);
  const tree = join(home, "checkouts", "c1", "tree");
  mkdirSync(join(tree, "src"), { recursive: true });
  writeFileSync(join(tree, "src/a.js"), "const a = 1;\n");
  expect(await agyCheck(tree)).toBeNull();
  const bin = writeScript("oq-agy-silence-bin-", "agy", scriptLines);
  return { tree, bin };
}

function agyPromptScript(mode: "hang-prompt" | "hang-init" | "stream-stdout" | "stream-stderr"): string[] {
  if (mode === "hang-init") {
    return [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "writeFileSync(__filename + '.pids', `${process.pid} ${child.pid}`);",
      "process.stdin.resume();",
      "setInterval(() => {}, 1000);",
    ];
  }
  const promptBody =
    mode === "hang-prompt"
      ? [
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
          "writeFileSync(__filename + '.pids', `${process.pid} ${child.pid}`);",
        ]
      : [
          "let count = 0;",
          "const iv = setInterval(() => {",
          "  count++;",
          mode === "stream-stdout"
            ? "  send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking ' + count } } } });"
            : "  process.stderr.write('thinking ' + count + '\\n');",
          `  if (count >= ${STREAM_CHUNKS}) {`,
          "    clearInterval(iv);",
          "    send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{\"ok\":true}' } } } });",
          "    send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0 } } });",
          "  }",
          "}, 100);",
        ];
  return [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');",
    "let buf = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    "  buf += chunk;",
    "  for (let nl = buf.indexOf('\\n'); nl !== -1; nl = buf.indexOf('\\n')) {",
    "    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);",
    "    if (!line.trim()) continue;",
    "    const msg = JSON.parse(line);",
    "    if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });",
    "    else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's1', models: { availableModels: [{ modelId: 'gemini-4-neon-medium', name: 'gemini-4-neon-medium' }, { modelId: 'gemini-4-neon-high', name: 'gemini-4-neon-high' }] } } });",
    "    else if (msg.method === 'session/set_model') send({ id: msg.id, result: {} });",
    "    else if (msg.method === 'session/prompt') {",
    ...promptBody.map((l) => `      ${l}`),
    "    }",
    "  }",
    "});",
    mode.startsWith("stream") ? "process.stdin.on('end', () => process.exit(0));" : "setInterval(() => {}, 1000);",
  ];
}

describe("silence timeout constants and classification (1)", () => {
  it("1. SILENCE_TIMEOUT_MS is 5 minutes and SILENCE_TIMED_OUT is neither cannotServe nor TIMED_OUT", () => {
    expect(SILENCE_TIMEOUT_MS).toBe(300_000);
    expect(SILENCE_TIMED_OUT).not.toBe(TIMED_OUT);
    expect(SILENCE_TIMED_OUT).toMatch(/no output for 5 minutes/i);
    expect(cannotServe(SILENCE_TIMED_OUT)).toBe(false);
  });
});

describe("Claude driver silence watchdog (2, 3)", () => {
  it("2. stops a silent hanging stand-in at silenceTimeoutMs, kills its process group and reports silence", async () => {
    const bin = claudeHangStandIn();
    const snapshotDir = realpathSync(tempDir("oq-claude-snap-"));
    const started = Date.now();
    const session = claudeDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false, silenceTimeoutMs: SILENCE_MS });
    openSessions.push(session);
    const turn = await session.send("Review this.");
    const elapsed = Date.now() - started;
    expect(turn.failure).toBe(SILENCE_TIMED_OUT);
    expect(turn.boundary).not.toBe(true);
    expect(turn.finalText).toBe("");
    expect(elapsed).toBeGreaterThanOrEqual(SILENCE_MS - 50);
    expect(elapsed).toBeLessThan(SILENCE_MS + 10_000);
    await session.close();
    const pids = existsSync(`${bin}.pids`) ? readFileSync(`${bin}.pids`, "utf8").trim().split(" ").map(Number) : [];
    expect(pids.length).toBeGreaterThanOrEqual(1);
    expect(await allGone(pids)).toBe(true);
  });

  for (const stream of ["stdout", "stderr"] as const) {
    it(`3. does not stop a stand-in streaming periodic ${stream} chunks every 100 ms past silenceTimeoutMs`, async () => {
      const bin = claudeStreamStandIn(stream);
      const snapshotDir = realpathSync(tempDir("oq-claude-snap-"));
      const session = claudeDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false, silenceTimeoutMs: SILENCE_MS });
      openSessions.push(session);
      const turn = await session.send("Review this.");
      expect(turn.failure).toBeNull();
      expect(turn.finalText).toBe('{"ok":true}');
      await session.close();
    });
  }

  it("Claim 7: passes --include-partial-messages and resets the silence watchdog on stream_event deltas without altering turn output", async () => {
    expect(claudeArgs(false)).toContain("--include-partial-messages");
    expect(claudeArgs(true, "opus", "medium")).toContain("--include-partial-messages");

    // Stand-in that requires --include-partial-messages to emit stream_event deltas
    // every 100 ms past silenceTimeoutMs before emitting the final result.
    const bin = writeScript("oq-claude-partial-watchdog-", "claude", [
      "const hasPartial = process.argv.includes('--include-partial-messages');",
      "process.stdin.once('data', () => {",
      `  process.stdout.write(${JSON.stringify(CLAUDE_INIT + "\n")});`,
      "  let count = 0;",
      "  const iv = setInterval(() => {",
      "    count++;",
      "    if (hasPartial) {",
      "      const delta = count <= 6",
      "        ? { type: 'thinking_delta', thinking: 'step ' + count }",
      "        : { type: 'text_delta', text: 'chunk ' + count };",
      "      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta } }) + '\\n');",
      "    }",
      `    if (count >= ${STREAM_CHUNKS}) {`,
      "      clearInterval(iv);",
      `      process.stdout.write(${JSON.stringify(CLAUDE_RESULT + "\n")});`,
      "    }",
      "  }, 100);",
      "});",
      "process.stdin.on('end', () => process.exit(0));",
    ]);

    const snapshotDir = realpathSync(tempDir("oq-claude-partial-snap-"));
    const session = claudeDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false, silenceTimeoutMs: SILENCE_MS });
    openSessions.push(session);
    const turn = await session.send("Review this.");
    expect(turn.failure).toBeNull();
    expect(turn.finalText).toBe('{"ok":true}');
    expect(turn.calls).toEqual([]);
    expect(turn.usage).toEqual({
      turns: 1,
      input_tokens: 10,
      output_tokens: 5,
      fresh_input_tokens: 10,
      cost_usd: 0.001,
    });
    await session.close();
  });
});

describe("Codex driver silence watchdog (4, 5)", () => {
  it("4. stops a silent hanging stand-in at silenceTimeoutMs, kills its process group and reports silence", async () => {
    const bin = codexHangStandIn();
    const snapshotDir = realpathSync(tempDir("oq-codex-snap-"));
    const started = Date.now();
    const session = codexDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false, silenceTimeoutMs: SILENCE_MS });
    openSessions.push(session);
    const turn = await session.send("Review this.");
    const elapsed = Date.now() - started;
    expect(turn.failure).toBe(SILENCE_TIMED_OUT);
    expect(turn.boundary).not.toBe(true);
    expect(turn.finalText).toBe("");
    expect(elapsed).toBeGreaterThanOrEqual(SILENCE_MS - 50);
    expect(elapsed).toBeLessThan(SILENCE_MS + 10_000);
    await session.close();
    const pids = existsSync(`${bin}.pids`) ? readFileSync(`${bin}.pids`, "utf8").trim().split(" ").map(Number) : [];
    expect(pids.length).toBeGreaterThanOrEqual(1);
    expect(await allGone(pids)).toBe(true);
  });

  for (const stream of ["stdout", "stderr"] as const) {
    it(`5. does not stop a stand-in streaming periodic ${stream} chunks every 100 ms past silenceTimeoutMs`, async () => {
      const bin = codexStreamStandIn(stream);
      const snapshotDir = realpathSync(tempDir("oq-codex-snap-"));
      const session = codexDriver.start({ snapshotDir, deadline: Date.now() + 30_000, bin, web: false, silenceTimeoutMs: SILENCE_MS });
      openSessions.push(session);
      const turn = await session.send("Review this.");
      expect(turn.failure).toBeNull();
      expect(turn.finalText).toBe('{"ok":true}');
      await session.close();
    });
  }
});

describe("Antigravity driver silence watchdog (6, 7)", () => {
  for (const mode of ["hang-prompt", "hang-init"] as const) {
    it(`6. stops a silent hanging stand-in (${mode}) at silenceTimeoutMs, kills its process group and reports silence`, async () => {
      const { tree, bin } = await agySetup(agyPromptScript(mode));
      const started = Date.now();
      const session = antigravityDriver.start({ snapshotDir: tree, deadline: Date.now() + 30_000, bin, web: false, silenceTimeoutMs: SILENCE_MS });
      openSessions.push(session);
      const pid = session.pid!;
      const turn = await session.send("Review this.");
      const elapsed = Date.now() - started;
      expect(turn.failure).toBe(SILENCE_TIMED_OUT);
      expect(turn.finalText).toBe("");
      expect(elapsed).toBeGreaterThanOrEqual(SILENCE_MS - 50);
      expect(elapsed).toBeLessThan(SILENCE_MS + 10_000);
      await session.close();
      const extra = existsSync(`${bin}.pids`) ? readFileSync(`${bin}.pids`, "utf8").trim().split(" ").map(Number) : [];
      const pids = [...new Set([pid, ...extra])];
      expect(pids.length).toBeGreaterThanOrEqual(2);
      expect(await allGone(pids)).toBe(true);
    });
  }

  for (const mode of ["stream-stdout", "stream-stderr"] as const) {
    it(`7. does not stop a stand-in streaming periodic chunks (${mode}) every 100 ms past silenceTimeoutMs`, async () => {
      const { tree, bin } = await agySetup(agyPromptScript(mode));
      const session = antigravityDriver.start({ snapshotDir: tree, deadline: Date.now() + 30_000, bin, web: false, silenceTimeoutMs: SILENCE_MS });
      openSessions.push(session);
      const turn = await session.send("Review this.");
      expect(turn.failure).toBeNull();
      expect(turn.finalText).toBe('{"ok":true}');
      await session.close();
    });
  }
});

describe("retry once on silence stop in staged review (8)", () => {
  const usage = { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null };
  const okTurn = (value: unknown): Turn => ({ finalText: JSON.stringify(value), calls: [], usage, sessionId: null, failure: null });
  const silentTurn = (): Turn => ({ finalText: "", calls: [], usage, sessionId: null, failure: SILENCE_TIMED_OUT });
  type Brief = { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string };

  function stagedHarness(
    failRoles: Set<string>,
    opts: { files?: string[]; editVerify?: (role: string, answer: VerifyAnswer) => void; withScanner?: boolean } = {},
  ) {
    const f = fixture(opts.files ?? ["a.txt"]);
    if (opts.withScanner) f.scan.candidates.push(scanner("a.txt"));
    const started: string[] = [];
    const args: StagedArgs = {
      snapshotDir: f.dir,
      change: f.change,
      scan: f.scan,
      config: f.config,
      manifest: f.manifest,
      secrets: [],
      deadline: Date.now() + 60_000,
      now: Date.now,
      traced: false,
      say: () => {},
      findBrief: (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(unit.files), carried: unit.hunks }),
      verifyBrief: (batch) => ({ text: JSON.stringify({ batch }) }),
      openSession: (role) => {
        started.push(role);
        return {
          async send(text: string): Promise<Turn> {
            if (failRoles.has(role)) return silentTurn();
            const brief = JSON.parse(text.split("\nPrevious answer:")[0]!) as Brief;
            if (brief.unit) {
              const answer: FindAnswer = {
                version: "find-3",
                change_id: f.change.id,
                unit: brief.unit.id,
                examined: brief.unit.hunks.map((h) => h.id),
                summary: "The operation changed.",
                candidates: brief.pass === "all" ? [candidate(brief.unit.files[0]!)] : [],
              };
              return okTurn(answer);
            }
            const answer: VerifyAnswer = { version: "verify-2", change_id: f.change.id, verdicts: brief.batch!.candidates.map((c) => verdict(c)) };
            opts.editVerify?.(role, answer);
            return okTurn(answer);
          },
          close() {},
        };
      },
    };
    return { args, started };
  }

  it("8a. retries a silent finder once and completes cleanly when attempt 2 answers", async () => {
    const h = stagedHarness(new Set(["finder:u1:all"]));
    const r = await runStagedReview(h.args);
    expect(h.started).toContain("finder:u1:all");
    expect(h.started).toContain("finder:u1:all:retry1");
    expect(r.missing).toEqual([]);
    expect(r.report.verdict).toBe("passed");
    expect(r.report.findings).toHaveLength(1);
  });

  it("8b. stops after 1 retry when a finder goes silent on both attempts and marks the review incomplete", async () => {
    const h = stagedHarness(new Set(["finder:u1:all", "finder:u1:all:retry1"]));
    const r = await runStagedReview(h.args);
    expect(h.started.filter((role) => role.startsWith("finder:u1:all"))).toEqual(["finder:u1:all", "finder:u1:all:retry1"]);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.missing.some((line) => line.includes(SILENCE_TIMED_OUT))).toBe(true);
    expect(r.missing.some((line) => line.includes(TIMED_OUT))).toBe(false);
  });

  it("8c. retries a silent verifier once and completes when attempt 2 answers, or fails incomplete after 1 retry", async () => {
    const ok = stagedHarness(new Set(["verifier:1"]));
    const okRes = await runStagedReview(ok.args);
    expect(ok.started.filter((role) => role.startsWith("verifier:1"))).toEqual(["verifier:1", "verifier:1:retry1"]);
    expect(okRes.missing).toEqual([]);
    expect(okRes.report.verdict).toBe("passed");
    expect(okRes.report.findings).toHaveLength(1);

    const both = stagedHarness(new Set(["verifier:1", "verifier:1:retry1"]));
    const bothRes = await runStagedReview(both.args);
    expect(both.started.filter((role) => role.startsWith("verifier:1"))).toEqual(["verifier:1", "verifier:1:retry1"]);
    expect(bothRes.report.verdict).toBe("incomplete");
    expect(bothRes.missing.some((line) => line.includes(SILENCE_TIMED_OUT))).toBe(true);
  });

  it("8d. retries a silent verifier assembly correction once and completes when attempt 2 answers, or marks incomplete after 1 retry", async () => {
    const triggerAssembly = (role: string, answer: VerifyAnswer) => {
      answer.verdicts.forEach((v) => { v.verdict = "refuted"; });
      if (!role.includes(":assembly")) answer.verdicts.find((v) => v.id === "c1")!.file_path = "missing.txt";
    };
    const ok = stagedHarness(new Set(["verifier:1:assembly1"]), { withScanner: true, editVerify: triggerAssembly });
    const okRes = await runStagedReview(ok.args);
    expect(ok.started.filter((role) => role.includes(":assembly"))).toEqual(["verifier:1:assembly1", "verifier:1:assembly1:retry1"]);
    expect(okRes.missing).toEqual([]);
    expect(okRes.report.verdict).toBe("passed");

    const both = stagedHarness(new Set(["verifier:1:assembly1", "verifier:1:assembly1:retry1"]), { withScanner: true, editVerify: triggerAssembly });
    const bothRes = await runStagedReview(both.args);
    expect(both.started.filter((role) => role.includes(":assembly"))).toEqual(["verifier:1:assembly1", "verifier:1:assembly1:retry1"]);
    expect(bothRes.report.verdict).toBe("incomplete");
    expect(bothRes.missing.some((line) => line.includes("were not verified"))).toBe(true);
  });
});

describe("retry once on silence stop in one-step review (9)", () => {
  function snapshots(): SnapshotMaker {
    return {
      async make(repoRoot, _sha, prefix) {
        const folder = realpathSync(tempDir(`oq-snap-${prefix}`));
        const tree = join(folder, "tree");
        cpSync(repoRoot, tree, { recursive: true, filter: (src) => !src.endsWith("/.git") && !src.includes("/.git/") });
        return { folder, tree };
      },
      placeSettings() {},
      async lfsPaths() { return 0; },
      async remove(_repoRoot, snapshot: Snapshot) { rmSync(snapshot.folder, { recursive: true, force: true }); },
      removeNow(_repoRoot, snapshot: Snapshot) { rmSync(snapshot.folder, { recursive: true, force: true }); },
    };
  }

  async function runOneStep(
    outcomes: ("silent" | "ok")[],
    opts: { advancePastDeadlineOnFirst?: boolean; reviewerList?: boolean } = {},
  ) {
    const repo = changeRepo();
    let now = 1_000_000;
    const timeoutMs = 60_000;
    let starts = 0;
    let fallbackStarts = 0;
    const events: string[] = [];

    const primaryDriver: ReviewerDriver = {
      name: "claude",
      traced: false,
      detect: async () => ({ ok: true, version: "2.1.336", bin: "/fake/claude" }),
      start(): ReviewerSession {
        const attempt = starts++;
        return {
          pid: 1000 + attempt,
          async send(brief: string): Promise<Turn> {
            const outcome = outcomes[attempt] ?? "silent";
            if (outcome === "silent") {
              if (opts.advancePastDeadlineOnFirst && attempt === 0) now += timeoutMs + 1;
              return { finalText: "", calls: [], usage: { turns: 1, input_tokens: 10, output_tokens: 0, cost_usd: null }, sessionId: `s${attempt}`, failure: SILENCE_TIMED_OUT };
            }
            const id = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "";
            const candidates = [...new Set([...brief.matchAll(/^- (c\d+) \[/gm)].map((m) => m[1]!))];
            const dropped = candidates.map((c) => ({ candidate: c, reason: "internal helper", file_path: "db/x.sql", line_number: 1 }));
            const finalText = JSON.stringify({ version: 2, change_id: id, summary: "Reviewed after retry.", findings: [], dropped });
            return { finalText, calls: [], usage: { turns: 1, input_tokens: 100, output_tokens: 20, cost_usd: null }, sessionId: `s${attempt}`, failure: null };
          },
          async close() {},
        };
      },
    };

    const fallbackDriver: ReviewerDriver = {
      name: "codex",
      traced: false,
      detect: async () => ({ ok: true, version: "0.171.0", bin: "/fake/codex" }),
      start(): ReviewerSession {
        fallbackStarts++;
        return {
          pid: 2000,
          async send(): Promise<Turn> {
            return { finalText: "", calls: [], usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, sessionId: null, failure: "should not run" };
          },
          async close() {},
        };
      },
    };

    const config = { ...structuredClone(DEFAULT_CONFIG), stages: false };
    const result = await runReviewCore(
      {
        repoRoot: repo.dir,
        config,
        scope: { base: repo.base },
        only: ["sqllint"],
        noGraph: true,
        reviewer: opts.reviewerList ? [{ tool: "claude" }, { tool: "codex" }] : "auto",
        web: false,
        timeoutMs,
        runtimeVersion: "0.0.0-test",
      },
      {
        drivers: [primaryDriver, fallbackDriver],
        snapshots: snapshots(),
        resolveTool: async () => ({ ok: false, status: "not_installed", reason: "test" }),
        resolveTarget: async () => { throw new Error("unused"); },
        instructions: () => ({ text: "", hash: null }),
        onEvent: (e) => {
          if (e.type === "progress" || e.type === "warning" || e.type === "reviewer-restarted") events.push(e.line);
        },
        now: () => now,
      },
    );
    return { result, starts, fallbackStarts, events };
  }

  it("9a. retries once when attempt 1 stops on silence and succeeds when attempt 2 answers", async () => {
    const r = await runOneStep(["silent", "ok"]);
    expect(r.starts).toBe(2);
    expect(r.result.ended).toBe("reviewed");
    if (r.result.ended === "reviewed") {
      expect(r.result.completion.status).toBe("complete");
      expect(r.result.report.verdict).toBe("passed");
      expect(r.result.usage.calls).toHaveLength(2);
    }
  });

  it("9b. stops after 1 retry when attempt 2 also goes silent, marks incomplete, and does not fall back to another reviewer", async () => {
    const r = await runOneStep(["silent", "silent"], { reviewerList: true });
    expect(r.starts).toBe(2);
    expect(r.fallbackStarts).toBe(0);
    expect(r.result.ended).toBe("reviewed");
    if (r.result.ended === "reviewed") {
      expect(r.result.completion.status).toBe("incomplete");
      expect(r.result.report.verdict).toBe("incomplete");
      expect(r.result.completion.missing).toContain(SILENCE_TIMED_OUT);
    }
  });

  it("9c. does not retry when the total deadline has already passed after attempt 1", async () => {
    const r = await runOneStep(["silent", "ok"], { advancePastDeadlineOnFirst: true });
    expect(r.starts).toBe(1);
    expect(r.result.ended).toBe("reviewed");
    if (r.result.ended === "reviewed") {
      expect(r.result.completion.status).toBe("incomplete");
      expect(r.result.completion.missing).toContain(SILENCE_TIMED_OUT);
    }
  });
});

describe("no dangling silence timers (10)", () => {
  it("10. createSilenceWatchdog leaves zero pending timers after disarm() and after firing on silence", () => {
    vi.useFakeTimers();
    let fired = 0;
    const watchdog = createSilenceWatchdog(300_000, () => { fired++; });

    expect(vi.getTimerCount()).toBe(0);
    watchdog.arm();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(150_000);
    watchdog.touch();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(200_000);
    expect(fired).toBe(0);
    watchdog.disarm();
    expect(vi.getTimerCount()).toBe(0);

    watchdog.arm();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(300_000);
    expect(fired).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
