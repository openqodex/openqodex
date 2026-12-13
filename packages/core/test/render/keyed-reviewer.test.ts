// The reviewer line and the receipt of a review by a keyed provider, and
// the library's model review beside it, which must not change.
//
// Ways it could fail, written before the code:
//  1. A keyed review's line does not say which provider and address the
//     change went to, or that it was reached by key.
//  2. The library's model reviewer line changes by a byte.
//  3. The receipt of a keyed review does not name the reviewer, or hides a
//     takeover from a login tool that hit its limit.
//  4. A login tool review's receipt changes.
import { describe, expect, it } from "vitest";
import { modelCompletionRecord } from "../../src/completion.js";
import { finalizeReview } from "../../src/finalize.js";
import { renderHtml } from "../../src/render/html.js";
import { modelReviewerLine, renderReceipt, renderReview } from "../../src/render/review.js";
import { makeChange, makeConfig, makeManifest, makeScan, makeSubmission } from "../../src/test-fixtures.js";
import type { CompletionRecord, ModelCompletionRecord, PassedReviewer, Report } from "../../src/types.js";

const change = makeChange();
const coverage = { covered: 1, unread: [], given: 1 } as unknown as Parameters<typeof modelCompletionRecord>[0]["coverage"];
const attempts = [
  { callId: "primary-1", purpose: "brief", attempt: 1, authorized: true, outcome: "ok" as const, usage: { model: "deepseek-chat", inputTokens: 1000, outputTokens: 200, costUsd: 0.01 }, durationMs: 5 },
  { callId: "primary-2", purpose: "brief", attempt: 1, authorized: true, outcome: "ok" as const, usage: { model: "deepseek-chat", inputTokens: 500, outputTokens: 100, costUsd: 0.01 }, durationMs: 5 },
];
const record = (keyed?: { provider: string; host: string; keyless?: boolean }, passed?: PassedReviewer[]): ModelCompletionRecord =>
  modelCompletionRecord({ changeId: change.id, model: "deepseek-chat", snapshot: { tree: null, before: "same", after: "same" }, candidates: { total: 0, disposed: 0 }, coverage, toolLog: [], attempts, tools: ["read_file"], submissionErrors: [], ...(keyed ? { keyed } : {}), ...(passed ? { passed } : {}) });
const paths = { html: "/r/report.html", md: "/r/report.md" };
const report = (completion: ModelCompletionRecord): Report => ({ ...finalizeReview({ change, manifest: makeManifest(change), submission: makeSubmission({ findings: [], dropped: [] }), scan: makeScan({ candidates: [], scanners: [] }), config: makeConfig() }), completion, verdict: "passed" });

describe("the reviewer line", () => {
  it("2. the library's model review reads as before, byte for byte", () => {
    const r = record();
    expect(r.reviewer).toEqual({ kind: "model", model: "deepseek-chat", servedModels: [], calls: 2 });
    expect("passed" in r).toBe(false);
    expect(modelReviewerLine(r)).toBe("Reviewed by a model reviewer, deepseek-chat, 2 calls, tokens in 1,500, out 300, cost $0.02");
  });

  it("1. a keyed review names the provider, the address and the key, and what was tried first", () => {
    const passed: PassedReviewer[] = [{ tool: "claude", model: "opus", outcome: "failed", reason: "the reviewer hit its usage or plan limit (limit)" }];
    const r = record({ provider: "deepseek", host: "api.deepseek.com" }, passed);
    expect(r.reviewer).toMatchObject({ provider: "deepseek", host: "api.deepseek.com" });
    expect(r.passed).toEqual(passed);
    expect(modelReviewerLine(r)).toBe("Reviewer: deepseek-chat through deepseek (api.deepseek.com), by key, 2 calls, tokens in 1,500, out 300, cost $0.02; tried first: claude, model opus failed: the reviewer hit its usage or plan limit (limit)");
  });

  it("1b. a provider that was sent no key is not said to be reached by key (review finding 32)", () => {
    const r = record({ provider: "work-llm", host: "localhost:4999", keyless: true });
    expect(r.reviewer).toMatchObject({ provider: "work-llm", host: "localhost:4999", keyless: true });
    expect(modelReviewerLine(r)).toBe("Reviewer: deepseek-chat through work-llm (localhost:4999), 2 calls, tokens in 1,500, out 300, cost $0.02");
    expect(record({ provider: "deepseek", host: "api.deepseek.com" }).reviewer).not.toHaveProperty("keyless");
  });
});

describe("the receipt", () => {
  it("3. a keyed review names the reviewer and the takeover after the change line", () => {
    const passed: PassedReviewer[] = [{ tool: "claude", model: "opus", outcome: "failed", reason: "the reviewer hit its usage or plan limit (limit)" }];
    const lines = renderReceipt(report(record({ provider: "deepseek", host: "api.deepseek.com" }, passed)), paths).split("\n");
    const at = lines.findIndex((l) => l.startsWith("Change "));
    expect(lines[at + 1]).toMatch(/^Reviewer: deepseek-chat through deepseek \(api\.deepseek\.com\), by key, 2 calls/);
    expect(lines[at + 2]).toBe("It took over from claude, model opus: the reviewer hit its usage or plan limit (limit).");
  });

  it("3. no takeover line when the keyed provider was the first to start", () => {
    const lines = renderReceipt(report(record({ provider: "deepseek", host: "api.deepseek.com" })), paths).split("\n");
    expect(lines.some((l) => l.startsWith("It took over"))).toBe(false);
    expect(lines.some((l) => l.startsWith("Reviewer: deepseek-chat through deepseek"))).toBe(true);
  });

  it("4. the library's model review gets no reviewer line in the receipt", () => {
    expect(renderReceipt(report(record()), paths)).not.toMatch(/^Reviewer:|model reviewer/m);
  });

  it("5. a login tool review after a failed keyed attempt names the address sent to in the receipt, report, and HTML", () => {
    const passed: PassedReviewer[] = [{ provider: "deepseek", model: "deepseek-chat", outcome: "failed", reason: "the reviewer hit a rate limit" }];
    const agent: CompletionRecord = {
      version: 1,
      contract: "openqodex-review-2",
      status: "complete",
      missing: [],
      refused: [],
      reviewer: { driver: "codex", version: "1.0.0", passed, pid: null, started_at: "2026-12-05T00:00:00.000Z", ended_at: "2026-12-05T00:00:05.000Z", duration_ms: 5000, rounds: 1, usage: { turns: 1, input_tokens: 100, output_tokens: 50, cost_usd: null } },
      snapshot: { change_id: change.id, tree: null, before: "same", after: "same" },
      candidates: { total: 0, disposed: 0 },
      coverage: { hunks: 1, covered: 1, files_read: [], files_not_read: [], unread: [] },
      outside_reads: [],
      trace_complete: false,
    };
    const r: Report = {
      ...finalizeReview({ change, manifest: makeManifest(change), submission: makeSubmission({ findings: [], dropped: [] }), scan: makeScan({ candidates: [], scanners: [] }), config: makeConfig() }),
      reviewed_by: undefined,
      completion: agent,
      verdict: "passed",
      sent_to: ["api.deepseek.com", "localhost:4999"],
      keyless: ["localhost:4999"],
    };
    const receipt = renderReceipt(r, paths);
    expect(receipt).toContain("Reviewer: codex 1.0.0, 5 s, 1 turn, 100 tokens in, 50 out; tried first: deepseek, model deepseek-chat failed: the reviewer hit a rate limit");
    expect(receipt).toContain("The change was also sent by key to api.deepseek.com and with no key to localhost:4999.");
    expect(receipt).toContain("It took over from deepseek, model deepseek-chat: the reviewer hit a rate limit.");
    const md = renderReview(r, { format: "markdown" });
    expect(md).toContain("Reviewer: codex 1.0.0, 5 s, 1 turn, 100 tokens in, 50 out; tried first: deepseek, model deepseek-chat failed: the reviewer hit a rate limit. The change was also sent by key to api.deepseek.com and with no key to localhost:4999.");
    expect(md).not.toContain("..");
    const html = renderHtml({ report: r, display: null, paths: { ...paths, json: "/r/report.json" }, version: "0.0.0" });
    expect(html).toContain("<dd>codex 1.0.0, 5 s, 1 turn, 100 tokens in, 50 out; tried first: deepseek, model deepseek-chat failed: the reviewer hit a rate limit. The change was also sent by key to api.deepseek.com and with no key to localhost:4999.</dd>");
    expect(html).toContain("<p>Reviewer: codex 1.0.0, 5 s, 1 turn, 100 tokens in, 50 out; tried first: deepseek, model deepseek-chat failed: the reviewer hit a rate limit. The change was also sent by key to api.deepseek.com and with no key to localhost:4999. Generated ");
    expect(html).not.toContain("..");

    // A passed reason that already ends with a full stop still joins with one full stop.
    const rDot: Report = {
      ...r,
      completion: {
        ...agent,
        reviewer: { ...agent.reviewer!, passed: [{ provider: "deepseek", model: "deepseek-chat", outcome: "failed", reason: "the reviewer hit a rate limit." }] },
      },
    };
    const mdDot = renderReview(rDot, { format: "markdown" });
    expect(mdDot).toContain("the reviewer hit a rate limit. The change was also sent by key to api.deepseek.com and with no key to localhost:4999.");
    expect(mdDot).not.toContain("..");
    const htmlDot = renderHtml({ report: rDot, display: null, paths: { ...paths, json: "/r/report.json" }, version: "0.0.0" });
    expect(htmlDot).toContain("the reviewer hit a rate limit. The change was also sent by key to api.deepseek.com and with no key to localhost:4999. Generated ");
    expect(htmlDot).not.toContain("..");
  });
});
