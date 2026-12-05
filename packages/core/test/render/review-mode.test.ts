// The review mode line (report.json `review_mode`) in report.md, the
// terminal receipt and report.html.
//
// Ways it could fail, written before the code:
//  1. One of the three outputs leaves the line out, or words it differently.
//  2. The auto line leaves out what the rule measured, or names the diff
//     text when it fit.
//  3. A report without the field (the library's, a legacy review, an older
//     report) gains a line.
//  4. A one-step review's receipt says its coverage labels were "not
//     recorded", as if a record had been lost.
//  5. The config line names .openqodex/config.yaml, though the review may
//     have read .openqodex.yaml, a --config file or no file at all.
import { expect, it } from "vitest";
import { completionRecord } from "../../src/completion.js";
import { finalizeReview } from "../../src/finalize.js";
import { renderHtml } from "../../src/render/html.js";
import { renderReceipt, renderReview } from "../../src/render/review.js";
import { makeChange, makeConfig, makeManifest, makeScan, makeSubmission } from "../../src/test-fixtures.js";
import type { Report, ReviewModeRecord, ReviewerRecord } from "../../src/types.js";

const reviewer: ReviewerRecord = { driver: "claude", version: "test", pid: null, started_at: "now", ended_at: "now", duration_ms: 0, rounds: 1, usage: { turns: 1, input_tokens: null, output_tokens: null, cost_usd: null } };
const paths = { html: "/r/report.html", md: "/r/report.md" };

function report(mode?: ReviewModeRecord): Report {
  const change = makeChange();
  const completion = completionRecord({ change, reviewer, coverage: { hunks: 2, covered: 2, unread: [], files_read: [], files_not_read: [] }, snapshot: { tree: null, before: "same", after: "same" }, candidates: { total: 0, disposed: 0 }, trace: [], submissionErrors: [], wholeRepo: false });
  const r = finalizeReview({ change, manifest: makeManifest(change), submission: makeSubmission({ findings: [], dropped: [] }), scan: makeScan({ candidates: [], scanners: [] }), config: makeConfig() });
  return { ...r, completion, verdict: "passed", ...(mode ? { review_mode: mode } : {}) };
}

// Markdown escapes brackets; the words are compared without the escapes.
const outputs = (r: Report) => [renderReview(r, { format: "markdown" }).replace(/\\([()])/g, "$1"), renderReceipt(r, paths), renderHtml({ report: r, display: null })];

it("1. names a config mode in all three outputs", () => {
  for (const out of outputs(report({ mode: "staged", source: "config", reason: null }))) {
    expect(out).toContain("staged, set by review.stages.");
    expect(out).not.toContain(".openqodex/config.yaml");
  }
  expect(renderReceipt(report({ mode: "staged", source: "config", reason: null }), paths)).toContain("Review mode: staged, set by review.stages.");
});

it("1. names a flag mode", () => {
  for (const out of outputs(report({ mode: "one-step", source: "flag", reason: null }))) expect(out).toContain("one-step, set by --stages one-step.");
});

it("2. names what --stages auto measured, and the diff text only when it did not fit", () => {
  const fit = { lines: 22, lines_limit: 30, diff_fits: true, diff_bytes_limit: 204800, candidates: 4, candidates_limit: 15 };
  for (const out of outputs(report({ mode: "one-step", source: "auto", reason: fit }))) {
    expect(out).toContain("one-step, chosen by --stages auto: 22 changed lines (limit 30), 4 scanner candidates (limit 15).");
  }
  const over = report({ mode: "staged", source: "auto", reason: { ...fit, lines: 1, diff_fits: false, candidates: 1 } });
  expect(renderReceipt(over, paths)).toContain("Review mode: staged, chosen by --stages auto: 1 changed line (limit 30), diff text past the one-step brief's 200 KB, 1 scanner candidate (limit 15).");
});

it("3. a report without the field has no mode line", () => {
  for (const out of outputs(report())) expect(out).not.toContain("Review mode");
});

it("4. a one-step receipt words its coverage as one pass; any other keeps today's line", () => {
  expect(renderReceipt(report({ mode: "one-step", source: "config", reason: null }), paths)).toContain("Changed ranges: 2 examined, 0 not examined, in one pass by the one-step reviewer");
  for (const r of [report(), report({ mode: "staged", source: "config", reason: null })]) {
    expect(renderReceipt(r, paths)).toContain("Changed ranges: 2 examined, 0 not examined; coverage labels not recorded");
  }
});
