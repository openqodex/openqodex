// Gate recall (lib/gate-recall.mjs): the board's judge over only the items
// that set a review's verdict. Failure cases G1 to G8 are listed at the top
// of lib/gate-recall.mjs, before the code. The judge here is a counting
// function, the stand-in for the model provider; the board review shapes are
// the real boardReview's.
import { describe, expect, it } from "vitest";
import { boardComments, boardReview } from "../lib/board-reviews.mjs";
import { countedByLevel, countedComments, gateCalls, gateVerdicts } from "../lib/gate-recall.mjs";
import { finding, report } from "./martian-board-fixture.mjs";

const job = (rep, row = { status: "complete", exit_code: 0 }) => boardReview({ case: "c", caseId: "planted/c@00000000", config: "claude-graph-on", repeat: 1, tool: "t", first: { row, report: rep }, health: { ok: true } });
const MAJOR = finding({ severity: "major" });
const MINOR = finding({ severity: "minor", title: "Off by one in the count", line_number: 20, line_end: 20 });
const STYLE = finding({ severity: "nitpick", category: "style", title: "Name the loop index", line_number: 30, line_end: 30 });

function judging(label = "found") {
  const calls = [];
  return { calls, judge: async (texts) => { calls.push(texts); return label; } };
}

describe("gate recall", () => {
  it("G1, G5. a review whose counted items are its shown items makes no call and reuses the shown verdict", async () => {
    const review = job(report({ findings: [MAJOR] }));
    const shown = boardComments(review);
    const counted = countedByLevel(review);
    expect(counted.minor).toEqual(shown);
    expect(counted.major).toEqual(shown);
    expect(gateCalls(shown, counted)).toBe(0);
    const j = judging();
    expect(await gateVerdicts({ shown, shownLabel: "missed", counted, judge: j.judge })).toEqual({ minor: "missed", major: "missed" });
    expect(j.calls).toEqual([]);
  });

  it("G2, G3. a list repeated at both levels is judged once, and an empty level misses by script", async () => {
    const withObservation = { ...report({ findings: [MINOR] }), observations: [STYLE] };
    const review = job(withObservation);
    const shown = boardComments(review);
    const counted = countedByLevel(review);
    expect(counted.minor).toHaveLength(1);
    expect(counted.major).toEqual([]);
    expect(gateCalls(shown, counted)).toBe(1);
    const j = judging("found");
    expect(await gateVerdicts({ shown, shownLabel: "missed", counted, judge: j.judge })).toEqual({ minor: "found", major: "missed" });
    expect(j.calls).toEqual([counted.minor]);
    // Two counted lists that are the same at both levels: one call.
    const both = job({ ...report({ findings: [MAJOR] }), observations: [STYLE] });
    expect(gateCalls(boardComments(both), countedByLevel(both))).toBe(1);
  });

  it("G4. observations, possible issues and items outside the change never count; unchecked candidates do, at their severity", () => {
    const rep = { ...report({ findings: [MINOR], outside: [MAJOR] }), observations: [STYLE], possible: [MAJOR], not_reviewed: [{ id: "c1", source: "semgrep", ruleId: "sql", filePath: "src/a.ts", lineStart: 10, lineEnd: 10, reviewSeverity: "major", message: "Formatted SQL." }] };
    const review = job(rep);
    expect(countedComments(review, "minor")).toEqual([
      `src/a.ts:20: Off by one in the count. ${MINOR.problem} ${MINOR.consequence} Fix: ${MINOR.fix}`,
      "src/a.ts:10: Unchecked scanner candidate semgrep sql. Formatted SQL.",
    ]);
    expect(countedComments(review, "major")).toEqual(["src/a.ts:10: Unchecked scanner candidate semgrep sql. Formatted SQL."]);
  });

  it("G6. a native review counts everything it says", () => {
    const native = boardReview({ case: "c", caseId: "planted/c@00000000", config: "control-graph-off", repeat: 1, tool: "t", first: { row: { status: "complete", exit_code: 0, reviewer: "control", nativeBody: "The loop reads past the end." }, report: null }, health: { ok: true } });
    const shown = boardComments(native);
    expect(shown).toEqual(["The loop reads past the end."]);
    expect(countedByLevel(native)).toEqual({ minor: shown, major: shown });
    expect(gateCalls(shown, countedByLevel(native))).toBe(0);
  });

  it("G7. an unhealthy review counts nothing", () => {
    const sick = boardReview({ case: "c", caseId: "planted/c@00000000", config: "claude-graph-on", repeat: 1, tool: "t", first: { row: { status: "failed" }, report: report({ findings: [MAJOR] }) }, health: { ok: false, reason: "crashed" } });
    expect(countedByLevel(sick)).toEqual({ minor: [], major: [] });
  });

  it("G8. an incomplete review counts nothing, as the push gate never blocks on one", () => {
    const stopped = job(report({ findings: [MAJOR], status: "incomplete" }));
    expect(stopped.status).toBe("incomplete");
    expect(boardComments(stopped)).toHaveLength(1);
    expect(countedByLevel(stopped)).toEqual({ minor: [], major: [] });
  });
});
