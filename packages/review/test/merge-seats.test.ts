// mergeSeats: the reports of reviewers that reviewed one change side by
// side, as one report. One test per row of the combination table (design
// C2, part 3.4), written before the code.
//
// Ways it could fail, written before the code:
//  1. A finding is lost in a join: two different defects become one.
//  2. A duplicate counts twice toward the verdict: one defect two
//     reviewers raised is listed twice.
//  3. A failed seat's absence drops another seat's finding.
//  4. A name is lost with three seats: a finding all three raised names two.
//  5. The result depends on which seat finished first.
//  6. A finding of a seat that left its boundary reaches the report.
//  7. The lower severity wins, or the earlier evidence and rule citation are
//     lost when a later seat's text takes over.
//  8. A candidate one seat raised and another dropped is listed as dropped,
//     or the disagreement is not recorded.
//  9. A candidate a seat disposed of is still listed as unchecked.
// 10. Observations past the cap of 12 are kept, or the omitted count is wrong.
// 11. One broad finding takes two possible issues of another seat with it.
// 12. A finding with no source joins two findings of different lenses, which
//     are two defects.
// 13. A note every seat carries (a part of the change, a coverage line) is
//     listed once per seat.
// 14. An older issue a seat found is lost, listed twice or counted, or stands
//     beside the finding another seat made of the same defect.
// 15. A place of a repeated mistake is lost: only the version of the finding
//     that gives way names it, and no finding of its own does. Or the line
//     where another seat puts one scanner's candidate is called a repeat.
import { DEFAULT_CONFIG } from "@openqodex/core";
import type { Candidate, Report, ReportFinding, Severity } from "@openqodex/core";
import { describe, expect, it } from "vitest";
import { mergeSeats } from "../src/second.js";
import type { SeatReport } from "../src/second.js";

const config = { ...DEFAULT_CONFIG, blockOnSeverity: "major" as Severity };

function finding(over: Partial<ReportFinding> = {}): ReportFinding {
  return {
    origin: "agent",
    severity: "minor",
    category: "bug",
    confidence: 0.9,
    file_path: "src/a.ts",
    line_number: 10,
    line_end: 10,
    title: "Wrong sum",
    description: "The sum is wrong.",
    suggested_change: null,
    source: null,
    candidate: null,
    notes: [],
    ...over,
  };
}

function candidate(id: string, over: Partial<Candidate> = {}): Candidate {
  return { id, token: `tok-${id}`, reviewSeverity: "minor", source: "semgrep", ruleId: "r", filePath: "src/a.ts", lineStart: 10, lineEnd: 10, message: "m", severity: "medium", ...over } as unknown as Candidate;
}

function report(over: Partial<Report> = {}): Report {
  return {
    version: 1,
    kind: "review",
    change_id: "c1",
    base: { ref: "main", sha: "abc" },
    generated_at: "2026-12-05T00:00:00.000Z",
    verdict: "passed",
    block_on_severity: "major",
    summary: "Looked at it.",
    findings: [],
    possible: [],
    below_threshold: 0,
    outside_change: [],
    low_confidence: [],
    not_reviewed: [],
    dropped: [],
    scanners: [],
    impact: null,
    not_reviewed_paths: [],
    stats: { files: 1, additions: 1, deletions: 0 },
    ...over,
  };
}

const seat = (index: number, name: string, over: Partial<Report> | null, status: SeatReport["status"] = "complete"): SeatReport => ({ index, name, status, report: over === null ? null : report(over) });
const merge = (...seats: SeatReport[]) => mergeSeats(seats, { config, base: report() });
const names = (fs: ReportFinding[]) => fs.map((f) => f.found_by);

describe("mergeSeats: the combination table", () => {
  it("1. a finding only one seat raised stays, found by that seat", () => {
    const m = merge(seat(1, "A", { findings: [finding()] }), seat(2, "B", {}));
    expect(m.report.findings).toHaveLength(1);
    expect(names(m.report.findings)).toEqual([["A"]]);
  });

  it("2. the same key and severity is one finding with A's text and both names", () => {
    const m = merge(seat(1, "A", { findings: [finding({ description: "A says" })] }), seat(2, "B", { findings: [finding({ description: "B says" })] }));
    expect(m.report.findings).toHaveLength(1);
    expect(m.report.findings[0]!.description).toBe("A says");
    expect(names(m.report.findings)).toEqual([["A", "B"]]);
  });

  it("3. the higher severity wins with its text, and A's evidence and rule stay", () => {
    const rule = { file: "AGENTS.md", line: 3, quote: "No sums." } as unknown as NonNullable<ReportFinding["rule"]>;
    const a = finding({ severity: "minor", description: "A says", evidence: [{ file_path: "src/b.ts", line_number: 4 }], rule });
    const m = merge(seat(1, "A", { findings: [a] }), seat(2, "B", { findings: [finding({ severity: "major", description: "B says" })] }));
    expect(m.report.findings).toHaveLength(1);
    const f = m.report.findings[0]!;
    expect([f.severity, f.description]).toEqual(["major", "B says"]);
    expect(f.evidence).toEqual([{ file_path: "src/b.ts", line_number: 4 }]);
    expect(f.rule).toEqual(rule);
  });

  it("4. a later seat's lower severity leaves A's finding as it was", () => {
    const m = merge(seat(1, "A", { findings: [finding({ severity: "major", description: "A says" })] }), seat(2, "B", { findings: [finding({ severity: "minor", description: "B says" })] }));
    expect(m.report.findings.map((f) => [f.severity, f.description])).toEqual([["major", "A says"]]);
  });

  it("5. one defect on overlapping lines joins, its lines the span of both", () => {
    const m = merge(seat(1, "A", { findings: [finding({ line_number: 10, line_end: 20 })] }), seat(2, "B", { findings: [finding({ title: "Other words", line_number: 15, line_end: 25 })] }));
    expect(m.report.findings).toHaveLength(1);
    expect([m.report.findings[0]!.line_number, m.report.findings[0]!.line_end]).toEqual([10, 25]);
    expect(names(m.report.findings)).toEqual([["A", "B"]]);
  });

  it("6. one broad finding over two findings of the other seat is three findings", () => {
    const m = merge(seat(1, "A", { findings: [finding({ line_number: 10, line_end: 30 })] }), seat(2, "B", { findings: [finding({ title: "G", line_number: 12, line_end: 14 }), finding({ title: "H", line_number: 20, line_end: 22 })] }));
    expect(m.report.findings).toHaveLength(3);
  });

  it("7. two findings of one seat over one finding of the other are three findings", () => {
    const m = merge(seat(1, "A", { findings: [finding({ title: "F", line_number: 10, line_end: 12 }), finding({ title: "G", line_number: 12, line_end: 14 })] }), seat(2, "B", { findings: [finding({ title: "H", line_number: 11, line_end: 13 })] }));
    expect(m.report.findings).toHaveLength(3);
  });

  it("8. another category a line away is two findings, the later carrying a note", () => {
    const m = merge(seat(1, "A", { findings: [finding({ category: "bug", line_number: 42, line_end: 42, title: "F" })] }), seat(2, "B", { findings: [finding({ category: "performance", line_number: 43, line_end: 43, title: "G" })] }));
    expect(m.report.findings).toHaveLength(2);
    const g = m.report.findings.find((f) => f.title === "G")!;
    expect(g.notes).toContain('May be the same defect as "F" at src/a.ts:42, found by A.');
    expect(m.report.findings.find((f) => f.title === "F")!.notes).toEqual([]);
  });

  it("9. one scanner candidate raised on other lines and categories is one finding", () => {
    const m = merge(
      seat(1, "A", { findings: [finding({ candidate: "C1", line_number: 10, line_end: 12, category: "security", severity: "minor" })] }),
      seat(2, "B", { findings: [finding({ candidate: "C1", line_number: 10, line_end: 10, category: "bug", severity: "major" })] }),
    );
    expect(m.report.findings).toHaveLength(1);
    expect(m.report.findings[0]!.severity).toBe("major");
    expect(names(m.report.findings)).toEqual([["A", "B"]]);
  });

  it("10. a lens source and no source on the same lines are one finding", () => {
    const m = merge(seat(1, "A", { findings: [finding({ source: "lens:security", title: "F" })] }), seat(2, "B", { findings: [finding({ source: null, title: "G" })] }));
    expect(m.report.findings).toHaveLength(1);
    expect(names(m.report.findings)).toEqual([["A", "B"]]);
  });

  it("11. two different lenses on the same lines are two findings, the later noted", () => {
    const m = merge(seat(1, "A", { findings: [finding({ source: "lens:security", title: "F" })] }), seat(2, "B", { findings: [finding({ source: "lens:performance", title: "G" })] }));
    expect(m.report.findings).toHaveLength(2);
    expect(m.report.findings.find((f) => f.title === "G")!.notes).toContain('May be the same defect as "F" at src/a.ts:10, found by A.');
  });

  it("12. a candidate A raised and B dropped is A's finding and one disagreement, not dropped", () => {
    const c = candidate("C1");
    const m = merge(seat(1, "A", { findings: [finding({ candidate: "C1" })] }), seat(2, "B", { dropped: [{ candidate: c, reason: "not reachable" }] }));
    expect(names(m.report.findings)).toEqual([["A"]]);
    expect(m.report.dropped).toEqual([]);
    expect(m.report.disagreements).toEqual([{ candidate: "C1", token: "tok-C1", raisedBy: "A", droppedBy: "B", reason: "not reachable" }]);
  });

  it("13. a candidate both dropped is one entry with the first reason and both names", () => {
    const c = candidate("C1");
    const m = merge(seat(1, "A", { dropped: [{ candidate: c, reason: "r1" }] }), seat(2, "B", { dropped: [{ candidate: c, reason: "r2" }] }));
    expect(m.report.dropped).toEqual([{ candidate: c, reason: "r1", dropped_by: ["A", "B"] }]);
    expect(m.report.disagreements).toEqual([]);
  });

  it("14. a candidate one seat left unchecked and the other dropped leaves not_reviewed", () => {
    const c = candidate("C1");
    const m = merge(seat(1, "A", { not_reviewed: [c] }, "incomplete"), seat(2, "B", { dropped: [{ candidate: c, reason: "r" }] }));
    expect(m.report.not_reviewed).toEqual([]);
  });

  it("15. a candidate both left unchecked stays and counts toward the verdict", () => {
    const c = candidate("C1", { reviewSeverity: "major" });
    const m = merge(seat(1, "A", { not_reviewed: [c] }), seat(2, "B", { not_reviewed: [c] }));
    expect(m.report.not_reviewed).toEqual([c]);
    expect(m.report.verdict).toBe("blocked");
  });

  it("16. one finding three seats raised names all three in config order", () => {
    const m = merge(seat(1, "A", { findings: [finding()] }), seat(2, "B", { findings: [finding()] }), seat(3, "C", { findings: [finding()] }));
    expect(names(m.report.findings)).toEqual([["A", "B", "C"]]);
  });

  it("17. a possible issue with the key of another seat's finding leaves possible", () => {
    const m = merge(seat(1, "A", { possible: [finding({ title: "P" })] }), seat(2, "B", { findings: [finding({ title: "P" })] }));
    expect(m.report.possible).toEqual([]);
    expect(names(m.report.findings)).toEqual([["B"]]);
  });

  it("18. an observation matching another seat's finding leaves observations", () => {
    const m = merge(seat(1, "A", { observations: [finding({ title: "O" })], observations_omitted: 0 }), seat(2, "B", { findings: [finding({ title: "O" })] }));
    expect(m.report.observations).toEqual([]);
    expect(m.report.findings).toHaveLength(1);
  });

  it("19. ten observations each are cut to 12, with 8 omitted", () => {
    const obs = (seatName: string) => Array.from({ length: 10 }, (_, i) => finding({ title: `${seatName}${i}`, file_path: `src/${seatName}${i}.ts`, category: "style" }));
    const m = merge(seat(1, "A", { observations: obs("a"), observations_omitted: 0 }), seat(2, "B", { observations: obs("b"), observations_omitted: 0 }));
    expect(m.report.observations).toHaveLength(12);
    expect(m.report.observations_omitted).toBe(8);
  });

  it("20. an incomplete seat's findings count beside a complete seat's, and the review is complete", () => {
    const m = merge(seat(1, "A", { findings: [finding({ title: "F", file_path: "src/f.ts" })] }, "incomplete"), seat(2, "B", { findings: [finding({ title: "G", file_path: "src/g.ts" })] }));
    expect(m.report.findings.map((f) => f.title).sort()).toEqual(["F", "G"]);
    expect(m.complete).toBe(true);
  });

  it("21. a seat that failed with no answer leaves the other seat's finding", () => {
    const m = merge(seat(1, "A", null, "failed"), seat(2, "B", { findings: [finding({ title: "G" })] }));
    expect(names(m.report.findings)).toEqual([["B"]]);
    expect(m.complete).toBe(true);
  });

  it("22. a seat that left its boundary makes the review incomplete and its finding is not merged", () => {
    const m = merge(seat(1, "A", { findings: [finding({ title: "F", file_path: "src/f.ts" })] }, "boundary"), seat(2, "B", { findings: [finding({ title: "G", file_path: "src/g.ts" })] }));
    expect(m.report.findings.map((f) => f.title)).toEqual(["G"]);
    expect(m.complete).toBe(false);
    expect(m.report.verdict).toBe("incomplete");
  });

  it("23. one seat passing and one blocking is blocked", () => {
    const m = merge(seat(1, "A", {}), seat(2, "B", { findings: [finding({ severity: "critical" })] }));
    expect(m.report.verdict).toBe("blocked");
  });

  it("24. the same inputs with B finishing before A give the same report", () => {
    const a = seat(1, "A", { findings: [finding({ title: "F", line_number: 10, line_end: 20 }), finding({ title: "X", file_path: "src/x.ts" })], dropped: [{ candidate: candidate("C2"), reason: "r" }] });
    const b = seat(2, "B", { findings: [finding({ title: "G", line_number: 15, line_end: 25, severity: "major" }), finding({ candidate: "C2", file_path: "src/c.ts" })] });
    expect(mergeSeats([b, a], { config, base: report() })).toEqual(mergeSeats([a, b], { config, base: report() }));
  });
});

describe("mergeSeats: the issues that are older than the change", () => {
  const old = (over: Partial<ReportFinding> = {}) => finding({ severity: "critical", title: "Old gap", line_number: 40, line_end: 40, ...over });

  it("14. lists one two seats found once, with both names, the most severe first, and never counts it", () => {
    const m = merge(seat(1, "A", { pre_existing: [old()] }), seat(2, "B", { pre_existing: [old({ severity: "minor", title: "Small gap", file_path: "src/b.ts" }), old()] }));
    expect(m.report.pre_existing!.map((f) => [f.title, f.found_by])).toEqual([["Old gap", ["A", "B"]], ["Small gap", ["B"]]]);
    expect([m.report.verdict, m.report.findings, m.report.possible]).toEqual(["passed", [], []]);
  });

  it("14. keeps the finding of the seat that says this change caused it, and no second entry", () => {
    const m = merge(seat(1, "A", { pre_existing: [old()] }), seat(2, "B", { findings: [old()] }));
    expect(m.report.findings.map((f) => f.title)).toEqual(["Old gap"]);
    expect(m.report.verdict).toBe("blocked");
    expect(m.report).not.toHaveProperty("pre_existing");
  });

  it("14. says who called a scanner candidate older when the other seat dropped it", () => {
    const c = candidate("C1");
    const m = merge(seat(1, "A", { pre_existing: [old({ candidate: "C1" })] }), seat(2, "B", { dropped: [{ candidate: c, reason: "not reachable" }] }));
    expect(m.report.dropped).toEqual([]);
    expect(m.report.disagreements).toEqual([{ candidate: "C1", token: "tok-C1", raisedBy: "A", droppedBy: "B", reason: "not reachable" }]);
  });

  it("14. takes none from the lead's report when no seat that joined has one", () => {
    const m = mergeSeats([seat(1, "A", { pre_existing: [old()] }, "boundary"), seat(2, "B", {})], { config, base: report({ pre_existing: [old()] }) });
    expect(m.report).not.toHaveProperty("pre_existing");
  });
});

describe("mergeSeats: the places of a repeated mistake", () => {
  // Who stands is settled by the severity; the places named are those of both.
  it.each<{ name: string; severity: [Severity, Severity]; a: string[]; b: string[]; stands: string; notes: string[] }>([
    { name: "A's names a place, B's stands", severity: ["minor", "major"], a: ["Also at line 20"], b: [], stands: "B says", notes: ["Also at line 20"] },
    { name: "B's names a place, A's stands on a tie", severity: ["minor", "minor"], a: [], b: ["Also at src/b.ts:4"], stands: "A says", notes: ["Also at src/b.ts:4"] },
    { name: "B's names a place, A's stands as the more severe", severity: ["major", "minor"], a: ["Its own note."], b: ["Also at line 20", "Also at src/b.ts:4"], stands: "A says", notes: ["Its own note.", "Also at line 20", "Also at src/b.ts:4"] },
    { name: "both name one place, and each one more", severity: ["minor", "major"], a: ["Also at line 20", "Also at src/b.ts:4"], b: ["Also at line 20", "Also at src/c.ts:9"], stands: "B says", notes: ["Also at line 20", "Also at src/c.ts:9", "Also at src/b.ts:4"] },
    { name: "the one that gives way has a note on something else", severity: ["minor", "major"], a: ["confidence under the floor, not counted"], b: [], stands: "B says", notes: [] },
  ])("15. stay when two findings join: $name", ({ severity, a, b, stands, notes }) => {
    const m = merge(seat(1, "A", { findings: [finding({ severity: severity[0], description: "A says", notes: a })] }), seat(2, "B", { findings: [finding({ severity: severity[1], description: "B says", notes: b })] }));
    expect(m.report.findings.map((f) => [f.description, f.notes])).toEqual([[stands, notes]]);
  });

  it("15. are not the lines where two seats put one scanner's candidate", () => {
    const m = merge(seat(1, "A", { findings: [finding({ candidate: "C1" })] }), seat(2, "B", { findings: [finding({ candidate: "C1", line_number: 40, line_end: 40 })] }));
    expect(m.report.findings.map((f) => [f.line_number, f.notes])).toEqual([[10, []]]);
  });
});

describe("mergeSeats: the counts each seat's line gives", () => {
  it("names how many findings each seat raised and how many only it found", () => {
    const m = merge(seat(1, "A", { findings: [finding(), finding({ title: "X", file_path: "src/x.ts" })] }), seat(2, "B", { findings: [finding()] }));
    expect(m.tallies).toEqual([{ name: "A", findings: 2, alone: 1, merged: true }, { name: "B", findings: 1, alone: 0, merged: true }]);
  });

  it("a seat's own notes carry its name; the merged report keeps every seat's", () => {
    const m = merge(seat(1, "A", { notes: ["Unit u2 was cut short"] }), seat(2, "B", { notes: ["Unit u3 was cut short"] }));
    expect(m.report.notes).toEqual(["A: Unit u2 was cut short", "B: Unit u3 was cut short"]);
  });

  it("11. one broad finding of a seat does not take two possible issues of another", () => {
    const m = merge(
      seat(1, "claude", { findings: [finding({ line_number: 1, line_end: 20, title: "Broad" })] }),
      seat(2, "codex", { possible: [finding({ line_number: 3, line_end: 3, title: "First", confidence: 0.6 }), finding({ line_number: 9, line_end: 9, title: "Second", confidence: 0.6 })] }),
    );
    expect(m.report.possible.map((p) => p.title)).toEqual(["First", "Second"]);
  });

  it("12. three seats: a higher finding with no source does not join two different lenses", () => {
    const m = merge(
      seat(1, "a", { findings: [finding({ source: "lens:security", title: "Security" })] }),
      seat(2, "b", { findings: [finding({ source: null, severity: "major", title: "Plain" })] }),
      seat(3, "c", { findings: [finding({ source: "lens:performance", title: "Performance" })] }),
    );
    expect(names(m.report.findings)).toEqual([["a", "b"], ["c"]]);
  });

  it("review finding 13: with every seat out, every required candidate is unchecked, the ones the lead raised or dropped too", () => {
    const raised = candidate("C1");
    const gone = candidate("C2");
    const m = mergeSeats([seat(1, "A", { findings: [finding({ candidate: "C1" })], dropped: [{ candidate: gone, reason: "r" }] }, "boundary")], { config, base: report(), required: [raised, gone] });
    expect(m.report.not_reviewed.map((c) => c.id)).toEqual(["C1", "C2"]);
  });

  it("review finding 17: a candidate one seat confirmed but cut from its observations is not unchecked", () => {
    const c = candidate("C1", { reviewSeverity: "major" });
    const m = merge(seat(1, "A", { observations: [], observations_omitted: 1 }), seat(2, "B", { not_reviewed: [c] }, "incomplete"));
    expect(m.report.not_reviewed).toEqual([]);
    expect(m.report.verdict).toBe("passed");
  });

  it("review finding 16: a seat's possible issue on its own finding's lines stays", () => {
    const m = merge(seat(1, "A", { findings: [finding({ title: "Bug" })], possible: [finding({ title: "Other worry", confidence: 0.6 })] }));
    expect(m.report.possible.map((p) => p.title)).toEqual(["Other worry"]);
  });

  it("review finding 42: an exact match of a seat does not make its overlap with another group unique", () => {
    const m = merge(
      seat(1, "A", { findings: [finding({ line_number: 10, line_end: 12, title: "One" }), finding({ line_number: 14, line_end: 16, title: "Two" })] }),
      seat(2, "B", { findings: [finding({ line_number: 10, line_end: 12, title: "One" }), finding({ line_number: 11, line_end: 15, title: "Wide" })] }),
    );
    expect(names(m.report.findings)).toEqual([["A", "B"], ["A"], ["B"]]);
  });

  it("review finding 43: an item of another lens on the same lines does not stop a unique join", () => {
    const m = merge(
      seat(1, "A", { findings: [finding({ source: "lens:security", title: "Sec" })] }),
      seat(2, "B", { findings: [finding({ source: null, severity: "major", title: "Plain" })] }),
      seat(3, "C", { findings: [finding({ source: "lens:security", title: "Sec 2" }), finding({ source: "lens:performance", title: "Perf" })] }),
    );
    expect(names(m.report.findings)).toEqual([["A", "B", "C"], ["C"]]);
  });

  it("review finding 44: a possible issue of another lens stays though the finding's group took a text with no source", () => {
    const m = merge(
      seat(1, "A", { findings: [finding({ source: "lens:security", title: "Sec" })] }),
      seat(2, "B", { findings: [finding({ source: null, severity: "major", title: "Plain" })] }),
      seat(3, "C", { possible: [finding({ source: "lens:performance", title: "Perf", confidence: 0.6 })] }),
    );
    expect(m.report.possible.map((p) => p.title)).toEqual(["Perf"]);
  });

  it("review finding 14 (second review): a finding that takes a neighbour note keeps its group's sources", () => {
    const m = merge(
      seat(1, "A", { findings: [finding({ category: "security", line_number: 12, line_end: 12, title: "Other" })], possible: [finding({ source: "lens:performance", title: "Perf", confidence: 0.6 })] }),
      seat(2, "B", { findings: [finding({ source: "lens:security", title: "Sec" })] }),
      seat(3, "C", { findings: [finding({ source: null, severity: "major", title: "Plain" })] }),
    );
    expect(m.report.findings.map((f) => [f.title, f.found_by, f.notes.length > 0])).toEqual([["Other", ["A"], false], ["Plain", ["B", "C"], true]]);
    expect(m.report.possible.map((p) => p.title)).toEqual(["Perf"]);
  });

  it("review finding 13 (second review): two groups whose texts carry no source but whose sources differ are not one defect", () => {
    const m = merge(
      seat(1, "A", { findings: [finding({ source: "lens:security", title: "Sec" })] }),
      seat(2, "B", { findings: [finding({ source: null, severity: "major", title: "Plain" })] }),
      seat(3, "C", { possible: [finding({ source: "lens:performance", title: "Perf", confidence: 0.6 })] }),
      seat(4, "D", { possible: [finding({ source: null, severity: "major", title: "Plain perf", confidence: 0.6 })] }),
    );
    expect(m.report.possible.map((p) => p.title)).toEqual(["Plain perf"]);
  });

  it("13. a note every seat carries is listed once; a note of one seat names it", () => {
    const m = merge(seat(1, "a", { notes: ["h1 src/a.ts:1-9: cut", "only a"] }), seat(2, "b", { notes: ["h1 src/a.ts:1-9: cut"] }));
    expect(m.report.notes).toEqual(["h1 src/a.ts:1-9: cut", "a: only a"]);
  });
});
