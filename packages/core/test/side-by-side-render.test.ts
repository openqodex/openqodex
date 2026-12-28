// What a side by side review's report says about its reviewers: the
// receipt's Reviewers block and the names after each finding, the text and
// HTML reports' Reviewers block with time and cost, who found each finding
// in the HTML, and the candidates the reviewers disagreed on.
//
// Ways it could fail, written before the code:
//  1. The receipt hides which reviewers finished, or a failed reviewer's
//     reason, since the receipt prints only some notes.
//  2. A finding's line in the receipt does not say who found it.
//  3. A reviewer that timed out but kept findings reads "It gave no answer".
//  4. The HTML report leaves out who found a main finding.
//  5. The disagreements of a side by side review are in no report.
//  6. A report with no seats renders differently than before.
//  7. A reviewer's line names it one way and the names after a finding
//     another, so a name cannot be pasted back into --reviewer.
//  8. A keyed reviewer that is not the lead is never named with its
//     address, or the lead's address is named twice.
//  9. An agent that took over from a keyed reviewer reads as if a keyed
//     reviewer took over; or a seat no reviewer served reads as taken over.
import { describe, expect, it } from "vitest";
import { modelCompletionRecord } from "../src/completion.js";
import type { Report, ReportFinding, SeatRecord } from "../src/types.js";
import { renderHtml } from "../src/render/html.js";
import { renderReceipt, renderReview } from "../src/render/review.js";

function finding(over: Partial<ReportFinding> = {}): ReportFinding {
  return { origin: "agent", severity: "critical", category: "security", confidence: 0.9, file_path: "src/search.ts", line_number: 42, line_end: 42, title: "Search query built from request input", description: "d", problem: "p", consequence: "c", fix: "f", suggested_change: null, source: null, candidate: null, notes: [], ...over };
}

const usage = { calls: 3, input_tokens: 100, output_tokens: 50, cost_usd: 0.42 };
const seat = (over: Partial<SeatRecord>): SeatRecord => ({ name: "claude:opus", label: "claude, model opus", kind: "agent", lead: false, status: "complete", merged: true, findings: 0, alone: 0, summary: null, duration_ms: 250_000, usage, ...over });

const complete = { contract: "openqodex-review-1", status: "complete", missing: [], reviewer: null, snapshot: { change_id: "c", tree: null, before: "a", after: "a" }, candidates: { total: 0, disposed: 0 }, coverage: { hunks: 1, covered: 1, files_read: [], files_not_read: [], unread: [] }, trace_complete: true } as unknown as NonNullable<Report["completion"]>;

function report(over: Partial<Report> = {}): Report {
  return { version: 1, kind: "review", change_id: "0123456789abcdef", base: { ref: "main", sha: "abc" }, generated_at: "2026-12-05T00:00:00.000Z", verdict: "blocked", block_on_severity: "major", summary: "Looked.", findings: [finding({ found_by: ["claude:opus", "codex"] })], possible: [], below_threshold: 0, outside_change: [], low_confidence: [], not_reviewed: [], dropped: [], scanners: [], impact: null, not_reviewed_paths: [], stats: { files: 1, additions: 2, deletions: 0 }, completion: complete, ...over };
}

const two = (codex: Partial<SeatRecord>) => [seat({ lead: true, findings: 3, alone: 1 }), seat({ name: "codex", label: "codex", ...codex })];

describe("a side by side review's reviewers in the outputs", () => {
  it("1, 2. the receipt says how many finished, each reviewer's line, and who found each finding", () => {
    const r = report({ seats: two({ status: "timed_out", reason: "the reviewer timed out and was stopped at the 30 minute cap", merged: false }) });
    const out = renderReceipt(r, { html: "r.html", md: "r.md" });
    expect(out).toContain("Reviewers: 1 of 2 finished.\n- claude:opus finished. 3 findings, 1 only it found.\n- codex timed out. The reviewer timed out and was stopped at the 30 minute cap. It gave no answer.");
    expect(out).toContain(" 1  critical security  Search query built from request input [claude:opus, codex]");
    expect(out).toContain("src/search.ts:42");
  });

  it("3. a reviewer that timed out with findings kept says so", () => {
    const out = renderReceipt(report({ seats: two({ status: "timed_out", reason: "the reviewer timed out and was stopped at the 30 minute cap", merged: true, findings: 1 }) }), { html: "r.html", md: "r.md" });
    expect(out).toContain("- codex timed out. The reviewer timed out and was stopped at the 30 minute cap. Its findings are kept.");
  });

  it("1. every other status has its own line", () => {
    const out = renderReceipt(report({ seats: [seat({ lead: true }), seat({ name: "codex", label: "codex", status: "unavailable", reason: "codex is not logged in", merged: false }), seat({ name: "cursor", label: "cursor", status: "boundary", reason: "the reviewer used a tool it was not given: Bash", merged: false })] }), { html: "r.html", md: "r.md" });
    expect(out).toContain("Reviewers: 1 of 3 finished.");
    expect(out).toContain("- claude:opus finished. No findings.");
    expect(out).toContain("- codex could not start. Codex is not logged in.");
    expect(out).toContain("- cursor left its boundary. The reviewer used a tool it was not given: Bash. Its findings are not used.");
  });

  it("the text report has a Reviewers block with time and token usage", () => {
    const md = renderReview(report({ seats: two({ findings: 1, duration_ms: 12_000, usage: { calls: 1, input_tokens: null, output_tokens: null, cost_usd: null } }) }), { format: "markdown" });
    expect(md).toContain("claude:opus finished. 3 findings, 1 only it found. 4m 10s, 150 tokens \\(100 in, 50 out\\)");
    expect(md).toContain("codex finished. 1 finding, 0 only it found. 12s, tokens not reported");
    expect(md).not.toContain("USD");
    expect(md).not.toContain("$");
  });

  it("4, 5. the HTML report names who found a main finding, the reviewers and the disagreements", () => {
    const html = renderHtml({ report: report({ seats: two({}), disagreements: [{ candidate: "C1", token: "tok", raisedBy: "claude:opus", droppedBy: "codex", reason: "not reachable" }] }), display: null, paths: { html: "r.html", md: "r.md", json: "r.json" }, version: "0.0.0" } as unknown as Parameters<typeof renderHtml>[0]);
    expect(html).toContain("Found by: claude:opus, codex");
    expect(html).toContain('id="reviewers"');
    expect(html).toContain("claude:opus finished. 3 findings, 1 only it found. 4m 10s, 150 tokens (100 in, 50 out)");
    expect(html).not.toContain("USD");
    expect(html).toContain("C1: raised by claude:opus, dropped by codex (not reachable)");
  });

  it("5. the text report lists a side by side review's disagreements", () => {
    const md = renderReview(report({ seats: two({}), disagreements: [{ candidate: "C1", token: "tok", raisedBy: "claude:opus", droppedBy: "codex", reason: "not reachable" }] }), { format: "terminal" });
    expect(md).toContain("C1: raised by claude:opus, dropped by codex (not reachable)");
  });

  it("6b. side by side, observations are counted in the receipt, possible issues are named there, and both keep who found them in HTML", () => {
    const r = report({ seats: two({}), observations: [finding({ severity: "minor", category: "maintainability", title: "Long function", line_number: 7, line_end: 7, found_by: ["codex"] })], possible: [finding({ title: "Maybe unchecked input", line_number: 9, line_end: 9, found_by: ["claude:opus", "codex"] })] });
    const out = renderReceipt(r, { html: "r.html", md: "r.md" });
    expect(out).toContain("Notes: 1 style note (details in report.json)");
    expect(out).toContain("Not counted, number 3: 1 possible issue.\n 3  critical security  Maybe unchecked input [claude:opus, codex]\n");
    const html = renderHtml({ report: r, display: null, version: "0.0.0" });
    expect(html).toContain("Found by: codex.");
    expect(html).toContain("Found by: claude:opus, codex.");
    const md = renderReview(r, { format: "markdown" });
    expect(md).toContain("- **Found by:** claude:opus, codex");
  });

  it("6. a report with no seats has no Reviewers block and no names after its findings", () => {
    const r = report({ findings: [finding()] });
    expect(renderReceipt(r, { html: "r.html", md: "r.md" })).not.toContain("Reviewers:");
    expect(renderReceipt(r, { html: "r.html", md: "r.md" })).toContain("src/search.ts:42\n");
    expect(renderReceipt(r, { html: "r.html", md: "r.md" })).not.toContain("[claude:opus");
    const html = renderHtml({ report: r, display: null, version: "0.0.0" });
    expect(html).not.toContain('id="reviewers"');
  });

  it("8. every keyed reviewer is named with its address once, lead or not, with any takeover", () => {
    const limit = "the reviewer hit its usage or plan limit (limit)";
    const keyed = seat({ name: "deepseek:deepseek-chat", label: "deepseek, model deepseek-chat", kind: "keyed", sent_to: ["api.deepseek.com"], passed: [{ tool: "claude", model: "sonnet", outcome: "failed", reason: limit }] });
    const behind = renderReceipt(report({ seats: [seat({ lead: true }), keyed] }), { html: "r.html", md: "r.md" });
    expect(behind).toContain(`- deepseek:deepseek-chat finished. No findings. Sent by key to api.deepseek.com. It took over from claude, model sonnet: ${limit}.`);
    expect(renderReview(report({ seats: [seat({ lead: true }), keyed] }), { format: "terminal" })).toContain(`deepseek:deepseek-chat finished. No findings. 4m 10s, 150 tokens (100 in, 50 out). Sent by key to api.deepseek.com. It took over from claude, model sonnet: ${limit}.`);
    const record = modelCompletionRecord({ changeId: "0123456789abcdef", model: "deepseek-chat", snapshot: { tree: null, before: "a", after: "a" }, candidates: { total: 0, disposed: 0 }, coverage: { covered: 1, unread: [], given: 1 } as unknown as Parameters<typeof modelCompletionRecord>[0]["coverage"], toolLog: [], attempts: [], tools: ["read_file"], submissionErrors: [], keyed: { provider: "deepseek", host: "api.deepseek.com" } });
    const leading = renderReceipt(report({ completion: record, seats: [{ ...keyed, lead: true, passed: undefined }, seat({ name: "codex", label: "codex" })] }), { html: "r.html", md: "r.md" });
    expect(leading.split("api.deepseek.com")).toHaveLength(2);
    expect(leading).toContain("- deepseek:deepseek-chat finished. No findings. Sent by key to api.deepseek.com.");
    expect(leading).not.toMatch(/^Reviewer: /m);
  });

  it("8b. an address reached with no key is not said to be reached by key (review finding 34)", () => {
    const local = seat({ name: "work-llm:m-1", label: "work-llm, model m-1", kind: "keyed", sent_to: ["localhost:4999"], keyless: ["localhost:4999"] });
    const out = renderReceipt(report({ seats: [seat({ lead: true }), local] }), { html: "r.html", md: "r.md" });
    expect(out).toContain("- work-llm:m-1 finished. No findings. Sent with no key to localhost:4999.");
    expect(out).not.toContain("by key");
    const agent = seat({ name: "claude:sonnet", label: "claude, model sonnet", kind: "agent", sent_to: ["api.deepseek.com", "localhost:4999"], keyless: ["localhost:4999"] });
    expect(renderReceipt(report({ seats: [seat({ lead: true, name: "codex", label: "codex" }), agent] }), { html: "r.html", md: "r.md" })).toContain("- claude:sonnet finished. No findings. The change was also sent by key to api.deepseek.com and with no key to localhost:4999.");
  });

  it("9. the reviewer that served is the one named as taking over; a seat nobody served names no takeover", () => {
    const limit = "the reviewer hit its usage or plan limit (limit)";
    const failedKeyed = { provider: "deepseek", model: "deepseek-chat", outcome: "failed" as const, reason: limit };
    const agent = seat({ name: "claude:sonnet", label: "claude, model sonnet", kind: "agent", sent_to: ["api.deepseek.com"], passed: [failedKeyed] });
    const line = renderReceipt(report({ seats: [seat({ lead: true, name: "codex", label: "codex" }), agent] }), { html: "r.html", md: "r.md" });
    expect(line).toContain(`- claude:sonnet finished. No findings. The change was also sent by key to api.deepseek.com. This reviewer took over from deepseek, model deepseek-chat: ${limit}.`);
    expect(line).not.toContain("Sent by key");
    const none = seat({ name: "deepseek:deepseek-chat", label: "deepseek, model deepseek-chat", kind: "keyed", status: "failed", merged: false, reason: limit, sent_to: ["api.deepseek.com"], passed: [failedKeyed] });
    const nobody = renderReceipt(report({ seats: [seat({ lead: true, name: "codex", label: "codex" }), none] }), { html: "r.html", md: "r.md" });
    expect(nobody).toContain("Sent by key to api.deepseek.com.");
    expect(nobody).not.toContain("took over");
  });
});
