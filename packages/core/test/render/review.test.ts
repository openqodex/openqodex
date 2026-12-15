// Failures guarded:
// 1. Eleven unread ranges lose a name in JSON, Markdown, HTML or SARIF.
// 2. The receipt shows all unread ranges instead of ten and a report pointer.
// 3. Per-file coverage omits a file or loses brief, page or read labels.
// 4. A complete review omits the receipt's coverage line or its zero counts.
// 5. Digested-only files are omitted or described as line reads.
// 6. Legacy receipts invent coverage labels that were never recorded.
// 7. Split coverage pieces inflate the inventory range counts.
// 8. Deletion fragments sort by source instead of old-line position.
// 9. Files without ranges disappear and Markdown file lines join a bullet.
import { expect, it } from "vitest";
import { completionRecord, readCoverage } from "../../src/completion.js";
import type { Hunk } from "../../src/completion.js";
import { finalizeReview } from "../../src/finalize.js";
import { renderHtml } from "../../src/render/html.js";
import { renderJson } from "../../src/render/json.js";
import { formatTokenUsage, notOpenedLabel } from "../../src/render/common.js";
import { renderReceipt, renderReview } from "../../src/render/review.js";
import { renderSarif } from "../../src/render/sarif.js";
import { makeChange, makeConfig, makeManifest, makeScan, makeSubmission } from "../../src/test-fixtures.js";
import type { CompletionRecord, Report, ReviewerRecord } from "../../src/types.js";

const reviewer: ReviewerRecord = { driver: "claude", version: "test", pid: null, started_at: "now", ended_at: "now", duration_ms: 0, rounds: 1, usage: { turns: 1, input_tokens: null, output_tokens: null, cost_usd: null } };
const paths = { html: "/r/report.html", md: "/r/report.md" };

function report(coverage: CompletionRecord["coverage"]): Report {
  const change = makeChange();
  const completion = completionRecord({ change, reviewer, coverage, snapshot: { tree: null, before: "same", after: "same" }, candidates: { total: 0, disposed: 0 }, trace: [], submissionErrors: [], wholeRepo: false });
  return { ...finalizeReview({ change, manifest: makeManifest(change), submission: makeSubmission({ findings: [], dropped: [] }), scan: makeScan({ candidates: [], scanners: [] }), config: makeConfig() }), completion, verdict: completion.status === "complete" ? "passed" : "incomplete" };
}

function unreadReport(): Report {
  const obligations: Hunk[] = Array.from({ length: 11 }, (_, i) => ({ path: `src/file${i + 1}.ts`, start: 1, end: 5, deletion: false }));
  return report(readCoverage({ change: makeChange(), obligations, trace: [] }));
}

it("7k. eleven unread ranges keep all eleven entries in JSON, Markdown, HTML and SARIF", () => {
  const r = unreadReport();
  const expected = ["11 changed ranges were not examined", ...Array.from({ length: 11 }, (_, i) => `src/file${i + 1}.ts:1-5`)];
  expect(JSON.parse(renderJson(r)).completion.missing).toEqual(expected);
  const md = renderReview(r, { format: "markdown" });
  const html = renderHtml({ report: r, display: null });
  for (const label of expected) {
    expect(md).toContain(`- ${label}\n`);
    expect(html).toContain(`<li>${label}</li>`);
  }
  const sarif = JSON.parse(renderSarif(r)).runs[0];
  expect(sarif.properties.completion.missing).toEqual(expected);
  expect(sarif.invocations[0].executionSuccessful).toBe(false);
  expect(sarif.invocations[0].toolExecutionNotifications[0].message.text).not.toContain("src/file11.ts:1-5");
  expect(sarif.invocations[0].toolExecutionNotifications[0].message.text).toContain("and 1 more; the report names each one");
});

it("7k. the receipt summarizes eleven unread ranges in one line and points to the report", () => {
  const receipt = renderReceipt(unreadReport(), paths);
  expect(receipt).toContain("Review incomplete: 11 changed ranges were not examined");
  expect(receipt).toContain("Not examined: 11 of 11 changed ranges, in 11 files.");
  expect(receipt).not.toContain("src/file11.ts:1-5");
  expect(receipt).toContain(`Report: ${paths.html}`);
});

it("3. per-file coverage keeps brief, page and read labels for all files", () => {
  const hunk = { path: "src/big.ts", start: 1, end: 7000, deletion: false };
  const extra = Array.from({ length: 11 }, (_, i) => ({ path: `src/extra${i + 1}.ts`, start: 1, end: 2, deletion: false }));
  const coverage = readCoverage({ change: makeChange(), obligations: [{ ...hunk, end: 3000 }, { ...hunk, start: 3001, end: 6000 }, { ...hunk, start: 6001 }, ...extra], briefCarried: [{ ...hunk, end: 3000 }, { ...hunk, start: 3001, end: 6000 }, ...extra], delivered: [{ ...hunk, start: 6001, end: 6400 }], trace: [{ tool: "Read", path: hunk.path, range: [1, 7000], ok: true, inside: true }] });
  const r = report(coverage);
  expect(renderReceipt(r, paths)).toContain("Examined: all 14 changed ranges.");
  const expected = "src/big.ts: 1-3000 brief, 3001-6000 brief, 6001-6400 page, 6401-7000 read";
  const md = renderReview(r, { format: "markdown" });
  const html = renderHtml({ report: r, display: null });
  expect(md).toContain(expected);
  expect(html).toContain(expected);
  expect(md.indexOf(expected)).toBeGreaterThan(md.indexOf("Changed ranges by file"));
  for (let n = 1; n <= 11; n++) {
    expect(md).toContain(`src/extra${n}.ts: 1-2 brief`);
    expect(html).toContain(`src/extra${n}.ts: 1-2 brief`);
  }
});

it("4. a complete review prints the reviewed ranges line in the receipt", () => {
  const refs = ["brief.ts", "page.ts", "read.ts"].map((path) => ({ path, start: 1, end: 2, deletion: false }));
  const coverage = readCoverage({ change: makeChange(), obligations: refs, briefCarried: [refs[0]!], delivered: [refs[1]!], trace: [{ tool: "Read", path: "read.ts", range: [1, 2], ok: true, inside: true }] });
  const receipt = renderReceipt(report(coverage), paths);
  expect(receipt.split("\n").filter((line) => line.startsWith("Examined:"))).toEqual(["Examined: all 3 changed ranges."]);
});

it("5. digested-only files keep their structural summary label in report.md and HTML", () => {
  const ref = { path: "runs/x.json", start: 1, end: 11710, deletion: false };
  const r = report(readCoverage({ change: makeChange(), obligations: [ref], digestCarried: [ref], trace: [] }));
  expect(renderReview(r, { format: "markdown" })).toContain("runs/x.json: 1-11710 structural summary");
  expect(renderHtml({ report: r, display: null })).toContain("runs/x.json: 1-11710 structural summary");
  expect(renderReceipt(r, paths)).toContain("Examined: all 1 changed range.");
});

it("6. legacy receipts print plain reviewed counts without inventing labels", () => {
  const r = report({ hunks: 2, covered: 2, unread: [], files_read: [], files_not_read: [] });
  expect(renderReceipt(r, paths)).toContain("Examined: all 2 changed ranges.");
  delete r.completion;
  expect(renderReceipt(r, paths)).not.toContain("Changed ranges:");
});

it("C3 fix 1. separated brief pieces count as one range before fallback reads", () => {
  const h = { path: "a.py", start: 1, end: 10, deletion: false };
  const coverage = readCoverage({ change: makeChange(), obligations: [h], briefCarried: [{ ...h, end: 3 }, { ...h, start: 7 }], trace: [{ tool: "Read", path: h.path, range: [4, 6], ok: true, inside: true }] });
  expect(renderReceipt(report(coverage), paths)).toContain("Examined: all 1 changed range.");
});

it("C3 fix 4. unread deletion fragment prints before a later brief fragment", () => {
  const refs: Hunk[] = [21, 26].map((oldStart, i) => ({ path: "a.py", start: 4, end: 5, deletion: { id: "a.py#0", oldStart, oldEnd: oldStart + 4 }, part: { n: i + 1, of: 2, whole: "h1" } }));
  const r = report(readCoverage({ change: makeChange(), obligations: refs, briefCarried: [refs[1]!], trace: [] }));
  const expected = "a.py: 4-5 (deletion a.py#0, old lines 21-25) (part 1 of 2) not examined, 4-5 (deletion a.py#0, old lines 26-30) (part 2 of 2) brief";
  expect(renderReview(r, { format: "terminal" })).toContain(expected);
  expect(renderHtml({ report: r, display: null })).toContain(expected);
});

it("C3 fix 5. files without changed lines keep their status in report.md and HTML", () => {
  const change = makeChange({ files: [
    { path: "a.png", status: "modified", oldPath: null, binary: true },
    { path: "b.py", status: "renamed", oldPath: "old.py", binary: false },
    { path: "c.sh", status: "modified", oldPath: null, binary: false },
  ], coverage: new Map(), deletionPoints: new Map() });
  const r = report(readCoverage({ change, trace: [] }));
  const md = renderReview(r, { format: "markdown" });
  const html = renderHtml({ report: r, display: null });
  const expected = ["a.png: binary, not reviewed by line", "b.py: renamed, no changed lines", "c.sh: mode change only"];
  for (const line of expected) {
    expect(md).toContain(line);
    expect(html).toContain(line);
  }
  expect(md).toContain("- **Changed ranges:** 0 of 0 examined.");
});

it("uses a custom runner in every printed receipt command and prints the findings hint on warn-only reviews", () => {
  const runner = "~/.openqodex/bin/openqodex";
  const change = makeChange();
  const baseCompletion = completionRecord({
    change,
    reviewer,
    coverage: { hunks: 1, covered: 1, unread: [], files_read: [], files_not_read: [] },
    snapshot: { tree: null, before: "same", after: "same" },
    candidates: { total: 0, disposed: 0 },
    trace: [],
    submissionErrors: [],
    wholeRepo: false,
  });
  const finding = {
    origin: "agent" as const,
    severity: "minor" as const,
    category: "bug" as const,
    confidence: 0.9,
    file_path: "app/search.py",
    line_number: 14,
    line_end: 14,
    title: "Warn-only defect",
    description: "Problem.",
    problem: "Problem.",
    consequence: "Consequence.",
    fix: "Fix.",
    suggested_change: null,
    source: null,
    candidate: null,
    notes: [],
  };
  const warnOnly: Report = {
    ...finalizeReview({ change, manifest: makeManifest(change), submission: makeSubmission({ findings: [], dropped: [] }), scan: makeScan({ candidates: [], scanners: [] }), config: makeConfig({ blockOnSeverity: null }) }),
    completion: baseCompletion,
    verdict: "passed",
    block_on_severity: null,
    findings: [finding],
  };
  const warnReceipt = renderReceipt(warnOnly, { ...paths, runner });
  expect(warnReceipt).toContain(`Print findings in full: ${runner} findings 1`);
  expect(warnReceipt).not.toMatch(/(?<!\/)openqodex (?:findings|review|comment)/);

  const passedBelowBlock: Report = {
    ...warnOnly,
    block_on_severity: "major",
    verdict: "passed",
  };
  const passedReceipt = renderReceipt(passedBelowBlock, { ...paths, runner });
  expect(passedReceipt).toContain(`Print findings in full: ${runner} findings 1`);

  const incompleteTimeout: Report = {
    ...warnOnly,
    verdict: "incomplete",
    findings: [],
    completion: { ...baseCompletion, status: "incomplete", missing: ["the reviewer timed out and was stopped at the 30 minute cap"] },
  };
  expect(renderReceipt(incompleteTimeout, { ...paths, runner })).toContain(`Run again with more time: ${runner} review --timeout 3600`);

  const incompleteOther: Report = {
    ...warnOnly,
    verdict: "incomplete",
    findings: [],
    completion: { ...baseCompletion, status: "incomplete", missing: ["the reviewer failed"] },
  };
  expect(renderReceipt(incompleteOther, { ...paths, runner })).toContain(`Run again: ${runner} review`);
});

it("formatTokenUsage reports tokens only in millions or exact counts without dollar signs", () => {
  expect(formatTokenUsage(412_000, 18_400)).toBe("0.43M tokens (412,000 in, 18,400 out)");
  expect(formatTokenUsage(1_350_000, 70_000)).toBe("1.42M tokens (1,350,000 in, 70,000 out)");
  expect(formatTokenUsage(3_000, 300)).toBe("3,300 tokens (3,000 in, 300 out)");
  expect(formatTokenUsage(500, null)).toBe("500 tokens in");
  expect(formatTokenUsage(null, 200)).toBe("200 tokens out");
  expect(formatTokenUsage(null, null)).toBeNull();
});

it("whole-repo (--all) coverage never claims lines were in the brief and reports opened count honestly", () => {
  expect(notOpenedLabel({ covered: 0, hunks: 0 })).toBe("Files not opened");
  expect(notOpenedLabel({ covered: 2, hunks: 2 }, true)).toBe("Files not opened");
  expect(notOpenedLabel({ covered: 2, hunks: 2 }, false)).toBe("Files not opened (their changed lines were in the brief)");

  const change = makeChange({ baseRef: "all", coverage: new Map(), deletionPoints: new Map() });
  const tracedCompletion = completionRecord({
    change,
    reviewer: { ...reviewer, usage: { turns: 3, input_tokens: 25_000, output_tokens: 2_500, cost_usd: 0.42 } },
    coverage: {
      hunks: 0,
      covered: 0,
      unread: [],
      files_read: ["src/auth.ts", "src/db.ts"],
      files_not_read: ["src/a.ts", "src/b.ts", "src/c.ts"],
    },
    snapshot: { tree: null, before: "same", after: "same" },
    candidates: { total: 0, disposed: 0 },
    trace: [],
    submissionErrors: [],
    wholeRepo: true,
    traced: true,
  });
  const baseReport: Report = {
    ...finalizeReview({ change, manifest: makeManifest(change), submission: makeSubmission({ findings: [], dropped: [] }), scan: makeScan({ candidates: [], scanners: [] }), config: makeConfig() }),
    base: { ref: "all", sha: "" },
    completion: tracedCompletion,
    verdict: "passed",
  };
  const receipt = renderReceipt(baseReport, paths);
  const md = renderReview(baseReport, { format: "markdown" });
  const term = renderReview(baseReport, { format: "terminal", color: false });
  const html = renderHtml({ report: baseReport, display: null });
  for (const out of [receipt, md, term, html]) {
    expect(out).not.toContain("their changed lines were in the brief");
    expect(out).not.toMatch(/\$\d/);
    expect(out).not.toContain("USD");
    expect(out).not.toContain("Cost was not reported");
    expect(out).toContain("Opened 2 of 5 files");
  }
  expect(md).toContain("src/a.ts, src/b.ts, src/c.ts");
  expect(html).toContain("Files not opened: src/a.ts, src/b.ts, src/c.ts.");

  const untracedCompletion = completionRecord({
    change,
    reviewer: { ...reviewer, driver: "codex", usage: { turns: 2, input_tokens: 1_000, output_tokens: 200, cost_usd: null } },
    coverage: { hunks: 0, covered: 0, unread: [], files_read: [], files_not_read: [] },
    snapshot: { tree: null, before: "same", after: "same" },
    candidates: { total: 0, disposed: 0 },
    trace: [],
    submissionErrors: [],
    wholeRepo: true,
    traced: false,
  });
  const untracedReport: Report = { ...baseReport, completion: untracedCompletion };
  for (const out of [
    renderReceipt(untracedReport, paths),
    renderReview(untracedReport, { format: "markdown" }),
    renderReview(untracedReport, { format: "terminal", color: false }),
    renderHtml({ report: untracedReport, display: null }),
  ]) {
    expect(out).not.toContain("their changed lines were in the brief");
    expect(out).not.toContain("Cost was not reported");
    expect(out.toLowerCase()).toContain("file reads were not recorded by this reviewer");
  }
});

it("receipt shows all Critical and Major finding titles and locations while folding minors", () => {
  const change = makeChange();
  const makeFinding = (severity: "critical" | "major" | "minor", idx: number) => ({
    origin: "agent" as const,
    severity,
    category: "bug" as const,
    confidence: 0.9,
    file_path: `src/f${idx}.ts`,
    line_number: idx * 10,
    line_end: idx * 10,
    title: `${severity} issue ${idx}`,
    description: `Desc ${idx}.`,
    problem: `Problem ${idx}.`,
    consequence: `Impact ${idx}.`,
    fix: `Fix ${idx}.`,
    suggested_change: null,
    source: null,
    candidate: null,
    notes: [],
  });
  const findings = [
    makeFinding("critical", 1),
    makeFinding("major", 2),
    makeFinding("major", 3),
    makeFinding("major", 4),
    makeFinding("major", 5),
    makeFinding("major", 6),
    makeFinding("minor", 7),
    makeFinding("minor", 8),
  ];
  const comp = completionRecord({
    change,
    reviewer,
    coverage: { hunks: 1, covered: 1, unread: [], files_read: [], files_not_read: [] },
    snapshot: { tree: null, before: "same", after: "same" },
    candidates: { total: 0, disposed: 0 },
    trace: [],
    submissionErrors: [],
    wholeRepo: false,
  });
  const warnOnly: Report = {
    ...finalizeReview({ change, manifest: makeManifest(change), submission: makeSubmission({ findings: [], dropped: [] }), scan: makeScan({ candidates: [], scanners: [] }), config: makeConfig({ blockOnSeverity: null }) }),
    completion: comp,
    verdict: "passed",
    block_on_severity: null,
    findings,
  };
  const warnReceipt = renderReceipt(warnOnly, paths);
  for (let i = 1; i <= 6; i++) {
    expect(warnReceipt).toContain(`${i === 1 ? "critical" : "major"} issue ${i}`);
    expect(warnReceipt).toContain(`src/f${i}.ts:${i * 10}`);
  }
  expect(warnReceipt).not.toContain("minor issue 7");
  expect(warnReceipt).toContain("Other findings, numbers 7 to 8: 2 minor.");

  // Even when block_on_severity is "critical", major titles and locations still show in the receipt.
  const critBlock: Report = { ...warnOnly, block_on_severity: "critical", verdict: "blocked" };
  const critReceipt = renderReceipt(critBlock, paths);
  expect(critReceipt).toContain("Fix these before you push:");
  expect(critReceipt).toContain("critical issue 1");
  expect(critReceipt).toContain("Below the block level, numbers 2 to 8: 5 major, 2 minor.");
  for (let i = 2; i <= 6; i++) {
    expect(critReceipt).toContain(`major issue ${i}`);
    expect(critReceipt).toContain(`src/f${i}.ts:${i * 10}`);
  }
  expect(critReceipt).not.toContain("minor issue 7");
});
