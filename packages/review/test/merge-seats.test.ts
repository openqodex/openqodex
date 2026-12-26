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
// 14. Two seats each hide a different finding and one is counted, or both
//     hide the same one and two are (issue 536).
// 15. A finding one seat hides and another shows is counted as hidden.
// 16. A candidate one seat raised below the threshold and another dropped is
//     listed as dropped, or the disagreement is not recorded.
// 17. A scanner's hit a seat could not check counts as raised by it.
// 18. The text of a hidden finding reaches the report.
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

const seat = (index: number, name: string, over: Partial<Report> | null, status: SeatReport["status"] = "complete", hidden: ReportFinding[] = []): SeatReport => ({ index, name, status, report: over === null ? null : report({ below_threshold: hidden.length, ...over }), hidden });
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

// What each seat did with a finding below the threshold. X and Y are two
// defects in two files, C a scanner's hit. The expected values are worked
// out by hand: how many findings no seat shows, and who disagrees with whom.
describe("mergeSeats: the table of findings below the threshold", () => {
  const low = (over: Partial<ReportFinding>) => finding({ severity: "nitpick", ...over });
  const X = low({ title: "Secret X" });
  const Y = low({ title: "Secret Y", file_path: "src/y.ts" });
  const C = low({ title: "Secret C", candidate: "C1", source: "tok-C1" });
  const unchecked = low({ title: "r", origin: "scanner", candidate: "C1", source: "tok-C1" });
  const drops = { dropped: [{ candidate: candidate("C1"), reason: "not reachable" }] };
  const lines = (line_number: number, line_end: number) => low({ title: `Secret ${line_number} to ${line_end}`, line_number, line_end });
  const A = (hidden: ReportFinding[], over: Partial<Report> = {}, status?: SeatReport["status"]) => seat(1, "A", over, status, hidden);
  const B = (hidden: ReportFinding[], over: Partial<Report> = {}, status?: SeatReport["status"]) => seat(2, "B", over, status, hidden);
  const D = (hidden: ReportFinding[], over: Partial<Report> = {}, status?: SeatReport["status"]) => seat(3, "D", over, status, hidden);

  const rows: [string, SeatReport[], number, string[]][] = [
    ["25. A hides X, B hides nothing", [A([X]), B([])], 1, []],
    ["26. A hides X, B hides Y", [A([X]), B([Y])], 2, []],
    ["27. both hide X", [A([X]), B([X])], 1, []],
    ["28. A hides X, B finds X", [A([X]), B([], { findings: [finding({ title: "Secret X" })] })], 0, []],
    ["29. A finds X, B hides X", [A([], { findings: [finding({ title: "Secret X" })] }), B([X])], 0, []],
    ["30. A hides X, B lists X as a possible issue", [A([X]), B([], { possible: [finding({ title: "Secret X", confidence: 0.6 })] })], 0, []],
    ["31. A hides X, B lists X as an observation", [A([X]), B([], { observations: [X], observations_omitted: 0 })], 0, []],
    ["32. both hide one defect in other words on overlapping lines", [A([lines(10, 12)]), B([lines(11, 14)])], 1, []],
    ["33. A hides one broad finding over two that B hides", [A([lines(10, 30)]), B([lines(12, 14), lines(20, 22)])], 3, []],
    ["34. A hides C, B drops C", [A([C]), B([], drops)], 1, ["A > B"]],
    ["35. A drops C, B hides C", [A([], drops), B([C])], 1, ["B > A"]],
    ["36. both hide C", [A([C]), B([C])], 1, []],
    ["37. A hides C, B finds C", [A([C]), B([], { findings: [finding({ candidate: "C1" })] })], 0, []],
    ["38. A could not check C, B drops C", [A([unchecked]), B([], drops)], 0, []],
    ["39. A could not check C, B hides C", [A([unchecked]), B([C])], 1, []],
    ["40. neither could check C", [A([unchecked]), B([unchecked])], 1, []],
    ["41. A and B hide X, D hides Y", [A([X]), B([X]), D([Y])], 2, []],
    ["42. A and B hide X, D finds X", [A([X]), B([X]), D([], { findings: [finding({ title: "Secret X" })] })], 0, []],
    ["43. A and B hide C, D drops C", [A([C]), B([C]), D([], drops)], 1, ["A, B > D"]],
    ["44. A hides X, B left its boundary and hides Y", [A([X]), B([Y], {}, "boundary")], 1, []],
    ["45. A alone hides X and lists a possible issue with its key", [A([X], { possible: [finding({ title: "Secret X", confidence: 0.6 })] }), seat(2, "B", null, "failed")], 1, []],
    // By overlap alone, across the lists of the report.
    ["47. A hides a broad finding over B's finding and B's possible issue, two defects", [A([lines(10, 20)]), B([], { findings: [lines(10, 12)], possible: [lines(18, 20)] })], 1, []],
    ["48. A hides a broad finding over B's possible issue and D's observation, two defects", [A([lines(10, 20)]), B([], { possible: [lines(10, 12)] }), D([], { observations: [lines(18, 20)] })], 1, []],
    ["49. A hides one defect that B lists as possible and D as an observation", [A([lines(11, 12)]), B([], { possible: [lines(10, 12)] }), D([], { observations: [lines(11, 14)] })], 0, []],
    ["50. A hides a finding over a possible issue and an observation that B kept apart", [A([lines(11, 12)]), B([], { possible: [lines(10, 12)], observations: [lines(11, 14)] })], 1, []],
    ["51. A hides B's observation, and B's finding overlaps it", [A([lines(10, 12)]), B([], { findings: [lines(12, 14)], observations: [lines(10, 12)] })], 0, []],
    ["52. A hides a finding it kept apart from its own observation, which B lists as possible", [A([lines(11, 12)], { observations: [lines(12, 14)] }), B([], { possible: [lines(12, 13)] })], 1, []],
    ["53. A hides a broad finding over its own finding and B's, two defects", [A([lines(10, 20)], { findings: [lines(10, 12)] }), B([], { findings: [lines(18, 20)] })], 1, []],
    ["55. A hides D's observation, which joined B's finding, over B's possible issue too", [A([lines(10, 20)]), B([], { findings: [lines(10, 12)], possible: [lines(18, 20)] }), D([], { observations: [lines(10, 20)] })], 0, []],
    ["56. A hides D's possible issue, which joined B's finding, over B's observation too", [A([lines(10, 20)]), B([], { findings: [lines(10, 12)], observations: [lines(18, 20)] }), D([], { possible: [lines(10, 20)] })], 0, []],
    ["57. A hides B's possible issue, which D's possible issue widened, over B's finding too", [A([lines(10, 20)]), B([], { findings: [lines(10, 12)], possible: [lines(10, 20)] }), D([], { possible: [lines(18, 24)] })], 0, []],
    ["58. A hides B's possible issue, D hides a finding that widens it, over B's finding too", [A([lines(10, 20)]), B([], { findings: [lines(10, 12)], possible: [lines(10, 20)] }), D([lines(18, 24)])], 0, []],
    ["59. A hides a finding over B's finding and a possible issue that D widened, neither the same", [A([lines(11, 20)]), B([], { findings: [lines(10, 12)], possible: [lines(10, 20)] }), D([], { possible: [lines(18, 24)] })], 1, []],
    ["60. A hides D's possible issue, joined second to B's, over D's finding too", [A([lines(18, 24)]), B([], { possible: [lines(10, 20)] }), D([], { findings: [lines(22, 24)], possible: [lines(18, 24)] })], 0, []],
    ["61. A and B each hide what the other shows, two findings that overlap", [A([lines(10, 14)], { findings: [lines(12, 20)] }), B([lines(12, 20)], { findings: [lines(10, 14)] })], 0, []],
    ["62. A and B hide one finding that A alone also shows as a possible issue", [A([lines(10, 14)], { possible: [lines(10, 14)] }), B([lines(10, 14)])], 0, []],
    ["63. A shows one finding and hides another that overlaps it, B hides a third", [A([lines(12, 20)], { findings: [lines(10, 14)] }), B([lines(13, 21)])], 1, []],
    ["64. B hides D's finding, which carries a note on two findings of A under it", [A([], { findings: [lines(10, 11), lines(13, 14)] }), B([lines(10, 14)]), D([], { findings: [lines(10, 14)] })], 0, []],
    ["65. A hides a finding B shows, B hides another that overlaps it", [A([lines(10, 14)]), B([lines(12, 20)], { findings: [lines(10, 14)] })], 1, []],
  ];
  it.each(rows)("%s", (_row, seats, count, disagreements) => {
    const m = merge(...seats);
    expect(m.report.below_threshold).toBe(count);
    expect(m.report.disagreements!.map((d) => `${d.raisedBy} > ${d.droppedBy}`)).toEqual(disagreements);
    expect(merge(...[...seats].reverse())).toEqual(m);
  });

  it("a candidate raised below the threshold leaves the dropped list; one a seat could not check stays on it", () => {
    expect(merge(A([C]), B([], drops)).report.dropped).toEqual([]);
    expect(merge(A([unchecked]), B([], drops)).report.dropped.map((d) => d.dropped_by)).toEqual([["B"]]);
  });

  it("54. a hidden finding that is an observation the cap cuts counts as omitted, not as hidden too", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => finding({ title: `O${i}`, file_path: `src/o${i}.ts` }));
    const m = merge(A([X]), B([], { observations: twelve }), D([], { observations: [X] }));
    expect(m.report.observations!.map((o) => o.title)).not.toContain("Secret X");
    expect([m.report.observations_omitted, m.report.below_threshold]).toEqual([1, 0]);
  });

  it("46. a finding every seat hides gives the report its number, never its text", () => {
    const m = merge(A([X, C]), B([Y], drops));
    expect(m.report.below_threshold).toBe(3);
    expect(JSON.stringify(m)).not.toContain("Secret");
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
