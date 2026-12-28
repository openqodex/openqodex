// The run ledger's contract: the mark that recognises a problem from one run
// to the next, the rules a ledger keeps, and the counts read from it.
//
// Failures guarded, written before the code:
//  1. The same problem gets another mark in the next run, because its line
//     moved, its indentation changed, its path is spelled another way or its
//     category differs only in case.
//  2. Two different problems share a mark: another file, another category,
//     another line of code, two blank lines, or a line whose text is a number
//     and the line with that number.
//  3. The recipe of the mark changes unnoticed, so every mark an older ledger
//     holds stops matching.
//  4. An event is lost, repeated or out of order and the ledger still passes.
//  5. Two candidates share one id.
//  6. An event names a candidate that no earlier event raised.
//  7. A candidate is merged or folded into itself, or into an unknown one.
//  8. A candidate ends nowhere, or ends twice, and the ledger still passes.
//  9. A corrected verdict counts beside the one it replaced, or the duplicate
//     claim it took back still counts as a merge.
// 10. A scanner candidate counts as the find of a finder pass.
// 11. A ledger from before verdicts named an effect is no longer read, or one
//     whose effect is no text is.
import { describe, expect, it } from "vitest";
import { LEDGER_SCHEMA_VERSION, candidateMark, isLedgerRecord, summarizeLedger, validateLedger, type LedgerEvent } from "./ledger.js";

type Raised = Extract<LedgerEvent, { at: "raised" }>;
type Merged = Extract<LedgerEvent, { at: "merged" }>;
type Verdict = Extract<LedgerEvent, { at: "verdict" }>;
type Placed = Extract<LedgerEvent, { at: "placed" }>;

const plan: LedgerEvent = { v: 1, seq: 0, at: "plan", units: [{ id: "u1", files: ["src/cart.ts"], hunks: 1, diffBytes: 120 }], mode: "standard" };
const raised = (id: string, over: Partial<Raised> = {}): LedgerEvent => ({
  v: 1, seq: 0, at: "raised", id, mark: `m:${id}`, kind: "finder", unit: "u1", pass: "all", session: "finder:u1:all",
  file_path: "src/cart.ts", line_number: 4, title: "The total ignores the discount", ...over,
});
const scanner = (id: string): LedgerEvent => raised(id, { kind: "scanner", pass: null, session: null });
const rejected = (id: string): LedgerEvent => ({ v: 1, seq: 0, at: "rejected", id, stage: "finder_evidence", reason: "evidence not found" });
const merged = (id: string, into: string, by: Merged["by"] = "verify"): LedgerEvent => ({ v: 1, seq: 0, at: "merged", id, into, by });
const verdict = (id: string, word: Verdict["verdict"], duplicateOf: string | null = null): LedgerEvent => ({
  v: 1, seq: 0, at: "verdict", id, session: "verifier:u1:1", verdict: word, severity: "major", confidence: 0.9, tier: "finding", duplicate_of: duplicateOf, reason: "The code shows it.",
});
const placed = (id: string, group: Placed["group"] = "finding", rule = "confirmed", foldedInto?: string): LedgerEvent => ({
  v: 1, seq: 0, at: "placed", id, group, rule, ...(foldedInto === undefined ? {} : { folded_into: foldedInto }),
});
// Numbers the events in the order given: 1, 2, 3.
const inOrder = (...events: LedgerEvent[]): LedgerEvent[] => events.map((event, i) => ({ ...event, seq: i + 1 }));

describe("candidateMark", () => {
  const input = { file_path: "src/cart.ts", line_number: 12, category: "bug", anchor_line: "return total;" };
  const mark = candidateMark(input);

  it("keeps the recipe older ledgers were written with", () => {
    // printf '%s' '["src/cart.ts","bug","text","return total;"]' | shasum -a 256
    expect(mark).toBe("m:3e0ee7607b18d849");
    // printf '%s' '["src/cart.ts","bug","line",12]' | shasum -a 256
    expect(candidateMark({ ...input, anchor_line: null })).toBe("m:066600ea235dcb03");
  });

  it.each([
    ["its line moved", { line_number: 240 }],
    ["its indentation and spacing changed", { anchor_line: "\t  return   total;\r\n" }],
    ["its path starts with ./", { file_path: "./src/cart.ts" }],
    ["its path has backslashes", { file_path: "src\\cart.ts" }],
    ["its path doubles a slash", { file_path: "src//cart.ts" }],
    ["its category differs in case", { category: " Bug " }],
  ])("stays the same when %s", (_, change) => {
    expect(candidateMark({ ...input, ...change })).toBe(mark);
  });

  it.each([
    ["the file", { file_path: "src/order.ts" }],
    ["the category", { category: "security" }],
    ["the line's code", { anchor_line: "return subtotal;" }],
  ])("differs when %s differs", (_, change) => {
    expect(candidateMark({ ...input, ...change })).not.toBe(mark);
  });

  it.each([undefined, null, "", " \t\r\n"])("falls back to the line number when the anchor line is %j", (blank) => {
    const at = (line: number) => candidateMark({ ...input, anchor_line: blank, line_number: line });
    expect(at(12)).toBe("m:066600ea235dcb03");
    expect(at(13)).not.toBe(at(12));
  });

  it("tells a line whose code is a number from the line with that number", () => {
    expect(candidateMark({ ...input, anchor_line: "12" })).not.toBe(candidateMark({ ...input, anchor_line: "" }));
  });

  it("treats every way of leaving the category out alike", () => {
    const without = (category: string | null | undefined) => candidateMark({ ...input, category });
    expect(new Set([without(undefined), without(null), without(""), without("  ")]).size).toBe(1);
    expect(without(null)).not.toBe(mark);
  });
});

describe("validateLedger", () => {
  it("accepts a ledger that uses every kind of event", () => {
    const events = inOrder(
      plan,
      scanner("c1"),
      raised("k1"),
      raised("k1:folded1"),
      merged("k1:folded1", "k1", "prefold"),
      raised("drop:u1:1"),
      rejected("drop:u1:1"),
      raised("k2", { pass: "deep", session: "finder:u1:deep" }),
      verdict("c1", "refuted"),
      verdict("k1", "confirmed"),
      verdict("k2", "confirmed", "k1"),
      merged("k2", "k1"),
      placed("c1", "hidden", "refuted"),
      placed("k1"),
      placed("k1:folded1", "hidden", "duplicate", "k1"),
      placed("k2", "hidden", "duplicate", "k1"),
    );
    expect(LEDGER_SCHEMA_VERSION).toBe(1);
    expect(validateLedger(events)).toEqual({ ok: true, errors: [] });
    expect(validateLedger([])).toEqual({ ok: true, errors: [] });
  });

  // One row per broken rule. Each names one problem once: a reader is sent to
  // the event at fault, not to what follows from it.
  it.each<[string, LedgerEvent[], string]>([
    ["the first event is not number 1", [{ ...plan, seq: 2 }], "event 1: seq is 2, expected 1"],
    ["a number is lost", [{ ...plan, seq: 1 }, { ...raised("k1"), seq: 2 }, { ...placed("k1"), seq: 4 }], "event 3: seq is 4, expected 3"],
    ["a number repeats", [{ ...plan, seq: 1 }, { ...raised("k1"), seq: 2 }, { ...placed("k1"), seq: 2 }], "event 3: seq is 2, expected 3"],
    ["a number goes back", [{ ...plan, seq: 1 }, { ...raised("k1"), seq: 2 }, { ...placed("k1"), seq: 1 }], "event 3: seq is 1, expected 3"],
    ["an id is raised twice", inOrder(raised("k1"), raised("k1"), placed("k1")), "event 2: k1 is raised twice"],
    ["a rejected candidate was never raised", inOrder(rejected("k9")), "event 1: rejected names k9, which no earlier event raised"],
    ["a merged candidate was never raised", inOrder(raised("k1"), merged("k9", "k1"), placed("k1")), "event 2: merged names k9, which no earlier event raised"],
    ["a candidate with a verdict was never raised", inOrder(verdict("k9", "confirmed")), "event 1: verdict names k9, which no earlier event raised"],
    ["a placed candidate was never raised", inOrder(placed("k9")), "event 1: placed names k9, which no earlier event raised"],
    ["a candidate is placed before it is raised", inOrder(placed("k1"), raised("k1")), "event 1: placed names k1, which no earlier event raised"],
    ["a candidate is merged into itself", inOrder(raised("k1"), merged("k1", "k1"), placed("k1")), "event 2: k1 is merged into itself"],
    ["a candidate is merged into an unknown one", inOrder(raised("k1"), merged("k1", "k9"), placed("k1")), "event 2: k1 is merged into k9, which no earlier event raised"],
    ["a candidate is folded into itself", inOrder(raised("k1"), placed("k1", "hidden", "duplicate", "k1")), "event 2: k1 is folded into itself"],
    ["a candidate is folded into an unknown one", inOrder(raised("k1"), placed("k1", "hidden", "duplicate", "k9")), "event 2: k1 is folded into k9, which no earlier event raised"],
    ["a candidate never ends", inOrder(raised("k1"), verdict("k1", "confirmed")), "k1 never ends: it is neither rejected nor placed"],
    ["a merge is taken for an end", inOrder(raised("k1"), raised("k2"), merged("k2", "k1"), placed("k1")), "k2 never ends: it is neither rejected nor placed"],
    ["a rejected candidate is placed", inOrder(raised("k1"), rejected("k1"), placed("k1")), "event 3: k1 is placed, but it was already rejected"],
    ["a placed candidate is rejected", inOrder(raised("k1"), placed("k1"), rejected("k1")), "event 3: k1 is rejected, but it was already placed"],
    ["a candidate is placed twice", inOrder(raised("k1"), placed("k1"), placed("k1", "possible", "unresolved")), "event 3: k1 is placed, but it was already placed"],
    ["a candidate is rejected twice", inOrder(raised("k1"), rejected("k1"), rejected("k1")), "event 3: k1 is rejected, but it was already rejected"],
    ["a verdict arrives after placed", inOrder(raised("k1"), placed("k1"), verdict("k1", "refuted")), "event 3: k1 is verdict, but it was already placed"],
    ["a merge arrives after rejected", inOrder(raised("k1"), raised("k2"), rejected("k1"), merged("k1", "k2"), placed("k2")), "event 4: k1 is merged, but it was already rejected"],
  ])("refuses a ledger where %s", (_, events, error) => {
    expect(validateLedger(events)).toEqual({ ok: false, errors: [error] });
  });

  it("names every problem, not only the first", () => {
    const events = inOrder(raised("k1"), raised("k2"), merged("k2", "k2"));
    expect(validateLedger(events).errors).toEqual([
      "event 3: k2 is merged into itself",
      "k1 never ends: it is neither rejected nor placed",
      "k2 never ends: it is neither rejected nor placed",
    ]);
  });
});

describe("summarizeLedger", () => {
  it("counts each step, with the verdict that stands", () => {
    const events = inOrder(
      plan,
      scanner("c1"),
      raised("k1"),
      raised("k1:folded1", { pass: "deep" }),
      merged("k1:folded1", "k1", "prefold"),
      raised("k2"),
      raised("k3"),
      raised("k4", { pass: "deep" }),
      raised("drop:u1:1"),
      rejected("drop:u1:1"),
      verdict("c1", "refuted"),
      verdict("k1", "confirmed"),
      verdict("k2", "confirmed", "k1"),
      merged("k2", "k1", "verify"),
      verdict("k3", "confirmed"),
      verdict("k4", "unresolved"),
      // The reviewer corrected itself: k2 is a problem of its own.
      verdict("k2", "confirmed"),
      merged("k3", "k1", "reconcile"),
      merged("k4", "k2", "assemble"),
      placed("c1", "hidden", "refuted"),
      placed("k1"),
      placed("k1:folded1", "hidden", "duplicate", "k1"),
      placed("k2"),
      placed("k3", "hidden", "duplicate", "k1"),
      placed("k4", "hidden", "duplicate", "k2"),
    );
    expect(validateLedger(events).errors).toEqual([]);
    expect(summarizeLedger(events)).toEqual({
      raised: { total: 7, byKind: { finder: 6, scanner: 1 }, byPass: { all: 4, deep: 2 } },
      rejected: 1,
      merged: { prefold: 1, verify: 0, reconcile: 1, assemble: 1 },
      verdicts: { confirmed: 3, refuted: 1, unresolved: 1 },
      placed: { finding: { confirmed: 2 }, possible: {}, observation: {}, low_confidence: {}, hidden: { refuted: 1, duplicate: 3 }, not_verified: {} },
    });
  });

  it("excludes prior verdicts and merges when a candidate ends not_verified", () => {
    const events = inOrder(
      plan,
      raised("k1"),
      raised("k2"),
      verdict("k1", "confirmed"),
      verdict("k2", "confirmed", "k1"),
      merged("k2", "k1", "verify"),
      placed("k1"),
      placed("k2", "not_verified", "boundary_breach"),
    );
    expect(validateLedger(events).errors).toEqual([]);
    expect(summarizeLedger(events)).toEqual({
      raised: { total: 2, byKind: { finder: 2, scanner: 0 }, byPass: { all: 2 } },
      rejected: 0,
      merged: { prefold: 0, verify: 0, reconcile: 0, assemble: 0 },
      verdicts: { confirmed: 1, refuted: 0, unresolved: 0 },
      placed: { finding: { confirmed: 1 }, possible: {}, observation: {}, low_confidence: {}, hidden: {}, not_verified: { boundary_breach: 1 } },
    });
  });

  it("distinguishes two rules on the same line when rule is supplied", () => {
    const a = candidateMark({ file_path: "Dockerfile", line_number: 3, category: "maintainability", anchor_line: "RUN apt-get install curl", rule: "hadolint/DL3008" });
    const b = candidateMark({ file_path: "Dockerfile", line_number: 3, category: "maintainability", anchor_line: "RUN apt-get install curl", rule: "hadolint/DL3014" });
    expect(a).not.toBe(b);
  });

  it("validates a complete OpenQodex ledger record and rejects partial or unrelated plan files", () => {
    expect(isLedgerRecord({ version: LEDGER_SCHEMA_VERSION, events: inOrder(plan, raised("k1"), placed("k1")) })).toBe(true);
    expect(isLedgerRecord({ events: [{ at: "plan" }] })).toBe(false);
    expect(isLedgerRecord({ version: LEDGER_SCHEMA_VERSION, events: inOrder(plan, raised("k1")) })).toBe(false);
    expect(isLedgerRecord({ version: 2, events: inOrder(plan) })).toBe(false);
    const missingPass = { ...raised("k1"), pass: undefined } as unknown as LedgerEvent;
    expect(isLedgerRecord({ version: LEDGER_SCHEMA_VERSION, events: inOrder(plan, missingPass, placed("k1")) })).toBe(false);
  });

  it("takes a plan that names the files it read less closely, and refuses names that are not text", () => {
    const takes = (coarse: unknown) => isLedgerRecord({ version: LEDGER_SCHEMA_VERSION, events: inOrder({ ...plan, coarse } as LedgerEvent) });
    expect(takes(["src/cart.ts"])).toBe(true);
    expect([takes("src/cart.ts"), takes([1]), takes(null)]).toEqual([false, false, false]);
  });

  it("takes a verdict with an effect or without one, and refuses an effect that is not text", () => {
    const takes = (over: object) => isLedgerRecord({ version: LEDGER_SCHEMA_VERSION, events: inOrder(plan, raised("k1"), { ...verdict("k1", "confirmed"), ...over } as LedgerEvent, placed("k1", "hidden", "no_action")) });
    expect([takes({}), takes({ effect: "weak_check" })]).toEqual([true, true]);
    expect([takes({ effect: 1 }), takes({ effect: null }), takes({ effect: ["none"] })]).toEqual([false, false, false]);
  });

  it("counts nothing in an empty ledger", () => {
    expect(summarizeLedger([])).toEqual({
      raised: { total: 0, byKind: { finder: 0, scanner: 0 }, byPass: {} },
      rejected: 0,
      merged: { prefold: 0, verify: 0, reconcile: 0, assemble: 0 },
      verdicts: { confirmed: 0, refuted: 0, unresolved: 0 },
      placed: { finding: {}, possible: {}, observation: {}, low_confidence: {}, hidden: {}, not_verified: {} },
    });
  });
});
