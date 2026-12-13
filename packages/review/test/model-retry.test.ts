// Retries of a keyed provider's model calls, in callModel. The client makes
// one request per attempt and never retries (openai-chat.ts); the loop
// retries a rate limit, an overload or a dropped connection, a few times,
// with every request recorded as its own call. The library gives no retry
// policy, so a host's client still gets exactly one attempt per call.
//
// Ways it could fail, written before the code:
//  1. A fourth retry of one call (three are allowed).
//  2. A seat retries past its own cap, summed over its sessions.
//  3. A wait that would pass the review's deadline is waited anyway.
//  4. A wait survives a stop, so the review hangs or sends after it ended.
//  5. Four sessions of one seat fire again at the same instant after one
//     429, so one rate limit becomes four.
//  6. A retry has no record of its own, so usage shows fewer requests than
//     the provider billed.
//  7. Any retry when no policy was given (the library).
//  8. A Retry-After of an hour is waited (or retried at once) instead of
//     moving on to the next reviewer.
//  9. A limit, once the retries are spent, does not read as "cannot serve",
//     so the next reviewer never takes over; a cut answer does, so it is
//     thrown away for another reviewer to repeat.
// 10. A stopped call keeps its request travelling.
// 14. A limit-field refusal is not resent at once, spends the seat's retry
//     cap, waits on the clock, or resends more than once.
// 15. Sessions waking together past their slots after an event-loop stall
//     still space their requests after a rate limit.
// 16. A single-session retry with wait shorter than staggerMs is pushed back
//     by its own pre-hold lastSent.
// 17. Normal parallel calls long after a rate-limit hold ends stay serialized
//     by staggerMs forever.
import { describe, expect, it, vi } from "vitest";
import { cannotServe } from "../src/agents/driver.js";
import { callModel } from "../src/model-loop.js";
import type { RetryPolicy, SeatPace } from "../src/model-loop.js";
import { ProviderError } from "../src/providers/openai-chat.js";
import type { ProviderErrorKind } from "../src/providers/openai-chat.js";
import type { Budget, Message, ModelRequest, ModelResponse, ModelReviewer } from "../src/reviewer.js";
import { usageTotals } from "../src/usage.js";

const ok: ModelResponse = { message: { text: "{}", toolCalls: [] }, usage: { model: "m", inputTokens: 1, outputTokens: 1 } };
const err = (kind: ProviderErrorKind, retryAfterMs: number | null = null) => new ProviderError(kind, `stub: ${kind}`, kind, retryAfterMs);
const messages: Message[] = [{ role: "user", text: "brief" }];

// A model whose answers come from `script`, one per request, in order;
// each request's arrival time and signal are kept.
function scripted(script: (ProviderError | ModelResponse | "hang")[]): ModelReviewer & { sent: { at: number; request: ModelRequest }[] } {
  const sent: { at: number; request: ModelRequest }[] = [];
  return {
    kind: "model",
    model: "m",
    maxOutputTokens: 1000,
    sent,
    async complete(request) {
      sent.push({ at: Date.now(), request });
      const next = script.shift() ?? ok;
      if (next === "hang") {
        return new Promise((_, reject) => request.signal?.addEventListener("abort", () => reject(new ProviderError("stopped", "the call was stopped", ""))));
      }
      if (next instanceof ProviderError) throw next;
      return next;
    },
  };
}

const policy = (over: Partial<RetryPolicy> = {}): RetryPolicy => ({ delaysMs: [20, 20, 20], perSeat: 16, maxRetryAfterMs: 60_000, staggerMs: 0, jitter: () => 0, ...over });
const pace = (): SeatPace => ({ notBefore: 0, left: 16 });

describe("retries in the model loop", () => {
  it("1, 6. retries a limit three times, each request its own record, then stops", async () => {
    const model = scripted([err("rate-limit"), err("rate-limit"), err("overloaded"), err("network"), ok]);
    const caller = callModel({ reviewer: model, role: "primary", now: Date.now, retry: policy(), pace: pace() });
    const out = await caller.call("brief", messages, () => {});
    expect(model.sent).toHaveLength(4);
    expect("failure" in out && cannotServe(out.failure)).toBe(true);
    expect(caller.attempts.map((a) => [a.callId, a.outcome, a.retryOf ?? null, a.failureKind ?? null])).toEqual([
      ["primary-1", "failed", null, "rate-limit"],
      ["primary-2", "failed", "primary-1", "rate-limit"],
      ["primary-3", "failed", "primary-1", "overloaded"],
      ["primary-4", "failed", "primary-1", "network"],
    ]);
    for (const a of caller.attempts) expect(a.attempt).toBe(1);
  });

  it("6. a retry that succeeds is recorded beside the failed request", async () => {
    const model = scripted([err("rate-limit"), ok]);
    const caller = callModel({ reviewer: model, role: "primary", now: Date.now, retry: policy(), pace: pace() });
    const out = await caller.call("brief", messages, () => {});
    expect("response" in out).toBe(true);
    expect(caller.attempts.map((a) => [a.outcome, a.retryOf ?? null])).toEqual([["failed", null], ["ok", "primary-1"]]);
  });

  it("2. a seat's sessions share one cap", async () => {
    const shared = { notBefore: 0, left: 3 };
    const a = scripted([err("rate-limit"), err("rate-limit"), err("rate-limit")]);
    const b = scripted([err("rate-limit"), err("rate-limit"), err("rate-limit")]);
    const one = callModel({ reviewer: a, role: "finder:u1:local", now: Date.now, retry: policy(), pace: shared });
    const two = callModel({ reviewer: b, role: "finder:u2:local", now: Date.now, retry: policy(), pace: shared });
    await Promise.all([one.call("find", messages, () => {}), two.call("find", messages, () => {})]);
    // Two first requests, and three retries between them.
    expect(a.sent.length + b.sent.length).toBe(5);
    expect(shared.left).toBe(0);
  });

  it("3. a wait that would pass the deadline fails at once with the failure it had", async () => {
    const model = scripted([err("rate-limit", 5_000), ok]);
    const started = Date.now();
    const caller = callModel({ reviewer: model, role: "primary", now: Date.now, deadline: Date.now() + 1_000, retry: policy(), pace: pace() });
    const out = await caller.call("brief", messages, () => {});
    expect(Date.now() - started).toBeLessThan(500);
    expect(model.sent).toHaveLength(1);
    expect("failure" in out && out.failure).toMatch(/rate limit/);
  });

  it("4. a stop ends a wait at once, and nothing more is sent", async () => {
    const model = scripted([err("rate-limit", 10_000), ok]);
    const caller = callModel({ reviewer: model, role: "primary", now: Date.now, retry: policy(), pace: pace() });
    const call = caller.call("brief", messages, () => {});
    await new Promise((r) => setTimeout(r, 50));
    const stopped = Date.now();
    caller.stop("the review stopped");
    const out = await call;
    expect(Date.now() - stopped).toBeLessThan(500);
    expect("failure" in out && out.failure).toBe("the review stopped");
    expect(model.sent).toHaveLength(1);
  });

  it("5. after one 429 the seat's other sessions hold, then go one at a time", async () => {
    // A clock the test moves, so a loaded runner neither shortens the hold
    // nor bunches the slots (review finding 46).
    vi.useFakeTimers();
    try {
      const shared = pace();
      const first = scripted([err("rate-limit", 300), ok]);
      const caller = callModel({ reviewer: first, role: "finder:u1:local", now: Date.now, retry: policy({ staggerMs: 100 }), pace: shared });
      const call = caller.call("find", messages, () => {});
      await vi.advanceTimersByTimeAsync(50);
      const others = [1, 2, 3].map(() => scripted([ok]));
      const all = Promise.all([call, ...others.map((m, i) => callModel({ reviewer: m, role: `finder:u${i + 2}:local`, now: Date.now, retry: policy({ staggerMs: 100 }), pace: shared }).call("find", messages, () => {}))]);
      await vi.advanceTimersByTimeAsync(2_000);
      await all;
      const times = [first.sent[1]!.at, ...others.map((m) => m.sent[0]!.at)].sort((a, b) => a - b);
      // Nobody went before the provider's wait, from the first request, was over.
      expect(times[0]! - first.sent[0]!.at).toBeGreaterThanOrEqual(300);
      for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!, String(times)).toBeGreaterThanOrEqual(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("7. no policy, no retry: the library's one attempt per call", async () => {
    const model = scripted([err("rate-limit"), ok]);
    const caller = callModel({ reviewer: model, role: "primary", now: Date.now });
    const out = await caller.call("brief", messages, () => {});
    expect(model.sent).toHaveLength(1);
    expect(caller.attempts).toHaveLength(1);
    expect("failure" in out).toBe(true);
  });

  it("8. a Retry-After past a minute moves on without waiting", async () => {
    const model = scripted([err("rate-limit", 3_600_000), ok]);
    const started = Date.now();
    const out = await callModel({ reviewer: model, role: "primary", now: Date.now, retry: policy(), pace: pace() }).call("brief", messages, () => {});
    expect(Date.now() - started).toBeLessThan(500);
    expect(model.sent).toHaveLength(1);
    expect("failure" in out && cannotServe(out.failure)).toBe(true);
  });

  it("9. failures that are not transient are never retried; a cut answer does not move on", async () => {
    for (const kind of ["plan-limit", "key-refused", "model-unavailable", "too-large", "unreachable"] as const) {
      const model = scripted([err(kind), ok]);
      const out = await callModel({ reviewer: model, role: "primary", now: Date.now, retry: policy(), pace: pace() }).call("brief", messages, () => {});
      expect(model.sent, kind).toHaveLength(1);
      expect("failure" in out && cannotServe(out.failure), kind).toBe(true);
    }
    for (const kind of ["truncated", "redirect", "other"] as const) {
      const model = scripted([err(kind), ok]);
      const out = await callModel({ reviewer: model, role: "primary", now: Date.now, retry: policy(), pace: pace() }).call("brief", messages, () => {});
      expect(model.sent, kind).toHaveLength(1);
      expect("failure" in out && cannotServe(out.failure), kind).toBe(false);
    }
  });

  it("11. no slot left before the deadline says the provider's failure, so the list can move on (review finding 9)", async () => {
    const start = Date.now();
    const shared: SeatPace = { notBefore: start + 100, left: 16 };
    const model = scripted([err("rate-limit", 20), ok]);
    const out = await callModel({ reviewer: model, role: "primary", now: Date.now, deadline: start + 200, retry: policy({ staggerMs: 150 }), pace: shared }).call("brief", messages, () => {});
    expect(model.sent).toHaveLength(1);
    expect("failure" in out && out.failure).toMatch(/rate limit/);
    expect("failure" in out && cannotServe(out.failure)).toBe(true);
  });

  it("12. a session waiting for its slot holds again when another limit extends the hold (review finding 10)", async () => {
    const shared = pace();
    const a = scripted([err("rate-limit", 100), err("rate-limit", 300), ok]);
    const b = scripted([ok]);
    const start = Date.now();
    const one = callModel({ reviewer: a, role: "finder:u1:local", now: Date.now, retry: policy({ staggerMs: 10 }), pace: shared }).call("find", messages, () => {});
    await new Promise((r) => setTimeout(r, 30));
    const two = callModel({ reviewer: b, role: "finder:u2:local", now: Date.now, retry: policy({ staggerMs: 10 }), pace: shared }).call("find", messages, () => {});
    await Promise.all([one, two]);
    // a's second limit, at about 100 ms, holds the seat until about 400 ms.
    expect(b.sent[0]!.at - start).toBeGreaterThanOrEqual(350);
  });

  it("13. a provider's Retry-After is waited as given, without the local spread (review finding 36)", async () => {
    const model = scripted([err("rate-limit", 100), ok]);
    const out = await callModel({ reviewer: model, role: "primary", now: Date.now, deadline: Date.now() + 180, retry: policy({ jitter: () => 1 }), pace: pace() }).call("brief", messages, () => {});
    expect(model.sent).toHaveLength(2);
    expect("response" in out).toBe(true);
  });

  it("10. a stop aborts the request in flight", async () => {
    const model = scripted(["hang"]);
    const caller = callModel({ reviewer: model, role: "primary", now: Date.now });
    const call = caller.call("brief", messages, () => {});
    await new Promise((r) => setTimeout(r, 30));
    caller.stop("the review stopped");
    await call;
    expect(model.sent[0]!.request.signal?.aborted).toBe(true);
  });

  it("15. sessions waking past their slots together after a stall still stagger", async () => {
    const flush = (): Promise<void> => new Promise((resolve) => realSetTimeout(resolve, 0));
    const realSetTimeout = globalThis.setTimeout;
    let fakeNow = 100_000;
    const queued: { id: number; at: number; fn: () => void }[] = [];
    let nextId = 1;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    vi.stubGlobal("setTimeout", ((fn: () => void, ms = 0) => {
      const id = nextId++;
      queued.push({ id, at: fakeNow + Math.max(0, ms), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    vi.stubGlobal("clearTimeout", ((id: number) => {
      const idx = queued.findIndex((entry) => entry.id === id);
      if (idx !== -1) queued.splice(idx, 1);
    }) as typeof clearTimeout);
    try {
      const shared = pace();
      const first = scripted([err("rate-limit", 300), ok]);
      const call = callModel({ reviewer: first, role: "finder:u1:local", now: Date.now, retry: policy({ staggerMs: 100 }), pace: shared }).call("find", messages, () => {});
      await flush();
      fakeNow = 100_050;
      const others = [1, 2, 3].map(() => scripted([ok]));
      const all = Promise.all([
        call,
        ...others.map((m, i) =>
          callModel({ reviewer: m, role: `finder:u${i + 2}:local`, now: Date.now, retry: policy({ staggerMs: 100 }), pace: shared }).call("find", messages, () => {}),
        ),
      ]);
      await flush();
      // Event loop stalls past all reserved slots (300..600ms), waking all
      // waiting sessions together on the same tick.
      fakeNow = 100_700;
      for (const entry of queued.splice(0)) entry.fn();
      await flush();
      while (queued.length > 0) {
        queued.sort((a, b) => a.at - b.at);
        fakeNow = Math.max(fakeNow, queued[0]!.at);
        const due: typeof queued = [];
        while (queued.length > 0 && queued[0]!.at <= fakeNow) due.push(queued.shift()!);
        for (const entry of due) entry.fn();
        await flush();
      }
      await all;
      const times = [first.sent[1]!.at, ...others.map((m) => m.sent[0]!.at)].sort((a, b) => a - b);
      for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!, String(times)).toBeGreaterThanOrEqual(100);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("16. a single-session retry shorter than staggerMs is not delayed by its pre-hold send time", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const shared = pace();
      const model = scripted([err("rate-limit", 100), ok]);
      const p = callModel({ reviewer: model, role: "finder:u1:local", now: Date.now, retry: policy({ staggerMs: 500 }), pace: shared }).call("find", messages, () => {});
      await vi.runAllTimersAsync();
      await p;
      expect(model.sent).toHaveLength(2);
      expect(model.sent[1]!.at - model.sent[0]!.at).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("17. parallel calls after a previous hold ended dispatch together without stagger serialization", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const shared = pace();
      const first = scripted([err("rate-limit", 200), ok]);
      const p1 = callModel({ reviewer: first, role: "finder:u1:local", now: Date.now, retry: policy({ staggerMs: 500 }), pace: shared }).call("find", messages, () => {});
      await vi.runAllTimersAsync();
      await p1;
      // Minutes later, no hold or post-hold burst is active.
      vi.setSystemTime(300_000);
      const parallel = [1, 2, 3, 4].map(() => scripted([ok]));
      const all = Promise.all(
        parallel.map((m, i) =>
          callModel({ reviewer: m, role: `finder:u${i + 2}:local`, now: Date.now, retry: policy({ staggerMs: 500 }), pace: shared }).call("find", messages, () => {}),
        ),
      );
      await vi.runAllTimersAsync();
      await all;
      const times = parallel.map((m) => m.sent[0]!.at);
      expect(times).toEqual([300_000, 300_000, 300_000, 300_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("14. a limit-field refusal resends once at once, spends no retry cap, asks the budget again and counts only the second call's usage", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const shared = pace();
      let authorized = 0;
      const budget: Budget = {
        async authorize() {
          authorized++;
          return true;
        },
      };
      const second: ModelResponse = { message: { text: "{}", toolCalls: [] }, usage: { model: "m", inputTokens: 12, outputTokens: 7, costUsd: 0.01 } };
      const model = scripted([err("limit-field"), second]);
      const caller = callModel({ reviewer: model, role: "primary", budget, now: Date.now, retry: policy(), pace: shared });
      const out = await caller.call("brief", messages, () => {});
      expect("response" in out).toBe(true);
      expect(Date.now()).toBe(start);
      expect(shared.left).toBe(16);
      expect(authorized).toBe(2);
      expect(caller.attempts.map((a) => [a.callId, a.outcome, a.retryOf ?? null, a.failureKind ?? null])).toEqual([
        ["primary-1", "failed", null, "limit-field"],
        ["primary-2", "ok", "primary-1", null],
      ]);
      expect(usageTotals(caller.attempts)).toEqual({
        attempts: 2,
        invoked: 2,
        failed: 1,
        refused: 0,
        inputTokens: 12,
        outputTokens: 7,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.01,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("14. a limit-field refusal twice in one call resends only once, then fails with the model call line", async () => {
    const shared = pace();
    const model = scripted([err("limit-field"), err("limit-field"), ok]);
    const caller = callModel({ reviewer: model, role: "primary", now: Date.now, retry: policy(), pace: shared });
    const out = await caller.call("brief", messages, () => {});
    expect(model.sent).toHaveLength(2);
    expect(shared.left).toBe(16);
    expect("failure" in out && out.failure).toBe("the model call failed: stub: limit-field");
    expect("failure" in out && cannotServe(out.failure)).toBe(false);
  });

  it("14. a stop before the limit-field resend sends no second request", async () => {
    let calls = 0;
    let caller!: ReturnType<typeof callModel>;
    const model: ModelReviewer = {
      kind: "model",
      model: "m",
      maxOutputTokens: 1000,
      async complete() {
        calls++;
        caller.stop("the review stopped");
        throw err("limit-field");
      },
    };
    caller = callModel({ reviewer: model, role: "primary", now: Date.now, retry: policy(), pace: pace() });
    const out = await caller.call("brief", messages, () => {});
    expect(calls).toBe(1);
    expect("failure" in out && out.failure).toBe("the review stopped");
  });
});
