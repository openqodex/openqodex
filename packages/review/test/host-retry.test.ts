// Opt-in retries for a host's model reviewer through reviewChange and
// callModel: a host supplies a classifier for its client's transient errors,
// every retry asks budget.authorize again with retryOf naming the first
// attempt's callId (attempt stays 1), and leaving retry out keeps the
// one-attempt-per-call contract.
//
// Ways it could fail, written before the code:
//  1. A host-defined error classified as rate-limit twice then succeeding
//     does not complete, records fewer than three calls, omits retryOf on
//     the retries' call records, or omits retryOf on budget.authorize's
//     second and third asks (or sets retryOf on the first).
//  2. budget.authorize returning false on the second ask still sends a
//     second model call, or ends with a cause other than budget_refused.
//  3. Omitting options.retry retries a transient error instead of making
//     one call and ending reviewer_failed.
//  4. A non-transient host error (classifier returns null) is retried, or a
//     classifier that throws crashes the review instead of stopping retries.
//  5. delaysMs, perSeat, retryAfterMs or deadlineMs bounds are ignored on
//     the server profile.
//  6. Malformed options.retry (missing classify, negative delay, non-integer
//     perSeat) is silently accepted instead of refused at once.
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@openqodex/core";
import { callModel, seatPace } from "../src/model-loop.js";
import type { RetryPolicy } from "../src/model-loop.js";
import { reviewChange } from "../src/review-change.js";
import type { AuthorizeRequest, HostRetryOptions, Message, ModelRequest, ModelResponse, ModelReviewer, ReviewChangeOptions } from "../src/reviewer.js";
import { fixtureModel } from "./fixture-model.js";
import { changeRepo } from "./repos.js";
import { stagedAnswer } from "./staged-fake.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// A host-defined error class, not a ProviderError, like a real SDK throws.
class HostApiError extends Error {
  readonly code: number;
  readonly retryAfterMs: number | null;
  constructor(code: number, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "HostApiError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

const classifyHostError: HostRetryOptions["classify"] = (error) => {
  if (!(error instanceof HostApiError)) return null;
  if (error.code === 429) return { kind: "rate-limit", retryAfterMs: error.retryAfterMs };
  if (error.code === 529) return { kind: "overloaded", retryAfterMs: error.retryAfterMs };
  if (error.code === 0) return { kind: "network", retryAfterMs: null };
  return null;
};

// Wraps fixtureModel so the first `errors.length` calls throw each error in
// turn, then delegates to the fixture model.
function flakyModel(errors: Error[], opts: { staged?: boolean } = {}): ModelReviewer & { sent: ModelRequest[] } {
  const inner = fixtureModel();
  const pending = [...errors];
  const sent: ModelRequest[] = [];
  return {
    kind: "model",
    model: inner.model,
    maxOutputTokens: inner.maxOutputTokens,
    sent,
    async complete(request) {
      sent.push(structuredClone(request));
      const next = pending.shift();
      if (next !== undefined) throw next;
      const res = await inner.complete(request);
      if (!opts.staged) return res;
      const brief = request.messages.find((m) => m.role === "user")?.text ?? "";
      const parsed = JSON.parse(res.message.text) as { version: number; change_id: string; summary: string; findings: unknown[]; dropped: unknown[] };
      const scannerDrops = [...brief.matchAll(/^### (c\d+) \(scanner\)\n([\s\S]*?)(?=^### |^## |$(?![\s\S]))/gm)].map((m) => {
        const loc = /^- Location: (.+):(\d+)(?:-\d+)?$/m.exec(m[2]!);
        return { candidate: m[1]!, reason: "Internal helper, never exposed.", file_path: loc?.[1] ?? "", line_number: Number(loc?.[2] ?? 1) };
      });
      const withDrops = JSON.stringify({ ...parsed, dropped: [...parsed.dropped, ...scannerDrops] });
      return { ...res, message: { ...res.message, text: stagedAnswer(brief, withDrops, () => "") } };
    },
  };
}

async function runServerReview(opts: {
  errors: Error[];
  retry?: HostRetryOptions;
  refuseAt?: number;
  stages?: boolean;
  deadlineMs?: number;
}) {
  const repo = changeRepo();
  const workDir = tempDir("oq-hr-work-");
  const installRoot = tempDir("oq-hr-install-");
  const staged = opts.stages ?? false;
  const model = flakyModel(opts.errors, { staged });
  const asked: AuthorizeRequest[] = [];
  const options: ReviewChangeOptions = {
    profile: "server",
    workDir,
    installRoot,
    tools: { web: false, shell: false },
    scanners: "preinstalled",
    ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
    budget: {
      deadlineMs: opts.deadlineMs ?? 120_000,
      authorize: async (call) => {
        asked.push(structuredClone(call));
        return opts.refuseAt !== asked.length;
      },
    },
  };
  const result = await reviewChange(
    { clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: { ...DEFAULT_CONFIG, stages: staged } },
    model,
    options,
  );
  return { result, model, asked };
}

describe("opt-in host retries in reviewChange", () => {
  it("1. retries a host-classified rate limit twice then completes, passing retryOf to budget.authorize and call records", async () => {
    const { result, model, asked } = await runServerReview({
      errors: [new HostApiError(429, "too many requests"), new HostApiError(429, "still limited")],
      retry: { classify: classifyHostError, delaysMs: [0, 0] },
    });
    expect(result.status, result.reason ?? "").toBe("complete");
    expect(model.sent).toHaveLength(3);
    expect(result.usage.calls).toHaveLength(3);
    const firstId = result.usage.calls[0]!.callId;
    expect(result.usage.calls.map((c) => [c.attempt, c.outcome, c.retryOf ?? null, c.failureKind ?? null])).toEqual([
      [1, "failed", null, "rate-limit"],
      [1, "failed", firstId, "rate-limit"],
      [1, "ok", firstId, null],
    ]);
    expect(asked).toHaveLength(3);
    expect("retryOf" in asked[0]!).toBe(false);
    expect(asked[0]!.attempt).toBe(1);
    expect(asked[1]!.attempt).toBe(1);
    expect(asked[1]!.retryOf).toBe(firstId);
    expect(asked[2]!.attempt).toBe(1);
    expect(asked[2]!.retryOf).toBe(firstId);
  });

  it("2. budget.authorize returning false on the retry stops as budget_refused with no second model call", async () => {
    const { result, model, asked } = await runServerReview({
      errors: [new HostApiError(429, "too many requests")],
      retry: { classify: classifyHostError, delaysMs: [0, 0] },
      refuseAt: 2,
    });
    expect(model.sent).toHaveLength(1);
    expect(asked).toHaveLength(2);
    const firstId = asked[0]!.callId;
    expect("retryOf" in asked[0]!).toBe(false);
    expect(asked[1]!.retryOf).toBe(firstId);
    expect(result.status).toBe("incomplete");
    expect(result.reasonCode).toBe("budget_refused");
    expect(result.incomplete?.cause).toBe("budget_refused");
    expect(result.usage.calls.map((c) => [c.outcome, c.retryOf ?? null])).toEqual([
      ["failed", null],
      ["refused", firstId],
    ]);
  });

  it("3. omitted retry makes one call and fails with reviewer_failed", async () => {
    const { result, model, asked } = await runServerReview({
      errors: [new HostApiError(429, "too many requests")],
    });
    expect(model.sent).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect("retryOf" in asked[0]!).toBe(false);
    expect(result.status).toBe("incomplete");
    expect(result.reasonCode).toBe("reviewer_failed");
    expect(result.usage.calls).toHaveLength(1);
    expect(result.usage.calls[0]!.outcome).toBe("failed");
  });

  it("4. non-transient error or throwing classifier stops without retrying", async () => {
    const nonTransient = await runServerReview({
      errors: [new HostApiError(400, "bad request")],
      retry: { classify: classifyHostError, delaysMs: [0, 0] },
    });
    expect(nonTransient.model.sent).toHaveLength(1);
    expect(nonTransient.result.status).toBe("incomplete");
    expect(nonTransient.result.reasonCode).toBe("reviewer_failed");

    const throwing = await runServerReview({
      errors: [new HostApiError(429, "too many requests")],
      retry: {
        classify() {
          throw new Error("classifier bug");
        },
        delaysMs: [0, 0],
      },
    });
    expect(throwing.model.sent).toHaveLength(1);
    expect(throwing.result.status).toBe("incomplete");
    expect(throwing.result.reasonCode).toBe("reviewer_failed");
  });

  it("5. respects delaysMs, perSeat, retryAfterMs and deadlineMs bounds", async () => {
    // delaysMs of length 1 allows at most 1 retry (2 total calls).
    const cappedByDelays = await runServerReview({
      errors: [new HostApiError(429, "limit 1"), new HostApiError(429, "limit 2")],
      retry: { classify: classifyHostError, delaysMs: [0] },
    });
    expect(cappedByDelays.model.sent).toHaveLength(2);
    expect(cappedByDelays.result.status).toBe("incomplete");
    expect(cappedByDelays.result.reasonCode).toBe("reviewer_failed");

    // perSeat: 1 caps retries across the whole seat even when delaysMs allows more.
    const cappedBySeat = await runServerReview({
      errors: [new HostApiError(529, "overload 1"), new HostApiError(529, "overload 2")],
      retry: { classify: classifyHostError, delaysMs: [0, 0, 0], perSeat: 1 },
    });
    expect(cappedBySeat.model.sent).toHaveLength(2);
    expect(cappedBySeat.result.status).toBe("incomplete");
    expect(cappedBySeat.result.reasonCode).toBe("reviewer_failed");

    // Staged review shares one seatPace across concurrent finder sessions.
    const stagedShared = await runServerReview({
      errors: [new HostApiError(429, "limit 1"), new HostApiError(429, "limit 2")],
      retry: { classify: classifyHostError, delaysMs: [0, 0], perSeat: 2 },
      stages: true,
    });
    expect(stagedShared.result.status, stagedShared.result.reason ?? "").toBe("complete");
    expect(stagedShared.result.usage.calls.filter((c) => c.retryOf !== undefined)).toHaveLength(2);

    // retryAfterMs past the deadline fails immediately without waiting.
    const messages: Message[] = [{ role: "user", text: "brief" }];
    const ok: ModelResponse = { message: { text: "{}", toolCalls: [] }, usage: { model: "m", inputTokens: 1, outputTokens: 1 } };
    let calls = 0;
    const model: ModelReviewer = {
      kind: "model",
      model: "m",
      maxOutputTokens: 1000,
      async complete() {
        calls++;
        if (calls === 1) throw new HostApiError(429, "wait five seconds", 5_000);
        return ok;
      },
    };
    const policy: RetryPolicy = { delaysMs: [0, 0], perSeat: 4, maxRetryAfterMs: 60_000, staggerMs: 0, jitter: () => 0 };
    const started = Date.now();
    const asked: AuthorizeRequest[] = [];
    const caller = callModel({
      reviewer: model,
      role: "primary",
      budget: {
        deadlineMs: 1_000,
        authorize: async (c) => {
          asked.push(structuredClone(c));
          return true;
        },
      },
      now: Date.now,
      deadline: Date.now() + 1_000,
      retry: policy,
      pace: seatPace(policy),
      classify: classifyHostError,
    });
    const out = await caller.call("brief", messages, () => {});
    expect(Date.now() - started).toBeLessThan(500);
    expect(calls).toBe(1);
    expect(asked).toHaveLength(1);
    expect("retryOf" in asked[0]!).toBe(false);
    expect("failure" in out).toBe(true);
  });

  it("6. refuses malformed options.retry before calling the model", async () => {
    const repo = changeRepo();
    const baseOpts = (): ReviewChangeOptions => ({
      profile: "server",
      workDir: tempDir("oq-hr-bad-work-"),
      installRoot: tempDir("oq-hr-bad-install-"),
      tools: { web: false, shell: false },
      scanners: "preinstalled",
      budget: { deadlineMs: 120_000, authorize: async () => true },
    });
    const bads = [
      { classify: "not-a-function" },
      { classify: () => null, delaysMs: [-1] },
      { classify: () => null, delaysMs: [Number.NaN] },
      { classify: () => null, perSeat: 1.5 },
      { classify: () => null, perSeat: -1 },
    ];
    for (const bad of bads) {
      const model = fixtureModel();
      await expect(
        reviewChange(
          { clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head },
          model,
          { ...baseOpts(), retry: bad as unknown as HostRetryOptions },
        ),
        JSON.stringify(bad),
      ).rejects.toThrow(/reviewChange: retry/);
      expect(model.requests).toHaveLength(0);
    }
  });
});
