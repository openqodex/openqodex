// Failure cases guarded:
// 1. An unresolved possible item (verifier could not disprove or confirm) with
//    empty consequence and fix is rejected by martianFindings, held by
//    heldFindings, rejected by readMartianEvaluation, or formatted with a
//    trailing "Fix:" by martianBody.
// 2. An unresolved possible item lacking title or problem slips past the gate.
// 3. A confirmed possible item (without the unresolved note) with empty fix or
//    consequence slips past the gate instead of being held/rejected.
// 4. A finding or observation with empty consequence or fix slips past the
//    gate, even if it carries the unresolved note.
// 5. Preserving notes on shownFindings/martianFindings alters historical
//    findingId() or the pinned scoring RULES.hash.
import { describe, expect, it } from "vitest";
import { heldFindings } from "../lib/board-reviews.mjs";
import { martianBody } from "../lib/martian-board.mjs";
import {
  RULES,
  RULES_VERSION,
  UNRESOLVED_POSSIBLE_NOTE,
  findingId,
  isUnresolvedPossible,
  judgeFieldsMissing,
  martianFindings,
  martianGolden,
  readMartianEvaluation,
  shownFindings,
} from "../lib/score.mjs";

const CASE_ID = "martian/demo-pr@12345678";

const unresolvedPossible = (overrides = {}) => ({
  origin: "agent",
  severity: "major",
  category: "bug",
  confidence: 0.72,
  file_path: "src/app.ts",
  line_number: 42,
  line_end: 42,
  title: "Race between cache eviction and reload",
  problem: "The reload path writes back a stale snapshot after eviction.",
  consequence: "",
  fix: "",
  notes: [UNRESOLVED_POSSIBLE_NOTE],
  ...overrides,
});

const confirmedFinding = (overrides = {}) => ({
  origin: "agent",
  severity: "major",
  category: "bug",
  confidence: 0.9,
  file_path: "src/app.ts",
  line_number: 10,
  line_end: 12,
  title: "Null dereference on empty payload",
  problem: "handler reads payload.id before checking whether payload is defined.",
  consequence: "Requests without a JSON body throw a TypeError and fail with 500.",
  fix: "Return 400 when payload is null or undefined.",
  notes: [],
  ...overrides,
});

describe("unresolved possible empty-field handling across all three board gates and martianBody", () => {
  it("admits an unresolved possible item with empty consequence and fix in martianFindings, heldFindings, readMartianEvaluation, and formats martianBody with no trailing Fix", () => {
    const item = unresolvedPossible();
    const report = { findings: [], observations: [], possible: [item] };

    const shown = shownFindings(report);
    expect(shown).toHaveLength(1);
    expect(shown[0].tier).toBe("possible");
    expect(shown[0].notes).toEqual([UNRESOLVED_POSSIBLE_NOTE]);
    expect(isUnresolvedPossible(shown[0])).toBe(true);
    expect(judgeFieldsMissing(shown[0])).toEqual([]);

    // Gate 1: martianFindings (score.mjs)
    const saved = martianFindings(CASE_ID, report);
    expect(saved).toHaveLength(1);
    expect(saved[0].tier).toBe("possible");
    expect(saved[0].notes).toEqual([UNRESOLVED_POSSIBLE_NOTE]);

    // Gate 2: heldFindings (board-reviews.mjs)
    const held = heldFindings({
      tool: "openqodex-cli-claude-r1",
      caseId: CASE_ID,
      case: "demo-pr",
      shown,
      findingIds: saved.map((f) => f.findingId),
    });
    expect(held).toEqual([]);

    // Gate 3: readMartianEvaluation (score.mjs, called by readMartianOutside)
    const golden = martianGolden(CASE_ID, {
      kind: "prose",
      items: [{ id: "g1", text: "Cache reload race.", severity: "major", rawSeverity: "High", category: "bug", rawCategory: "bug" }],
    });
    const evaluation = {
      version: 1,
      toolName: "openqodex-cli-claude-r1",
      judge: { model: "gpt-5.2", served: "gpt-5.2" },
      candidates: [
        {
          candidateId: "c1",
          prUrl: "https://github.com/example/repo/pull/1",
          sourceFindingIds: [saved[0].findingId],
          extractedText: "Race between cache eviction and reload",
          officialFp: false,
          extraction: { model: "gpt-5.2", step: "step2_extract_comments", file: "candidates.json" },
          dedupGroup: 0,
        },
      ],
      matches: [{ candidateId: "c1", goldenId: `${CASE_ID}#g1`, verdict: "match", confidence: 0.9 }],
      totals: {
        beta: 1,
        strict: { precision: 1, recall: 1, f1: 1, fbeta: 1, tp: 1, fp: 0, fn: 0, prs: 1 },
        core: { precision: 1, recall: 1, f1: 1, fbeta: 1, tp: 1, fp: 0, fn: 0, prs: 1 },
        all: { precision: 1, recall: 1, f1: 1, fbeta: 1, tp: 1, fp: 0, fn: 0, prs: 1 },
      },
    };
    const scored = readMartianEvaluation(evaluation, { findings: saved, golden });
    expect(scored.ours.golden).toEqual({ found: 1, of: 1 });
    expect(scored.ours.findings).toEqual({ sent: 1, matched: 1 });

    // martianBody omits blank consequence and omits "Fix:" when fix is empty.
    const body = martianBody(shown[0]);
    expect(body).toBe("Race between cache eviction and reload. The reload path writes back a stale snapshot after eviction.");
    expect(body).not.toContain("Fix:");
    expect(body).not.toMatch(/  /);
  });

  it("still rejects an unresolved possible item when title or problem is empty", () => {
    const missingProblem = unresolvedPossible({ problem: "   " });
    const report = { findings: [], possible: [missingProblem] };
    expect(() => martianFindings(CASE_ID, report)).toThrow(/has no problem/);
    const shown = shownFindings(report);
    const held = heldFindings({ tool: "openqodex-cli-claude-r1", caseId: CASE_ID, case: "demo-pr", shown, findingIds: ["id-1"] });
    expect(held).toHaveLength(1);
    expect(held[0].lacking).toEqual(["problem"]);
  });

  it("still holds and rejects a confirmed possible item (without the unresolved note) when fix is empty", () => {
    const confirmedPossible = confirmedFinding({ fix: "", notes: [] });
    const report = { findings: [], possible: [confirmedPossible] };
    const shown = shownFindings(report);
    expect(isUnresolvedPossible(shown[0])).toBe(false);
    expect(judgeFieldsMissing(shown[0])).toEqual(["fix"]);
    expect(() => martianFindings(CASE_ID, report)).toThrow(/has no fix/);
    const held = heldFindings({ tool: "openqodex-cli-claude-r1", caseId: CASE_ID, case: "demo-pr", shown, findingIds: ["id-1"] });
    expect(held).toHaveLength(1);
    expect(held[0].lacking).toEqual(["fix"]);
  });

  it("still holds and rejects a finding or observation with empty consequence even if it carries the unresolved note", () => {
    const badFinding = confirmedFinding({ consequence: "", notes: [UNRESOLVED_POSSIBLE_NOTE] });
    const reportFinding = { findings: [badFinding] };
    const shownF = shownFindings(reportFinding);
    expect(isUnresolvedPossible(shownF[0])).toBe(false);
    expect(() => martianFindings(CASE_ID, reportFinding)).toThrow(/has no consequence/);
    expect(heldFindings({ tool: "openqodex-cli-claude-r1", caseId: CASE_ID, case: "demo-pr", shown: shownF, findingIds: ["id-1"] })).toHaveLength(1);

    const badObs = confirmedFinding({ consequence: "", fix: "", notes: [UNRESOLVED_POSSIBLE_NOTE] });
    const reportObs = { findings: [], observations: [badObs] };
    const shownO = shownFindings(reportObs);
    expect(isUnresolvedPossible(shownO[0])).toBe(false);
    expect(() => martianFindings(CASE_ID, reportObs)).toThrow(/has no consequence, fix/);
    expect(heldFindings({ tool: "openqodex-cli-claude-r1", caseId: CASE_ID, case: "demo-pr", shown: shownO, findingIds: ["id-1"] })).toHaveLength(1);
  });

  it("preserves historical findingId() and pinned RULES_VERSION / RULES.hash", () => {
    const withNotes = unresolvedPossible({ notes: [UNRESOLVED_POSSIBLE_NOTE] });
    const withoutNotes = { ...withNotes };
    delete withoutNotes.notes;
    expect(findingId(CASE_ID, withNotes)).toBe(findingId(CASE_ID, withoutNotes));
    expect(RULES_VERSION).toBe(15);
    expect(RULES.hash).toBe("1ce983b5c0bf3b485279a0200e1ec9946cfd9324a9cfded9d47e24034fe6c5bf");
  });
});
