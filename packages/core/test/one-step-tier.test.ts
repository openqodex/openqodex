// The command-line tool's one-step review may tier an item as an
// observation (checkSubmission's `tier`), as the staged verifier does.
//
// Ways it could fail, written before the code:
//  1. An observation counts toward the verdict, so a style nitpick blocks a
//     push under block_on_severity: nitpick.
//  2. An observation under review.severity_threshold is dropped, as a
//     nitpick finding is, so the developer never sees it.
//  3. An observation gets a lower floor than a finding: one under the floor
//     is shown, or becomes a possible issue.
//  4. An item the answer leaves untiered, or tiers as a finding, stops
//     counting.
//  5. An observation that is the same item as a finding is listed twice.
//  6. A disabled rule's observation is shown.
//  7. More than 12 observations are listed, or the rest are not counted.
//  8. An observation that raises a scanner candidate leaves the candidate
//     without a disposition.
//  9. A tier value other than finding or observation passes.
// 10. Without the tier (the library), an answer's tier field changes
//     anything: the item is still a counted finding, and the report has no
//     observations.
//
// The combinations, one test each (floor 0.7, possible floor 0.5,
// severity_threshold minor, block_on_severity nitpick):
// | tier option | item tier   | confidence | goes to                          |
// | on          | observation | 0.8        | observations, not counted (1, 2) |
// | on          | observation | 0.6        | low_confidence, with reason (3)  |
// | on          | observation | 0.4        | low_confidence, with reason (3)  |
// | on          | finding     | 0.8        | findings, counted (4)            |
// | on          | none        | 0.8        | findings, counted (4)            |
// | on          | finding     | 0.6        | possible, not counted (4)        |
// | off         | observation | 0.8        | findings, counted (10)           |
import { describe, expect, it } from "vitest";
import { checkSubmission } from "../src/finalize.js";
import { SQL_CANDIDATE, finding, makeChange, makeConfig, makeManifest, makeScan } from "../src/test-fixtures.js";
import type { Config, Report } from "../src/types.js";

const NITPICK = { severity: "nitpick", category: "style", title: "Name the search input", problem: "The variable is named q.", consequence: "Readers must guess its meaning.", fix: "Call it searchInput.", source: null, candidate: null };

function check(entries: Record<string, unknown>[], opts: { tier?: boolean; config?: Partial<Config>; scan?: ReturnType<typeof makeScan>; dropped?: unknown[] } = {}) {
  const change = makeChange();
  const findings = entries.map((entry) => ({ ...finding({}), ...NITPICK, confidence: 0.8, ...entry }));
  for (const f of findings) delete (f as Record<string, unknown>).description;
  return checkSubmission({
    change,
    scan: opts.scan ?? makeScan({ candidates: [] }),
    manifest: makeManifest(change),
    config: makeConfig({ severityThreshold: "minor", blockOnSeverity: "nitpick", ...opts.config }),
    lineCount: () => 100,
    submission: { version: 2, change_id: change.id, summary: "Checked.", findings, dropped: opts.dropped ?? [] },
    ...(opts.tier === undefined ? {} : { tier: opts.tier }),
  });
}

function report(entries: Record<string, unknown>[], opts: Parameters<typeof check>[1] = {}): Report {
  const checked = check(entries, opts);
  if (!checked.ok) throw new Error(checked.errors.join("\n"));
  return checked.report;
}

describe("the one-step tier", () => {
  it("1, 2. an observation at the floor is listed apart, survives the severity threshold and never blocks", () => {
    const r = report([{ tier: "observation" }], { tier: true });
    expect(r.observations).toEqual([expect.objectContaining({ title: "Name the search input", severity: "nitpick", confidence: 0.8 })]);
    expect(r.observations_omitted).toBe(0);
    expect(r.findings).toEqual([]);
    expect(r.below_threshold).toBe(0);
    expect(r.verdict).toBe("passed");
  });

  it.each([0.6, 0.4])("3. an observation at %s, under the floor, is neither shown nor possible, and says why", (confidence) => {
    const r = report([{ tier: "observation", confidence }], { tier: true });
    expect(r.observations).toEqual([]);
    expect(r.possible).toEqual([]);
    expect(r.low_confidence).toEqual([{ title: "Name the search input", file_path: "app/search.py", confidence, floor: 0.7, reason: "observation under the floor" }]);
  });

  it.each([[{ tier: "finding" }], [{}]])("4. an item tiered %j counts and blocks", (tier) => {
    const r = report([tier], { tier: true });
    expect(r.findings).toEqual([expect.objectContaining({ title: "Name the search input" })]);
    expect(r.observations).toEqual([]);
    expect(r.verdict).toBe("blocked");
  });

  it("4. a finding under the floor stays a possible issue", () => {
    const r = report([{ tier: "finding", confidence: 0.6 }], { tier: true });
    expect(r.possible).toEqual([expect.objectContaining({ title: "Name the search input" })]);
    expect(r.observations).toEqual([]);
  });

  it("5. an observation that is the same item as a finding is listed once, as the finding", () => {
    const r = report([{ tier: "finding" }, { tier: "observation" }], { tier: true });
    expect(r.findings).toHaveLength(1);
    expect(r.observations).toEqual([]);
  });

  it("6. a disabled rule's observation is not shown", () => {
    const r = report([{ tier: "observation", source: SQL_CANDIDATE.token, candidate: SQL_CANDIDATE.id }], { tier: true, scan: makeScan({ candidates: [SQL_CANDIDATE] }), config: { disabledRules: [SQL_CANDIDATE.token] } });
    expect(r.observations).toEqual([]);
    expect(r.findings).toEqual([]);
  });

  it("7. at most 12 observations are listed, ranked by severity then confidence, and the rest counted", () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ tier: "observation", title: `Name the input ${i + 1}`, confidence: 0.7 + i / 100, severity: i === 0 ? "minor" : "nitpick" }));
    const r = report(many, { tier: true });
    expect(r.observations).toHaveLength(12);
    expect(r.observations_omitted).toBe(1);
    expect(r.observations![0]!.title).toBe("Name the input 1");
    expect(r.observations![1]!.title).toBe("Name the input 13");
    expect(r.verdict).toBe("passed");
  });

  it("8. an observation that raises a scanner candidate disposes of it", () => {
    const r = report([{ tier: "observation", source: SQL_CANDIDATE.token, candidate: SQL_CANDIDATE.id }], { tier: true, scan: makeScan({ candidates: [SQL_CANDIDATE] }) });
    expect(r.observations).toEqual([expect.objectContaining({ candidate: SQL_CANDIDATE.id })]);
    expect(r.not_reviewed).toEqual([]);
  });

  it("9. another tier value is refused, naming the field", () => {
    const checked = check([{ tier: "note" }], { tier: true });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.errors.join("\n")).toContain("tier");
  });

  it("10. without the tier option an observation is a counted finding, and the report has no observations", () => {
    const r = report([{ tier: "observation" }]);
    expect(r.findings).toEqual([expect.objectContaining({ title: "Name the search input" })]);
    expect(r.verdict).toBe("blocked");
    expect("observations" in r).toBe(false);
    expect("observations_omitted" in r).toBe(false);
  });

  it("11. hides scanner-origin observations below severityThreshold into below_threshold while preserving scanner >= threshold, finder observations, and explicit repo-rule findings", () => {
    const lintCandidate = { ...SQL_CANDIDATE, id: "c2", source: "ruff" as const, ruleId: "F401", token: "ruff:F401", reviewSeverity: "info" as const, lineStart: 15, lineEnd: 15 };
    const scan = makeScan({ candidates: [SQL_CANDIDATE, lintCandidate] });
    const change = makeChange();
    const instructionFiles = [{ path: "STYLE.md", text: "Require explicit query parameters in all search functions." }];
    const checked = checkSubmission({
      change,
      scan,
      manifest: makeManifest(change),
      config: makeConfig({ severityThreshold: "major", blockOnSeverity: "major" }),
      lineCount: () => 100,
      instructionFiles,
      tier: true,
      submission: {
        version: 2,
        change_id: change.id,
        summary: "Checked.",
        findings: [
          // Scanner observation below threshold (minor < major) -> hidden in below_threshold
          { ...NITPICK, file_path: "app/search.py", line_number: 15, severity: "minor", category: "maintainability", confidence: 0.9, title: "Unused import", source: lintCandidate.token, candidate: lintCandidate.id, tier: "observation" },
          // Scanner observation at threshold (major >= major) -> visible in observations
          { ...NITPICK, file_path: "app/search.py", line_number: 14, severity: "major", category: "maintainability", confidence: 0.9, title: "SQL style note", source: SQL_CANDIDATE.token, candidate: SQL_CANDIDATE.id, tier: "observation" },
          // Finder observation below threshold (info < major) -> preserved in observations
          { ...NITPICK, file_path: "app/search.py", line_number: 14, severity: "info", category: "style", confidence: 0.9, title: "Finder naming note", source: null, candidate: null, tier: "observation" },
          // Explicit repo-rule finding -> preserved in findings
          { ...NITPICK, file_path: "app/search.py", line_number: 14, severity: "major", category: "maintainability", confidence: 0.9, title: "Missing explicit parameters", source: null, candidate: null, tier: "finding", rule: { file: "STYLE.md", heading: null, quote: "Require explicit query parameters in all search functions" } },
        ],
        dropped: [],
      },
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.report.findings.map((f) => f.title)).toEqual(["Missing explicit parameters"]);
    expect(checked.report.observations?.map((o) => o.title)).toEqual(["SQL style note", "Finder naming note"]);
    expect(checked.report.below_threshold).toBe(1);
    expect(checked.hidden.map((f) => f.title)).toEqual(["Unused import"]);
    expect(checked.report.not_reviewed).toEqual([]);
  });
});
