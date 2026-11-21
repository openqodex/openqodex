// Each model call of one review, read back from the raw streams its
// reviewer processes saved (OPENQODEX_REVIEWER_STREAMS, one folder per
// sample): how many calls the review made, and per call its latency, its
// time to first token where the stream shows one, its tokens, and the tool
// time before it (the gap since the session's call before ended).
//
// A stream file is <tool>-<ms>-<hex>.stream, one line per line sent (`>`)
// or received (`<`), each after the epoch milliseconds it was written or
// read at. Beside it the tool's own logs: <base>.rollout.jsonl (Codex) and
// <base>.transcript_full.jsonl (agy).
//
// Failure list, written before the code:
// 1. A tool's calls are counted from a source that does not show them all:
//    each tool is counted from the one record that has one entry per model
//    request (Claude Code's message_start/message_stop pairs, Codex's
//    token_usage_record lines, agy's agent_response steps), and EXACTNESS
//    says what each one leaves out.
// 2. A process whose log is missing reads as one with no calls: it is
//    named in `missing`, and the stats say how many sessions were read.
// 3. A latency is made up where the tool gives none: a call with no start
//    has a null latency, and time to first token is null where the stream
//    has no first token (Codex; an agy step that streamed no text).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** How exact each tool's numbers are, as the docs and the report state it. */
export const EXACTNESS = {
  claude: "One call per API response in Claude Code's stream (--include-partial-messages). Latency runs from the moment the call's input reached the stream (the message sent, or the last tool result Claude Code printed) to its message_stop; time to first token to its first content delta. Both are arrival times the benchmark read, to the millisecond, so they include Claude Code's own request set-up. Small background calls Claude Code makes off the stream are not counted.",
  codex: "One call per token_usage_record in Codex's rollout file, timed by Codex's own millisecond timestamps: from the last input it recorded (the prompt or a tool output) to the record. No time to first token: neither the rollout nor the --json stream records one.",
  antigravity: "One call per agent_response step agy's stream reports done. Latency is the step's own duration_seconds, as agy measured it. Time to first token is the first text delta's arrival less the step's start, only for a step that streamed text; a step that only calls tools streams none.",
};

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** The lines of a .stream file as { t, way, e } with e the parsed event (null when not JSON). */
export function streamLines(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const a = line.indexOf("\t");
    const b = line.indexOf("\t", a + 1);
    if (a < 0 || b < 0) continue;
    const t = Number(line.slice(0, a));
    if (!Number.isFinite(t)) continue;
    out.push({ t, way: line.slice(a + 1, b), e: parse(line.slice(b + 1)) });
  }
  return out;
}

// A call record: what it cost and how long it took.
function call({ start, end, latencyMs = start === null ? null : end - start, ttftMs = null, input = null, cacheRead = null, cacheWrite = null, output = null, thinking = null, lastEnd }) {
  return {
    latencyMs,
    ttftMs,
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    thinkingTokens: thinking,
    // The time since the call before ended: the tools ran, and the tool between them.
    toolMsBefore: lastEnd === null || start === null ? null : Math.max(0, start - lastEnd),
  };
}

/** Claude Code: one call per message_start ... message_stop in the partial-message stream. */
export function claudeCalls(lines) {
  const calls = [];
  let mark = null;
  let lastEnd = null;
  let cur = null;
  for (const { t, way, e } of lines) {
    if (way === ">") {
      mark = t;
      continue;
    }
    if (e?.type === "user") mark = t;
    if (e?.type !== "stream_event" || e.parent_tool_use_id) continue;
    const ev = e.event ?? {};
    if (ev.type === "message_start") {
      const u = ev.message?.usage ?? {};
      cur = { start: mark ?? lastEnd, first: null, input: num(u.input_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens), output: num(u.output_tokens) };
    } else if (cur && ev.type === "content_block_delta") cur.first ??= t;
    else if (cur && ev.type === "message_delta") cur.output = num(ev.usage?.output_tokens) ?? cur.output;
    else if (cur && ev.type === "message_stop") {
      const input = cur.input === null ? null : cur.input + (cur.cacheRead ?? 0) + (cur.cacheWrite ?? 0);
      calls.push(call({ start: cur.start, end: t, ttftMs: cur.first === null || cur.start === null ? null : cur.first - cur.start, input, cacheRead: cur.cacheRead, cacheWrite: cur.cacheWrite, output: cur.output, lastEnd }));
      lastEnd = t;
      mark = null;
      cur = null;
    }
  }
  return calls;
}

/** Codex: one call per token_usage_record of its rollout file; also the reasoning effort its turn context names. */
export function codexCalls(rolloutText) {
  const calls = [];
  let effort = null;
  let mark = null;
  let lastEnd = null;
  const rows = String(rolloutText).split("\n").map(parse).filter(Boolean);
  // token_count events carry the same per-request usage on a Codex without token_usage_record lines.
  const records = rows.some((r) => r.type === "token_usage_record");
  for (const r of rows) {
    const t = Date.parse(r.timestamp);
    if (!Number.isFinite(t)) continue;
    const p = r.payload ?? {};
    if (r.type === "turn_context") effort ??= p.collaboration_mode?.settings?.reasoning_effort ?? p.effort ?? null;
    if (r.type === "event_msg" && p.type === "task_started") mark ??= t;
    if (r.type === "response_item" && ((p.type === "message" && p.role === "user") || String(p.type).endsWith("_call_output"))) mark = t;
    const u = records ? (r.type === "token_usage_record" ? p.usage : null) : r.type === "event_msg" && p.type === "token_count" ? p.info?.last_token_usage : null;
    if (!u) continue;
    const start = mark ?? lastEnd;
    calls.push(call({ start, end: t, input: num(u.input_tokens), cacheRead: num(u.cached_input_tokens), cacheWrite: num(u.cache_write_input_tokens), output: num(u.output_tokens), thinking: num(u.reasoning_output_tokens), lastEnd }));
    lastEnd = t;
    mark = null;
  }
  return { calls, effort: typeof effort === "string" ? effort : null };
}

/** agy: one call per agent_response step its stream reports done. */
export function agyCalls(lines) {
  const calls = [];
  let mark = null;
  let lastEnd = null;
  const first = new Map();
  for (const { t, way, e } of lines) {
    if (way === ">") {
      mark = t;
      continue;
    }
    const s = e?.event === "step_update" ? (e.step_update ?? {}) : null;
    if (s === null) continue;
    if ((s.step_type === "tool" || s.step_type === "user_input") && s.state === "DONE") mark = t;
    if (s.step_type !== "agent_response") continue;
    if (s.state === "ACTIVE" && typeof s.text_delta === "string" && !first.has(s.step_index)) first.set(s.step_index, t);
    if (s.state !== "DONE") continue;
    if (typeof s.text_delta === "string" && !first.has(s.step_index)) first.set(s.step_index, t);
    const latencyMs = num(s.duration_seconds) === null ? null : Math.round(s.duration_seconds * 1000);
    const start = latencyMs === null ? mark : t - latencyMs;
    const u = s.usage ?? {};
    const input = num(u.input_tokens);
    const cacheRead = num(u.cache_read_tokens);
    const f = first.get(s.step_index);
    // agy's input_tokens leaves its cache reads out (lib/fair.mjs agyRawInput): added back.
    calls.push(call({ start, end: t, latencyMs, ttftMs: f === undefined || start === null ? null : Math.max(0, f - start), input: input === null ? null : input + (cacheRead ?? 0), cacheRead, output: num(u.output_tokens), thinking: num(u.thinking_tokens), lastEnd }));
    lastEnd = t;
    mark = null;
  }
  return calls;
}

const sorted = (xs) => xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
export const median = (xs) => {
  const s = sorted(xs);
  if (s.length === 0) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
};
// The nearest-rank percentile.
export const percentile = (xs, p) => {
  const s = sorted(xs);
  return s.length === 0 ? null : s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
export const mean = (xs) => {
  const s = sorted(xs);
  return s.length === 0 ? null : s.reduce((a, b) => a + b, 0) / s.length;
};

/** The summary of a list of calls: count, latency mean, median and p90, time to first token median, model and tool time. */
export function callStats(calls) {
  const lat = calls.map((c) => c.latencyMs);
  const modelMs = sorted(lat).reduce((a, b) => a + b, 0);
  const toolMs = sorted(calls.map((c) => c.toolMsBefore)).reduce((a, b) => a + b, 0);
  return {
    count: calls.length,
    latencyMs: { mean: mean(lat), median: median(lat), p90: percentile(lat, 90), timed: sorted(lat).length },
    ttftMsMedian: median(calls.map((c) => c.ttftMs)),
    modelMs,
    toolMs,
    modelShare: modelMs + toolMs === 0 ? null : modelMs / (modelMs + toolMs),
  };
}

/**
 * Every model call of the review whose streams are in `dir`, in the order
 * the sessions started: { calls, stats, effort, missing, exactness }.
 * `effort` is the effort a tool's own log names (Codex's turn context), or
 * null. Null when the folder holds no stream at all.
 */
export function reviewCalls(dir) {
  if (!existsSync(dir)) return null;
  const bases = readdirSync(dir).filter((f) => f.endsWith(".stream")).map((f) => f.slice(0, -".stream".length)).sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]) || a.localeCompare(b));
  if (bases.length === 0) return null;
  const calls = [];
  const missing = [];
  const efforts = new Set();
  const tools = new Set();
  for (const base of bases) {
    const tool = base.slice(0, base.indexOf("-"));
    tools.add(tool);
    const lines = streamLines(readFileSync(join(dir, `${base}.stream`), "utf8"));
    let mine = [];
    if (tool === "claude") mine = claudeCalls(lines);
    else if (tool === "antigravity") mine = agyCalls(lines);
    else if (tool === "codex") {
      const rollout = join(dir, `${base}.rollout.jsonl`);
      if (!existsSync(rollout)) missing.push(`${base}: no rollout file, so its calls are not counted`);
      else {
        const r = codexCalls(readFileSync(rollout, "utf8"));
        mine = r.calls;
        if (r.effort) efforts.add(r.effort);
      }
    } else missing.push(`${base}: no reader for ${tool}`);
    calls.push(...mine.map((c, i) => ({ session: base, n: i + 1, ...c })));
  }
  return { calls, stats: { ...callStats(calls), sessions: bases.length }, effort: efforts.size === 1 ? [...efforts][0] : efforts.size === 0 ? null : [...efforts].sort().join(", "), missing, exactness: [...tools].map((t) => EXACTNESS[t] ?? `${t}: no statement`).join(" ") };
}
