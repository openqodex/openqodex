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
import { atOrAbove, severityRank } from "./severity.js";
import type { Change, Config, PushDecision, PushReason, Report, ReviewModeName, ScannerSource, Severity, Verdict } from "./types.js";

// The developer chooses what to fix, as the skill says.
const CHOOSE = 'Show the developer the findings and ask: "fix all, or tell me which?"';

// "complete" or "incomplete" for a review `review` ran with its own reviewer
// (its completion record decides); "legacy" for one finished with the older
// two-step protocol, which counts as reviewed and names the agent as the reviewer.
export type ReceiptKind = "complete" | "incomplete" | "legacy";

export type ReviewedEntry = {
  path: string;
  mode: string;
  blob: string | null;
  untracked?: boolean;
  excluded?: boolean;
  max_severity?: Severity | null;
};

export type PushedEntry = {
  path: string;
  mode: string;
  blob: string | null;
};

export type ReviewPolicyInstructions =
  | string
  | null
  | {
      instructionsHash?: string | null;
      owners?: string;
      instructionFiles?: readonly { path: string; raw?: string; text?: string; sha256?: string | null }[];
      only?: readonly ScannerSource[];
      skip?: readonly ScannerSource[];
    };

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
  // reviewPolicyHash() binding reviewer policy, paths.exclude, disabledRules,
  // severityThreshold, scanner selection/config, and instruction files.
  policy_hash?: string;
  // OpenQodex runtime version that wrote this receipt; absent in older receipts.
  tool_version?: string;
  // Side by side, when not every reviewer finished: how many did, of how
  // many asked. The push goes on, with a note.
  seats_finished?: number;
  seats_asked?: number;
  // The mode the review ran in (report.json `review_mode`); absent in
  // receipts written before modes and in legacy receipts, which keep the
  // gate's old rule.
  mode?: ReviewModeName;
  // Canonical path entries observed in the reviewed change, with per-file
  // max severity from counted findings and unchecked scanner candidates.
  // Omitted when serializing it would exceed the 64 KB receipt cap.
  reviewed_entries?: ReviewedEntry[];
  // Incomplete receipts only: whether rerunning the review with the same
  // inputs may finish it. Absent on complete/legacy receipts and older
  // incomplete receipts written before this field existed.
  retryable?: boolean;
};

// The project's reviewer policy: its review.reviewers, review.side_by_side
// and review.reviewer_web, hashed. None moves the change id (they live in
// .openqodex/), so a receipt carries it, and one reviewed under another
// policy does not count. The set joins the hash only when it is there, so
// every receipt written without one keeps its hash.
export function reviewerPolicy(config: Config): string {
  return createHash("sha256").update(canonicalJson({ reviewers: config.reviewers ?? [], web: config.reviewerWeb ?? true, ...(config.sideBySide ? { side_by_side: config.sideBySide } : {}) })).digest("hex");
}

function normalizePolicyInstructions(input?: ReviewPolicyInstructions): {
  instructionsHash: string | null;
  only: string[];
  skip: string[];
} {
  if (input === undefined || input === null) return { instructionsHash: null, only: [], skip: [] };
  if (typeof input === "string") return { instructionsHash: input, only: [], skip: [] };
  let hash: string | null = input.instructionsHash ?? null;
  if (input.instructionsHash === undefined && (input.owners !== undefined || input.instructionFiles !== undefined)) {
    const owners = input.owners ?? "";
    const files = (input.instructionFiles ?? []).map((f) => [f.path, f.sha256 ?? f.raw ?? f.text ?? ""] as const);
    hash =
      files.length === 0
        ? owners === ""
          ? null
          : createHash("sha256").update(owners).digest("hex")
        : createHash("sha256").update(JSON.stringify([owners, ...files])).digest("hex");
  }
  return {
    instructionsHash: hash,
    only: [...new Set(input.only ?? [])].sort(),
    skip: [...new Set(input.skip ?? [])].sort(),
  };
}

// Deterministic hash of the full review policy so a narrower review (extra
// paths.exclude, disabled rules, skipped scanners, looser threshold, or
// different instruction files) cannot satisfy a stricter repo policy at push.
export function reviewPolicyHash(config: Config, instructions?: ReviewPolicyInstructions, reviewerPolicyOverride?: string): string {
  const norm = normalizePolicyInstructions(instructions);
  return createHash("sha256")
    .update(
      canonicalJson({
        reviewer_policy: reviewerPolicyOverride ?? reviewerPolicy(config),
        exclude: [...config.exclude].sort(),
        disabled_rules: [...config.disabledRules].sort(),
        severity_threshold: config.severityThreshold,
        include_fixtures: config.includeFixtures,
        disabled_scanners: [...config.disabledScanners].sort(),
        custom_scanners: config.custom,
        instructions_files: [...(config.instructionsFiles ?? [])].sort(),
        instructions_hash: norm.instructionsHash,
        ...(config.deep === true ? { deep: true } : {}),
        ...(norm.only.length > 0 ? { only: norm.only } : {}),
        ...(norm.skip.length > 0 ? { skip: norm.skip } : {}),
      }),
    )
    .digest("hex");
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

function buildReviewedEntries(change: Pick<Change, "entries">, report: Report): ReviewedEntry[] | undefined {
  if (!change.entries) return undefined;
  const maxByPath = new Map<string, Severity>();
  const bump = (path: string, sev: Severity) => {
    const prev = maxByPath.get(path);
    if (prev === undefined || severityRank(sev) > severityRank(prev)) maxByPath.set(path, sev);
  };
  for (const f of report.findings ?? []) bump(f.file_path, f.severity);
  for (const c of report.not_reviewed ?? []) bump(c.filePath, c.reviewSeverity);
  return change.entries.map((e) => {
    const sev = maxByPath.get(e.path) ?? null;
    return {
      path: e.path,
      mode: e.mode,
      blob: e.blob,
      ...(e.untracked ? { untracked: true } : {}),
      ...(e.excluded ? { excluded: true } : {}),
      ...(sev !== null ? { max_severity: sev } : {}),
    };
  });
}

const NON_RETRYABLE_MISSING = [
  /^(?:the second reviewer: )?budget refused before |^the budget refused/,
  /secret the scanners found/,
  /MAX_BRIEF_BYTES/,
  /^no reviewer process was started by openqodex$/,
  /^the snapshot changed while the reviewer read it$/,
  /^the reviewer (?:read outside the snapshot|used a tool it was not given|asked for a path outside the review's scopes|returned a tool call the brain did not define|left its boundary)/,
];

function isIncompleteRetryable(report: Report): boolean | undefined {
  const c = report.completion;
  if (c === undefined) return undefined;
  if (c.boundary === true) return false;
  if (c.snapshot !== undefined && (c.snapshot.after === null || c.snapshot.after !== c.snapshot.before)) return false;
  if (c.reviewer === null) return false;
  if (report.seats?.some((s) => s.status === "boundary")) return false;
  if (c.contract === "openqodex-model-review-1") {
    if (Array.isArray(c.attempts) && c.attempts.some((a) => a.outcome === "refused" && !a.optional)) return false;
    if (Array.isArray(c.second?.attempts) && c.second.attempts.some((a) => a.outcome === "refused" && !a.optional)) return false;
  }
  if (c.coverage?.unread?.some((h) => Boolean(h.note))) return false;
  for (const line of c.missing ?? []) {
    if (NON_RETRYABLE_MISSING.some((re) => re.test(line))) return false;
  }
  return true;
}

// The receipt of a finished run. `dir`: the run folder, relative to the
// repository. `html`: the absolute path of its report.html. `config`: the
// config the review ran under, for its reviewer and review policy hashes.
export function gateReceipt(
  report: Report,
  kind: ReceiptKind,
  dir: string,
  html?: string,
  config?: Config,
  opts?: { change?: Pick<Change, "entries">; policyInstructions?: ReviewPolicyInstructions; toolVersion?: string; retryable?: boolean },
): GateReceipt {
  const severities = countedSeverities(report);
  const missing = report.completion?.missing ?? [];
  const finished = report.seats?.filter((s) => s.status === "complete").length ?? 0;
  const asked = report.seats?.length ?? 0;
  const rp = config !== undefined ? receiptPolicy(report, config) : undefined;
  const reviewedEntries = opts?.change ? buildReviewedEntries(opts.change, report) : undefined;
  const retryable = kind === "incomplete" ? (opts?.retryable ?? isIncompleteRetryable(report)) : undefined;
  const nonRetryableLine = retryable === false ? missing.find((line) => NON_RETRYABLE_MISSING.some((re) => re.test(line))) : undefined;
  const firstMissing =
    nonRetryableLine ??
    (/^\d+ changed (?:range was|ranges were) not examined$/.test(missing[0] ?? "") ? missing.slice(0, 2).join("; ") : missing[0] ?? null);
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
    ...(rp !== undefined ? { reviewer_policy: rp } : {}),
    // Omit policy_hash on incomplete receipts (which may stop before
    // instructions are loaded or run with partial flags) so push checks
    // report "the last review was incomplete" instead of a policy mismatch.
    ...(config !== undefined && kind !== "incomplete" ? { policy_hash: reviewPolicyHash(config, opts?.policyInstructions, rp) } : {}),
    ...(opts?.toolVersion !== undefined ? { tool_version: opts.toolVersion } : {}),
    ...(finished < asked ? { seats_finished: finished, seats_asked: asked } : {}),
    ...(report.review_mode !== undefined ? { mode: report.review_mode.mode } : {}),
    ...(reviewedEntries !== undefined ? { reviewed_entries: reviewedEntries } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
  };
}

// Returns the paths of currently untracked files in `change` that were already
// reviewed unchanged under the exact same review policy and OpenQodex version
// in the repository's most recent complete receipt matching both.
export function unchangedUntrackedPaths(args: {
  change: Pick<Change, "untrackedPaths" | "entries">;
  receipts: readonly GateReceipt[];
  policyHash: string;
  toolVersion: string;
}): Set<string> {
  const untracked = args.change.untrackedPaths ?? [];
  const entries = args.change.entries ?? [];
  if (untracked.length === 0 || entries.length === 0) return new Set();
  const prev = args.receipts.find(
    (r) =>
      r.kind === "complete" &&
      r.policy_hash === args.policyHash &&
      r.tool_version === args.toolVersion &&
      r.reviewed_entries !== undefined,
  );
  if (prev?.reviewed_entries === undefined) return new Set();
  const prevUntracked = new Map<string, ReviewedEntry>();
  for (const e of prev.reviewed_entries) {
    // Only skip clean unchanged untracked files: any file that carried a
    // finding (max_severity set) must stay in review until fixed, so a second
    // run never drops its severity and lets an unfixed file pass push check.
    if (e.untracked === true && e.blob !== null && (e.max_severity === undefined || e.max_severity === null)) {
      prevUntracked.set(e.path, e);
    }
  }
  if (prevUntracked.size === 0) return new Set();
  const untrackedSet = new Set(untracked);
  const unchanged = new Set<string>();
  for (const entry of entries) {
    if (!entry.untracked || entry.blob === null || !untrackedSet.has(entry.path)) continue;
    const match = prevUntracked.get(entry.path);
    if (match !== undefined && match.mode === entry.mode && match.blob === entry.blob) {
      unchanged.add(entry.path);
    }
  }
  return unchanged;
}

export type EntryMatchResult = {
  matchedPushed: ReviewedEntry[];
  leftoverUntracked: number;
};

// Matches pushed committed entries against a receipt's reviewed_entries.
// Every pushed entry (path, mode, blob) must appear identically in
// receipt.reviewed_entries. When `allowExtraTracked` is false (exact base
// match), every leftover entry in receipt.reviewed_entries not in the push
// must have untracked === true or excluded === true.
export function matchesReviewedEntries(
  receipt: GateReceipt,
  pushedEntries: readonly PushedEntry[],
  allowExtraTracked = false,
): EntryMatchResult | null {
  if (receipt.reviewed_entries === undefined) return null;
  const byPath = new Map(receipt.reviewed_entries.map((e) => [e.path, e]));
  const pushedPaths = new Set<string>();
  const matchedPushed: ReviewedEntry[] = [];
  for (const p of pushedEntries) {
    const r = byPath.get(p.path);
    if (r === undefined || r.mode !== p.mode || r.blob !== p.blob) return null;
    pushedPaths.add(p.path);
    matchedPushed.push(r);
  }
  let leftoverUntracked = 0;
  for (const r of receipt.reviewed_entries) {
    if (pushedPaths.has(r.path)) continue;
    if (r.untracked === true) {
      leftoverUntracked++;
      continue;
    }
    if (r.excluded === true) continue;
    if (!allowExtraTracked) return null;
  }
  return { matchedPushed, leftoverUntracked };
}

function highestSeverity(severities: readonly Severity[]): Severity {
  let best = severities[0]!;
  for (let i = 1; i < severities.length; i++) {
    if (severityRank(severities[i]!) > severityRank(best)) best = severities[i]!;
  }
  return best;
}

// The lookup both push hooks make, for exactly the change being pushed. A
// complete passing review returns a crisp one-line pass message; a complete
// blocked one denies when block_on_severity is set; none asks for `openqodex
// review` (and denies when a threshold is set, so the agent reviews and
// retries); an incomplete record made under the current reviewer policy
// never blocks. A legacy receipt counts as reviewed, with one line saying it
// was done by the coding agent in use. `receipt`: the record of this change,
// else the newest record of the repository, else null.
export function checkPush(args: {
  currentChangeId: string;
  receipt: GateReceipt | null;
  config: Config;
  runner?: string;
  policyHash?: string;
  pushedBaseSha?: string;
  pushedEntries?: readonly PushedEntry[];
  containingMatch?: boolean;
}): PushDecision {
  const { currentChangeId, receipt, config, policyHash, pushedBaseSha, pushedEntries, containingMatch } = args;
  const reviewCmd = `${args.runner ?? "openqodex"} review`;
  const reviewStep = `run ${reviewCmd}`;
  const threshold = config.blockOnSeverity;
  const sameId = receipt !== null && receipt.change_id === currentChangeId;
  const canMatchEntries =
    !sameId &&
    receipt !== null &&
    (receipt.kind === "complete" || receipt.kind === "incomplete") &&
    receipt.reviewed_entries !== undefined &&
    pushedEntries !== undefined &&
    (containingMatch === true || (pushedBaseSha !== undefined && receipt.base.sha === pushedBaseSha));
  const entryMatch = canMatchEntries ? matchesReviewedEntries(receipt, pushedEntries, containingMatch === true) : null;
  const contentMatches = sameId || entryMatch !== null;

  // A record made under another reviewer list or reviewer_web does not
  // count, incomplete or not. One with no policy keeps the old rule, except
  // under a side by side set: it was written before the set, or never says
  // it ran under one.
  const reviewerPolicyOff = receipt !== null && contentMatches && (receipt.reviewer_policy !== undefined || config.sideBySide !== undefined) && receipt.reviewer_policy !== reviewerPolicy(config);
  const fullPolicyOff = receipt !== null && contentMatches && policyHash !== undefined && receipt.policy_hash !== undefined && receipt.policy_hash !== policyHash;
  const policyOff = reviewerPolicyOff || fullPolicyOff;

  if (receipt !== null && contentMatches && receipt.kind === "incomplete" && !policyOff) {
    const nextStep =
      receipt.retryable === true
        ? `A rerun may help: ${reviewStep}.`
        : receipt.retryable === false
          ? "A rerun will not help until this is fixed."
          : `To finish it, ${reviewStep}.`;
    return {
      decision: "abstain",
      reason: "incomplete",
      message: `OpenQodex: the last review of this change was incomplete${receipt.missing ? ` (${receipt.missing})` : ""}, so it does not block. ${nextStep} Report: ${receipt.html ?? receipt.report}`,
    };
  }

  const sameChange = receipt !== null && contentMatches && receipt.verdict !== null;
  // The config lives in .openqodex/, outside the change, so raising the
  // threshold does not move the change id: a review judged under another
  // threshold does not count once one is set.
  const otherRule = receipt !== null && sameChange && threshold !== null && receipt.block_on_severity !== threshold;
  // Nor one that ran in another mode than review.stages sets: true requires
  // staged, false one-step, whatever --stages the review was given.
  const required = config.stages ? "staged" : "one-step";
  const otherMode = receipt !== null && sameChange && receipt.mode !== undefined && receipt.mode !== required;
  const reviewed = sameChange && !otherRule && !policyOff && !otherMode;
  const earlier = receipt !== null && !contentMatches && receipt.kind !== "incomplete";
  const notReviewed = `OpenQodex has not reviewed this change${
    otherRule
      ? " under the current block_on_severity"
      : reviewerPolicyOff
        ? ` under the current ${config.sideBySide ? "review.reviewers, review.side_by_side" : "review.reviewers"} and review.reviewer_web`
        : fullPolicyOff
          ? " under the current review policy (config, scanners, or instructions changed since the review)"
          : otherMode && receipt !== null
            ? ` under the current review.stages (the review ran ${receipt.mode}, and review.stages: ${config.stages} requires ${required})`
            : earlier
              ? " (the last review was of an earlier version)"
              : ""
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
  const pushedSeverities = entryMatch
    ? entryMatch.matchedPushed.map((e) => e.max_severity).filter((s): s is Severity => s !== undefined && s !== null)
    : null;
  const blocked =
    threshold !== null &&
    (entryMatch !== null
      ? pushedSeverities!.some((s) => atOrAbove(s, threshold))
      : receipt.verdict !== "passed");
  if (blocked) {
    const findingsText =
      entryMatch !== null && pushedSeverities!.length > 0
        ? `findings up to ${highestSeverity(pushedSeverities!)} on pushed files`
        : (receipt.counts ?? "findings");
    // A receipt from before report.html keeps its message as it was.
    const message =
      receipt.html === undefined
        ? `OpenQodex blocks this push: the review of this change found ${findingsText}, at or above ${threshold} (see ${receipt.report}). Fix them, ${reviewStep} again, then push.${legacy}`
        : `OpenQodex blocks this push: the review of this change found ${findingsText}, at or above ${threshold}. See ${receipt.html}. ${CHOOSE} Fix only the findings they name, ${reviewStep} again, show the new receipt, then push.${legacy}`;
    return { decision: "deny", reason: "blocked_findings", message };
  }
  if (receipt.kind === "legacy") {
    return { decision: "abstain", reason: "reviewed", message: `OpenQodex review of this change: ${receipt.counts ?? "no findings"}. Report: ${receipt.html ?? receipt.report}.${legacy}` };
  }
  // Side by side: a review is complete once one reviewer finished, so a
  // reviewer that did not finish is said, never blocking.
  if (receipt.seats_asked !== undefined) return { decision: "abstain", reason: "reviewed", message: `OpenQodex: ${receipt.seats_finished ?? 0} of ${receipt.seats_asked} reviewers finished this review. The push goes on.` };
  if (entryMatch !== null && entryMatch.leftoverUntracked > 0) {
    const n = entryMatch.leftoverUntracked;
    const summary =
      pushedSeverities!.length === 0
        ? "0 findings on pushed files"
        : `findings up to ${highestSeverity(pushedSeverities!)} on pushed files`;
    return {
      decision: "abstain",
      reason: "reviewed",
      message: `OpenQodex: push checked. Reviewed, ${summary} (${n} untracked ${n === 1 ? "file" : "files"} left out of this push).`,
    };
  }
  const summary = receipt.counts === null ? "0 findings" : receipt.counts;
  return { decision: "abstain", reason: "reviewed", message: `OpenQodex: push checked. Reviewed, ${summary}.` };
}
