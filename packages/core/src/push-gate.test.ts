// Ways the push gate could fail, written before the code:
// 1. It ever returns "allow".
// 2. With no block_on_severity it denies, or stays silent about an
//    unreviewed change.
// 3. It treats a review of an earlier version of the change as a review of
//    this change.
// 4. With block_on_severity set it lets a blocked or missing review through
//    without denying, or denies a passing review of this change.
// 5. Its message does not say what to run.
// 6. A review judged with no threshold, or another one, passes a push after
//    block_on_severity is set (the config is outside the change id).
// 7. An incomplete record of this change blocks a push, or passes without
//    saying the review did not finish, even with block_on_severity set.
// 8. A legacy receipt (the old two-step protocol) counts as a complete
//    record, or suddenly blocks a push the old version let through.
// 9. A complete passing review of this change is not silent.
// 10. A blocked or incomplete review names its report by a path relative to
//     the repository, which nobody can click, or names report.md where
//     report.html exists; or a receipt written before report.html existed no
//     longer gives its message.
// 11. A blocked push tells the agent to fix everything, where the developer
//     chooses what to fix.
// 12. An unread-only failure omits the first range from the push message.
// 13. A review made under another review.reviewers or review.reviewer_web
//     passes the push (neither moves the change id), or a receipt written
//     before reviewer lists stops passing.
// 14. A review that ran in another mode than review.stages sets passes the
//     push, so `review --stages one-step` gets past a staged repo's gate (or
//     a staged review past a one-step repo's); or a receipt written before
//     modes, or a legacy receipt, no longer gets the decision it got before.
// 15. Push-check messages print bare `openqodex review` instead of the passed
//     runner, say "before pushing" while the push continues, or exceed 20 words
//     per sentence on warn and block lines.
// 16. An incomplete review's push line fails to say whether rerunning can help,
//     or breaks older receipts that omit retryable.
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, parseConfig } from "./config.js";
import { finalizeReview } from "./finalize.js";
import { checkPush, gateReceipt, reviewPolicyHash, unchangedUntrackedPaths } from "./push-gate.js";
import { makeChange, makeConfig, makeManifest, makeScan, makeSubmission } from "./test-fixtures.js";
import type { GateReceipt } from "./push-gate.js";
import type { Report } from "./types.js";

const change = makeChange();

const DIR = ".openqodex/reviews/x";

function judged(blockOn: "critical" | null): Report {
  return finalizeReview({
    change,
    scan: makeScan(),
    manifest: makeManifest(change),
    config: makeConfig({ blockOnSeverity: blockOn }),
    submission: makeSubmission(),
  });
}

const HTML = "/abs/repo/.openqodex/reviews/x/report.html";
const complete = (blockOn: "critical" | null): GateReceipt => gateReceipt(judged(blockOn), "complete", DIR, HTML);
const legacy = (blockOn: "critical" | null): GateReceipt => gateReceipt(judged(blockOn), "legacy", DIR);
function incomplete(): GateReceipt {
  const report: Report = { ...judged(null), verdict: "incomplete", findings: [], completion: { status: "incomplete", missing: ["the reviewer timed out and was stopped"] } as unknown as Report["completion"] };
  return gateReceipt(report, "incomplete", DIR);
}

describe("checkPush", () => {
  it("9. returns reason reviewed and a crisp pass line for a complete passing review of this change", () => {
    const clean = { ...complete(null), counts: null };
    expect(checkPush({ currentChangeId: change.id, receipt: clean, config: makeConfig() })).toEqual({
      decision: "abstain",
      reason: "reviewed",
      message: "OpenQodex: push checked. Reviewed, 0 findings.",
    });
    const withFindings = complete(null);
    expect(withFindings.counts).not.toBeNull();
    expect(checkPush({ currentChangeId: change.id, receipt: withFindings, config: makeConfig() })).toEqual({
      decision: "abstain",
      reason: "reviewed",
      message: `OpenQodex: push checked. Reviewed, ${withFindings.counts}.`,
    });
  });

  it("3. does not count a review of an earlier version", () => {
    const earlier = { ...complete(null), change_id: "0".repeat(64) };
    const d = checkPush({ currentChangeId: change.id, receipt: earlier, config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("earlier_version");
    expect(d.message).toContain("has not reviewed this change");
    const moved = checkPush({ currentChangeId: change.id, receipt: earlier, config: makeConfig() });
    expect(moved.reason).toBe("earlier_version");
    expect(moved.message).toContain("the last review was of an earlier version");
    const none = checkPush({ currentChangeId: change.id, receipt: null, config: makeConfig() });
    expect(none.decision).toBe("abstain");
    expect(none.reason).toBe("not_reviewed");
  });

  it("4, 5. denies a complete blocked review when block_on_severity is set, and says what to run", () => {
    const r = complete("critical");
    expect(r.verdict).toBe("blocked");
    const d = checkPush({ currentChangeId: change.id, receipt: r, config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("blocked_findings");
    expect(d.message).toContain("at or above critical");
    expect(d.message).toContain(HTML);
    expect(d.message).toContain("openqodex review");
  });

  it("10. names report.html by its absolute path, and a receipt from before report.html still gives today's message", () => {
    const blocked = checkPush({ currentChangeId: change.id, receipt: complete("critical"), config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(blocked.message).toContain(`See ${HTML}.`);
    expect(blocked.message).not.toContain("report.md");
    const old = { ...complete("critical") } as Partial<GateReceipt>;
    delete old.html;
    const before = checkPush({ currentChangeId: change.id, receipt: old as GateReceipt, config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(before.decision).toBe("deny");
    expect(before.message).toContain(`(see ${DIR}/report.md)`);
    const stopped = checkPush({ currentChangeId: change.id, receipt: { ...incomplete(), html: HTML }, config: makeConfig() });
    expect(stopped.message).toContain(`Report: ${HTML}`);
  });

  it("11. a blocked push asks the developer which findings to fix", () => {
    const d = checkPush({ currentChangeId: change.id, receipt: complete("critical"), config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(d.message).toContain("fix all, or tell me which?");
    expect(d.message).toContain("Fix only the findings they name");
    expect(d.message).not.toMatch(/Fix them,/);
  });

  it("4. abstains on a complete passing review of this change when block_on_severity is set", () => {
    const r = { ...complete(null), verdict: "passed" as const, block_on_severity: "critical" as const };
    expect(checkPush({ currentChangeId: change.id, receipt: r, config: makeConfig({ blockOnSeverity: "critical" }) })).toEqual({
      decision: "abstain",
      reason: "reviewed",
      message: `OpenQodex: push checked. Reviewed, ${r.counts ?? "0 findings"}.`,
    });
  });

  it("7. an incomplete record of this change never blocks, and says the review did not finish", () => {
    for (const blockOn of [null, "critical"] as const) {
      const d = checkPush({ currentChangeId: change.id, receipt: incomplete(), config: makeConfig({ blockOnSeverity: blockOn }) });
      expect(d.decision).toBe("abstain");
      expect(d.reason).toBe("incomplete");
      expect(d.message).toContain("incomplete");
      expect(d.message).toContain("the reviewer timed out");
      expect(d.message).toContain("openqodex review");
    }
  });

  it("8. a legacy receipt counts as reviewed, names the reviewing agent, and blocks only a blocked verdict", () => {
    const passing = { ...legacy(null), verdict: "passed" as const, block_on_severity: "critical" as const };
    const d = checkPush({ currentChangeId: change.id, receipt: passing, config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(d.decision).toBe("abstain");
    expect(d.message).toContain("reviewed by the coding agent you are using");
    const b = checkPush({ currentChangeId: change.id, receipt: legacy("critical"), config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(b.decision).toBe("deny");
    expect(b.message).toContain("reviewed by the coding agent you are using");
  });

  it("1. never allows", () => {
    for (const r of [legacy(null), complete(null), complete("critical"), incomplete(), null]) {
      for (const blockOn of [null, "critical"] as const) {
        const d = checkPush({ currentChangeId: change.id, receipt: r, config: makeConfig({ blockOnSeverity: blockOn }) });
        expect(["abstain", "deny"]).toContain(d.decision);
      }
    }
  });

  it("13. does not count a review made under another reviewer list or reviewer_web; an older receipt keeps its rule", () => {
    const listed = makeConfig({ blockOnSeverity: "critical", reviewers: [{ tool: "codex", model: "gpt-x" }] });
    const under = (config: ReturnType<typeof makeConfig>) => gateReceipt(judged("critical"), "complete", DIR, HTML, config);
    // The same policy: the review counts (and its finding blocks).
    expect(checkPush({ currentChangeId: change.id, receipt: under(listed), config: listed }).message).toContain("the review of this change found");
    for (const before of [makeConfig({ blockOnSeverity: "critical" }), { ...listed, reviewerWeb: false }, makeConfig({ blockOnSeverity: "critical", reviewers: [{ tool: "claude" }] })]) {
      const d = checkPush({ currentChangeId: change.id, receipt: under(before), config: listed });
      expect(d.decision).toBe("deny");
      expect(d.message).toContain("under the current review.reviewers and review.reviewer_web");
    }
    // Without a threshold it says so and does not block.
    const quiet = checkPush({ currentChangeId: change.id, receipt: under(makeConfig()), config: { ...listed, blockOnSeverity: null } });
    expect(quiet.decision).toBe("abstain");
    expect(quiet.message).toContain("under the current review.reviewers");
    // A receipt written before lists has no policy: the old rule holds.
    expect(checkPush({ currentChangeId: change.id, receipt: complete("critical"), config: listed }).message).toContain("the review of this change found");
  });

  it("6. denies a passing review made before block_on_severity was set", () => {
    const d = checkPush({ currentChangeId: change.id, receipt: complete(null), config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("other_settings");
    expect(d.message).toContain("under the current block_on_severity");
  });
});

describe("checkPush and the review mode", () => {
  const ran = (mode: "one-step" | "staged", blockOn: "major" | null): Report => ({ ...judged(null), verdict: "passed", block_on_severity: blockOn, review_mode: { mode, source: "flag", reason: null } });
  const receipt = (mode: "one-step" | "staged", blockOn: "major" | null, config = makeConfig({ blockOnSeverity: blockOn })): GateReceipt => gateReceipt(ran(mode, blockOn), "complete", DIR, HTML, config);

  it("14. the receipt records the mode that ran, and a report without one gives a receipt without one", () => {
    expect(receipt("one-step", null).mode).toBe("one-step");
    expect(receipt("staged", null).mode).toBe("staged");
    expect("mode" in complete(null)).toBe(false);
    expect("mode" in legacy(null)).toBe(false);
  });

  it("14. a one-step receipt in a repo with review.stages true is denied under a threshold, and abstains with the reason without one", () => {
    const staged = makeConfig({ blockOnSeverity: "major", stages: true });
    const denied = checkPush({ currentChangeId: change.id, receipt: receipt("one-step", "major", staged), config: staged });
    expect(denied.decision).toBe("deny");
    expect(denied.message).toContain("has not reviewed this change under the current review.stages (the review ran one-step, and review.stages: true requires staged)");
    expect(denied.message).toContain("block_on_severity: major");
    const quiet = makeConfig({ stages: true });
    const abstained = checkPush({ currentChangeId: change.id, receipt: receipt("one-step", null, quiet), config: quiet });
    expect(abstained.decision).toBe("abstain");
    expect(abstained.message).toContain("under the current review.stages");
    expect(abstained.message).toContain("The push goes on. Run openqodex review to review it.");
  });

  it("14. a staged receipt in a repo with review.stages false is refused", () => {
    const oneStep = makeConfig({ blockOnSeverity: "major", stages: false });
    const d = checkPush({ currentChangeId: change.id, receipt: receipt("staged", "major", oneStep), config: oneStep });
    expect(d.decision).toBe("deny");
    expect(d.message).toContain("(the review ran staged, and review.stages: false requires one-step)");
  });

  it("14. a receipt in the mode review.stages sets counts, in either mode", () => {
    for (const [mode, stages] of [["staged", true], ["one-step", false]] as const) {
      const config = makeConfig({ blockOnSeverity: "major", stages });
      const r = receipt(mode, "major", config);
      expect(checkPush({ currentChangeId: change.id, receipt: r, config })).toEqual({
        decision: "abstain",
        reason: "reviewed",
        message: `OpenQodex: push checked. Reviewed, ${r.counts ?? "0 findings"}.`,
      });
    }
  });

  it("14. a receipt without a mode and a legacy receipt get the decisions they got before modes, in either mode", () => {
    for (const stages of [true, false]) {
      // A complete passing review, judged under the same threshold: passes with vocal line.
      const passing = { ...complete(null), verdict: "passed" as const, block_on_severity: "critical" as const };
      expect(checkPush({ currentChangeId: change.id, receipt: passing, config: makeConfig({ blockOnSeverity: "critical", stages }) })).toEqual({
        decision: "abstain",
        reason: "reviewed",
        message: `OpenQodex: push checked. Reviewed, ${passing.counts ?? "0 findings"}.`,
      });
      // A complete blocked review: denied for its findings.
      const blocked = checkPush({ currentChangeId: change.id, receipt: complete("critical"), config: makeConfig({ blockOnSeverity: "critical", stages }) });
      expect(blocked.decision).toBe("deny");
      expect(blocked.message).toContain("the review of this change found");
      // A legacy passing review: counts, and names the coding agent.
      const legacyPass = { ...legacy(null), verdict: "passed" as const, block_on_severity: "critical" as const };
      const l = checkPush({ currentChangeId: change.id, receipt: legacyPass, config: makeConfig({ blockOnSeverity: "critical", stages }) });
      expect(l.decision).toBe("abstain");
      expect(l.message).toContain("reviewed by the coding agent you are using");
      expect(l.message).not.toContain("review.stages");
    }
  });
});

it("C3 fix 6. an unread-only push message names its heading and first range", () => {
  const report = { ...judged(null), verdict: "incomplete", completion: { status: "incomplete", missing: ["2 changed ranges were not examined", "a.py:4-5 (deletion a.py#0)", "b.py:6-7"] } } as Report;
  const receipt = gateReceipt(report, "incomplete", DIR);
  const result = checkPush({ currentChangeId: change.id, receipt, config: makeConfig() });
  expect(result.message).toContain("2 changed ranges were not examined; a.py:4-5 (deletion a.py#0)");
  expect(result.message).not.toContain("b.py:6-7");
});

it("15. uses the given runner in push-check messages, says the push goes on or stopped, and keeps sentences to 20 words", () => {
  const runner = "/Users/dev/.openqodex/bin/openqodex";
  const warnDecision = checkPush({ currentChangeId: change.id, receipt: null, config: makeConfig(), runner });
  expect(warnDecision.decision).toBe("abstain");
  expect(warnDecision.message).toContain("The push goes on.");
  expect(warnDecision.message).toContain(`Run ${runner} review to review it.`);
  expect(warnDecision.message).not.toContain("before pushing");

  const blockDecision = checkPush({ currentChangeId: change.id, receipt: null, config: makeConfig({ blockOnSeverity: "major" }), runner });
  expect(blockDecision.decision).toBe("deny");
  expect(blockDecision.message).toContain("Push stopped (block_on_severity: major).");
  expect(blockDecision.message).toContain(`Run ${runner} review, then push again.`);

  const blockedFindings = checkPush({ currentChangeId: change.id, receipt: complete("critical"), config: makeConfig({ blockOnSeverity: "critical" }), runner });
  expect(blockedFindings.message).toContain(`run ${runner} review again`);

  const inc = checkPush({ currentChangeId: change.id, receipt: incomplete(), config: makeConfig(), runner });
  expect(inc.message).toContain(`run ${runner} review.`);

  for (const msg of [warnDecision.message!, blockDecision.message!]) {
    for (const sentence of msg.split(/(?<=\.)\s+/).filter(Boolean)) {
      const words = sentence.trim().split(/\s+/);
      expect(words.length, sentence).toBeLessThanOrEqual(20);
    }
  }
});

describe("16. incomplete review retryability in receipts and push messages", () => {
  const incompleteWith = (completion: Record<string, unknown>): GateReceipt =>
    gateReceipt(
      { ...judged(null), verdict: "incomplete", findings: [], completion: { status: "incomplete", ...completion } as unknown as Report["completion"] },
      "incomplete",
      DIR,
      HTML,
    );

  it("records retryable: true for retryable causes, omits it on complete/legacy receipts, and says a rerun may help", () => {
    expect("retryable" in complete(null)).toBe(false);
    expect("retryable" in legacy(null)).toBe(false);

    const timedOut = incompleteWith({ missing: ["the reviewer timed out and was stopped"] });
    expect(timedOut.retryable).toBe(true);
    const d = checkPush({ currentChangeId: change.id, receipt: timedOut, config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(d.decision).toBe("abstain");
    expect(d.reason).toBe("incomplete");
    expect(d.message).toContain("A rerun may help: run openqodex review.");
    expect(d.message).toContain(`Report: ${HTML}`);
    expect(d.message).not.toMatch(/[\u2014!]/);
    const sentences = d.message!.split(/(?<=\.)\s+/).filter(Boolean);
    expect(sentences[1]!.trim().split(/\s+/).length, sentences[1]).toBeLessThanOrEqual(20);
  });

  it("records retryable: false for non-retryable causes and says a rerun will not help until fixed", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["boundary_breach", { boundary: true, missing: ["the reviewer left its boundary"] }],
      ["snapshot_changed", { snapshot: { change_id: change.id, tree: null, before: "a", after: "b" }, missing: ["the snapshot changed while the reviewer read it"] }],
      ["budget_refused", { missing: ["budget refused before finder call 1"] }],
      ["brief_too_big", { missing: ["its rendered brief exceeds MAX_BRIEF_BYTES"] }],
      ["brief_too_big_unread_note", { coverage: { hunks: 1, covered: 0, unread: [{ path: "a.ts", start: 1, end: 2, deletion: false, note: "too big" }], files_read: [], files_not_read: [] }, missing: ["1 changed range was not examined"] }],
      ["secret_in_change", { missing: ["a secret the scanners found was in a changed line"] }],
      ["reviewer_unavailable", { reviewer: null, missing: ["no reviewer process was started by openqodex"] }],
    ];
    for (const [label, comp] of cases) {
      const receipt = incompleteWith(comp);
      expect(receipt.retryable, label).toBe(false);
      const d = checkPush({ currentChangeId: change.id, receipt, config: makeConfig({ blockOnSeverity: "critical" }) });
      expect(d.decision, label).toBe("abstain");
      expect(d.reason, label).toBe("incomplete");
      expect(d.message, label).toContain("A rerun will not help until this is fixed.");
      expect(d.message, label).not.toContain("A rerun may help");
      expect(d.message, label).toContain(`Report: ${HTML}`);
      expect(d.message, label).not.toMatch(/[\u2014!]/);
      const sentences = d.message!.split(/(?<=\.)\s+/).filter(Boolean);
      expect(sentences[1]!.trim().split(/\s+/).length, `${label}: ${sentences[1]}`).toBeLessThanOrEqual(20);
    }
  });

  it("names the first non-retryable cause in receipt.missing when a retryable line came earlier", () => {
    const receipt = incompleteWith({
      missing: ["the reviewer timed out and was stopped", "budget refused before finder call 2"],
    });
    expect(receipt.retryable).toBe(false);
    expect(receipt.missing).toBe("budget refused before finder call 2");
    const d = checkPush({ currentChangeId: change.id, receipt, config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(d.message).toContain("budget refused before finder call 2");
    expect(d.message).toContain("A rerun will not help until this is fixed.");
  });

  it("keeps backwards compatibility for older incomplete receipts without a retryable field", () => {
    const legacyIncomplete = { ...incomplete() };
    delete legacyIncomplete.retryable;
    const d = checkPush({ currentChangeId: change.id, receipt: legacyIncomplete, config: makeConfig({ blockOnSeverity: "critical" }) });
    expect(d.decision).toBe("abstain");
    expect(d.reason).toBe("incomplete");
    expect(d.message).toContain("was incomplete");
    expect(d.message).toContain("To finish it, run openqodex review.");
    expect(d.message).not.toContain("A rerun may help");
    expect(d.message).not.toContain("A rerun will not help");
  });
});

describe("reviewPolicyHash and reviewed_entries push matching", () => {
  it("reviewPolicyHash binds exclude, disabledRules, severityThreshold, scanners, custom scanners, and instructions", () => {
    const base = makeConfig();
    const h0 = reviewPolicyHash(base);
    expect(h0).toBe(reviewPolicyHash(makeConfig()));
    expect(reviewPolicyHash(makeConfig({ exclude: ["dist/**"] }))).not.toBe(h0);
    expect(reviewPolicyHash(makeConfig({ disabledRules: ["ruff:E501"] }))).not.toBe(h0);
    expect(reviewPolicyHash(makeConfig({ severityThreshold: "major" }))).not.toBe(h0);
    expect(reviewPolicyHash(makeConfig({ disabledScanners: ["semgrep"] }))).not.toBe(h0);
    expect(reviewPolicyHash(makeConfig({ instructionsFiles: ["AGENTS.md"] }))).not.toBe(h0);
    expect(reviewPolicyHash(base, { instructionsHash: "abc123" })).not.toBe(h0);
    expect(reviewPolicyHash(base, { skip: ["semgrep"] })).not.toBe(h0);
    expect(reviewPolicyHash(base, { only: ["oxlint"] })).not.toBe(h0);
    expect(reviewPolicyHash(makeConfig({ deep: true }))).not.toBe(h0);
    const defaultHash = reviewPolicyHash(DEFAULT_CONFIG);
    expect(reviewPolicyHash(parseConfig("").config)).toBe(defaultHash);
    expect(reviewPolicyHash(parseConfig("review:\n  deep: false\n").config)).toBe(defaultHash);
    expect(reviewPolicyHash(parseConfig("review:\n  deep: true\n").config)).not.toBe(defaultHash);
  });

  it("toggling review.deep invalidates push receipts in both directions", () => {
    const standard = makeConfig({ blockOnSeverity: "major" });
    const deep = makeConfig({ blockOnSeverity: "major", deep: true });
    const passing = { ...judged(null), verdict: "passed" as const, block_on_severity: "major" as const, review_mode: { mode: "staged" as const, source: "config" as const, reason: null } };
    const standardReceipt = gateReceipt(passing, "complete", DIR, HTML, standard);
    const deepReceipt = gateReceipt(passing, "complete", DIR, HTML, deep);

    expect(
      checkPush({ currentChangeId: change.id, receipt: standardReceipt, config: standard, policyHash: reviewPolicyHash(standard) }),
    ).toMatchObject({ decision: "abstain", reason: "reviewed" });
    expect(
      checkPush({ currentChangeId: change.id, receipt: deepReceipt, config: deep, policyHash: reviewPolicyHash(deep) }),
    ).toMatchObject({ decision: "abstain", reason: "reviewed" });

    const offToOn = checkPush({ currentChangeId: change.id, receipt: standardReceipt, config: deep, policyHash: reviewPolicyHash(deep) });
    expect(offToOn.decision).toBe("deny");
    expect(offToOn.reason).toBe("other_settings");
    expect(offToOn.message).toContain("under the current review policy");

    const onToOff = checkPush({ currentChangeId: change.id, receipt: deepReceipt, config: standard, policyHash: reviewPolicyHash(standard) });
    expect(onToOff.decision).toBe("deny");
    expect(onToOff.reason).toBe("other_settings");
    expect(onToOff.message).toContain("under the current review policy");
  });

  it("matches a commit push despite leftover untracked or excluded files, notes untracked leftovers, and scopes blocking to pushed files", () => {
    const cfg = makeConfig({ blockOnSeverity: "major" });
    const policyHash = reviewPolicyHash(cfg);
    const baseSha = change.baseSha;
    const pushedEntry = { path: "app/search.py", mode: "100644", blob: "a".repeat(40) };
    const untrackedScratch = { path: "scratch.py", mode: "100644", blob: "b".repeat(40), untracked: true };
    const excludedGen = { path: "dist/bundle.js", mode: "100644", blob: "c".repeat(40), excluded: true };
    const cleanReport: Report = {
      ...judged(null),
      verdict: "blocked",
      block_on_severity: "major",
      findings: [
        {
          origin: "agent",
          severity: "major",
          category: "bug",
          confidence: 0.9,
          file_path: "scratch.py",
          line_number: 1,
          line_end: 1,
          title: "Scratch bug",
          description: "Scratch bug.",
          suggested_change: null,
          source: null,
          candidate: null,
          notes: [],
        },
      ],
      not_reviewed: [],
    };
    const receipt = gateReceipt(cleanReport, "complete", DIR, HTML, cfg, {
      change: { entries: [pushedEntry, untrackedScratch, excludedGen] },
    });
    expect(receipt.policy_hash).toBe(policyHash);
    expect(receipt.reviewed_entries).toHaveLength(3);

    // Pushing only app/search.py: Major in untracked scratch.py must NOT block.
    const pass = checkPush({
      currentChangeId: "f".repeat(64),
      receipt,
      config: cfg,
      policyHash,
      pushedBaseSha: baseSha,
      pushedEntries: [pushedEntry],
    });
    expect(pass.decision).toBe("abstain");
    expect(pass.reason).toBe("reviewed");
    expect(pass.message).toContain("0 findings on pushed files");
    expect(pass.message).toContain("1 untracked file left out of this push");

    // Once scratch.py IS committed and pushed, its Major finding MUST block.
    const blocked = checkPush({
      currentChangeId: "f".repeat(64),
      receipt,
      config: cfg,
      policyHash,
      pushedBaseSha: baseSha,
      pushedEntries: [pushedEntry, { path: "scratch.py", mode: "100644", blob: "b".repeat(40) }],
    });
    expect(blocked.decision).toBe("deny");
    expect(blocked.reason).toBe("blocked_findings");

    // Later edit to tracked app/search.py (different blob) must NOT match.
    const edited = checkPush({
      currentChangeId: "f".repeat(64),
      receipt,
      config: cfg,
      policyHash,
      pushedBaseSha: baseSha,
      pushedEntries: [{ path: "app/search.py", mode: "100644", blob: "d".repeat(40) }],
    });
    expect(edited.decision).toBe("deny");
    expect(edited.reason).toBe("earlier_version");

    // Policy mismatch on matching entries reports other_settings clearly.
    const stricter = makeConfig({ blockOnSeverity: "major", disabledRules: [] });
    const policyMismatch = checkPush({
      currentChangeId: "f".repeat(64),
      receipt,
      config: stricter,
      policyHash: reviewPolicyHash(stricter, { instructionsHash: "changed" }),
      pushedBaseSha: baseSha,
      pushedEntries: [pushedEntry],
    });
    expect(policyMismatch.decision).toBe("deny");
    expect(policyMismatch.reason).toBe("other_settings");
    expect(policyMismatch.message).toContain("under the current review policy");
  });

  it("unchangedUntrackedPaths matches only complete receipts with identical policy, tool version, and blob", () => {
    const cfg = makeConfig({ blockOnSeverity: "major" });
    const policyHash = reviewPolicyHash(cfg, { instructionsHash: "ih1" });
    const untrackedEntry = { path: "scratch.ts", mode: "100644", blob: "a".repeat(40), untracked: true };
    const trackedEntry = { path: "app/search.py", mode: "100644", blob: "b".repeat(40) };
    const cleanReport: Report = { ...judged("critical"), verdict: "passed", findings: [], not_reviewed: [] };
    const receipt = gateReceipt(cleanReport, "complete", DIR, HTML, cfg, {
      change: { entries: [trackedEntry, untrackedEntry] },
      policyInstructions: { instructionsHash: "ih1" },
      toolVersion: "0.30.0",
    });
    expect(receipt.tool_version).toBe("0.30.0");

    const cur = { untrackedPaths: ["scratch.ts"], entries: [trackedEntry, untrackedEntry] };
    expect([...unchangedUntrackedPaths({ change: cur, receipts: [receipt], policyHash, toolVersion: "0.30.0" })]).toEqual(["scratch.ts"]);

    // 1 byte changed -> different blob -> must re-review.
    const edited = { untrackedPaths: ["scratch.ts"], entries: [trackedEntry, { ...untrackedEntry, blob: "c".repeat(40) }] };
    expect([...unchangedUntrackedPaths({ change: edited, receipts: [receipt], policyHash, toolVersion: "0.30.0" })]).toEqual([]);

    // Different policy hash -> must re-review.
    expect([...unchangedUntrackedPaths({ change: cur, receipts: [receipt], policyHash: "other-policy", toolVersion: "0.30.0" })]).toEqual([]);

    // Different OpenQodex version -> must re-review.
    expect([...unchangedUntrackedPaths({ change: cur, receipts: [receipt], policyHash, toolVersion: "0.31.0" })]).toEqual([]);

    // Incomplete receipt alone -> must re-review.
    const inc = { ...receipt, kind: "incomplete" as const };
    expect([...unchangedUntrackedPaths({ change: cur, receipts: [inc], policyHash, toolVersion: "0.30.0" })]).toEqual([]);

    // Untracked file that carried a Major finding in the earlier receipt -> must NOT be skipped
    // so a second run never drops its severity and lets committing+pushing it bypass block_on_severity.
    const baseReport = judged("critical");
    const majorReport: Report = {
      ...baseReport,
      verdict: "blocked",
      block_on_severity: "major",
      findings: [{ ...baseReport.findings[0]!, file_path: "scratch.ts", severity: "major" }],
      not_reviewed: [],
    };
    const majorReceipt = gateReceipt(majorReport, "complete", DIR, HTML, cfg, {
      change: { entries: [trackedEntry, untrackedEntry] },
      policyInstructions: { instructionsHash: "ih1" },
      toolVersion: "0.30.0",
    });
    expect(majorReceipt.reviewed_entries?.find((e) => e.path === "scratch.ts")?.max_severity).toBe("major");
    expect([...unchangedUntrackedPaths({ change: cur, receipts: [majorReceipt], policyHash, toolVersion: "0.30.0" })]).toEqual([]);
  });
});
