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
// 16. What one seat reports where another names a repeat of its mistake is
//     listed again: because the other seat comes later, because one of them
//     lists several of the places apart, or because it is the third seat. Or
//     the finding that stands gets the lines of another place, or not those of
//     the other that stands there, names a seat or a line twice, or no longer
//     cites the scanner's candidate. Or two defects become one: of another
//     category, lens or candidate, or when a seat has two at that place.
// 17. A finding is listed again because another of its seat, joined before it,
//     gave the finding beside its own more lines.
// 18. A third seat's finding is listed again though it is the very one that a
//     seat before it raised, because joining the other seat's gave that one
//     more lines or other words. Or it takes those lines back.
// 19. Two seats each hide a different finding and one is counted, or both
//     hide the same one and two are (issue 536).
// 20. A finding one seat hides and another shows, there or as a repeat of its
//     mistake, is counted as hidden.
// 21. A candidate one seat raised below the threshold and another dropped is
//     listed as dropped, or the disagreement is not recorded.
// 22. A scanner's hit a seat could not check counts as raised by it.
// 23. The text of a hidden finding reaches the report.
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

describe("mergeSeats: what a seat reports where another names a repeat of its mistake", () => {
  const at = (place: string, over: Partial<ReportFinding> = {}): ReportFinding => {
    const [, file_path, first, last] = /^(.+):(\d+)(?:-(\d+))?$/.exec(place)!;
    return finding({ file_path, line_number: Number(first), line_end: Number(last ?? first), title: `Seen at ${place}`, ...over });
  };
  const major = { severity: "major" } as const;
  const scanned = { source: "semgrep", candidate: "C1" } as const;
  // One mistake of one seat, at four places in two files.
  const repeated = (over: Partial<ReportFinding> = {}) => at("src/a.ts:10-12", { notes: ["Also at lines 20, 30", "Also at src/b.ts:5"], ...over });
  const elsewhere = ["Also at lines 20, 30", "Also at src/b.ts:5"];
  const same = { title: "Missing await" };
  const loop = at("src/a.ts:18-24", { title: "Unbounded loop" });
  const report = (...seats: ReportFinding[][]) => merge(...seats.map((findings, i) => seat(i + 1, "ABC"[i]!, { findings }))).report.findings;
  const shown = (fs: ReportFinding[]) => fs.map((f) => [`${f.severity} at ${f.file_path}:${f.line_number}-${f.line_end}`, ...f.notes]);

  it.each<{ name: string; seats: ReportFinding[][]; one: string[] }>([
    { name: "on a line of the same file", seats: [[repeated()], [at("src/a.ts:30")]], one: ["minor at src/a.ts:10-12", ...elsewhere] },
    { name: "on a line of another file", seats: [[repeated()], [at("src/b.ts:5")]], one: ["minor at src/a.ts:10-12", ...elsewhere] },
    // The lines of that place are never those of the finding that stands.
    { name: "on more lines of the same file", seats: [[repeated()], [at("src/a.ts:18-22")]], one: ["minor at src/a.ts:10-12", ...elsewhere] },
    { name: "on more lines of another file", seats: [[repeated()], [at("src/b.ts:3-14")]], one: ["minor at src/a.ts:10-12", ...elsewhere] },
    { name: "on more lines of the same file, more severe", seats: [[repeated()], [at("src/a.ts:18-22", major)]], one: ["major at src/a.ts:18-22", "Also at lines 10, 30", "Also at src/b.ts:5"] },
    { name: "on more lines of another file, more severe", seats: [[repeated()], [at("src/b.ts:3-14", major)]], one: ["major at src/b.ts:3-14", "Also at src/a.ts:10", "Also at src/a.ts:20", "Also at src/a.ts:30"] },
    // The later seat is the one that names the repeats.
    // The place where a candidate's finding stands is not also a repeat of it; another line of its range is.
    { name: "where it stands, both citing one candidate", seats: [[at("src/a.ts:10-24", scanned)], [at("src/a.ts:12-14", { ...scanned, notes: ["Also at lines 10, 20"] })]], one: ["minor at src/a.ts:10-24", "Also at line 20"] },
    { name: "where the more severe stands, both citing one candidate", seats: [[at("src/a.ts:12-14", { ...scanned, notes: ["Also at line 10", "Also at src/b.ts:10"] })], [at("src/a.ts:10-24", { ...scanned, ...major })]], one: ["major at src/a.ts:10-24", "Also at src/b.ts:10"] },
    { name: "before the seat that names it", seats: [[at("src/b.ts:3-14")], [repeated()]], one: ["minor at src/b.ts:3-14", "Also at src/a.ts:10", "Also at src/a.ts:20", "Also at src/a.ts:30"] },
    { name: "before the seat that names it, less severe", seats: [[at("src/b.ts:3-14")], [repeated(major)]], one: ["major at src/a.ts:10-12", ...elsewhere] },
    { name: "with repeats of its own", seats: [[repeated()], [at("src/a.ts:20", { notes: ["Also at lines 11, 40"] })]], one: ["minor at src/a.ts:10-12", ...elsewhere, "Also at line 40"] },
    // One of the two seats lists places apart. Where both stand, the lines are still the span of both.
    { name: "as one of several", seats: [[repeated()], [at("src/a.ts:20"), at("src/b.ts:5"), at("src/a.ts:11-14")]], one: ["minor at src/a.ts:10-14", ...elsewhere] },
    { name: "as one of several, the more severe first", seats: [[repeated()], [at("src/a.ts:20-22", major), at("src/a.ts:11-14")]], one: ["major at src/a.ts:20-22", "Also at lines 10, 30", "Also at src/b.ts:5"] },
    { name: "as one of several, the more severe with its exact key", seats: [[repeated(same)], [at("src/a.ts:20", { ...same, ...major }), at("src/a.ts:11-14")]], one: ["major at src/a.ts:20-20", "Also at lines 10, 30", "Also at src/b.ts:5"] },
    { name: "as one of several, each more severe, one with a line of the place", seats: [[at("src/a.ts:10-14", { notes: ["Also at src/b.ts:4"] })], [at("src/b.ts:4-8", { severity: "critical" }), at("src/a.ts:11", { ...major, notes: ["Also at line 10"] })]], one: ["critical at src/b.ts:4-8", "Also at src/a.ts:10"] },
    { name: "as one of several, before the seat that names them", seats: [[at("src/a.ts:20"), at("src/b.ts:5"), at("src/a.ts:11-14")], [repeated()]], one: ["minor at src/a.ts:20-20", "Also at lines 10, 30", "Also at src/b.ts:5"] },
    { name: "as one of several, one more severe, before the seat that names them", seats: [[at("src/b.ts:5", major), at("src/a.ts:20")], [repeated()]], one: ["major at src/b.ts:5-5", "Also at src/a.ts:20", "Also at src/a.ts:10", "Also at src/a.ts:30"] },
  ])("16. is one finding with it: $name", ({ seats, one }) => {
    const findings = report(...seats);
    expect(shown(findings)).toEqual([one]);
    expect(names(findings)).toEqual([["A", "B"]]);
  });

  it.each<{ name: string; seats: ReportFinding[][]; one: string[] }>([
    { name: "each stands at another place", seats: [[repeated()], [at("src/a.ts:20", { notes: ["Also at line 10"] })], [at("src/b.ts:5", { notes: ["Also at src/a.ts:20"] })]], one: ["minor at src/a.ts:10-12", ...elsewhere] },
    { name: "only the last groups them", seats: [[at("src/b.ts:5")], [at("src/a.ts:11")], [repeated()]], one: ["minor at src/b.ts:5-5", "Also at src/a.ts:10", "Also at src/a.ts:20", "Also at src/a.ts:30"] },
    // The third is on lines where the first stood, but not on the one that is named.
    { name: "the second is the most severe", seats: [[repeated()], [at("src/b.ts:5", major)], [at("src/a.ts:11-12")]], one: ["major at src/b.ts:5-5", "Also at src/a.ts:10", "Also at src/a.ts:20", "Also at src/a.ts:30"] },
    { name: "the last makes the second's one with the first's", seats: [[at("src/a.ts:10", { notes: ["Also at line 40"] })], [at("src/a.ts:20")], [at("src/a.ts:10-12"), at("src/a.ts:40", { notes: ["Also at line 20"] })]], one: ["minor at src/a.ts:10-12", "Also at line 40", "Also at line 20"] },
    // A scanner's candidate keeps the lines its seat gave it, whatever lines of the others reach them.
    { name: "the second is a scanner's, beside the two others", seats: [[at("src/a.ts:11-12")], [at("src/a.ts:7-9", { ...scanned, notes: ["Also at line 12"] })], [at("src/a.ts:9-11")]], one: ["minor at src/a.ts:7-9", "Also at line 12"] },
    { name: "the last two cite a scanner's candidate, the worse on the lines of the first", seats: [[at("src/a.ts:11-16")], [at("src/a.ts:7-9", { ...scanned, notes: ["Also at line 12"] })], [at("src/a.ts:11-12", { ...scanned, ...major }), at("src/a.ts:15-17")]], one: ["major at src/a.ts:11-12", "Also at line 12"] },
    { name: "the first cites a candidate, the second names a repeat inside its lines, the third stands there", seats: [[at("src/a.ts:10-24", scanned)], [at("src/a.ts:10-12", { ...scanned, notes: ["Also at line 20"] })], [at("src/a.ts:20-24")]], one: ["minor at src/a.ts:10-24", "Also at line 20"] },
    { name: "the same, the third first", seats: [[at("src/a.ts:20-24")], [at("src/a.ts:10-24", scanned)], [at("src/a.ts:10-12", { ...scanned, notes: ["Also at line 20"] })]], one: ["minor at src/a.ts:10-24", "Also at line 20"] },
    { name: "the last stands inside the candidate's lines, and names where the second stands", seats: [[at("src/a.ts:10-24", { ...scanned, notes: ["Also at line 40"] })], [at("src/a.ts:40")], [at("src/a.ts:12-14", { notes: ["Also at line 40"] })]], one: ["minor at src/a.ts:10-24", "Also at line 40", "Also at line 12"] },
    { name: "the last two name one repeat inside the candidate's lines", seats: [[at("src/a.ts:10-24", scanned)], [at("src/a.ts:10-12", { ...scanned, notes: ["Also at line 20"] })], [at("src/a.ts:10-12", { ...scanned, notes: ["Also at line 20"] })]], one: ["minor at src/a.ts:10-24", "Also at line 20"] },
  ])("16. is one finding of three seats, named in config order: $name", ({ seats, one }) => {
    const findings = report(...seats);
    expect(shown(findings)).toEqual([one]);
    expect(names(findings)).toEqual([["A", "B", "C"]]);
  });

  it.each<{ name: string; seats: ReportFinding[][]; findings: [string[], string[]][] }>([
    { name: "no line of a repeat's place, though the third seat's reaches from one to the other", seats: [[at("src/a.ts:7-11", major)], [at("src/a.ts:15-17", { notes: ["Also at line 7"] })], [at("src/a.ts:11-15"), at("src/a.ts:3-7")]], findings: [[["major at src/a.ts:7-11", "Also at line 15"], ["A", "B", "C"]], [["minor at src/a.ts:3-7"], ["C"]]] },
    { name: "the lines of both that stand there, though a repeat made it a guess until the other two joined", seats: [[at("src/a.ts:13", { notes: ["Also at line 15"] }), at("src/a.ts:14-18")], [at("src/a.ts:15-19", { source: "lens:money" }), at("src/a.ts:11-13", { ...major, source: "lens:security" })]], findings: [[["major at src/a.ts:11-13", "Also at line 15"], ["A", "B"]], [["minor at src/a.ts:14-19"], ["A", "B"]]] },
  ])("16. gives the finding that stands $name", ({ seats, findings }) => {
    const all = report(...seats);
    expect(shown(all).map((f, i) => [f, names(all)[i]])).toEqual(findings);
  });

  it.each<{ name: string; a?: ReportFinding[]; b: ReportFinding[] }>([
    { name: "on the line beside it", b: [at("src/a.ts:21")] },
    { name: "on the same line of a third file", b: [at("src/c.ts:20")] },
    { name: "of another category", b: [at("src/a.ts:20", { category: "performance" })] },
    { name: "of another lens", a: [repeated({ source: "lens:money" })], b: [at("src/a.ts:20", { source: "lens:security" })] },
    { name: "that cites a scanner's candidate", b: [at("src/a.ts:20", scanned)] },
    // Which of the two it repeats is anybody's guess.
    { name: "when the later seat reports two there", b: [at("src/a.ts:20"), at("src/a.ts:19-20")] },
    { name: "when the earlier seat reports two there", a: [at("src/a.ts:20"), at("src/a.ts:19-20")], b: [repeated()] },
    { name: "when the earlier seat names two there", a: [repeated(), at("src/a.ts:40", { notes: ["Also at line 20"] })], b: [at("src/a.ts:20")] },
    { name: "when both only name it", b: [at("src/c.ts:7", { notes: ["Also at line 40", "Also at src/a.ts:20"] })] },
  ])("16. stays a finding of its own $name", ({ a = [repeated()], b }) => {
    expect(report(a, b)).toEqual([...a.map((f) => ({ ...f, found_by: ["A"] })), ...b.map((f) => ({ ...f, found_by: ["B"] }))]);
  });

  // Which of the two it is one with is anybody's guess here too.
  it.each<{ name: string; a: ReportFinding[]; b: ReportFinding[] }>([
    { name: "the earlier seat", a: [at("src/a.ts:18-22"), repeated()], b: [at("src/a.ts:20")] },
    { name: "the later seat", a: [at("src/a.ts:18-22")], b: [at("src/a.ts:20"), repeated()] },
  ])("16. stays a finding of its own where $name reports one and names another", ({ a, b }) => {
    expect(names(report(a, b))).toEqual([...a.map(() => ["A"]), ...b.map(() => ["B"])]);
  });

  it("16. leaves the scanner's candidate standing, as severe as the worst of them, though its seat reports a repeat too", () => {
    const scanners = repeated(scanned);
    const stands = [{ ...scanners, severity: "major", found_by: ["A", "B"] }];
    expect(report([scanners], [at("src/b.ts:5", major)])).toEqual(stands);
    expect(report([at("src/b.ts:5", major)], [scanners])).toEqual(stands);
    expect(report([scanners], [at("src/b.ts:5", { ...major, source: "lens:money" }), at("src/a.ts:10-12", scanned)])).toEqual(stands);
  });

  it("16. never takes two lenses into one with no source, whichever seat comes first", () => {
    const lenses = [at("src/a.ts:20", { source: "lens:security" }), at("src/b.ts:5", { source: "lens:money" })];
    expect(report([repeated()], lenses).map((f) => [f.title, f.found_by])).toEqual([["Seen at src/a.ts:10-12", ["A", "B"]], ["Seen at src/b.ts:5", ["B"]]]);
    expect(report(lenses, [repeated()]).map((f) => [f.title, f.found_by])).toEqual([["Seen at src/a.ts:20", ["A", "B"]], ["Seen at src/b.ts:5", ["A"]]]);
  });

  it("16. never takes two scanner candidates into one that repeats the mistake of both", () => {
    const scanners = [at("src/a.ts:10", { candidate: "C1", notes: ["Also at line 20"] }), at("src/a.ts:50", { candidate: "C2", notes: ["Also at line 60"] })];
    expect(report(scanners, [at("src/a.ts:60")], [at("src/a.ts:20", { notes: ["Also at line 60"] })]).map((f) => [f.candidate, f.found_by])).toEqual([["C1", ["A", "C"]], ["C2", ["A", "B"]]]);
  });

  it("16. is not matched at a line that a finding names within its own lines, as if that were another place", () => {
    expect(names(report([at("src/a.ts:10-15", { notes: ["Also at line 12"] })], [at("src/a.ts:11-12"), at("src/a.ts:14")]))).toEqual([["A"], ["B"], ["B"]]);
  });

  it("16. never makes one of two that a seat has at one place, whatever another says of their other places", () => {
    const both = [at("src/a.ts:10", { notes: ["Also at line 50"] }), at("src/a.ts:20", { notes: ["Also at line 50"] })];
    const groups = [at("src/a.ts:10", { title: "One mistake", notes: ["Also at line 20"] })];
    expect(report(groups, both).map((f) => [f.title, f.found_by])).toEqual([["One mistake", ["A", "B"]], ["Seen at src/a.ts:20", ["B"]]]);
    expect(report(both, groups).map((f) => [f.title, f.found_by])).toEqual([["Seen at src/a.ts:10", ["A", "B"]], ["Seen at src/a.ts:20", ["A"]]]);
  });

  it.each(["possible", "observations", "outside_change", "pre_existing"] as const)("16. is one with it in the list %s too", (list) => {
    const m = merge(seat(1, "A", { [list]: [repeated()] }), seat(2, "B", { [list]: [at("src/a.ts:20")] }));
    expect(names(m.report[list]!)).toEqual([["A", "B"]]);
  });

  // Which finding of A is one with which of B, when several could be.
  it.each<{ name: string; a: ReportFinding[]; b: ReportFinding[]; findings: [number, string[]][] }>([
    { name: "with its exact key, before one that only overlaps", a: [loop, repeated(same)], b: [at("src/a.ts:20", same)], findings: [[18, ["A"]], [10, ["A", "B"]]] },
    { name: "that names its exact key, before one that only overlaps", a: [at("src/a.ts:20", same)], b: [repeated(same), loop], findings: [[20, ["A", "B"]], [18, ["B"]]] },
    { name: "that stands there, before one that names it, both with its exact key", a: [at("src/a.ts:20", same)], b: [at("src/a.ts:40", { ...same, ...major, notes: ["Also at line 20"] }), at("src/a.ts:20", same)], findings: [[20, ["A", "B"]], [40, ["B"]]] },
    { name: "that comes first, of two that name its exact key", a: [repeated(same), at("src/a.ts:40", { ...same, notes: ["Also at line 20"] })], b: [at("src/a.ts:20", same)], findings: [[10, ["A", "B"]], [40, ["A"]]] },
  ])("16. is one with the finding $name", ({ a, b, findings }) => {
    expect(report(a, b).map((f) => [f.line_number, f.found_by])).toEqual(findings);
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
  const repeated = { ...lines(10, 12), notes: ["Also at line 20"] };
  const cited = { ...repeated, candidate: "C1", source: "tok-C1" };
  const once = { ...cited, notes: [] };
  const A = (hidden: ReportFinding[], over: Partial<Report> = {}, status?: SeatReport["status"]) => seat(1, "A", over, status, hidden);
  const B = (hidden: ReportFinding[], over: Partial<Report> = {}, status?: SeatReport["status"]) => seat(2, "B", over, status, hidden);
  const D = (hidden: ReportFinding[], over: Partial<Report> = {}, status?: SeatReport["status"]) => seat(3, "D", over, status, hidden);
  const E = (hidden: ReportFinding[], over: Partial<Report> = {}, status?: SeatReport["status"]) => seat(4, "E", over, status, hidden);
  const widened = [A([], { findings: [repeated] }), B([], { findings: [lines(20, 24)] }), D([], { findings: [lines(10, 20)] })];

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
    ["66. A hides D's very finding, which B's widens, and D hides another beside it", [A([lines(10, 14)]), B([lines(12, 20)]), D([lines(12, 20), lines(18, 24)])], 2, []],
    // An issue older than the change is on the report too.
    ["67. A hides X, B lists X as older than the change", [A([X]), B([], { pre_existing: [X] })], 0, []],
    ["68. A hides one defect that B lists as older than the change, in other words", [A([lines(11, 14)]), B([], { pre_existing: [lines(10, 12)] })], 0, []],
    ["69. A hides C, B lists C as older than the change", [A([C]), B([], { pre_existing: [C] })], 0, []],
    // B names a repeat of its mistake at line 20.
    ["70. A hides it there, in other words", [A([lines(20, 22)]), B([], { findings: [repeated] })], 0, []],
    ["71. A hides it there by its key, and B has a possible issue on that line too", [A([low({ title: repeated.title, line_number: 20, line_end: 20 })]), B([], { findings: [repeated], possible: [lines(19, 21)] })], 0, []],
    ["72. A hides it at both places", [A([lines(11, 13), lines(20, 22)]), B([], { findings: [repeated] })], 0, []],
    ["73. A hides two there", [A([lines(19, 20), lines(20, 22)]), B([], { findings: [repeated] })], 2, []],
    ["74. A hides another beside that line", [A([lines(21, 22)]), B([], { findings: [repeated] })], 1, []],
    ["75. B hides it too, and A hides it there", [A([lines(20, 22)]), B([repeated])], 1, []],
    ["76. A hides two within the lines of B's finding, which names a line of its own", [A([lines(11, 12), lines(14, 15)]), B([], { findings: [{ ...lines(10, 15), notes: ["Also at line 12"] }] })], 2, []],
    // A hides the one that names the repeat at line 20.
    ["77. B finds it there, in other words", [A([repeated]), B([], { findings: [lines(20, 22)] })], 0, []],
    ["78. B finds it there by its key, and has a possible issue on that line too", [A([repeated]), B([], { findings: [low({ title: repeated.title, line_number: 20, line_end: 20 })], possible: [lines(19, 21)] })], 0, []],
    ["79. B finds another beside that line", [A([repeated]), B([], { findings: [lines(21, 22)] })], 1, []],
    // B stands at the repeat that A names, on more lines than the note keeps.
    ["80. D hides it on the last of those lines", [A([], { findings: [repeated] }), B([], { findings: [lines(20, 24)] }), D([lines(22, 24)])], 0, []],
    ["81. D hides it on the first of those lines, above the one the note names", [A([], { findings: [repeated] }), B([], { findings: [lines(17, 21)] }), D([lines(17, 18)])], 0, []],
    ["82. D hides two on those lines", [A([], { findings: [repeated] }), B([], { findings: [lines(20, 24)] }), D([lines(21, 22), lines(23, 24)])], 2, []],
    ["83. D hides another beside those lines", [A([], { findings: [repeated] }), B([], { findings: [lines(20, 24)] }), D([lines(25, 26)])], 1, []],
    ["84. D hides one there, over A's possible issue too", [A([], { findings: [repeated], possible: [lines(23, 25)] }), B([], { findings: [lines(20, 24)] }), D([lines(22, 24)])], 1, []],
    ["85. A and B hide it, and D finds it on the last of those lines", [A([repeated]), B([lines(20, 24)]), D([], { findings: [lines(22, 24)] })], 0, []],
    ["86. a fourth hides it there, and the finding has a note on its neighbour", [A([], { findings: [lines(6, 7)] }), B([], { findings: [repeated] }), D([], { findings: [lines(20, 24)] }), seat(4, "E", {}, "complete", [lines(22, 24)])], 0, []],
    ["87. A hides another between two repeats", [A([lines(30, 31)]), B([], { findings: [{ ...repeated, notes: ["Also at lines 20, 40"] }] })], 1, []],
    // Each names line 20 as a repeat of a mistake that stands elsewhere.
    ["88. A and D only name it, and nobody stands there", [A([], { findings: [repeated] }), D([{ ...lines(40, 42), notes: ["Also at line 20"] }])], 1, []],
    ["89. B stands there with A's, and D hides one that names it", [A([], { findings: [repeated] }), B([], { findings: [lines(20, 24)] }), D([{ ...lines(40, 42), notes: ["Also at line 22"] }])], 0, []],
    ["90. A and B hide it, B's standing there, and D finds one that names it", [A([repeated]), B([lines(20, 24)]), D([], { findings: [{ ...lines(40, 42), notes: ["Also at line 22"] }] })], 0, []],
    // One candidate under two categories: a repeat is compared in each, and stands only in the one of the item there.
    ["91. A and B find one candidate in two categories, and D hides B's at the repeat", [A([], { findings: [cited] }), B([], { findings: [{ ...cited, category: "security" }] }), D([{ ...lines(20, 24), category: "security" }])], 0, []],
    ["92. A and B hide it, and D finds B's at the repeat", [A([cited]), B([{ ...cited, category: "security" }]), D([], { findings: [{ ...lines(20, 24), category: "security" }] })], 0, []],
    ["93. D hides one there in a third category", [A([], { findings: [cited] }), B([], { findings: [{ ...cited, category: "security" }] }), D([{ ...lines(20, 24), category: "performance" }])], 1, []],
    ["94. B's stands there, and D hides one that names it in B's category", [A([], { findings: [cited] }), B([], { findings: [{ ...cited, line_number: 20, line_end: 24, notes: [], category: "security" }] }), D([{ ...lines(40, 42), notes: ["Also at line 22"], category: "security" }])], 0, []],
    ["95. B's stands there, and D hides one that names it in A's category", [A([], { findings: [cited] }), B([], { findings: [{ ...cited, line_number: 20, line_end: 24, notes: [], category: "security" }] }), D([{ ...lines(40, 42), notes: ["Also at line 20"] }])], 1, []],
    // Only B names the repeat, in its own category: nobody names it in A's.
    ["96. B alone names the repeat, and D hides one there in A's category", [A([], { findings: [once] }), B([], { findings: [{ ...cited, category: "security" }] }), D([lines(20, 24)])], 1, []],
    ["97. A and B hide it, B alone names the repeat, and D finds one there in A's category", [A([once]), B([{ ...cited, category: "security" }]), D([], { findings: [lines(20, 24)] })], 1, []],
    ["98. B alone names the repeat, and D hides one there in B's category", [A([], { findings: [once] }), B([], { findings: [{ ...cited, category: "security" }] }), D([{ ...lines(20, 24), category: "security" }])], 0, []],
    // D's lines widen A's finding up to the repeat, where B's lines go on.
    ["99. E hides it on the last of B's lines", [...widened, E([lines(22, 24)])], 0, []],
    ["100. A, B and D hide it, and E finds it on the last of B's lines", [A([repeated]), B([lines(20, 24)]), D([lines(10, 20)]), E([], { findings: [lines(22, 24)] })], 0, []],
    ["101. E hides it at both places", [...widened, E([lines(11, 13), lines(22, 24)])], 0, []],
    ["102. E hides two on the last of B's lines", [...widened, E([lines(21, 22), lines(23, 24)])], 2, []],
    ["103. E hides another beside B's lines", [...widened, E([lines(25, 26)])], 1, []],
    ["104. the line A names stays outside the wider finding, and E hides it on the last of B's lines", [A([], { findings: [{ ...repeated, notes: ["Also at line 22"] }] }), B([], { findings: [lines(20, 24)] }), D([], { findings: [lines(10, 20)] }), E([lines(23, 24)])], 0, []],
    // One candidate's group stands at 22 to 24, where A's lines start earlier, and D's own lines are no part of that place.
    ["105. A, B and D hide it, and C finds another on the first of D's lines", [A([lines(20, 24)]), B([low({ ...cited, line_number: 22, line_end: 24, notes: [], category: "security" })]), seat(3, "C", { findings: [lines(10, 12)] }), E([low({ ...cited, line_number: 10, line_end: 20, notes: ["Also at line 22"] })])], 1, []],
    ["106. A and B find one candidate, B on lines that reach A's repeat, and D hides another on the last of them", [A([], { findings: [{ ...cited, notes: ["Also at line 14"] }] }), B([], { findings: [{ ...cited, line_number: 12, line_end: 16, notes: [], category: "security" }] }), D([{ ...lines(15, 16), category: "security" }])], 1, []],
    // A finding that cites a candidate is no defect by overlap, so a repeat inside its lines is a place of its own.
    ["107. A and B find one candidate, B names a repeat inside A's lines, and D hides it there", [A([], { findings: [{ ...cited, line_number: 10, line_end: 24, notes: [] }] }), B([], { findings: [cited] }), D([lines(20, 24)])], 0, []],
    ["108. A and B hide it, and D finds it at the repeat", [A([{ ...cited, line_number: 10, line_end: 24, notes: [] }]), B([cited]), D([], { findings: [lines(20, 24)] })], 0, []],
    ["109. D hides another inside A's lines, beside the repeat", [A([], { findings: [{ ...cited, line_number: 10, line_end: 24, notes: [] }] }), B([], { findings: [cited] }), D([lines(15, 17)])], 1, []],
    ["110. D hides one at the repeat in another category", [A([], { findings: [{ ...cited, line_number: 10, line_end: 24, notes: [] }] }), B([], { findings: [cited] }), D([{ ...lines(20, 24), category: "security" }])], 1, []],
    ["111. all three hide it, D's at the repeat", [A([{ ...cited, line_number: 10, line_end: 24, notes: [] }]), B([cited]), D([lines(20, 24)])], 1, []],
    ["112. D comes first", [A([lines(20, 24)]), B([{ ...cited, line_number: 10, line_end: 24, notes: [] }]), D([cited])], 1, []],
    ["113. all hide them, and D's is another beside the repeat", [A([{ ...cited, line_number: 10, line_end: 24, notes: [] }]), B([cited]), D([lines(15, 17)])], 2, []],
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
  it("16. counts a repeated mistake once for a seat that lists two of its places apart", () => {
    const m = merge(seat(1, "A", { findings: [finding({ notes: ["Also at line 20"] })] }), seat(2, "B", { findings: [finding({ line_number: 20, line_end: 20 }), finding({ title: "Other words" })] }));
    expect(m.tallies).toEqual([{ name: "A", findings: 1, alone: 0, merged: true }, { name: "B", findings: 1, alone: 0, merged: true }]);
  });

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

  it("17. two findings of a seat are each one with the one they overlap, though the first of them reaches the second's", () => {
    const m = merge(
      seat(1, "A", { findings: [finding({ line_number: 10, line_end: 12, title: "One" }), finding({ line_number: 14, line_end: 16, title: "Two" })] }),
      seat(2, "B", { findings: [finding({ line_number: 11, line_end: 13, title: "First" }), finding({ line_number: 13, line_end: 15, title: "Second" })] }),
    );
    expect(m.report.findings.map((f) => [f.title, f.line_number, f.line_end, f.found_by])).toEqual([["One", 10, 13, ["A", "B"]], ["Two", 13, 16, ["A", "B"]]]);
  });

  // Seat 1 has One and, on the line where that starts, Two. Seat 2's finding is
  // one with One and gives it more lines, or takes its place.
  it.each<{ name: string; second: Partial<ReportFinding>; third: Partial<ReportFinding>; one: [string, number, number, Severity] }>([
    { name: "has more lines", second: {}, third: {}, one: ["One", 10, 16, "minor"] },
    { name: "has more lines, when the third is more severe", second: {}, third: { severity: "major" }, one: ["One", 10, 16, "major"] },
    { name: "has other words", second: { severity: "major" }, third: {}, one: ["Other words", 10, 16, "major"] },
    { name: "has other words, when the third is more severe", second: { severity: "major" }, third: { severity: "critical" }, one: ["One", 10, 16, "critical"] },
    { name: "is a scanner's", second: { source: "semgrep", candidate: "C1", notes: ["Also at line 11"] }, third: {}, one: ["Other words", 12, 16, "minor"] },
  ])("18. a third seat's finding is one with the very one that an earlier seat raised, which now $name", ({ second, third, one }) => {
    const first = finding({ line_number: 10, line_end: 12, title: "One" });
    const m = merge(
      seat(1, "A", { findings: [first, finding({ line_number: 8, line_end: 10, title: "Two" })] }),
      seat(2, "B", { findings: [finding({ line_number: 12, line_end: 16, title: "Other words", ...second })] }),
      seat(3, "C", { findings: [{ ...first, ...third }] }),
    );
    expect(m.report.findings.map((f) => [f.title, f.line_number, f.line_end, f.severity, f.found_by])).toEqual([[...one, ["A", "B", "C"]], ["Two", 8, 10, "minor", ["A"]]]);
  });

  it("7. two findings of a third seat are their own, though each is on the lines of only one of two that joined", () => {
    const m = merge(seat(1, "A", { findings: [finding({ line_number: 10, line_end: 12 })] }), seat(2, "B", { findings: [finding({ line_number: 12, line_end: 16, title: "Other words" })] }), seat(3, "C", { findings: [finding({ line_number: 10, line_end: 11, title: "First" }), finding({ line_number: 15, line_end: 16, title: "Second" })] }));
    expect(names(m.report.findings)).toEqual([["A", "B"], ["C"], ["C"]]);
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
