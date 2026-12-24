// The usage of an agent reviewer, one record per round: the brief, then
// each correction round. A driver reports one running total per session
// (Turn.usage), so a round's tokens and cost are what its total added to the
// one before. What a driver cannot measure stays null: Codex reports no
// cost and names no model, and Claude Code names its models only in its
// result event (modelUsage). No model name is ever made up. The totals the
// report prints (ReviewerRecord.usage) are not touched.
import type { ReviewerUsage } from "@openqodex/core";
import type { ReviewerSession, Turn } from "./agents/driver.js";
import type { CallRecord, ReviewerRole } from "./usage.js";

const NONE: ReviewerUsage = { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null };

// What a running total added since `before`: null when the driver reported
// no total, and when the total went down, which a running total cannot do.
// When `quietFailure` is true (a failed round where none of the running
// totals changed, as on a timeout or killed process), every field stays
// unknown instead of zero so usageTotals does not count it as reported.
function added(now: number | null | undefined, before: number | null | undefined, quietFailure: boolean): number | null {
  if (now === null || now === undefined || quietFailure) return null;
  const d = now - (before ?? 0);
  return d < 0 ? null : d;
}

// The record of round `round` (from 1), from the total before it and the turn it ended with.
export function agentRoundCall(args: { driver: string; round: number; before: ReviewerUsage; turn: Turn; durationMs: number; role?: ReviewerRole }): CallRecord {
  const models = args.turn.models ?? [];
  const failed = args.turn.failure !== null;
  const anyChanged =
    (args.turn.usage.input_tokens !== null && args.turn.usage.input_tokens !== args.before.input_tokens) ||
    (args.turn.usage.output_tokens !== null && args.turn.usage.output_tokens !== args.before.output_tokens) ||
    (args.turn.usage.fresh_input_tokens !== undefined && args.turn.usage.fresh_input_tokens !== null && args.turn.usage.fresh_input_tokens !== args.before.fresh_input_tokens) ||
    (args.turn.usage.cache_read_tokens !== undefined && args.turn.usage.cache_read_tokens !== null && args.turn.usage.cache_read_tokens !== args.before.cache_read_tokens) ||
    (args.turn.usage.cache_write_tokens !== undefined && args.turn.usage.cache_write_tokens !== null && args.turn.usage.cache_write_tokens !== args.before.cache_write_tokens) ||
    (args.turn.usage.cost_usd !== null && args.turn.usage.cost_usd !== args.before.cost_usd);
  const quietFailure = failed && !anyChanged;
  const freshInputTokens = added(args.turn.usage.fresh_input_tokens, args.before.fresh_input_tokens, quietFailure);
  const cacheReadTokens = added(args.turn.usage.cache_read_tokens, args.before.cache_read_tokens, quietFailure);
  const cacheWriteTokens = added(args.turn.usage.cache_write_tokens, args.before.cache_write_tokens, quietFailure);
  return {
    callId: `${args.role ?? args.driver}-${args.round}`,
    reviewer: args.role ?? "primary",
    purpose: args.round > 1 ? "correction" : args.role?.startsWith("finder:") ? "find" : args.role?.startsWith("verifier:") ? "verify" : "brief",
    attempt: 1,
    model: models.length === 0 ? null : [...models].sort().join(", "),
    inputTokens: added(args.turn.usage.input_tokens, args.before.input_tokens, quietFailure),
    outputTokens: added(args.turn.usage.output_tokens, args.before.output_tokens, quietFailure),
    ...(freshInputTokens !== null ? { freshInputTokens } : {}),
    ...(cacheReadTokens !== null ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== null ? { cacheWriteTokens } : {}),
    costUsd: added(args.turn.usage.cost_usd, args.before.cost_usd, quietFailure),
    outcome: args.turn.failure === null ? "ok" : "failed",
    durationMs: args.durationMs,
  };
}

// `session` with each answer it gives recorded as a round. The turns go back
// to the caller unchanged. A turn that arrives after the conversation gave
// up on it (its deadline passed and the session was closed) is still
// recorded, as failed.
export function meterSession(session: ReviewerSession, opts: { driver: string; role?: ReviewerRole; now: () => number }): { session: ReviewerSession; calls(): CallRecord[] } {
  const calls: CallRecord[] = [];
  let before = NONE;
  const metered: ReviewerSession = {
    pid: session.pid,
    async send(text: string): Promise<Turn> {
      const started = opts.now();
      const turn = await session.send(text);
      calls.push(agentRoundCall({ driver: opts.driver, role: opts.role, round: calls.length + 1, before, turn, durationMs: opts.now() - started }));
      before = turn.usage;
      return turn;
    },
    close: () => session.close(),
    breach: () => session.breach?.() ?? null,
    ...(session.kill ? { kill: () => session.kill?.() } : {}),
  };
  return { session: metered, calls: () => [...calls] };
}
