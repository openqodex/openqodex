// Each model call of a review, read back from the saved raw streams
// (lib/calls.mjs). No reviewer runs here: the streams are written in the
// shape each tool printed. The failure list is at the top of lib/calls.mjs.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { agyCalls, callStats, claudeCalls, codexCalls, percentile, reviewCalls, streamLines } from "../lib/calls.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const line = (t, way, e) => `${t}\t${way}\t${typeof e === "string" ? e : JSON.stringify(e)}`;
const se = (event) => ({ type: "stream_event", event, parent_tool_use_id: null });

// A Claude Code session of two API responses: one that calls Read, then the answer.
const CLAUDE = [
  line(1000, ">", { type: "user", message: { role: "user", content: "Review this." } }),
  line(1010, "<", { type: "system", subtype: "init" }),
  line(1500, "<", se({ type: "message_start", message: { id: "m1", usage: { input_tokens: 3, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 1 } } })),
  line(1800, "<", se({ type: "content_block_delta", delta: { type: "text_delta", text: "Let" } })),
  line(2600, "<", se({ type: "message_delta", usage: { output_tokens: 40 } })),
  line(2610, "<", se({ type: "message_stop" })),
  line(2620, "<", { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } }),
  line(2900, "<", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } }),
  line(3400, "<", se({ type: "message_start", message: { id: "m2", usage: { input_tokens: 5, cache_read_input_tokens: 123, cache_creation_input_tokens: 0, output_tokens: 1 } } })),
  line(3500, "<", se({ type: "content_block_delta", delta: { type: "text_delta", text: "No" } })),
  line(4900, "<", se({ type: "message_delta", usage: { output_tokens: 300 } })),
  line(4910, "<", se({ type: "message_stop" })),
  line(4950, "<", { type: "result", result: "ok" }),
].join("\n");

// A Codex rollout of two requests, as codex-cli 0.171.0 writes it.
const ts = (ms) => new Date(Date.UTC(2026, 10, 21, 12, 0, 0) + ms).toISOString();
const ROLLOUT = [
  { timestamp: ts(0), type: "event_msg", payload: { type: "task_started" } },
  { timestamp: ts(5), type: "turn_context", payload: { model: "gpt-6.1-sol", effort: "medium", collaboration_mode: { settings: { reasoning_effort: "medium" } } } },
  { timestamp: ts(100), type: "response_item", payload: { type: "message", role: "user", content: [] } },
  { timestamp: ts(2100), type: "response_item", payload: { type: "custom_tool_call", call_id: "c1" } },
  { timestamp: ts(2150), type: "token_usage_record", payload: { usage: { input_tokens: 9000, cached_input_tokens: 4000, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 80 } } },
  { timestamp: ts(2150), type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 9000 } } } },
  { timestamp: ts(2400), type: "response_item", payload: { type: "custom_tool_call_output", call_id: "c1" } },
  { timestamp: ts(6400), type: "token_usage_record", payload: { usage: { input_tokens: 9500, cached_input_tokens: 9000, cache_write_input_tokens: 0, output_tokens: 700, reasoning_output_tokens: 300 } } },
].map((r) => JSON.stringify(r)).join("\n");

// agy's stream fixture (one tool-calling step, one answer, then a second message), with arrival times.
const AGY = readFileSync(new URL("../../packages/cli/test/fixtures/antigravity-stream.jsonl", import.meta.url), "utf8").trim().split("\n");
const agyStream = () => [line(0, ">", { event: "user", message: { content: "Review this." } }), ...AGY.map((l, i) => line(100 + i * 100, "<", l))].join("\n");

describe("one call per model request, from each tool's own record (failure 1)", () => {
  it("Claude Code: one call per message_start to message_stop, timed from the input reaching the stream, with its first token and its tokens", () => {
    const calls = claudeCalls(streamLines(CLAUDE));
    expect(calls).toEqual([
      { latencyMs: 1610, ttftMs: 800, inputTokens: 123, cacheReadTokens: 100, cacheWriteTokens: 20, outputTokens: 40, thinkingTokens: null, toolMsBefore: null },
      { latencyMs: 2010, ttftMs: 600, inputTokens: 128, cacheReadTokens: 123, cacheWriteTokens: 0, outputTokens: 300, thinkingTokens: null, toolMsBefore: 290 },
    ]);
  });

  it("Codex: one call per token_usage_record, timed by the rollout's own clock from the last input it recorded, with the effort its turn context names", () => {
    const r = codexCalls(ROLLOUT);
    expect(r.effort).toBe("medium");
    expect(r.calls).toEqual([
      { latencyMs: 2050, ttftMs: null, inputTokens: 9000, cacheReadTokens: 4000, cacheWriteTokens: 0, outputTokens: 200, thinkingTokens: 80, toolMsBefore: null },
      { latencyMs: 4000, ttftMs: null, inputTokens: 9500, cacheReadTokens: 9000, cacheWriteTokens: 0, outputTokens: 700, thinkingTokens: 300, toolMsBefore: 250 },
    ]);
  });

  it("agy: one call per agent_response step done, at agy's own duration, with a first token only for a step that streamed text", () => {
    const calls = agyCalls(streamLines(agyStream()));
    expect(calls.map((c) => c.latencyMs)).toEqual([4452, 5578, 4135]);
    expect(calls.map((c) => c.inputTokens)).toEqual([2232, 2475, 2724]);
    expect(calls.map((c) => c.thinkingTokens)).toEqual([91, 104, 23]);
    expect(calls[0].ttftMs).toBeNull();
    expect(calls[1].ttftMs).toBeGreaterThanOrEqual(0);
  });
});

describe("a review's calls over its sessions (failure 2)", () => {
  it("reads every session in a folder, names a Codex run with no rollout as missing, and sums model and tool time", () => {
    const dir = tempDir("oq-calls-");
    writeFileSync(join(dir, "claude-1000-aaaaaa.stream"), CLAUDE);
    writeFileSync(join(dir, "codex-2000-bbbbbb.stream"), line(0, ">", '"prompt"'));
    writeFileSync(join(dir, "codex-2000-bbbbbb.rollout.jsonl"), ROLLOUT);
    writeFileSync(join(dir, "codex-3000-cccccc.stream"), line(0, ">", '"prompt"'));
    const r = reviewCalls(dir);
    expect(r.calls.map((c) => `${c.session}#${c.n}`)).toEqual(["claude-1000-aaaaaa#1", "claude-1000-aaaaaa#2", "codex-2000-bbbbbb#1", "codex-2000-bbbbbb#2"]);
    expect(r.missing).toEqual(["codex-3000-cccccc: no rollout file, so its calls are not counted"]);
    expect(r.effort).toBe("medium");
    expect(r.stats).toMatchObject({ count: 4, sessions: 3, modelMs: 1610 + 2010 + 2050 + 4000, toolMs: 290 + 250 });
    expect(r.stats.latencyMs.p90).toBe(4000);
    expect(reviewCalls(join(dir, "none"))).toBeNull();
    mkdirSync(join(dir, "empty"));
    expect(reviewCalls(join(dir, "empty"))).toBeNull();
  });

  it("3. a call with no start has no latency and counts in no time", () => {
    expect(callStats([{ latencyMs: null, ttftMs: null, toolMsBefore: null }])).toMatchObject({ count: 1, latencyMs: { mean: null, median: null, p90: null, timed: 0 }, modelShare: null });
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
  });
});
