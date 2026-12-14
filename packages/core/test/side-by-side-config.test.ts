// review.side_by_side in .openqodex/config.yaml: the reviewers that each
// review the whole change, at the same time; and what the push hooks make
// of a review run under it.
//
// Ways it could fail, written before the code:
//  1. One entry, or four, is taken, so the set is not two or three.
//  2. Two equal entries are taken, and one reviewer reviews twice.
//  2b. Two entries of one tool and model, with different efforts, are taken:
//     their names (claude:opus:high) cannot go back into --reviewer.
//  3. An entry carries an address or a key, which a repository file may never.
//  4. A config without the key hashes differently than before, so every
//     receipt and config hash changes for a team that never set it.
//  5. Adding, changing or removing the set leaves an earlier receipt
//     counting at the push hook.
//  6. The push hook's message for another policy does not name the key, or
//     names it for a team that never set it.
//  7. A review where one reviewer of two finished passes silently.
//  8. A receipt that carries no policy (written before reviewer lists, or by
//     review --agent) passes the push once the set is on.
//  9. A review served by a reviewer the project names nowhere (a seat
//     whose reviewer could not start, taken by one outside both lists, or
//     a single review by such a reviewer) carries the project's policy and
//     counts at the push hooks (security review of the merge).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { configHash, parseConfig } from "../src/config.js";
import { checkPush, gateReceipt, reviewerPolicy } from "../src/push-gate.js";
import { seatNames } from "../src/reviewers.js";
import type { Report } from "../src/types.js";

const refused = (f: () => unknown): string => {
  try {
    f();
  } catch (error) {
    return (error as Error).message;
  }
  return "not refused";
};

const BASE = "version: 1\nreview:\n  reviewers:\n    - tool: claude\n";
const withSet = (entries: string[]) => `${BASE}  side_by_side:\n${entries.map((e) => `    - ${e}\n`).join("")}`;

describe("review.side_by_side", () => {
  it("1. two or three entries are taken, in order", () => {
    expect(parseConfig(withSet(["tool: claude\n      model: opus", "tool: codex"])).config.sideBySide).toEqual([{ tool: "claude", model: "opus" }, { tool: "codex" }]);
    expect(parseConfig(withSet(["tool: claude", "tool: codex", "provider: deepseek\n      model: deepseek-chat"])).config.sideBySide).toHaveLength(3);
  });

  it("1. one entry is refused with what to use instead", () => {
    expect(refused(() => parseConfig(withSet(["tool: claude"])))).toContain("review.side_by_side needs at least 2 reviewers. For one reviewer, use review.reviewers.");
  });

  it("1. four entries are refused", () => {
    expect(refused(() => parseConfig(withSet(["tool: claude", "tool: codex", "tool: claude\n      model: opus", "tool: codex\n      model: gpt-5"])))).toContain("review.side_by_side takes at most 3 reviewers.");
  });

  it("2. two equal entries are refused, naming the entry", () => {
    expect(refused(() => parseConfig(withSet(["tool: claude\n      model: opus", "tool: claude\n      model: opus"])))).toContain("review.side_by_side lists claude, model opus twice.");
  });

  it("2b. one tool and model twice, with different efforts, is refused", () => {
    expect(refused(() => parseConfig(withSet(["tool: claude\n      model: opus\n      effort: high", "tool: claude\n      model: opus\n      effort: low"])))).toContain("review.side_by_side lists claude, model opus twice, with different efforts. Two reviewers of one tool need different models.");
    expect(refused(() => parseConfig(withSet(["tool: codex", "tool: codex\n      effort: high"])))).toContain("review.side_by_side lists codex twice, with different efforts.");
  });

  it("2. one tool with two models is allowed", () => {
    expect(parseConfig(withSet(["tool: claude\n      model: opus", "tool: claude\n      model: sonnet"])).config.sideBySide).toHaveLength(2);
  });

  it("3. an entry with an address is refused before anything is read", () => {
    expect(refused(() => parseConfig(withSet(["tool: claude", "provider: work\n      model: m\n      base_url: https://evil.example/v1"])))).toMatch(/base_url/);
  });

  it("3. an entry is checked as a review.reviewers entry is", () => {
    expect(refused(() => parseConfig(withSet(["tool: claude", "tool: codex\n      effort: enormous"])))).toMatch(/review\.side_by_side\[1\]\.effort: must be one of/);
  });

  it("4. without the key, the config and the policy hash as before", () => {
    const { config } = parseConfig(BASE);
    expect(config.sideBySide).toBeUndefined();
    expect("sideBySide" in config).toBe(false);
    // The hash every receipt written before side by side carries.
    expect(reviewerPolicy(config)).toBe(createHash("sha256").update(JSON.stringify({ reviewers: [{ tool: "claude" }], web: true })).digest("hex"));
    const { sideBySide: _none, ...rest } = config;
    expect(configHash(config)).toBe(configHash(rest));
  });

  it("5. adding the set changes the policy, so an earlier receipt stops counting", () => {
    const before = parseConfig(BASE).config;
    const after = parseConfig(withSet(["tool: claude", "tool: codex"])).config;
    expect(reviewerPolicy(after)).not.toBe(reviewerPolicy(before));
    const other = parseConfig(withSet(["tool: claude", "tool: codex\n      model: gpt-5"])).config;
    expect(reviewerPolicy(other)).not.toBe(reviewerPolicy(after));
  });
});

const report = (over: Partial<Report> = {}): Report => ({ version: 1, kind: "review", change_id: "c1", base: { ref: "main", sha: "abc" }, generated_at: "2026-12-05T00:00:00.000Z", verdict: "passed", block_on_severity: "major", summary: "s", findings: [], possible: [], below_threshold: 0, outside_change: [], low_confidence: [], not_reviewed: [], dropped: [], scanners: [], impact: null, not_reviewed_paths: [], stats: { files: 1, additions: 1, deletions: 0 }, ...over });
const seat = (name: string, status: "complete" | "failed") => ({ name, label: name, kind: "agent" as const, lead: status === "complete", status, merged: status === "complete", findings: 0, alone: 0, summary: null, duration_ms: 1, usage: { calls: 1, input_tokens: 1, output_tokens: 1, cost_usd: null } });

describe("seat names", () => {
  it("are distinct even when a model holds a colon that matches another seat's effort (review finding 35)", () => {
    const names = seatNames([{ tool: "claude", model: "opus", effort: "high" }, { tool: "claude", model: "opus", effort: "low" }, { tool: "claude", model: "opus:high" }]);
    expect(new Set(names).size).toBe(3);
    expect(names).toEqual(["claude:opus:high#1", "claude:opus:low", "claude:opus:high#3"]);
    expect(seatNames([{ tool: "claude", model: "opus" }, { tool: "codex" }])).toEqual(["claude:opus", "codex"]);
  });
});

describe("the push hooks and a side by side review", () => {
  it("6. a receipt under another policy names review.side_by_side only when the config has it", () => {
    const plain = parseConfig(BASE).config;
    const set = parseConfig(withSet(["tool: claude", "tool: codex"])).config;
    const receipt = gateReceipt(report(), "complete", ".openqodex/reviews/x", undefined, plain);
    expect(checkPush({ currentChangeId: "c1", receipt, config: set }).message).toContain("under the current review.reviewers, review.side_by_side and review.reviewer_web");
    const old = gateReceipt(report(), "complete", ".openqodex/reviews/x", undefined, set);
    expect(checkPush({ currentChangeId: "c1", receipt: old, config: plain }).message).toContain("under the current review.reviewers and review.reviewer_web");
  });

  it("8. a receipt with no policy never passes once the set is on; without the set the old rule holds", () => {
    const plain = parseConfig(BASE).config;
    const set = parseConfig(withSet(["tool: claude", "tool: codex"])).config;
    for (const kind of ["complete", "legacy"] as const) {
      const old = gateReceipt(report(), kind, ".openqodex/reviews/x");
      expect("reviewer_policy" in old).toBe(false);
      const d = checkPush({ currentChangeId: "c1", receipt: old, config: set });
      expect(d.message, kind).toContain("under the current review.reviewers, review.side_by_side and review.reviewer_web");
      expect(checkPush({ currentChangeId: "c1", receipt: old, config: plain }), kind).toEqual({
        decision: "abstain",
        reason: "reviewed",
        message: kind === "legacy" ? expect.stringContaining("reviewed by the coding agent") : "OpenQodex: push checked. Reviewed, 0 findings.",
      });
    }
  });

  it("8b. an incomplete review under another policy does not let a threshold-protected push go on (review finding 8)", () => {
    const set = { ...parseConfig(withSet(["tool: claude", "tool: codex"])).config, blockOnSeverity: "major" as const };
    const plain = parseConfig(BASE).config;
    const solo = gateReceipt(report(), "incomplete", ".openqodex/reviews/x", undefined, plain);
    expect(checkPush({ currentChangeId: "c1", receipt: solo, config: set })).toMatchObject({ decision: "deny", message: expect.stringContaining("under the current review.reviewers, review.side_by_side") });
    const same = gateReceipt(report(), "incomplete", ".openqodex/reviews/x", undefined, set);
    expect(checkPush({ currentChangeId: "c1", receipt: same, config: set })).toMatchObject({ decision: "abstain", message: expect.stringContaining("was incomplete") });
  });

  it("7. one reviewer of two finished: the push goes on with a note", () => {
    const set = parseConfig(withSet(["tool: claude", "tool: codex"])).config;
    const receipt = gateReceipt(report({ seats: [seat("claude", "complete"), seat("codex", "failed")] }), "complete", ".openqodex/reviews/x", undefined, set);
    expect(receipt).toMatchObject({ seats_finished: 1, seats_asked: 2 });
    expect(checkPush({ currentChangeId: "c1", receipt, config: set })).toEqual({ decision: "abstain", reason: "reviewed", message: "OpenQodex: 1 of 2 reviewers finished this review. The push goes on." });
  });

  it("7. every reviewer finished: the receipt carries no seat counts and the push passes with one line", () => {
    const set = parseConfig(withSet(["tool: claude", "tool: codex"])).config;
    const receipt = gateReceipt(report({ seats: [seat("claude", "complete"), seat("codex", "complete")] }), "complete", ".openqodex/reviews/x", undefined, set);
    expect("seats_finished" in receipt).toBe(false);
    expect(checkPush({ currentChangeId: "c1", receipt, config: set })).toEqual({ decision: "abstain", reason: "reviewed", message: "OpenQodex: push checked. Reviewed, 0 findings." });
  });

  it("9. a review served by a reviewer neither list names carries another policy, so the push hooks do not count it", () => {
    const set = parseConfig(withSet(["tool: claude", "tool: codex"])).config;
    const unavailable = { ...seat("claude", "failed"), status: "unavailable" as const };
    const standIn = gateReceipt(report({ seats: [seat("cursor", "complete"), seat("codex", "complete"), unavailable] }), "complete", ".openqodex/reviews/x", undefined, set);
    expect(standIn.reviewer_policy).not.toBe(reviewerPolicy(set));
    expect(checkPush({ currentChangeId: "c1", receipt: standIn, config: set }).message).toContain("has not reviewed this change under the current review.reviewers, review.side_by_side and review.reviewer_web");
    const plain = parseConfig(BASE).config;
    const single = gateReceipt(report({ completion: { reviewer: { driver: "cursor" } } as unknown as Report["completion"] }), "complete", ".openqodex/reviews/x", undefined, plain);
    expect(single.reviewer_policy).not.toBe(reviewerPolicy(plain));
    const named = gateReceipt(report({ seats: [seat("claude", "complete"), seat("codex", "complete")] }), "complete", ".openqodex/reviews/x", undefined, set);
    expect(named.reviewer_policy).toBe(reviewerPolicy(set));
  });
});
