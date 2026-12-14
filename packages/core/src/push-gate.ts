// What the push hooks decide before a `git push`. They never allow: an allow
// would skip the developer's own permission prompt for the push. They
// abstain (optionally with a note) or, only when block_on_severity is set,
// deny.
//
// The decision reads a gate receipt: the record `review` writes at the end
// of a run into the developer's own OpenQodex home, never the files under
// the repository's .openqodex/, which a branch can carry (the CLI reads and
// writes it, in receipts.ts).
import { createHash } from "node:crypto";
import { canonicalJson } from "./config.js";
import { countedSeverities, severityBreakdown } from "./render/common.js";
import { REVIEWER_SPECS, entryName } from "./reviewers.js";
import type { Config, PushDecision, PushReason, Report, ReviewModeName, Severity, Verdict } from "./types.js";

// The developer chooses what to fix, as the skill says.
const CHOOSE = 'Show the developer the findings and ask: "fix all, or tell me which?"';

// "complete" or "incomplete" for a review `review` ran with its own reviewer
// (its completion record decides); "legacy" for one finished with the older
// two-step protocol, which counts as reviewed and names the agent as the reviewer.
export type ReceiptKind = "complete" | "incomplete" | "legacy";

export type GateReceipt = {
  version: 1;
  change_id: string;
  kind: ReceiptKind;
  verdict: Verdict | null;
  block_on_severity: Severity | null;
  // The base the review measured from: the git pre-push hook measures each
  // pushed commit from it.
  base: { ref: string; sha: string };
  // The report.md path, relative to the repository.
  report: string;
  // The absolute path of report.html; absent in receipts written before it
  // existed, whose messages name `report`.
  html?: string;
  // The counted findings by severity, or null for none.
  counts: string | null;
  // The first missing condition, with its first range when it is coverage.
  missing: string | null;
  written_at: string;
  // reviewerPolicy() of the config the review ran under; absent in receipts
  // written before reviewer lists, which keep the gate's old rule unless the
  // config has a side by side set.
  reviewer_policy?: string;
  // Side by side, when not every reviewer finished: how many did, of how
  // many asked. The push goes on, with a note.
  seats_finished?: number;
  seats_asked?: number;
  // The mode the review ran in (report.json `review_mode`); absent in
  // receipts written before modes and in legacy receipts, which keep the
  // gate's old rule.
  mode?: ReviewModeName;
};

// The project's reviewer policy: its review.reviewers, review.side_by_side
// and review.reviewer_web, hashed. None moves the change id (they live in
// .openqodex/), so a receipt carries it, and one reviewed under another
// policy does not count. The set joins the hash only when it is there, so
// every receipt written without one keeps its hash.
export function reviewerPolicy(config: Config): string {
  return createHash("sha256").update(canonicalJson({ reviewers: config.reviewers ?? [], web: config.reviewerWeb ?? true, ...(config.sideBySide ? { side_by_side: config.sideBySide } : {}) })).digest("hex");
}

// The reviewers that served `report`: each side by side seat that
// reviewed, by its tool or provider, else the one its completion record
// names. Empty when no reviewer served.
export function servedReviewers(report: Report): string[] {
  if (report.seats) return [...new Set(report.seats.filter((s) => s.status !== "unavailable").map((s) => s.name.split(":")[0]!))];
  const r = report.completion?.reviewer;
  if (r === null || r === undefined) return [];
  return ["driver" in r ? r.driver : (r.provider ?? r.model)];
}

// The reviewers `config` names: every entry of review.reviewers and
// review.side_by_side; with neither, every reviewer `auto` may start.
function namedReviewers(config: Config): Set<string> {
  const entries = [...(config.reviewers ?? []), ...(config.sideBySide ?? [])];
  return new Set(entries.length > 0 ? entries.map(entryName) : REVIEWER_SPECS.filter((s) => s.auto).map((s) => s.name));
}

// The policy a receipt carries. A review served by a reviewer the config
// does not name (a seat's stand-in or a fallback outside the lists) carries
// the hash of the reviewers that served instead of the project's policy, so
// it never counts at the push hooks: they ask for a review under the
// project's list. The run's flags are held to the project's settings
// before the receipt is written (review-run.ts); this holds what served.
function receiptPolicy(report: Report, config: Config): string {
  const served = servedReviewers(report);
  const named = namedReviewers(config);
  if (served.every((name) => named.has(name))) return reviewerPolicy(config);
  return createHash("sha256").update(canonicalJson({ unlisted: served })).digest("hex");
}

// The receipt of a finished run. `dir`: the run folder, relative to the
// repository. `html`: the absolute path of its report.html. `config`: the
// config the review ran under, for its reviewer policy.
export function gateReceipt(report: Report, kind: ReceiptKind, dir: string, html?: string, config?: Config): GateReceipt {
  const severities = countedSeverities(report);
  const missing = report.completion?.missing ?? [];
  const firstMissing = /^\d+ changed (?:range was|ranges were) not examined$/.test(missing[0] ?? "") ? missing.slice(0, 2).join("; ") : missing[0] ?? null;
  const finished = report.seats?.filter((s) => s.status === "complete").length ?? 0;
  const asked = report.seats?.length ?? 0;
  return {
    version: 1,
    change_id: report.change_id,
    kind,
    verdict: kind === "incomplete" ? null : report.verdict,
    block_on_severity: report.block_on_severity,
    base: { ref: report.base.ref, sha: report.base.sha },
    report: `${dir}/report.md`,
    ...(html !== undefined ? { html } : {}),
    counts: kind === "incomplete" || severities.length === 0 ? null : severityBreakdown(severities),
    missing: kind === "incomplete" ? firstMissing : null,
    written_at: new Date().toISOString(),
    ...(config !== undefined ? { reviewer_policy: receiptPolicy(report, config) } : {}),
    ...(finished < asked ? { seats_finished: finished, seats_asked: asked } : {}),
    ...(report.review_mode !== undefined ? { mode: report.review_mode.mode } : {}),
  };
}

// The lookup both push hooks make, for exactly the change being pushed. A
// complete passing review returns a crisp one-line pass message; a complete
// blocked one denies when block_on_severity is set; none asks for `openqodex
// review` (and denies when a threshold is set, so the agent reviews and
// retries); an incomplete record made under the current reviewer policy
// never blocks. A legacy receipt counts as reviewed, with one line saying it
// was done by the coding agent in use. `receipt`: the record of this change,
// else the newest record of the repository, else null.
export function checkPush(args: { currentChangeId: string; receipt: GateReceipt | null; config: Config; runner?: string }): PushDecision {
  const { currentChangeId, receipt, config } = args;
  const reviewCmd = `${args.runner ?? "openqodex"} review`;
  const reviewStep = `run ${reviewCmd}`;
  const threshold = config.blockOnSeverity;
  const sameId = receipt !== null && receipt.change_id === currentChangeId;
  // A record made under another reviewer list or reviewer_web does not
  // count, incomplete or not. One with no policy keeps the old rule, except
  // under a side by side set: it was written before the set, or never says
  // it ran under one.
  const policyOff = sameId && (receipt.reviewer_policy !== undefined || config.sideBySide !== undefined) && receipt.reviewer_policy !== reviewerPolicy(config);

  if (sameId && receipt.kind === "incomplete" && !policyOff) {
    return {
      decision: "abstain",
      reason: "incomplete",
      message: `OpenQodex: the last review of this change was incomplete${receipt.missing ? ` (${receipt.missing})` : ""}, so it does not block. To finish it, ${reviewStep}. Report: ${receipt.html ?? receipt.report}`,
    };
  }

  const sameChange = sameId && receipt.verdict !== null;
  // The config lives in .openqodex/, outside the change, so raising the
  // threshold does not move the change id: a review judged under another
  // threshold does not count once one is set.
  const otherRule = sameChange && threshold !== null && receipt.block_on_severity !== threshold;
  // Nor one that ran in another mode than review.stages sets: true requires
  // staged, false one-step, whatever --stages the review was given.
  const required = config.stages ? "staged" : "one-step";
  const otherMode = sameChange && receipt.mode !== undefined && receipt.mode !== required;
  const reviewed = sameChange && !otherRule && !policyOff && !otherMode;
  const earlier = receipt !== null && !sameId && receipt.kind !== "incomplete";
  const notReviewed = `OpenQodex has not reviewed this change${
    otherRule ? " under the current block_on_severity" : policyOff ? ` under the current ${config.sideBySide ? "review.reviewers, review.side_by_side" : "review.reviewers"} and review.reviewer_web` : otherMode ? ` under the current review.stages (the review ran ${receipt.mode}, and review.stages: ${config.stages} requires ${required})` : earlier ? " (the last review was of an earlier version)" : ""
  }`;

  if (!reviewed || receipt === null) {
    const reason: PushReason = otherRule || policyOff || otherMode ? "other_settings" : earlier ? "earlier_version" : "not_reviewed";
    if (!threshold) return { decision: "abstain", reason, message: `${notReviewed}. The push goes on. Run ${reviewCmd} to review it.` };
    return {
      decision: "deny",
      reason,
      message: `${notReviewed}. Push stopped (block_on_severity: ${threshold}). Run ${reviewCmd}, then push again.`,
    };
  }

  const legacy = receipt.kind === "legacy" ? " It was reviewed by the coding agent you are using." : "";
  if (threshold && receipt.verdict !== "passed") {
    // A receipt from before report.html keeps its message as it was.
    const message =
      receipt.html === undefined
        ? `OpenQodex blocks this push: the review of this change found ${receipt.counts ?? "findings"}, at or above ${threshold} (see ${receipt.report}). Fix them, ${reviewStep} again, then push.${legacy}`
        : `OpenQodex blocks this push: the review of this change found ${receipt.counts ?? "findings"}, at or above ${threshold}. See ${receipt.html}. ${CHOOSE} Fix only the findings they name, ${reviewStep} again, show the new receipt, then push.${legacy}`;
    return { decision: "deny", reason: "blocked_findings", message };
  }
  if (receipt.kind === "legacy") {
    return { decision: "abstain", reason: "reviewed", message: `OpenQodex review of this change: ${receipt.counts ?? "no findings"}. Report: ${receipt.html ?? receipt.report}.${legacy}` };
  }
  // Side by side: a review is complete once one reviewer finished, so a
  // reviewer that did not finish is said, never blocking.
  if (receipt.seats_asked !== undefined) return { decision: "abstain", reason: "reviewed", message: `OpenQodex: ${receipt.seats_finished ?? 0} of ${receipt.seats_asked} reviewers finished this review. The push goes on.` };
  const summary = receipt.counts === null ? "0 findings" : receipt.counts;
  return { decision: "abstain", reason: "reviewed", message: `OpenQodex: push checked. Reviewed, ${summary}.` };
}
