import { describe, expect, it } from "vitest";
import type { Report, ReportFinding } from "../types.js";
import { diffReportFindings, renderReceipt } from "./review.js";

function finding(overrides: Partial<ReportFinding> = {}): ReportFinding {
  return {
    origin: "agent",
    severity: "major",
    category: "bug",
    confidence: 0.9,
    file_path: "src/app.ts",
    line_number: 10,
    line_end: 12,
    title: "Null dereference on empty payload",
    description: "Payload can be null.",
    problem: "Payload can be null.",
    consequence: "The handler throws.",
    fix: "Guard against null.",
    suggested_change: null,
    source: null,
    candidate: null,
    notes: [],
    ...overrides,
  };
}

function baseReport(findings: ReportFinding[] = []): Report {
  return {
    version: 1,
    kind: "review",
    change_id: "a".repeat(64),
    base: { ref: "main", sha: "b".repeat(40) },
    generated_at: "2026-12-16T00:00:00.000Z",
    verdict: findings.length > 0 ? "blocked" : "passed",
    block_on_severity: "major",
    summary: "Changed src/app.ts.",
    findings,
    below_threshold: 0,
    outside_change: [],
    possible: [],
    low_confidence: [],
    not_reviewed: [],
    dropped: [],
    scanners: [],
    impact: null,
    not_reviewed_paths: [],
    stats: { files: 1, additions: 5, deletions: 1 },
  };
}

describe("diffReportFindings and receipt diff line", () => {
  it("counts new, recurring (by title+category or source+nearby lines), and resolved findings", () => {
    const prev = [
      finding({ file_path: "a.ts", line_number: 10, title: "Missing auth check", category: "security" }),
      finding({ file_path: "b.ts", line_number: 40, line_end: 42, title: "Old title", source: "semgrep:sql-injection" }),
      finding({ file_path: "c.ts", line_number: 5, title: "Fixed memory leak", category: "performance" }),
    ];
    const curr = [
      // Matches prev[0] by normalized title + category even after line shift
      finding({ file_path: "a.ts", line_number: 99, title: "  missing   auth check ", category: "security" }),
      // Matches prev[1] by same non-null source within 5 lines even with renamed title
      finding({ file_path: "b.ts", line_number: 46, line_end: 47, title: "Renamed SQL injection", source: "semgrep:sql-injection" }),
      // Brand new finding (same source as prev[1] but > 5 lines away -> not matched)
      finding({ file_path: "b.ts", line_number: 120, line_end: 120, title: "Second SQL injection", source: "semgrep:sql-injection" }),
    ];

    expect(diffReportFindings(prev, curr)).toEqual({
      newCount: 1,
      recurringCount: 2,
      absentCount: 1,
    });
  });

  it("matches 1-to-1 greedily so duplicate current findings do not double-count one previous finding", () => {
    const prev = [finding({ file_path: "a.ts", line_number: 10, title: "Duplicate bug", category: "bug" })];
    const curr = [
      finding({ file_path: "a.ts", line_number: 10, title: "Duplicate bug", category: "bug" }),
      finding({ file_path: "a.ts", line_number: 20, title: "Duplicate bug", category: "bug" }),
    ];
    expect(diffReportFindings(prev, curr)).toEqual({
      newCount: 1,
      recurringCount: 1,
      absentCount: 0,
    });
  });

  it("renders Compared to previous review line in receipt only when findingDiff is non-zero", () => {
    const report = baseReport([finding()]);
    const withDiff = renderReceipt(report, {
      html: "/tmp/report.html",
      md: "/tmp/report.md",
      findingDiff: { newCount: 1, recurringCount: 2, absentCount: 3 },
    });
    expect(withDiff).toContain("Compared to previous review: 1 new, 2 recurring, 3 not seen again.");
    expect(withDiff).not.toContain("resolved");

    const withZeroDiff = renderReceipt(baseReport([]), {
      html: "/tmp/report.html",
      md: "/tmp/report.md",
      findingDiff: { newCount: 0, recurringCount: 0, absentCount: 0 },
    });
    expect(withZeroDiff).not.toContain("Compared to previous review:");

    const withoutDiff = renderReceipt(report, {
      html: "/tmp/report.html",
      md: "/tmp/report.md",
    });
    expect(withoutDiff).not.toContain("Compared to previous review:");
  });
});
