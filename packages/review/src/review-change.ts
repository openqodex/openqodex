// The one-run review, without the command around it:
//
//   prepare   the change, and a frozen snapshot of it made by the host's
//             snapshot maker: committed, uncommitted and untracked work
//             (or a target's head), links as plain files
//   scan      the scanners and the code graph, on the snapshot
//   redact    secrets the scanners found, in the snapshot copy only
//   review    a reviewer process a driver starts (agents/), given the brief,
//             reading the snapshot alone
//   check     the answer, by script, with at most two correction rounds;
//             coverage from the brief, the correction rounds and, for a
//             reviewer whose trace is complete, its reads
//   report    one standard report and the completion record
//   clean     the snapshot is removed, whatever happened
//
// runReviewCore takes plain values and the host's parts, and hands back the
// result. By itself it writes nothing under .openqodex/ or in the openqodex
// home, registers no signal handler, writes no process.env and prints
// nothing: every line goes to `onEvent`, and the host writes the run folder,
// the receipts and the records from the events and the result (the CLI's
// review-run.ts). What it makes on disk it makes through the host's parts:
// the snapshot through the snapshot maker, scanner installs through the tool
// resolver, the graph's kept build through the graph store.
import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  DEFAULT_CONFIG,
  MANIFEST_VERSION,
  MAX_DIFF_BYTES,
  MAX_UNIT_LENSES_BYTES,
  OpenQodexError,
  display,
  buildDisplay,
  buildExcerptDisplay,
  buildInventory,
  buildReviewerBrief,
  buildFindBrief,
  buildVerifyBrief,
  checkSubmission,
  REVIEWER_TOOLS,
  REVIEWER_WEB_TOOLS,
  changedHunks,
  cleanupDiffs,
  completionRecord,
  crossedBoundary,
  configHash,
  getChange,
  getTreeChange,
  getWholeRepo,
  matchesGlob,
  modelCoverage,
  singlePassModelCoverage,
  phaseClock,
  readCoverage,
  singlePassCoverage,
  stagedDiffCache,
  setFragmentSource,
  redactSecrets,
  requiredCandidates,
  otherPlaces,
  outsideFromScan,
  quoteAlternate,
  safeGit,
  STATE_DIR,
  selectLenses,
  selectLensesForUnit,
  verdictFor,
  resolveInstructionFiles,
  shortenedMissing,
  entryLabel,
  entryName,
  notSetUpLine,
  seatNames,
  passedLines,
  REVIEWER_SPECS,
  cloudHost,
  defaultReviewerEffort,
  hostReviewer,
  reviewerSpec,
  reviewerLabel,
  switchedLine,
} from "@openqodex/core";
import type {
  AnyCompletionRecord,
  SeatRecord,
  SeatStatus,
  BaseSource,
  Change,
  PassedReviewer,
  ReviewModeName,
  ReviewModeRecord,
  ReviewerEntry,
  SwitchedReviewer,
  ChangeScope,
  CompletionRecord,
  DeletionPoint,
  DiffCoverage,
  ModelCompletionRecord,
  Config,
  Display,
  ImpactSummary,
  ReviewUnit,
  InstructionFile,
  InstructionProvenance,
  LedgerRecord,
  PhaseClock,
  Report,
  ReportFinding,
  ResolveTool,
  ReviewerRecord,
  ReviewerSessionRecord,
  ReviewerSpec,
  RunManifest,
  RunTarget,
  ScanResult,
  ScannerSource,
  SelectedLens,
  SubmissionV2,
  TraceEntry,
  VerdictRecord,
  WholeRepo,
} from "@openqodex/core";
import { PacketCollision, PacketLeak, renderImpactBlock, writePacket } from "@openqodex/graph";
import type { Answer, Graph, GraphStore, Lease } from "@openqodex/graph";
import { createToolResolver, isSettingsFilePath } from "@openqodex/scanners";
import { meterSession } from "./agent-usage.js";
import { SILENCE_TIMED_OUT, SNAPSHOT_CHANGED, TIMED_OUT, cannotServe, startUnchecked } from "./agents/driver.js";
import type { Detected, ReviewerDriver, ReviewerSession, Turn } from "./agents/driver.js";
import { checkContext, guardIntent, useContext } from "./context.js";
import type { ContextItem } from "./context.js";
import { converse, deliverRanges, redactSnapshot } from "./conversation.js";
import type { Conversation, CorrectionRound, Speaker } from "./conversation.js";
import { DEFAULT_RETRY, modelSession, modelToolEntry, seatPace } from "./model-loop.js";
import type { ModelSession, RetryClassifier, RetryPolicy } from "./model-loop.js";
import { FLOW_BLOCK_BYTES, NEIGHBOURHOOD_BLOCK_BYTES, buildNeighbourhood, citedBlock, contractsBlock, renderFlowBlock, renderNeighbourhoodBlock } from "./neighbourhood.js";
import type { Neighbourhood } from "./neighbourhood.js";
import { SURFACE_BLOCK_BYTES, renderSurfaceBlock } from "./surfaces.js";
import { obligations, partBudget } from "./units.js";
import { planReview } from "./plan.js";
import type { ReviewPlan } from "./plan.js";
import { fileProgress, REVIEW_SESSIONS_CONCURRENCY, runStagedReview } from "./stages.js";
import type { CheckpointReviewer, StagedCheckpoint } from "./stages.js";
import { createSessionPool } from "./session-pool.js";
import type { SessionPool } from "./session-pool.js";
import { modelEvidence } from "./evidence.js";
import { modelRecord, modelReport, reviewRender } from "./model-record.js";
import { agentReviewer } from "./reviewer.js";
import type { Budget, Disposition, HostRetryOptions, IncompleteCause, IncompleteDetail, ModelReviewer, NeighbourhoodStatus, ResultFinding, ReviewChangeInput, ReviewChangeOptions, Reviewer, ReviewResult, ReviewStatus } from "./reviewer.js";
import { incompleteDetail, stoppedDetail } from "./outcome.js";
import type { StagedCause } from "./outcome.js";
import { disagreementsOf, mergeFindings, mergeSeats, possibleAfterSecond, runSecondReviewer, withSecondReviewer } from "./second.js";
import type { SecondRun } from "./second.js";
import { buildGraphRun, buildHotSpots, nothingToReviewLine, reviewScopeCountLine, reviewScopeLine, ruleCoverage, scanChange, wholeRepoLenses } from "./pipeline.js";
import type { GraphHost, PipelineResult, ScanHost } from "./pipeline.js";
import { decideIncremental } from "./incremental.js";
import type { IncrementalDecision, ReviewScope } from "./incremental.js";
import { MissingObjects } from "./materialize.js";
import { redactStored } from "./redact.js";
import { serverScope } from "./scoped.js";
import type { ScopedParts } from "./scoped.js";
import { admitted, withinScopes } from "./scopes.js";
import { fragmentSnapshotText, snapshotByteLines } from "./line-fragments.js";
import { INTERNAL_PREP_HOOK, runServerPrepInWorker } from "./prep-thread.js";
import type { InternalPrepHook, ServerPrepRunner } from "./prep-thread.js";
import { clearLineIndexes, hashSnapshot, hashSnapshotAsync, lineCounter, snapshotText } from "./snapshot.js";
import { TOOL_NAMES } from "./tools/index.js";
import type { ToolBox } from "./tools/index.js";
import { usageTotals } from "./usage.js";
import type { CallRecord, ModelReviewEvidence, ReviewerRole, ToolLogEntry, UsageTotals } from "./usage.js";

// A frozen copy of the state under review: `tree` is the folder the
// scanners and the reviewer read; `folder` holds it and whatever the maker
// keeps beside it.
export type Snapshot = { folder: string; tree: string };

// How the host makes and removes snapshots (on the laptop: git work trees
// under <openqodex home>/checkouts, the CLI's checkout.ts).
export type SnapshotMaker = {
  // A snapshot of commit `sha`; with `tree`, filled from that git tree, its
  // new objects read from `tree.objects` (the working state the change
  // source staged). `prefix` starts the folder's name.
  make(repoRoot: string, sha: string, prefix: string, tree?: { sha: string; objects: string; alternates: string }): Promise<Snapshot>;
  // For a target's snapshot: the developer's settings files in place of the
  // commit's own .openqodex folder.
  placeSettings(repoRoot: string, tree: string): void;
  // How many of `paths` the snapshot holds as Git LFS pointer files.
  lfsPaths(tree: string, paths: string[]): Promise<number>;
  remove(repoRoot: string, snapshot: Snapshot): Promise<void>;
  // The same at once and synchronously, for a signal handler that exits
  // right after it.
  removeNow(repoRoot: string, snapshot: Snapshot): void;
};

// A branch or a pull request the host resolved for `ReviewInputs.target`:
// its head, its base and their merge base, the lines it has to say, and
// `release`, which removes anything the host made to resolve it (the CLI's
// temporary ref of a fetched pull request head) once the scan is done.
// `pullRequest`: a pull request's title and body, when the host read them;
// they reach the brief as the author's stated intent, never the run target.
export type ResolvedTarget = { headSha: string; baseRef: string; baseSource: BaseSource; baseSha: string; mergeBase: string; notes: string[]; pullRequest?: PullRequestText | null; release(): Promise<void> };

// A pull request's own words, as the host read them.
export type PullRequestText = { title: string; body: string; url: string | null };

// What a host is asked for the author's stated intent, once the change and
// its target are known: the repository, the change's base, the branch or
// pull request reviewed (null for your own work) and its text, and the
// scope and scanner choice the review runs with.
export type IntentQuery = {
  repoRoot: string;
  baseSha: string;
  headSha: string;
  uncommittedEdits: boolean;
  target: RunTarget | null;
  pullRequest: PullRequestText | null;
  uncommitted: boolean;
  trackedOnly?: boolean;
  committed?: boolean;
  only?: ScannerSource[];
  skip?: ScannerSource[];
  deadlineAt?: number;
};
// The item to quote (kind "intent"), or null, and lines for the report
// (why the text was left out).
export type IntentAnswer = { item: ContextItem | null; notes: string[] };

export type ReviewInputs = {
  // The developer's repository: its git, its approvals.
  repoRoot: string;
  // The config in force, every override of the host already applied.
  config: Config;
  // Own work against a base, as the change source reads `scope`; with `all`
  // the whole repository; with `target` a branch or a pull request, which
  // `ReviewDeps.resolveTarget` resolves.
  scope: ChangeScope;
  all?: boolean;
  target?: string;
  // Files to review as they were before `init` wrote them (getChange overlay).
  overlay?: { path: string; content: string | null }[];
  only?: ScannerSource[];
  skip?: ScannerSource[];
  noGraph: boolean;
  // `auto` or one of REVIEWER_NAMES: when auto, the agent running the host
  // first, then the drivers in order; the first that can start reviews,
  // with its own default model. A list (a project's review.reviewers, or
  // one entry from --reviewer <tool>:<model>): tried top to bottom with
  // each entry's model and effort. An entry that cannot start here is
  // passed over with its reason; one whose model cannot serve (cannotServe:
  // a limit, a model this login does not have, an overloaded API) stops
  // every session of its run, and the whole reviewer phase starts again on
  // the next entry. A driver the list does not name is never started, and
  // a list used up ends the review unavailable, every entry's reason given.
  reviewer: string | readonly ReviewerEntry[];
  // True only when `reviewer` came directly from the project's own
  // review.reviewers list (no --reviewer, --config, --report-dir, or
  // side_by_side). Enables cloud auto-switch when no listed entry can start.
  projectList?: boolean;
  // Side by side (review.side_by_side, or --reviewer a,b): two or three
  // entries that each review the whole change at the same time, on their
  // own, their findings then joined (second.ts mergeSeats). `reviewer` is
  // then the pool of stand-ins: a seat whose entry cannot start or cannot
  // serve takes the first entry of the list that no seat holds or has
  // tried. Fewer than two entries, or a host model, is a review with one
  // reviewer, as before.
  sideBySide?: readonly ReviewerEntry[];
  // The reviewer gets its agent's web tools.
  web: boolean;
  // The deadline for the scan, the graph and every reviewer turn, fixed
  // this long after the reviewer is chosen and before anything is scanned.
  timeoutMs: number;
  // The deadline itself, on the run's clock, when the host fixed it before
  // any work (reviewChange, at its entry); it then replaces timeoutMs.
  deadlineAt?: number;
  // The line a review the deadline stopped prints and reports, in place of
  // TIMED_OUT: the CLI names the cap it hit and the flag that raises it.
  timedOut?: string;
  // The same for a staged finder stopped at its half of the time.
  findTimedOut?: string;
  // The version the run's manifest names.
  runtimeVersion: string;
  // The lowest confidence a finding may have, in the brief and in the
  // check; left out, the global floor (the laptop passes none).
  confidenceFloor?: number;
  // A host's context items (context.ts), quoted in the brief as data and
  // hashed into the manifest; the laptop passes none.
  context?: ContextItem[];
  // The review mode for this run: `one-step` or `staged`, or `auto` with
  // its rule's limits (resolveMode). It is decided once, before the staged
  // inventory is built, and recorded in report.json (`review_mode`); a
  // one-step primary agent review's answer may then tier observations. Left
  // out, config.stages decides, and the brief, the answer and the report
  // keep their shape.
  mode?: ReviewModeInput;
  // Shared pool cap for live staged reviewer sessions. Left unset in library
  // calls (defaults to 4); the CLI sets 3 on <= 8.5 GB laptops and 4 above.
  sessionConcurrency?: number;
  // Optional mid-review staged checkpoint for resuming completed units/batches.
  checkpoint?: StagedCheckpoint;
};

// The limits `auto` holds a change to before it picks one-step: changed
// lines (added plus deleted), the bytes of diff text the one-step brief
// carries, and the scanner candidates the review must answer.
export type AutoLimits = { lines: number; diffBytes: number; candidates: number };
// What `auto` holds a change to before it picks one-step: the size the
// benchmark measured, the diff text the one-step brief carries, and the
// most scanner candidates a one-step review answered well there.
export const AUTO_LIMITS: AutoLimits = { lines: 30, diffBytes: MAX_DIFF_BYTES, candidates: 15 };
export type ReviewModeInput = { pick: ReviewModeName; source: "config" | "flag" } | { pick: "auto"; limits: AutoLimits };

// The mode of one run: staged or not, its record for the report, and whether
// the one-step answer may tier observations. A whole-repository review is
// always one pass and records no mode; a model reviewer (the library's) keeps
// its untiered brief, which its second reviewer shares.
export function resolveMode(input: ReviewModeInput | undefined, args: { stages: boolean; whole: boolean; model: boolean; lines: number; diffBytes: number; diffFits: boolean; candidates: number }): { staged: boolean; record: ReviewModeRecord | null; tier: boolean } {
  if (input === undefined) return { staged: args.stages && !args.whole, record: null, tier: false };
  if (args.whole) return { staged: false, record: null, tier: false };
  if (input.pick !== "auto") return { staged: input.pick === "staged", record: { mode: input.pick, source: input.source, reason: null }, tier: input.pick === "one-step" && !args.model };
  const { limits } = input;
  const diffFits = args.diffFits && args.diffBytes <= limits.diffBytes;
  const oneStep = args.lines <= limits.lines && diffFits && args.candidates <= limits.candidates;
  const reason = { lines: args.lines, lines_limit: limits.lines, diff_fits: diffFits, diff_bytes_limit: limits.diffBytes, candidates: args.candidates, candidates_limit: limits.candidates };
  return { staged: !oneStep, record: { mode: oneStep ? "one-step" : "staged", source: "auto", reason }, tier: oneStep && !args.model };
}

// Every line and stage of a run, in the order they happen. The host acts on
// each at once (`onEvent` is called synchronously); one that throws stops
// the run there, the snapshot still removed.
export type ReviewEvent =
  // A stage line (the CLI prints it unless --quiet).
  | { type: "progress"; line: string }
  // A line shown whatever the verbosity (the CLI prints it always).
  | { type: "warning"; line: string }
  // The scan as the scanners left it, before its redaction (the CLI queues
  // its feedback offer for a scanner that failed).
  | { type: "scan"; scan: ScanResult }
  // The change and its redacted scan, as soon as both are known (the CLI
  // opens its run folder here). `secrets`: the raw matched secrets, in memory
  // only, for every redaction the host does itself.
  | { type: "prepared"; change: Change; scan: ScanResult; secrets: string[] }
  // The brief and what goes with it, before the reviewer starts.
  | { type: "brief"; manifest: RunManifest; scan: ScanResult; brief: string; impact: ImpactSummary }
  // `seat`, on this and every event below: side by side only, the place
  // (from 1) of the seat that made it. A run with one seat leaves it out.
  | { type: "staged-units"; units: ReviewUnit[]; seat?: number }
  | { type: "staged-brief"; role: ReviewerRole; brief: string; seat?: number }
  // The reviewer started. `kind` "keyed": a keyed provider, named by
  // `driver`, with its model as `version`.
  | { type: "started"; driver: string; version: string; pid: number | null; role?: ReviewerRole; seat?: number; kind?: "keyed" }
  // A list's entry could not serve, and the reviewer phase starts again on
  // the next entry: every session, round and answer so far is discarded.
  // `line` says which entry failed, why, and what comes next. Side by side,
  // only that seat starts again.
  | { type: "reviewer-restarted"; line: string; seat?: number }
  | { type: "session-ended"; session: ReviewerSessionRecord; seat?: number }
  // A correction round, as it is sent, redacted with the scan's secrets.
  | { type: "round"; round: CorrectionRound; seat?: number };

export type ReviewDeps = {
  // The drivers `auto` tries, in order, after the agent running the host.
  drivers: readonly ReviewerDriver[];
  snapshots: SnapshotMaker;
  // Where each scanner's binary comes from, and whether a missing one may
  // install and how long it is waited for.
  resolveTool: ResolveTool;
  // Resolves `ReviewInputs.target`, when there is one.
  resolveTarget: (spec: string) => Promise<ResolvedTarget>;
  // What the author says the change does (the CLI's intent.ts), asked once
  // for a change review, never for --all. Its item is checked and quoted
  // as every context item is; its notes go to the report and the warnings.
  intent?: (query: IntentQuery) => Promise<IntentAnswer>;
  // The code graph's kept store; left out, the graph is built in memory.
  graphStore?: () => Promise<{ store: GraphStore | null; refused?: string }>;
  // The owners' instructions for the brief, redacted with the scan's
  // secrets, and the hash of the owners' text and admitted raw files (null for none).
  instructions: (secrets: string[]) => { text: string; hash: string | null; from?: "host"; files?: InstructionFile[]; provenance?: InstructionProvenance[]; notes?: string[] } | Promise<{ text: string; hash: string | null; from?: "host"; files?: InstructionFile[]; provenance?: InstructionProvenance[]; notes?: string[] }>;
  onEvent: (event: ReviewEvent) => void;
  // Receives the run's result before the run cleans up (the graph's lease,
  // the snapshot), so the host writes and prints everything from it first:
  // a cleanup that fails afterwards (a folder in the snapshot that cannot be
  // written) then throws out of runReviewCore without losing the review.
  // What it throws stops the run there, the cleanup still done.
  onResult?: (result: ReviewCoreResult) => void | Promise<void>;
  // Called once, as soon as the deadline is fixed, with a synchronous stop:
  // it ends a running boundary check and the reviewer's process group and
  // removes the snapshot. A host's signal handler calls it before it exits.
  // After the run it does nothing.
  onStop?: (stop: () => void) => void;
  // The clock, epoch milliseconds; the deadline is on it. The drivers in
  // agents/ time their own stop on the system clock, so a host that uses
  // them passes Date.now.
  now: () => number;
  // A model reviewer the host supplies in place of the drivers
  // (reviewChange's server profile): the brain runs the conversation with
  // its own five tools and asks `budget` before every model call.
  // `second`: a model that reviews the change again after it (second.ts).
  // `retry`: opt-in per-call retry policy and host error classifier.
  model?: { reviewer: ModelReviewer; budget?: Budget; second?: ModelReviewer; retry?: { policy: RetryPolicy; classify: RetryClassifier } };
  // A list's keyed provider entry, resolved from the developer's machine
  // when the list reaches it (the command's providers.ts): its model, where
  // it sends the change, and whether this machine lets it take over from an
  // entry above it (rule 2.3). Left out (the library), a provider entry is
  // passed over as not set up.
  models?: (entry: { provider: string; model: string }) => KeyedResolution;
  // How a keyed seat's passing failures are retried (model-loop.ts); left
  // out, DEFAULT_RETRY. The library's own model is never retried.
  retry?: RetryPolicy;
  // The server review's scoped parts (scoped.ts): a target's change over the
  // admitted paths and the review's obligation (the delta of an incremental
  // review), base versions read through the scope check, and the graph's
  // inventory of the snapshot. Left out (the laptop), all is as before.
  scoped?: ScopedParts;
  // Where the scanners write (pipeline.ts ScanHost): left out, the laptop's
  // places; given, only under it.
  scratchRoot?: string;
  // Whether custom scanners from trust.json may run; server reviews pass "off".
  customScanners?: "approved" | "off";
  // The host state directory's tmp folder for retained patches.
  diffTempRoot?: string;
  // The run's phase clock (core's timings.ts), started when the host began
  // the run; left out, one started as the core starts, on `now`. The core
  // enters each phase as it runs it, and the report it makes carries the
  // reading (`timings`).
  clock?: PhaseClock;
  // Off-thread prep runner for the server profile (prep-thread.ts). Left out
  // on the laptop, where graph build, packet writing and neighbourhood run inline.
  serverPrep?: ServerPrepRunner;
  // Optional hook returning paths of currently untracked files already reviewed
  // unchanged under the same policy and OpenQodex version. Those files are still
  // scanned by deterministic scanners and recorded in the receipt, but omitted
  // from AI finder units and model briefs.
  unchangedUntracked?: (args: { change: Change; instructionsHash: string | null }) => ReadonlySet<string> | Promise<ReadonlySet<string>>;
};

export type ReviewCoreResult =
  // Nothing to review: the change is empty, or the repository has no files.
  // `lineless`: a model review's change has files but no line a reviewer
  // can read (binary files, renames or mode changes only).
  | { ended: "nothing"; lineless?: true }
  // No reviewer could start, or its boundary could not be shown for this
  // run: the scan's candidates stay unchecked.
  // `started`, `usage`, `sent_to`, and `keyless`: a list whose every entry
  // failed or was passed over after one had started; the calls those runs
  // made and the keyed hosts the change reached. `seats`: side by side,
  // every seat's own result, when no seat could review.
  | { ended: "unavailable"; reasons: string[]; change: Change; scan: ScanResult; secrets: string[]; started?: true; failedTools?: string[]; usage?: { calls: CallRecord[]; totals: UsageTotals }; sent_to?: string[]; keyless?: string[]; seats?: SeatRun[] }
  // The reviewer ran. `report` carries the completion record and says
  // incomplete when the record does; `display` is the code report.html shows.
  // `usage`: one record per round, from the driver's running totals.
  | {
      ended: "reviewed";
      report: Report;
      completion: CompletionRecord;
      display: Display;
      submission: unknown;
      trace: TraceEntry[];
      change: Change;
      secrets: string[];
      whole: boolean;
      target: RunTarget | null;
      usage: { calls: CallRecord[]; totals: UsageTotals };
      // Staged correction rounds in session order, after the live events.
      rounds?: CorrectionRound[];
      // Staged only: every candidate the verifiers were given, with its
      // verdict, reason and outcome (core's VerdictRecord).
      verdicts?: VerdictRecord[];
      // Staged only: every step of every candidate, in order.
      ledger?: LedgerRecord;
      context?: NonNullable<RunManifest["context"]>;
      // A staged review no finder or verifier answered: its summary is
      // written, but it gave no answer.
      unanswered?: true;
    }
  // A model reviewer ran (`ReviewDeps.model`). No agent completion record is
  // made for it: `report` is the checked report without one, and `evidence`
  // is what the model completion record is built from (model-record.ts).
  // `usage`: one record per model attempt, the second reviewer's included.
  // `rounds`: every correction round, the second reviewer's after the
  // primary's, as the "round" events carried them.
  // `second`: the second reviewer's run, when one ran. `context`: the context
  // items as the manifest lists them, when any were given. `neighbourhood`:
  // how the code around the change reached the briefs. `causes`: what the
  // staged review recorded about each part it could not finish. `ledger`:
  // staged only, every step of every candidate, in order.
  // `progress.paths`: the changed files this review was obliged to read
  // (the delta, for a delta review). `progress.unfinished`: those a staged
  // review did not finish (stages.ts fileProgress); null for a single pass,
  // whose files are finished only when the whole review is complete.
  | {
      ended: "model-reviewed";
      neighbourhood: NeighbourhoodStatus;
      causes: StagedCause[];
      progress: { paths: string[]; unfinished: string[] | null };
      report: Report;
      evidence: ModelReviewEvidence;
      submission: unknown;
      change: Change;
      scan: ScanResult;
      secrets: string[];
      usage: { calls: CallRecord[]; totals: UsageTotals };
      rounds: CorrectionRound[];
      ledger?: LedgerRecord;
      second?: SecondRun;
      context?: NonNullable<RunManifest["context"]>;
      // A list's keyed provider reviewed: where the change went. `passed`:
      // the list's entries passed over or failed before it, each with why.
      keyed?: KeyedWhere;
      passed?: PassedReviewer[];
      // A keyed review: the branch or pull request reviewed, or null.
      target?: RunTarget | null;
      unanswered?: true;
    }
  // Side by side: every seat's own result, in config order, and the merged
  // report, whose completion record is the lead seat's and whose `seats`
  // say how each seat ended. `usage`: every seat's calls, each with its
  // seat's name.
  | {
      ended: "side-by-side";
      report: Report;
      display: Display;
      change: Change;
      scan: ScanResult;
      secrets: string[];
      // Whether it reviewed the whole repository (--all).
      whole: boolean;
      target: RunTarget | null;
      usage: { calls: CallRecord[]; totals: UsageTotals };
      seats: SeatRun[];
      context?: NonNullable<RunManifest["context"]>;
    };

// One seat of a side by side review: its place from 1, the name it is
// shown by, how it ended, and its own result (null when no reviewer could
// start for it at all).
export type SeatRun = { seat: number; name: string; status: SeatStatus; lead: boolean; result: Exclude<ReviewCoreResult, { ended: "nothing" | "side-by-side" }> };

// A keyed provider entry as the host resolved it (ReviewDeps.models).
export type KeyedWhere = { provider: string; host: string; baseUrl: string; keyEnv: string | null };
export type KeyedResolution = ({ ok: true; reviewer: ModelReviewer; fallback: boolean } & Omit<KeyedWhere, "provider">) | { ok: false; reason: string };

// An agent reviewer that can start: its driver, and for a list its entry
// and the entry's place in the list.
type Picked = { driver: ReviewerDriver; version: string; bin: string; entry: ReviewerEntry | null; index: number };
// A list's keyed provider that can start: its model and where it sends.
type KeyedSeat = { keyed: KeyedWhere & { reviewer: ModelReviewer }; entry: ReviewerEntry; index: number };
// A seat of the reviewer phase: a login tool or a keyed model.
type Seat = Picked | KeyedSeat;
// A seat's result, before the run hands it to the host.
type SeatResult = Exclude<ReviewCoreResult, { ended: "nothing" | "side-by-side" }>;
type Chosen = (Seat & { passed: PassedReviewer[]; switched?: SwitchedReviewer }) | { unavailable: string[]; passed: PassedReviewer[] } | { model: NonNullable<ReviewDeps["model"]> };
// How a list's keyed entries are resolved, and whether the run reviews the
// whole repository, which a keyed provider cannot yet.
type KeyedPick = { models?: ReviewDeps["models"]; all: boolean };

// A reviewer session the run can stop.
type Live = { kill?(): void; close(): void | Promise<void> };

// The calls a seat's result made.
const usageOf = (r: Exclude<ReviewCoreResult, { ended: "nothing" | "side-by-side" }>): { calls: CallRecord[]; totals: UsageTotals } => (r.ended === "unavailable" ? (r.usage ?? { calls: [], totals: usageTotals([]) }) : r.usage);

// A clock for one of several seats running at once: the run enters the
// phases, and every reading is the run's.
const seatClock = (run: PhaseClock): PhaseClock => ({ enter: () => {}, timings: () => run.timings() });

// What one seat of the reviewer phase owns: a run with one reviewer has one
// seat, and side by side has one per reviewer. `seat`: its place, from 1,
// when the run has more than one seat, else null, so a run with one seat
// makes exactly today's events, lines and timings. `clock`: the run's own
// clock with one seat; with more, one whose enter() does nothing, since the
// seats run at once and the run enters each phase itself. `canRestart`: a
// failed entry hands over to the next one (a list, or side by side).
// `prechecked`: side by side only, each driver's boundary check, run once
// for every seat before any seat started, so no check runs after.
// `baseline`: the snapshot's hash before the first reviewer started, kept
// across a seat's fallbacks. `runNotes`: the run's own notes (the owners'
// instructions, the code around the change) go in this seat's report; side
// by side adds them once to the merged report instead.
type SeatState = {
  seat: number | null;
  name: string;
  sessions: Set<Live>;
  passed: PassedReviewer[];
  switched?: SwitchedReviewer;
  earlierCalls: CallRecord[];
  anyStarted: boolean;
  baseline: string | null;
  clock: PhaseClock;
  canRestart: boolean;
  prechecked: Map<string, string | null> | null;
  runNotes: boolean;
  // Each address a keyed reviewer of this seat sent the change to.
  sentTo: string[];
  // The addresses in sentTo no request reached with a key.
  keyless: string[];
  // The shared snapshot's hash differed from the baseline when the seat
  // finished. A change to a driver's own review copy is not counted here.
  moved: boolean;
  // The findings this seat's `below_threshold` counts, for the merge. Kept
  // here and not in the seat's result, which a host can save.
  hidden: ReportFinding[];
  say: (line: string) => void;
  warn: (line: string) => void;
  emit: (event: SeatEvent) => void;
};

// The events a seat makes, which carry its place when there is more than one.
type SeatEvent = Extract<ReviewEvent, { type: "staged-units" | "staged-brief" | "started" | "reviewer-restarted" | "session-ended" | "round" }>;


// One passed entry as the unavailable page and the receipt list it.
// One entry passed over or failed, as the run's lines and reasons name it.
const passedReason = (p: PassedReviewer): string => passedLines([p])[0]!;
const entryOf = (entry: ReviewerEntry): Omit<PassedReviewer, "outcome" | "reason"> =>
  entry.provider !== undefined ? { provider: entry.provider, model: entry.model } : { tool: entry.tool, ...(entry.model !== undefined ? { model: entry.model } : {}), ...(entry.effort !== undefined ? { effort: entry.effort } : {}) };

// Whether a list's entry can start on this machine, and why not: no driver
// of that name, its agent not installed, not logged in or refused (detect),
// or a model the login's own list of models (driver.models) does not hold.
// A list of models that cannot be read is not a missing model: the entry is
// tried. Nothing is started. `modelChecked`: the entry names no model, or
// the login's list holds it; false when no list could say (Claude Code has
// none), so only a review shows whether the model serves.
//
// `cache`: one run's answers, shared by every entry it checks: each tool's
// detect() runs once and each program's list of models is read once, so a
// long list starts at most one check per tool at a time.
export type ReadinessCache = { detect: Map<string, Promise<Detected>>; models: Map<string, Promise<{ models: string[]; top: string | null } | null>> };
export const readinessCache = (): ReadinessCache => ({ detect: new Map(), models: new Map() });

export async function entryCanStart(entry: ReviewerEntry, drivers: readonly ReviewerDriver[], repoRoot: string, cache: ReadinessCache = readinessCache()): Promise<{ ok: true; driver: ReviewerDriver; version: string; bin: string; modelChecked: boolean } | { ok: false; reason: string }> {
  // A keyed provider is not a driver: the command resolves it from the
  // developer's machine (ReviewDeps.models).
  if (entry.provider !== undefined) return { ok: false, reason: notSetUpLine(entry.provider) };
  const driver = drivers.find((d) => d.name === entry.tool);
  if (driver === undefined) return { ok: false, reason: "no reviewer of that name" };
  // A detect or model list that throws fails this entry, never the review.
  const said = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0];
  if (!cache.detect.has(driver.name)) cache.detect.set(driver.name, driver.detect(repoRoot).catch((error: unknown) => ({ ok: false as const, missing: `${driver.name} could not be checked: ${said(error)}`, fix: "check that it runs" })));
  const d = await cache.detect.get(driver.name)!;
  if (!d.ok) return { ok: false, reason: `${d.missing}; ${d.fix}` };
  let modelChecked = entry.model === undefined;
  if (entry.model !== undefined && driver.models) {
    const key = `${driver.name}\0${d.bin}`;
    if (!cache.models.has(key)) cache.models.set(key, driver.models(d.bin).catch(() => null));
    const catalog = await cache.models.get(key)!;
    if (catalog !== null && !catalog.models.includes(entry.model)) return { ok: false, reason: `this ${driver.name} login has no model ${entry.model} (its models: ${catalog.models.join(", ")})` };
    modelChecked = catalog !== null;
  }
  return { ok: true, driver, version: d.version, bin: d.bin, modelChecked };
}

// Why keyed provider `provider` may not review from where it stands, or
// null. `free`: the run starts with it (see pickFrom's freeAt), so it needs
// no consent; else this machine must allow it (`fallback`). doctor and
// init ask the same question.
export function keyedTakeoverProblem(provider: string, free: boolean, fallback: boolean): string | null {
  return free || fallback ? null : `it is a keyed provider and this machine has not allowed that. To allow it, add fallback: true under providers.${provider} in ~/.openqodex/config.yaml.`;
}

// Why `tool` cannot review the whole repository, or null: it has no tool
// to list or search files (its row's wholeRepo).
function wholeRepoProblem(tool: string): string | null {
  return reviewerSpec(tool)?.wholeRepo === false ? `${reviewerLabel(tool)} cannot review the whole repository: it has no tool to list or search files.` : null;
}

// The first entry of `list` from `from` on that can start here, and every
// entry before it that cannot, each with why. A keyed provider reviews
// without further consent only when the run starts with it (the list's
// first entry, or --reviewer); reached any other way, the developer's
// machine must allow it (`fallback`), else it is passed over.
// `freeAt`: where a keyed entry needs no consent: the list's first entry
// (one reviewer); every seat a side by side set names; never a stand-in.
async function pickFrom(list: readonly ReviewerEntry[], from: number, drivers: readonly ReviewerDriver[], repoRoot: string, cache: ReadinessCache, keyedPick: KeyedPick, freeAt: (i: number) => boolean = (i) => i === 0): Promise<{ picked: Seat | null; passed: PassedReviewer[] }> {
  const passed: PassedReviewer[] = [];
  for (let i = from; i < list.length; i++) {
    const entry = list[i]!;
    if (entry.provider !== undefined) {
      const reason = keyedPick.all
        ? "A keyed provider cannot review the whole repository yet. Use a login tool for --all."
        : keyedPick.models === undefined
          ? notSetUpLine(entry.provider)
          : null;
      if (reason !== null) {
        passed.push({ ...entryOf(entry), outcome: "skipped", reason });
        continue;
      }
      const r = keyedPick.models!({ provider: entry.provider, model: entry.model });
      if (!r.ok) {
        passed.push({ ...entryOf(entry), outcome: "skipped", reason: r.reason });
        continue;
      }
      const refused = keyedTakeoverProblem(entry.provider, freeAt(i), r.fallback);
      if (refused !== null) {
        passed.push({ ...entryOf(entry), outcome: "skipped", reason: `${entry.provider} did not take over: ${refused}` });
        continue;
      }
      return { picked: { keyed: { reviewer: r.reviewer, provider: entry.provider, host: r.host, baseUrl: r.baseUrl, keyEnv: r.keyEnv }, entry, index: i }, passed };
    }
    const whole = keyedPick.all ? wholeRepoProblem(entry.tool) : null;
    if (whole !== null) {
      passed.push({ ...entryOf(entry), outcome: "skipped", reason: whole });
      continue;
    }
    const can = await entryCanStart(entry, drivers, repoRoot, cache);
    if (can.ok) return { picked: { driver: can.driver, version: can.version, bin: can.bin, entry, index: i }, passed };
    passed.push({ ...entryOf(entry), outcome: "skipped", reason: can.reason });
  }
  return { picked: null, passed };
}

// `choice` (auto or a driver's name), else the agent running this command
// when its driver is enabled, else the first enabled driver. A driver is
// enabled when detect() says its agent is installed, logged in and
// isolated; one that is not (Cursor, or Codex inside its own sandbox) says
// why and is passed by. In `auto`, a driver whose row says auto: false,
// other than the agent running the command, keeps its place, so the reason
// it cannot start is still named, but it never starts: when it could, it
// says to name it. An unknown name throws. `specs`: the reviewer table;
// tests pass their own.
export function reviewerOrder(choice: string, drivers: readonly ReviewerDriver[], specs: readonly ReviewerSpec[] = REVIEWER_SPECS): ReviewerDriver[] {
  const names = specs.map((s) => s.name);
  if (choice !== "auto" && !names.includes(choice)) {
    throw new OpenQodexError(`--reviewer must be auto or one of ${names.join(", ")}, not ${choice}`);
  }
  if (choice !== "auto") return drivers.filter((d) => d.name === choice);
  const host = hostReviewer(process.env, specs);
  const order = [...drivers.filter((d) => d.name === host), ...drivers.filter((d) => d.name !== host)];
  return order.map((d) => (d.name === host || reviewerSpec(d.name, specs)?.auto !== false ? d : namedOnly(d)));
}

// `driver`, whose detect() says it cannot start when it could: auto does
// not start it, and --reviewer <name> does. Its own reason stands when it
// cannot start anyway.
function namedOnly(driver: ReviewerDriver): ReviewerDriver {
  return {
    ...driver,
    async detect(repoRoot) {
      const found = await driver.detect(repoRoot);
      return found.ok ? { ok: false, missing: "auto does not start it", fix: `name it: --reviewer ${driver.name}` } : found;
    },
  };
}

export type CloudSwitchPick = {
  driver: ReviewerDriver;
  version: string;
  bin: string;
  entry: ReviewerEntry;
  switched: SwitchedReviewer;
};

// Decides whether a project's own reviewer list switches to the signed-in
// cloud host when every listed entry was skipped before starting. Shared by
// chooseReviewer, seatLoop (pre-start check failures), reviewerReadiness and
// doctor so every command applies the exact same rule.
export async function pickCloudSwitch(args: {
  projectList: boolean;
  list: readonly ReviewerEntry[];
  passed: readonly PassedReviewer[];
  drivers: readonly ReviewerDriver[];
  repoRoot: string;
  cache?: ReadinessCache;
  all?: boolean;
  env?: NodeJS.ProcessEnv;
  specs?: readonly ReviewerSpec[];
}): Promise<CloudSwitchPick | null> {
  if (!args.projectList || args.list.length === 0) return null;
  if (args.passed.some((p) => p.outcome === "failed")) return null;
  const host = cloudHost(args.env, args.specs);
  if (host === null) return null;
  if (args.list.some((e) => e.tool === host)) return null;
  if (args.all && wholeRepoProblem(host) !== null) return null;
  const entry: ReviewerEntry = { tool: host };
  const can = await entryCanStart(entry, args.drivers, args.repoRoot, args.cache ?? readinessCache());
  if (!can.ok) return null;
  const from = args.list.map((e) => ({ ...e }));
  const reasons = args.passed.length === 1
    ? [args.passed[0]!.reason]
    : args.passed.map((p) => `${entryLabel(p)}: ${p.reason}`);
  return {
    driver: can.driver,
    version: can.version,
    bin: can.bin,
    entry,
    switched: { from, to: host, reasons },
  };
}

async function chooseReviewer(choice: string | readonly ReviewerEntry[], drivers: readonly ReviewerDriver[], repoRoot: string, cache: ReadinessCache, keyedPick: KeyedPick, projectList = false): Promise<Chosen> {
  if (typeof choice !== "string") {
    const { picked, passed } = await pickFrom(choice, 0, drivers, repoRoot, cache, keyedPick);
    if (picked !== null) return { ...picked, passed };
    const sw = await pickCloudSwitch({ projectList, list: choice, passed, drivers, repoRoot, cache, all: keyedPick.all });
    if (sw !== null) return { driver: sw.driver, version: sw.version, bin: sw.bin, entry: sw.entry, index: choice.length, passed, switched: sw.switched };
    return { unavailable: passed.length > 0 ? passed.map(passedReason) : ["the project's reviewer list is empty"], passed };
  }
  const order = reviewerOrder(choice, drivers);
  const unavailable: string[] = [];
  for (const driver of order) {
    const whole = keyedPick.all ? wholeRepoProblem(driver.name) : null;
    if (whole !== null) {
      unavailable.push(`${driver.name}: ${whole}`);
      continue;
    }
    const d = await driver.detect(repoRoot);
    if (d.ok) return { driver, version: d.version, bin: d.bin, entry: null, index: 0, passed: [] };
    unavailable.push(`${driver.name}: ${d.missing}; ${d.fix}`);
  }
  return { unavailable: unavailable.length > 0 ? unavailable : [`${choice}: no driver of that name`], passed: [] };
}

type Prepared = {
  p: PipelineResult;
  snapshot: Snapshot;
  tree: string | null;
  headSha: string;
  uncommittedEdits: boolean;
  target?: RunTarget;
  pullRequest?: PullRequestText | null;
  whole?: WholeRepo;
  // The whole change findings anchor on, when the scan and the brief took
  // less of it (an incremental review); else the scan's change is the whole.
  full?: Change;
};

// How the code around the change reached the briefs, for the result: a
// packet partial for a reason that names no cause failed while it was
// built or rendered.
function neighbourhoodStatus(n: Neighbourhood): NeighbourhoodStatus {
  const partial = n.partial !== null;
  return { partial, cause: partial ? (n.cause ?? "error") : null, droppedLinked: n.droppedLinked ?? 0, droppedOther: n.droppedOther ?? 0 };
}

// A report that carries no finding: an incomplete review. No answer passed
// the checks, so no reviewer disposed of any scanner candidate: each one is
// listed under not_reviewed, and every output still says what the scanners
// found. The verdict stays incomplete.
function incompleteReport(change: Change, scan: ScanResult, config: Config, now: number): Report {
  return {
    version: 1,
    kind: "review",
    change_id: change.id,
    base: { ref: change.baseRef, sha: change.baseSha },
    generated_at: new Date(now).toISOString(),
    verdict: "incomplete",
    block_on_severity: config.blockOnSeverity,
    summary: null,
    findings: [],
    below_threshold: 0,
    outside_change: outsideFromScan(scan, change),
    possible: [], low_confidence: [],
    not_reviewed: requiredCandidates(scan, config),
    dropped: [],
    scanners: scan.scanners,
    impact: null,
    not_reviewed_paths: change.notReviewed,
    stats: change.stats,
  };
}

async function headOf(repoRoot: string): Promise<string> {
  const r = await safeGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const sha = r.stdout.toString("utf8").trim();
  if (r.code !== 0 || sha === "") throw new OpenQodexError("the repository has no commit yet; commit once, then review");
  return sha;
}

// A model review (reviewChange) of a change with files but no changed line,
// no deletion and no whole file to read: a reviewer would read nothing, so
// it is not given one and the review has nothing to review. A file moved to
// a scanner's settings path is the exception: the move alone can turn the
// settings on, and the scan raises it for a reviewer to dispose of.
const lineless = (deps: ReviewDeps, change: Change): boolean => deps.model !== undefined && changedHunks(change).length === 0 && (change.uncovered ?? []).length === 0 && !change.changedPaths.some(isSettingsFilePath);

// The change and its snapshot, then the scan, each timed on `clock`. `keep`
// receives the snapshot as soon as it exists, so the caller removes it
// whatever fails later.

async function prepare(inputs: ReviewInputs, deps: ReviewDeps, scanHost: ScanHost, clock: PhaseClock, deadlineAt: number, keep: (s: Snapshot) => void, keepChange: (c: Change) => void, noLines: () => void): Promise<Prepared | null> {
  const { repoRoot, config, only, skip } = inputs;
  const say = (line: string) => deps.onEvent({ type: "progress", line });
  const warn = (line: string) => deps.onEvent({ type: "warning", line });
  clock.enter("change");
  if (inputs.target !== undefined) {
    const t = await deps.resolveTarget(inputs.target);
    try {
      for (const note of t.notes) warn(note);
      say(`Reviewing ${inputs.target} at ${t.headSha.slice(0, 12)}: base ${t.baseRef} (from ${t.baseSource}), merge base ${t.mergeBase.slice(0, 12)}`);
      const target = { repoRoot, baseRef: t.baseRef, baseSha: t.mergeBase, headSha: t.headSha, exclude: config.exclude, tempRoot: deps.diffTempRoot };
      const scoped = deps.scoped ? await deps.scoped.change(target) : null;
      const change = scoped?.obligation ?? (await getTreeChange(target));
      keepChange(change);
      if (scoped) keepChange(scoped.full);
      if (change.files.length === 0) {
        warn(nothingToReviewLine(change));
        return null;
      }
      if (lineless(deps, change)) {
        noLines();
        return null;
      }
      const snapshot = await deps.snapshots.make(repoRoot, t.headSha, `${change.shortId}-`);
      keep(snapshot);
      deps.snapshots.placeSettings(repoRoot, snapshot.tree);
      const lfs = await deps.snapshots.lfsPaths(snapshot.tree, change.changedPaths);
      if (lfs > 0) warn(`${lfs} changed ${lfs === 1 ? "file is" : "files are"} stored in Git LFS and not fetched: the review sees the pointer files`);
      const runTarget: RunTarget = { spec: inputs.target, base_ref: t.baseRef, base_source: t.baseSource, base_sha: t.baseSha, merge_base: t.mergeBase, head_sha: t.headSha, repo_root: repoRoot, checkout: snapshot.tree };
      const scopedParts = deps.scoped;
      const readBase = scopedParts
        ? {
            readBase: scopedParts.readBase,
            inventory: async () => (scopedParts.files ? scopedParts.files(snapshot.tree).map((f) => f.path) : scopedParts.inventory(snapshot.tree).map((f) => f.path)),
          }
        : {};
      clock.enter("scan");
      const scanned = await scanChange({ repoRoot, workDir: snapshot.tree, config, change, only, skip, host: scanHost, deadlineAt, ...readBase });
      // A delta review scans only the delta, but the snapshot, the tools and
      // the outputs hold the whole change: its secrets are collected over the
      // whole change too (the secret scanner alone, quietly), so each one is
      // redacted wherever the reviewer reads.
      const secretScan = scoped !== null && scoped.full !== scoped.obligation && !(skip ?? []).includes("gitleaks") && (only === undefined || only.includes("gitleaks"));
      const wholeSecrets = secretScan
        ? (await scanChange({ repoRoot, workDir: snapshot.tree, config, change: scoped.full, only: ["gitleaks"], host: { resolveTool: scanHost.resolveTool, onProgress: () => {}, customScanners: "off", ...(scanHost.scratchRoot !== undefined ? { scratchRoot: scanHost.scratchRoot } : {}) }, deadlineAt, ...readBase })).secrets
        : [];
      const p = wholeSecrets.length === 0 ? scanned : { ...scanned, secrets: [...new Set([...scanned.secrets, ...wholeSecrets])] };
      return { p, snapshot, tree: null, headSha: t.headSha, uncommittedEdits: false, target: runTarget, pullRequest: t.pullRequest ?? null, ...(scoped ? { full: scoped.full } : {}) };
    } finally {
      clock.enter("change");
      await t.release();
    }
  }

  const head = await headOf(repoRoot);
  let snapshot: Snapshot | null = null;
  let treeSha: string | null = null;
  let uncommittedEdits = false;
  const change = await getChange({
    repoRoot,
    scope: inputs.all ? { uncommitted: true } : inputs.scope,
    exclude: config.exclude,
    defaultBase: config.defaultBase,
    overlay: inputs.overlay,
    tempRoot: deps.diffTempRoot,
    onTree: async (tree) => {
      treeSha = tree.sha;
      if (!inputs.all && !inputs.scope.committed) {
        const treeEnv = { GIT_OBJECT_DIRECTORY: tree.objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: quoteAlternate(tree.alternates) };
        const diff = await safeGit(repoRoot, ["diff-tree", "--name-only", "-r", "-z", head, tree.sha, "--", ".", `:(top,exclude)${STATE_DIR}`], undefined, treeEnv);
        if (diff.code !== 0) throw new OpenQodexError(`could not compare captured tree to HEAD: ${diff.stderr.trim().split("\n")[0] ?? `exit ${diff.code}`}`);
        const paths = diff.stdout.toString("utf8").split("\0").filter(Boolean);
        uncommittedEdits = paths.some((p) => !config.exclude.some((g) => matchesGlob(p, g)));
      }
      snapshot = await deps.snapshots.make(repoRoot, head, "work-", tree);
      keep(snapshot);
    },
  });
  keepChange(change);
  if (snapshot === null) throw new OpenQodexError("the snapshot of the change was not made");
  const snap: Snapshot = snapshot;
  if (inputs.all) {
    // The whole repository as the snapshot holds it, so nothing written in
    // the developer's folder from here on is part of the review.
    const whole = await getWholeRepo({ repoRoot: snap.tree, exclude: config.exclude });
    clock.enter("scan");
    const p = await scanChange<WholeRepo>({ repoRoot, workDir: snap.tree, config, change: whole, wholeRepo: true, only, skip, host: scanHost, deadlineAt });
    return p.scan === null ? null : { p, snapshot: snap, tree: treeSha, headSha: head, uncommittedEdits: false, whole: p.change };
  }
  if (change.files.length === 0) {
    warn(nothingToReviewLine(change));
    return null;
  }
  if (lineless(deps, change)) {
    noLines();
    return null;
  }
  // Emit only counts before scanning so secret-bearing filenames cannot leak
  // unredacted to stderr; print the full redacted path list after scanning.
  if ((change.untrackedPaths?.length ?? 0) > 0) say(reviewScopeCountLine(change));
  clock.enter("scan");
  const p = await scanChange({ repoRoot, workDir: snap.tree, config, change, only, skip, host: scanHost, deadlineAt });
  say(reviewScopeLine(change, p.secrets));
  return { p, snapshot: snap, tree: treeSha, headSha: head, uncommittedEdits };
}

// Filters excluded file paths (such as unchanged untracked files already
// reviewed under the same policy and version) out of the Change handed to
// AI finders, briefs, and coverage, while the full Change remains intact for
// deterministic scanners, citations, display, and gate receipts.
function filterChangePaths(full: Change, excluded: ReadonlySet<string>): Change {
  if (excluded.size === 0) return full;
  const files = full.files.filter((f) => !excluded.has(f.path));
  const changedPaths = full.changedPaths.filter((p) => !excluded.has(p));
  const coverage: DiffCoverage = new Map();
  let additions = 0;
  for (const [path, set] of full.coverage) {
    if (excluded.has(path)) continue;
    coverage.set(path, set);
    additions += set.size;
  }
  const deletionPoints = new Map<string, DeletionPoint[]>();
  let deletions = 0;
  for (const [path, pts] of full.deletionPoints) {
    if (excluded.has(path)) continue;
    deletionPoints.set(path, pts);
    for (const pt of pts) deletions += pt.lines;
  }
  const diffs = full.diffs?.filter((d) => !excluded.has(d.path));
  const diff = diffs ? diffs.map((d) => (d.text !== undefined ? d.text : "")).join("") : full.diff;
  const notReviewed = full.notReviewed.filter((p) => !excluded.has(p));
  const uncovered = full.uncovered?.filter((p) => !excluded.has(p));
  const untrackedPaths = full.untrackedPaths?.filter((p) => !excluded.has(p));
  return {
    ...full,
    files,
    changedPaths,
    coverage,
    deletionPoints,
    diff,
    ...(diffs !== undefined ? { diffs } : {}),
    notReviewed,
    ...(uncovered !== undefined ? { uncovered } : {}),
    untrackedPaths: untrackedPaths && untrackedPaths.length > 0 ? untrackedPaths : undefined,
    stats: {
      files: files.length,
      additions,
      deletions: full.files.length === files.length ? full.stats.deletions : deletions,
    },
  };
}

// Raised internally when deps.onEvent throws so runSeats propagates it instead
// of turning a host event failure into a single-seat error.
class HostEventError extends Error {
  constructor(readonly thrown: unknown) {
    super(thrown instanceof Error ? thrown.message : String(thrown), { cause: thrown });
  }
}

export async function runReviewCore(inputs: ReviewInputs, deps: ReviewDeps): Promise<ReviewCoreResult> {
  const { repoRoot, config } = inputs;
  // Refused whole, never cut, before anything runs.
  const contextItems = inputs.context ? checkContext(inputs.context) : null;
  // Each phase timed as it runs, for the report's timings.
  const clock = deps.clock ?? phaseClock(deps.now);
  clock.enter("reviewer");
  // One run's readiness answers, kept for the entries a fallback reaches.
  const readiness = readinessCache();
  const keyedPick: KeyedPick = { ...(deps.models ? { models: deps.models } : {}), all: inputs.all === true };
  // Side by side chooses its seats once the snapshot exists (runSeats).
  const set = !deps.model && (inputs.sideBySide?.length ?? 0) > 1 ? inputs.sideBySide! : null;
  const chosen: Chosen | null = deps.model ? { model: deps.model } : set ? null : await chooseReviewer(inputs.reviewer, deps.drivers, repoRoot, readiness, keyedPick, inputs.projectList === true);
  const deadline = inputs.deadlineAt ?? deps.now() + inputs.timeoutMs;

  const changes = new Set<Change>();
  let snapshot: Snapshot | null = null;
  // The graph build this review read, held until the review ends.
  let graphLease: Lease | null = null;
  // The off-thread prep worker handle (server profile), closed when the review ends.
  let prepHandle: { close(): Promise<void>; kill(): void } | null = null;
  // A driver's boundary check that is running (Codex's sandbox probe): its
  // process group and files, ended synchronously.
  let checking: (() => void) | null = null;
  let over = false;
  // Non-blocking snapshot hashing on the server profile; synchronous on local
  // CLI/agent runs so side-by-side seat close checks see immediate disk state.
  const hashTree = (dir: string): Promise<string> => (deps.serverPrep ? hashSnapshotAsync(dir) : Promise.resolve(hashSnapshot(dir)));
  let stopped = false;
  let hostError: HostEventError | null = null;
  const liveSessions = new Set<Live>();
  const stopLive = (): void => {
    stopped = true;
    checking?.();
    for (const live of liveSessions) {
      try { live.kill?.(); } catch { /* Stop the remaining reviewers too. */ }
    }
  };
  const emitEvent = (event: ReviewEvent): void => {
    if (hostError !== null) return;
    try {
      deps.onEvent(event);
    } catch (error) {
      hostError = new HostEventError(error);
      stopLive();
      throw hostError;
    }
  };
  const say = (line: string) => emitEvent({ type: "progress", line });
  const warn = (line: string) => emitEvent({ type: "warning", line });
  const coreDeps: ReviewDeps = { ...deps, onEvent: emitEvent };
  // Every session goes in the run's set, which a stop walks, and in its
  // seat's, which that seat's "cannot serve" walks: one seat's model at its
  // limit never stops another seat.
  const register = <T extends Live>(opened: T, seat: SeatState): T => {
    const close = opened.close.bind(opened);
    let closed = false;
    opened.close = async () => {
      if (closed) return;
      closed = true;
      try { await close(); }
      catch (error) { seat.warn(`Could not close reviewer: ${(error as Error).message}`); }
      finally { liveSessions.delete(opened); seat.sessions.delete(opened); }
    };
    liveSessions.add(opened);
    seat.sessions.add(opened);
    return opened;
  };
  // Ctrl-C or a kill in the host: the reviewer's process group and the
  // snapshot go too, synchronously, since the host exits right after. The
  // reviewer runs in a group of its own, so nothing else would stop it.
  deps.onStop?.(() => {
    if (over) return;
    stopped = true;
    checking?.();
    try { prepHandle?.kill(); } catch { /* Best-effort worker stop. */ }
    for (const live of liveSessions) {
      try { live.kill?.(); } catch { /* Stop the remaining reviewers too. */ }
      void Promise.resolve().then(() => live.close()).catch(() => {});
    }
    // A patch that cannot be removed never keeps the snapshot from going.
    for (const change of changes) { try { cleanupDiffs(change); } catch { /* private to this user; removed with the host's temp folder */ } }
    if (snapshot !== null) deps.snapshots.removeNow(repoRoot, snapshot as Snapshot);
  });
  const scanHost: ScanHost = { resolveTool: deps.resolveTool, onProgress: say, onScan: (scan) => emitEvent({ type: "scan", scan }), customScanners: deps.customScanners ?? "approved", ...(deps.scratchRoot !== undefined ? { scratchRoot: deps.scratchRoot } : {}) };
  // The result goes to the host before the cleanup below.
  const finish = async (result: ReviewCoreResult): Promise<ReviewCoreResult> => {
    if (hostError !== null) throw hostError;
    await deps.onResult?.(result);
    return result;
  };
  const graphHost: GraphHost = { store: deps.graphStore, onProgress: say, warn, ...(deps.scoped ? { inventory: deps.scoped.inventory, readBase: deps.scoped.readBase } : {}) };
  try {
    let noLines = false;
    const prep = await prepare(inputs, coreDeps, scanHost, clock, deadline, (s) => (snapshot = s), (c) => { changes.add(c); }, () => { noLines = true; });
    if (hostError !== null) throw hostError;
    if (prep === null) {
      if (inputs.all) warn("Nothing to review: the repository has no files");
      return await finish(noLines ? { ended: "nothing", lineless: true } : { ended: "nothing" });
    }
    clock.enter("brief");
    const { p } = prep;
    const scan = p.scan as ScanResult;
    let change = p.change;
    // What findings anchor on and are checked against.
    const full = prep.full ?? p.change;
    let instructionsPromise: ReturnType<ReviewDeps["instructions"]> | null = null;
    const loadInstructions = () => (instructionsPromise ??= deps.instructions(p.secrets));
    if (!prep.whole && (full.untrackedPaths?.length ?? 0) > 0 && deps.unchangedUntracked !== undefined) {
      const resolvedInstructions = await loadInstructions();
      const unchangedCandidates = await deps.unchangedUntracked({ change: full, instructionsHash: resolvedInstructions.hash });
      const untrackedSet = new Set(full.untrackedPaths);
      const skippedUntracked = new Set([...unchangedCandidates].filter((path) => untrackedSet.has(path)));
      if (skippedUntracked.size > 0) {
        say(`${skippedUntracked.size} unchanged untracked ${skippedUntracked.size === 1 ? "file" : "files"} scanned only (already reviewed)`);
        const modelChange = filterChangePaths(full, skippedUntracked);
        if (modelChange.files.length === 0 && requiredCandidates(scan, config).length === 0) {
          return await finish({ ended: "nothing" });
        }
        change = modelChange;
      }
    }
    const modelP: PipelineResult = change === p.change ? p : { ...p, change };
    emitEvent({ type: "prepared", change: full, scan, secrets: p.secrets });
    // No reviewer can start: the scanner candidates stay unchecked, never a review.
    if (chosen !== null && "unavailable" in chosen) return await finish({ ended: "unavailable", reasons: chosen.unavailable, change: full, scan, secrets: p.secrets });

    // The one redaction every output of this run goes through (redact.ts:
    // each matched secret and each line of a multi-line one).
    const redact = (text: string): string => redactSecrets(text, p.secrets);
    const chosenSwitched = chosen !== null && "switched" in chosen && chosen.switched !== undefined ? redactStored(chosen.switched, p.secrets) : undefined;
    const redaction = redactSnapshot(prep.snapshot.tree, p.secrets);
    if (chosenSwitched !== undefined && redaction.named === 0 && !stopped && deps.now() < deadline) {
      warn(redact(switchedLine(chosenSwitched, "starting")));
    }
    if (redaction.redacted > 0) say(`Redacted secrets in ${redaction.redacted} ${redaction.redacted === 1 ? "file" : "files"} of the snapshot`);
    const instructions = await loadInstructions();
    // The author's stated intent, quoted first among the context items. An
    // item the context limits refuse is left out with a note, never the review.
    const stated = deps.intent && !prep.whole ? await deps.intent({ repoRoot, baseSha: change.baseSha, headSha: prep.headSha, uncommittedEdits: prep.uncommittedEdits, target: prep.target ?? null, pullRequest: prep.pullRequest ?? null, uncommitted: inputs.scope.uncommitted === true, trackedOnly: inputs.scope.trackedOnly === true, committed: inputs.scope.committed === true, only: inputs.only, skip: inputs.skip, deadlineAt: deadline }) : null;
    const intentNotes = [...(stated?.notes ?? [])];
    let items = contextItems;
    if (stated?.item) {
      try {
        items = checkContext([stated.item, ...(contextItems ?? [])]);
        say(`Stated intent: ${redact(stated.item.source)}`);
      } catch (error) {
        if (error instanceof HostEventError) throw error;
        intentNotes.push(`Stated intent was left out: ${(error as Error).message}`);
      }
    }
    for (const note of intentNotes) warn(note);
    const context = items ? useContext(items, change, p.secrets, deps.scoped?.admit) : null;
    let lenses: SelectedLens[];
    let impact: ImpactSummary;
    let brief: { text: string; diffFiles: Set<string>; diffBytes: number; diffFits: boolean };
    // The graph a model reviewer's find_callers asks, and why there is none.
    let graph: Graph | null = null;
    // Off-thread find_callers RPC handle when the graph lives in the prep worker.
    let queryCallers: ((symbol: string, file: string, limit: number) => Promise<Answer | null>) | null = null;
    const prepNotes: string[] = [];
    // The run's mode (resolveMode), decided once the brief is built.
    let mode: ReturnType<typeof resolveMode>;
    let neighbourhood: Neighbourhood = { symbols: [], packetPath: null, partial: null, durationMs: 0 };
    const neighbourhoodBlock = (files?: readonly string[], maxBytes?: number, shown?: ReadonlySet<string>) => {
      try { return renderNeighbourhoodBlock(neighbourhood, files, maxBytes, shown); }
      catch (error) { neighbourhood.partial = (error instanceof Error ? error.message : String(error)).split("\n")[0]!; neighbourhood.cause = "error"; return ""; }
    };
    const flowBlock = (files?: readonly string[], maxBytes = FLOW_BLOCK_BYTES, otherUnitFiles?: ReadonlySet<string>) => {
      try { return renderFlowBlock(neighbourhood, files, maxBytes, otherUnitFiles); }
      catch { return ""; }
    };
    const surfaceBlock = (files?: readonly string[]) => {
      try { return renderSurfaceBlock(neighbourhood.surfaceHits ?? [], files, neighbourhood.adjacentDocComments ?? [], SURFACE_BLOCK_BYTES, p.secrets); }
      catch { return ""; }
    };
    // A staged brief's cross-file block (the callers of the changed
    // declarations, or the code a candidate cites in other files) and flow
    // context share the neighbourhood's byte budget, so no brief grows past
    // what units allow. Sites rendered into the cross-file block are omitted
    // from the following neighbourhood block so snippets are never repeated.
    // A block that cannot be rendered is left out.
    const withCrossFile = (render: () => { text: string; shown?: ReadonlySet<string> }, files: readonly string[], otherUnitFiles?: ReadonlySet<string>) => {
      let block = "";
      let shown: ReadonlySet<string> | undefined;
      try {
        const rendered = render();
        block = rendered.text;
        shown = rendered.shown;
      } catch { /* The brief keeps the remaining blocks. */ }
      let used = block ? Buffer.byteLength(block, "utf8") : 0;
      const flowCap = Math.min(FLOW_BLOCK_BYTES, NEIGHBOURHOOD_BLOCK_BYTES - used - (used > 0 ? 2 : 0));
      const flow = flowCap > 0 ? flowBlock(files, flowCap, otherUnitFiles) : "";
      if (flow) used += (used > 0 ? 2 : 0) + Buffer.byteLength(flow, "utf8");
      const aroundCap = NEIGHBOURHOOD_BLOCK_BYTES - used - (used > 0 ? 2 : 0);
      const around = aroundCap > 0 ? neighbourhoodBlock(files, aroundCap, shown) : "";
      return [block, flow, around].filter(Boolean).join("\n\n");
    };
    const covered = ruleCoverage(p);
    if (prep.whole) {
      clock.enter("graph");
      const hot = await buildHotSpots(p, graphHost, inputs.noGraph);
      if (hostError !== null) throw hostError;
      clock.enter("brief");
      impact = hot.impact;
      lenses = wholeRepoLenses(prep.whole, covered);
      brief = buildReviewerBrief({ change, scan, lenses, config, secrets: p.secrets, instructions: instructions.text, instructionFiles: instructions.files, ...(instructions.from ? { instructionsFrom: instructions.from } : {}), whole: { hot: hot.hot, graphNote: hot.note, inventory: buildInventory(prep.whole, scan) }, confidenceFloor: inputs.confidenceFloor, context: context?.shown });
      // A whole-repository review is one pass, with no mode on record.
      mode = resolveMode(inputs.mode, { stages: config.stages, whole: true, model: chosen !== null && "model" in chosen, lines: 0, diffBytes: 0, diffFits: true, candidates: 0 });
    } else {
      clock.enter("graph");
      if (deps.serverPrep) {
        const out = await deps.serverPrep({
          p: modelP,
          host: graphHost,
          noGraph: inputs.noGraph,
          snapshotDir: prep.snapshot.tree,
          repoRoot,
          secrets: p.secrets,
          deadlineAt: deadline,
          now: deps.now,
          redacted: redaction.redacted > 0,
          ...(deps.scoped?.files ? { snapshotFiles: deps.scoped.files(prep.snapshot.tree) } : {}),
        });
        prepHandle = out;
        if (hostError !== null) throw hostError;
        impact = out.impact;
        graph = out.graph;
        queryCallers = out.queryCallers ?? null;
        neighbourhood = out.neighbourhood;
        prepNotes.push(...out.notes);
      } else {
        const run = await buildGraphRun(modelP, graphHost, inputs.noGraph);
        if (hostError !== null) throw hostError;
        graphLease = run.lease;
        impact = run.impact;
        graph = run.graph;
        // The graph files the brief names, written into the snapshot before it
        // is hashed, so the reviewer reads them inside the folder it may read.
        if (run.graph) {
          try {
            const packet = await writePacket({ root: prep.snapshot.tree, repoRoot, graph: run.graph, impact, baseSha: change.baseSha, secrets: p.secrets, ...(deps.scoped ? { readBase: deps.scoped.readBase } : {}) });
            impact = { ...impact, packet: packet.dir };
          } catch (error) {
            if (error instanceof PacketCollision || error instanceof PacketLeak) throw new OpenQodexError(error.message);
            throw error;
          }
        }
        try {
          neighbourhood = buildNeighbourhood({ change, snapshotDir: prep.snapshot.tree, impact, secrets: p.secrets, now: deps.now });
        } catch (error) {
          neighbourhood.partial = (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
          neighbourhood.cause = "error";
        }
      }
      clock.enter("brief");
      lenses = selectLenses(change, undefined, covered);
      // The code of the callers the graph names for the changed
      // declarations, as the staged contracts finder gets it, within that
      // block's own cap; left out when it cannot be rendered. It comes
      // before the code around the change, which leaves out its sites.
      let callers: { text: string; shown: Set<string> } = { text: "", shown: new Set() };
      try { callers = contractsBlock(neighbourhood, change.changedPaths); } catch { /* The brief keeps the code around the change. */ }
      const oneStepFlow = flowBlock(change.changedPaths, FLOW_BLOCK_BYTES);
      const oneStepAroundBudget = NEIGHBOURHOOD_BLOCK_BYTES - (oneStepFlow ? Buffer.byteLength(oneStepFlow, "utf8") + 2 : 0);
      const oneStepBrief = (tier: boolean) => buildReviewerBrief({ change, scan, lenses, config, secrets: p.secrets, impactBlock: [renderImpactBlock(impact), callers.text, oneStepFlow, neighbourhoodBlock(undefined, oneStepAroundBudget, callers.shown)].filter(Boolean).join("\n\n"), surfaceBlock: surfaceBlock(), hasGraph: impact.status === "ok" || impact.status === "partial", instructions: instructions.text, instructionFiles: instructions.files, ...(instructions.from ? { instructionsFrom: instructions.from } : {}), target: prep.target, confidenceFloor: inputs.confidenceFloor, context: context?.shown, byteLines: (path, from, to) => snapshotByteLines(prep.snapshot.tree, path, from, to), ...(tier ? { tier } : {}) });
      brief = oneStepBrief(false);
      // The mode, decided here once: --stages auto reads the diff fit from
      // the brief just built. A one-step pick that tiers rebuilds the brief.
      mode = resolveMode(inputs.mode, { stages: config.stages, whole: false, model: chosen !== null && "model" in chosen, lines: change.stats.additions + change.stats.deletions, diffBytes: brief.diffBytes, diffFits: brief.diffFits, candidates: requiredCandidates(scan, config).length });
      if (mode.tier) brief = oneStepBrief(true);
    }
    const manifest: RunManifest = {
      version: MANIFEST_VERSION,
      change_id: change.id,
      config_hash: configHash(config),
      created_at: new Date(deps.now()).toISOString(),
      lenses: lenses.map((l) => ({ name: l.name, confidenceFloor: l.confidenceFloor })),
      instructions_hash: instructions.hash,
      ...(instructions.provenance?.length ? { instruction_files: instructions.provenance } : {}),
      runtime_version: inputs.runtimeVersion,
      ...(prep.target ? { target: prep.target } : {}),
      ...(context ? { context: context.manifest } : {}),
    };
    emitEvent({ type: "brief", manifest, scan, brief: brief.text, impact });

    // The host's own model reviewer (the library): it runs in the brain's
    // own loop, with the brain's tools, as a keyed seat's model does.
    const hostModel = chosen !== null && "model" in chosen ? chosen.model : null;
    // A project's list, or null for `auto` or a reviewer named alone.
    const list = typeof inputs.reviewer === "string" ? null : inputs.reviewer;
    // The usage of runs a later entry replaced: their calls were made.
    const withEarlier = (ctx: SeatState, usage: { calls: CallRecord[]; totals: UsageTotals }) => (ctx.earlierCalls.length === 0 ? usage : { calls: [...ctx.earlierCalls, ...usage.calls], totals: usageTotals([...ctx.earlierCalls, ...usage.calls]) });
    const tools = inputs.web ? [...REVIEWER_TOOLS, ...REVIEWER_WEB_TOOLS] : REVIEWER_TOOLS;
    // A keyed seat's result names where the change went, and the entries
    // passed over before it.
    const keyedResult = (ctx: SeatState, keyed: (KeyedWhere & { reviewer: ModelReviewer }) | null) =>
      keyed ? { keyed: { provider: keyed.provider, host: keyed.host, baseUrl: keyed.baseUrl, keyEnv: keyed.keyEnv }, ...(ctx.passed.length > 0 ? { passed: [...ctx.passed] } : {}), target: prep.target ?? null } : {};
    // The run's own notes: the owners' instructions, the stated intent's,
    // and the code around the change when it is partial.
    // Read when a report is made: rendering a brief can still mark the
    // code around the change partial.
    const runNotes = (): string[] => [...(instructions.notes ?? []), ...intentNotes, ...prepNotes, ...(neighbourhood.partial ? [`Code around the change is partial: ${neighbourhood.partial}`] : [])];
    // A seat: its place, its name, and its own sessions, lines and records.
    // Side by side, a seat's lines carry its name, which a stand-in that
    // takes the seat changes. The change is cut into parts and planned once
    // for all.
    let unitsSaid = false;
    let stagedManifestSent = false;
    let sharedParts: { inventory: ReturnType<typeof obligations>; plan: ReviewPlan } | null = null;
    const seatState = (seat: number | null, name: string, passed: PassedReviewer[], clockOf: PhaseClock): SeatState => {
      const prefix = () => (seat === null ? "" : `[${state.name}] `);
      const state: SeatState = {
        seat, name, sessions: new Set(), passed, earlierCalls: [], anyStarted: false, baseline: null, clock: clockOf,
        canRestart: list !== null || seat !== null, prechecked: null, runNotes: seat === null, sentTo: [], keyless: [], moved: false, hidden: [],
        say: (line) => say(`${prefix()}${line}`),
        warn: (line) => warn(`${prefix()}${line}`),
        emit: (event) => {
          if (seat === null) return emitEvent(event);
          if (event.type === "staged-units") {
            if (unitsSaid) return;
            unitsSaid = true;
          }
          emitEvent({ ...event, seat });
        },
      };
      return state;
    };
    // Side by side seats share one fair concurrency pool so parallel seats
    // never exceed the global laptop live-session limit.
    const sharedSessionPool: SessionPool | null = set !== null ? createSessionPool(inputs.sessionConcurrency ?? REVIEW_SESSIONS_CONCURRENCY) : null;
    // The reviewer phase with one reviewer, from its boundary check to the
    // result: a fresh conversation, coverage counted from nothing, the
    // driver's own `traced`, and `deadline`. The snapshot, the scan and the
    // brief's inputs are the run's. Returns `restart` when a list's entry
    // could not serve, before anything is finished or handed to the host.
    // The result is not yet handed to the host: the caller does that.
    const reviewWith = async (seat: Seat | null, deadline: number, ctx: SeatState): Promise<SeatResult | { restart: PassedReviewer["outcome"]; reason: string; calls: CallRecord[] }> => {
      const { say, warn, clock, passed } = ctx;
      const singleSent = (): Pick<Report, "sent_to" | "keyless"> =>
        ctx.seat === null && ctx.sentTo.length > 0
          ? redactStored({ sent_to: [...ctx.sentTo], ...(ctx.keyless.length > 0 ? { keyless: [...ctx.keyless] } : {}) }, p.secrets)
          : {};
      let session: (Speaker & { close(): Promise<void>; kill?(): void }) | null = null;
      const agent = seat !== null && "driver" in seat ? seat : null;
      const keyed = seat !== null && "keyed" in seat ? seat.keyed : null;
      // The model this seat reviews with: a keyed provider's, or the host's.
      // A keyed provider's host joins the seat's sent_to when a request to
      // it starts, never before.
      const model: NonNullable<ReviewDeps["model"]> | null = keyed
        ? {
            reviewer: {
              ...keyed.reviewer,
              complete: (request) => {
                // An address is keyless only while no request to it took a key.
                const first = !ctx.sentTo.includes(keyed.host);
                if (first) ctx.sentTo.push(keyed.host);
                if (keyed.keyEnv !== null) ctx.keyless = ctx.keyless.filter((h) => h !== keyed.host);
                else if (first) ctx.keyless.push(keyed.host);
                return keyed.reviewer.complete.call(keyed.reviewer, request);
              },
            },
          }
        : hostModel;
      // A keyed seat's calls retry their passing failures; a host model retries
      // only when the host opted in with a classifier. All sessions of one seat
      // share one pace, so one rate limit slows the whole seat.
      const retry = keyed ? (deps.retry ?? DEFAULT_RETRY) : hostModel?.retry?.policy ?? null;
      const classify = keyed ? undefined : hostModel?.retry?.classify;
      const pace = retry ? seatPace(retry) : null;
      const paced = retry && pace ? { retry, pace, ...(classify ? { classify } : {}) } : {};
      const secondPaced = hostModel?.retry ? { retry: hostModel.retry.policy, pace: seatPace(hostModel.retry.policy), classify: hostModel.retry.classify } : {};
      // A reviewer whose trace is not complete (Codex) has no read counted:
      // coverage is the brief and the correction rounds only. The brain's own
      // log of a model reviewer's tools is complete.
      const traced = agent ? agent.driver.traced : true;
      // The list entry's model and effort, with medium as the runtime default
      // effort for tools that take reasoning effort (Claude Code, Codex) so
      // an entry, auto run or bare --reviewer never falls back to high.
      const effort = agent?.entry?.effort ?? (agent ? defaultReviewerEffort(agent.driver.name) : undefined);
      const tuned = { ...(agent?.entry?.model !== undefined ? { model: agent.entry.model } : {}), ...(effort !== undefined ? { effort } : {}) };
      const label = agent ? `${agent.driver.name} ${agent.version}${tuned.model !== undefined ? `, model ${tuned.model}` : ""}${tuned.effort !== undefined ? `, effort ${tuned.effort}` : ""}` : keyed ? `model ${keyed.reviewer.model} through ${keyed.provider}` : `model ${model?.reviewer.model}`;
      // The first failure of this run that says the entry's model cannot
      // serve (a list only). It stops every live session at once, and no new
      // one starts: none of their answers is used.
      let unserved: string | null = null;
      // Set once any turn of this run ended in a boundary breach, whatever
      // the driver's `traced` says (turn.boundary or session.breach()).
      let breached = false;
      // The first failure of this run that says a start-up could not be
      // checked. Every later session would fail the same way, so none starts.
      let unchecked: string | null = null;
      // A failed attempt is dropped for the next entry only when it kept to
      // its boundary: no turn of it breached, no served call outside it, no
      // tool it was not given, the snapshot (and the driver's own review
      // copy) as it was. Else it ends the review, as any run does.
      // A keyed seat's tools are the brain's own, logged whole: the model
      // record's rule (outcome.ts) says whether one served call left them.
      // The driver's own review copy as it was made; a check that throws
      // counts as a change.
      const copyIntact = (): boolean => {
        try {
          return agent?.driver.copyUnchanged?.(prep.snapshot.tree) !== false;
        } catch {
          return false;
        }
      };
      const modelToolBreached = (log: readonly ToolLogEntry[]): boolean =>
        log.some((t) => t.ok && (!(TOOL_NAMES as readonly string[]).includes(t.tool) || t.inside !== true || t.inScope === false));
      const keptBoundary = async (trace: readonly TraceEntry[], log: readonly ToolLogEntry[]): Promise<boolean> =>
        !breached && (keyed ? !modelToolBreached(log) : !(traced && crossedBoundary(trace, tools))) && (await hashTree(prep.snapshot.tree)) === before && copyIntact();
      const watch = async (sent: Promise<Turn>): Promise<Turn> => {
        const turn = await sent;
        if (turn.boundary === true) breached = true;
        if (unchecked === null && startUnchecked(turn.failure)) unchecked = turn.failure;
        if (ctx.canRestart && seat !== null && unserved === null && cannotServe(turn.failure)) {
          unserved = turn.failure;
          for (const live of ctx.sessions) {
            try { live.kill?.(); } catch { /* Stop the remaining sessions too. */ }
          }
        }
        return turn;
      };
      // The driver's per-run proof of its boundary (Codex's sandbox probe),
      // on the redacted snapshot, before its hash is taken.
      // Side by side, every check ran before any seat started: the answer is
      // looked up, and no check runs while another seat reads the snapshot.
      clock.enter("reviewer");
      const unsafe = !agent ? null : ctx.prechecked ? (ctx.prechecked.has(agent.driver.name) ? ctx.prechecked.get(agent.driver.name)! : "its boundary check did not run before the reviewers started") : ((await agent.driver.check?.({ snapshotDir: prep.snapshot.tree, bin: agent.bin, register: (cleanup) => (checking = cleanup) })) ?? null);
      if (agent && unsafe !== null) {
        // A list moves on to its next entry, which runs its own check.
        if (ctx.canRestart) return { restart: "skipped", reason: unsafe, calls: [] };
        return { ended: "unavailable", reasons: [`${agent.driver.name}: ${unsafe}`], change, scan, secrets: p.secrets };
      }
      clock.enter("brief");
      const before = (ctx.baseline ??= await hashTree(prep.snapshot.tree));
      const lineCount = lineCounter(prep.snapshot.tree);
      // A secret in a path would reach the reviewer through any listing: the
      // reviewer is not started and the review is incomplete.
      const refused = redaction.named > 0 ? "a file name in the change holds a secret the scanners found, so the reviewer was not started; rename the file" : null;
      // Before a keyed seat's first request: where the change goes, as a
      // warning, which --quiet does not hide.
      if (keyed && refused === null && !stopped) {
        warn(`openqodex: this review sends the change to ${keyed.provider} at ${keyed.baseUrl}. ${keyed.keyEnv !== null ? `It uses the key in ${keyed.keyEnv}.` : "It sends no key."}`);
      }
      // What a model reviewer's tools read: the snapshot, the change, the
      // graph, and the folder scopes when the review has any.
      const box: ToolBox = {
        snapshotDir: prep.snapshot.tree,
        change,
        secrets: p.secrets,
        graph,
        graphNote: graph === null && queryCallers === null ? `the graph is ${impact.status}${impact.reasons.length > 0 ? `: ${impact.reasons.join("; ")}` : ""}` : null,
        ...(queryCallers !== null ? { queryCallers } : {}),
        ...(deps.scoped?.folderScopes ? { admit: deps.scoped.admit } : {}),
      };
      const impactBlockFor = (files?: readonly string[]) => (files && files.length > 0 ? renderImpactBlock(impact, { files }) : renderImpactBlock(impact));
      const briefArgs = { change, scan, lenses, config, secrets: p.secrets, impactBlock: renderImpactBlock(impact), hasGraph: impact.status === "ok" || impact.status === "partial", instructions: instructions.text, instructionFiles: instructions.files, ...(instructions.from ? { instructionsFrom: instructions.from } : {}), target: prep.target, confidenceFloor: inputs.confidenceFloor, context: context?.shown };
      const unitLensCache = new Map<string, SelectedLens[]>();
      const lensesForUnit = (files: readonly string[]): SelectedLens[] => {
        const key = files.join("\0");
        let selected = unitLensCache.get(key);
        if (!selected) {
          selected = selectLensesForUnit(change, files, undefined, covered);
          unitLensCache.set(key, selected);
        }
        return selected;
      };
      const makeFindBrief = (otherFilesOf: (unit: ReviewUnit) => ReadonlySet<string> | undefined) =>
        (unit: ReviewUnit, pass: import("@openqodex/core").FindPass, prior?: import("@openqodex/core").FindPrior) => {
          const others = otherFilesOf(unit);
          const unitLenses = lensesForUnit(unit.files);
          return {
            ...buildFindBrief({
              ...briefArgs,
              impactBlock: impactBlockFor(unit.files),
              lenses: unitLenses,
              neighbourhoodBlock: withCrossFile(() => contractsBlock(neighbourhood, unit.files), unit.files, others),
              surfaceBlock: surfaceBlock(unit.files),
            }, unit, pass, prior),
            lenses: unitLenses,
          };
        };
      // What a finder brief holds besides its unit's hunks: the blocks every
      // finder brief has (the instructions, the context items, the graph), and
      // the most the unit's own can add (the code around its files, its
      // surface block and its lenses). Each part is cut small enough to fit
      // a brief beside them, and the plan keeps their room free.
      const stageable = mode.staged && !prep.whole && refused === null;
      const sharedBytes = stageable ? Buffer.byteLength(makeFindBrief(() => undefined)({ id: "u1", files: [], hunks: [], diffBytes: 0 }, "all").text, "utf8") : 0;
      const ownBytes = NEIGHBOURHOOD_BLOCK_BYTES + SURFACE_BLOCK_BYTES + MAX_UNIT_LENSES_BYTES;
      // Side by side, the parts and the plan depend on the change only: every
      // seat takes the first seat's. The seats share the sessions that run at once.
      const parts = ctx.seat !== null && sharedParts !== null ? sharedParts : (() => {
        const inventory = stageable ? obligations(change, fragmentSnapshotText(prep.snapshot.tree), stagedDiffCache(change, p.secrets), partBudget(sharedBytes, ownBytes)) : [];
        // The single pass builds no inventory, but its pages still cut removed
        // lines into fragments. They need the run's one secrets list on record.
        if (inventory.length === 0) setFragmentSource(change, (path, from, to) => snapshotByteLines(prep.snapshot.tree, path, from, to), p.secrets);
        const lanes = Math.max(1, Math.floor((inputs.sessionConcurrency ?? REVIEW_SESSIONS_CONCURRENCY) / (set?.length ?? 1)));
        return { inventory, plan: planReview({ change, hunks: inventory, impact, lanes, deep: config.deep === true, capSeconds: inputs.timeoutMs / 1000, fixedBytes: sharedBytes, ownBytes }) };
      })();
      if (ctx.seat !== null) sharedParts = parts;
      // Each seat works on its own copy: a staged run notes on its parts.
      const { inventory, plan: { units, coarse } } = ctx.seat !== null ? structuredClone(parts) : parts;
      const findBrief = makeFindBrief((unit) => {
        if (units.length <= 1) return undefined;
        const own = new Set(unit.files);
        const others = new Set<string>();
        for (const other of units) {
          if (other.id === unit.id) continue;
          for (const file of other.files) if (!own.has(file)) others.add(file);
        }
        return others.size > 0 ? others : undefined;
      });
      const staged = mode.staged && !prep.whole && refused === null && inventory.length > 0;
      if (staged) {
        const stagedLenses: SelectedLens[] = [];
        const seenLenses = new Set<string>();
        for (const unit of units) {
          for (const lens of lensesForUnit(unit.files)) {
            if (seenLenses.has(lens.name)) continue;
            seenLenses.add(lens.name);
            stagedLenses.push(lens);
          }
        }
        const stagedManifest: RunManifest = {
          ...manifest,
          lenses: stagedLenses.map((l) => ({ name: l.name, confidenceFloor: l.confidenceFloor })),
        };
        const sameLenses =
          manifest.lenses.length === stagedManifest.lenses.length &&
          manifest.lenses.every((l, i) => l.name === stagedManifest.lenses[i]!.name && l.confidenceFloor === stagedManifest.lenses[i]!.confidenceFloor);
        if (!stagedManifestSent && !sameLenses) {
          stagedManifestSent = true;
          emitEvent({ type: "brief", manifest: stagedManifest, scan, brief: brief.text, impact });
        }
        const startedIso = new Date(deps.now()).toISOString();
        const started = deps.now();
        const shared: CallRecord[] = [];
        const budgetState = { pending: Promise.resolve(), refused: false };
        const modelSessions: ModelSession[] = [];
        clock.enter("reviewer");
        const activeUnitCount = units.filter((u) => !(u.hunks.length > 0 && u.hunks.every((h) => h.exempt))).length;
        say(`Reviewer: ${label}; staged review, ${activeUnitCount} ${activeUnitCount === 1 ? "unit" : "units"}, ${activeUnitCount} finder ${activeUnitCount === 1 ? "session" : "sessions"}, then verifiers; this takes several minutes`);
        const acquireSeatSlot = sharedSessionPool !== null && ctx.seat !== null ? () => sharedSessionPool.acquire(`seat:${ctx.seat}`) : null;
        const checkpointReviewer: CheckpointReviewer = agent
          ? { driver: agent.driver.name, version: agent.version, model: tuned.model ?? null, effort: tuned.effort ?? null }
          : { driver: keyed?.provider ?? "model", version: null, model: model!.reviewer.model, effort: null };
        const stagedCheckpoint: StagedCheckpoint | undefined = inputs.checkpoint
          ? {
              ...inputs.checkpoint,
              reviewer: checkpointReviewer,
              ...(inputs.checkpoint.save
                ? {
                    save: (data, ctx) => inputs.checkpoint!.save!(redactStored(data, p.secrets), ctx),
                  }
                : {}),
            }
          : undefined;
        const stagedRun = await runStagedReview({
          snapshotDir: prep.snapshot.tree, change, citationChange: full, scan, config, manifest: stagedManifest, secrets: p.secrets, deadline, now: deps.now, traced, model: model !== null, timedOut: inputs.timedOut, findTimedOut: inputs.findTimedOut, confidenceFloor: inputs.confidenceFloor, instructions: instructions.text, instructionFiles: instructions.files, impact, ...(inputs.sessionConcurrency !== undefined ? { sessionConcurrency: inputs.sessionConcurrency } : {}), ...(acquireSeatSlot ? { acquireSession: acquireSeatSlot } : {}), ...(stagedCheckpoint ? { checkpoint: stagedCheckpoint } : {}), say, stopped: () => stopped || unserved !== null || unchecked !== null,
          inventory, units, coarse, findBrief,
          onUnits: (units) => ctx.emit({ type: "staged-units", units }),
          // The verifier also gets the code around every changed file its
          // candidates cite, the cited lines of every other file, and the
          // matching docs and surfaces block for those files.
          verifyBrief: (batch) => {
            const ownFiles = batch.files?.length ? batch.files : [batch.file];
            const files = [...new Set([...ownFiles, ...batch.candidates.flatMap((c) => c.kind === "finder" ? c.candidate.evidence.filter((e) => !e.removed).map((e) => e.file_path) : [])])];
            return buildVerifyBrief({ ...briefArgs, impactBlock: impactBlockFor(files), lenses: stagedLenses, neighbourhoodBlock: withCrossFile(() => citedBlock(prep.snapshot.tree, batch, p.secrets), files), surfaceBlock: surfaceBlock(files) }, batch);
          },
          openSession: (role) => {
            if (stopped) throw new Error("the review stopped");
            if (unserved !== null) throw new Error(unserved);
            if (unchecked !== null) throw new Error(unchecked);
            const modelSessionForRole = model ? modelSession({ reviewer: model.reviewer, role, budget: model.budget, box, now: deps.now, deadline, shared, budgetState, ...paced }) : null;
            if (modelSessionForRole) modelSessions.push(modelSessionForRole);
            const metered = agent ? meterSession(agentReviewer(agent.driver, { snapshotDir: prep.snapshot.tree, deadline, bin: agent.bin, web: inputs.web, ...tuned, secrets: p.secrets }), { driver: agent.driver.name, role, now: deps.now }) : null;
            const opened = register(modelSessionForRole ?? metered!.session, ctx);
            return {
              send: (text) => watch(opened.send(text)),
              pid: metered?.session.pid ?? null,
              attempts: modelSessionForRole?.attempts,
              get sentRounds() { return modelSessionForRole?.sentRounds; },
              ...(metered ? { calls: () => metered.calls() } : {}),
              close: async () => {
                await opened.close();
                if (metered?.session.breach?.() != null) breached = true;
              },
              breach: () => metered?.session.breach?.() ?? null,
              kill: () => opened.kill?.(),
            };
          },
          onStarted: (role, pid) => {
            ctx.emit({ type: "started", driver: agent?.driver.name ?? keyed?.provider ?? "model", version: agent?.version ?? model!.reviewer.model, pid, role, ...(!agent && keyed ? { kind: "keyed" as const } : {}) });
          },
          onEnded: (session) => ctx.emit({ type: "session-ended", session: redactStored(session, p.secrets) }),
          onBrief: (role, text) => ctx.emit({ type: "staged-brief", role, brief: redact(text) }),
          onRound: (round) => ctx.emit({ type: "round", round: redactStored(round, p.secrets) }),
        });
        if (unserved !== null && (await keptBoundary(stagedRun.trace, modelSessions.flatMap((s) => s.log)))) return { restart: "failed", reason: unserved, calls: stagedRun.usage.calls };
        clock.enter("finalize");
        // A changed review copy reads as a changed snapshot (null). The
        // shared snapshot's own hash is kept apart for side by side.
        const common = await hashTree(prep.snapshot.tree);
        ctx.moved = common !== before;
        const after = copyIntact() ? common : null;
        const sessionOrder = new Map(stagedRun.sessions.map((s, i) => [s.role, i]));
        const modelLog = modelSessions.flatMap((s) => s.log).sort((a, b) => (sessionOrder.get(a.session ?? "") ?? 0) - (sessionOrder.get(b.session ?? "") ?? 0));
        const finishedUnitSet = new Set(stagedRun.finishedUnits);
        const acceptedFinderRoles = new Set(stagedRun.sessions.filter((s) => s.role.startsWith("finder:") && s.failure === null && (s.unit === undefined || finishedUnitSet.has(s.unit))).map((s) => s.role));
        const coverageTrace = traced ? stagedRun.trace.filter((t) => t.session === undefined || acceptedFinderRoles.has(t.session)) : [];
        const coverageModelLog = modelLog.filter((t) => t.session === undefined || acceptedFinderRoles.has(t.session));
        const coverage = model
          ? modelCoverage({ change, briefSent: true, obligations: stagedRun.obligations, briefCarried: stagedRun.briefCarried, digestCarried: stagedRun.digestCarried, toolLog: coverageModelLog.map(modelToolEntry), delivered: stagedRun.delivered, lineCount })
          : readCoverage({ change, obligations: stagedRun.obligations, briefCarried: stagedRun.briefCarried, digestCarried: stagedRun.digestCarried, trace: coverageTrace, lineCount, delivered: stagedRun.delivered });
        const notes = [...(stagedRun.report.notes ?? []), ...(ctx.runNotes ? runNotes() : [])];
        const switched = ctx.switched && (stagedRun.sessions.length > 0 || stagedRun.missing.length === 0) ? redactStored(ctx.switched, p.secrets) : undefined;
        const report = redactStored({ ...stagedRun.report, impact, ...(notes.length ? { notes } : {}), ...(switched ? { switched } : {}), timings: clock.timings(), ...(mode.record ? { review_mode: mode.record } : {}), ...singleSent() }, p.secrets);
        ctx.hidden = redactStored(stagedRun.hidden, p.secrets);
        const stagedBreached = breached || stagedRun.causes.some((c) => c.cause === "boundary_breach");
        const primaryCrossed = stagedBreached ||
          after === null ||
          ctx.moved ||
          (model ? modelToolBreached(modelLog) : traced && crossedBoundary(stagedRun.trace, tools));
        if (model) {
          const evidence: ModelReviewEvidence = redactStored({
            reviewer: "primary", model: model.reviewer.model, changeId: change.id, snapshot: { tree: prep.tree, before, after }, candidates: { total: stagedRun.required, disposed: stagedRun.disposed }, ...(stagedRun.isolatedUnchecked ? { isolatedUnchecked: stagedRun.isolatedUnchecked } : {}), coverage, briefSent: modelSessions.some((s) => s.sentRounds > 0) || stagedRun.answered, toolLog: modelLog, attempts: stagedRun.usage.calls, rounds: stagedRun.sessions.reduce((n, s) => n + s.rounds, 0), submissionErrors: [], failure: null, tools: [...TOOL_NAMES], startedAt: startedIso, endedAt: new Date(deps.now()).toISOString(), durationMs: deps.now() - started, sessions: stagedRun.sessions, missing: stagedRun.missing, ...(stagedBreached ? { boundary: true as const } : {}),
          }, p.secrets);
          // The optional second reviewer retains its existing single pass.
          let second: SecondRun | null = null;
          const secondModel = model.second;
          // Never after a breach: one the stages halted on, or a snapshot
          // that changed under the primary.
          const isRequiredRefusal = (a: { outcome: string; reviewer?: string }) =>
            a.outcome === "refused" && a.reviewer !== "verifier:reconcile" && !a.reviewer?.endsWith(":deep");
          if (secondModel && !evidence.attempts.some(isRequiredRefusal) && !stopped && !primaryCrossed) {
            clock.enter("reviewer");
            second = await runSecondReviewer({ reviewer: secondModel, budget: model.budget, box, earlier: evidence.attempts, now: deps.now, deadline, ...secondPaced,
              started: (s) => { session = register(s, ctx); say(`Second reviewer: model ${secondModel.model} started`); },
              converse: (s) => converse({ session: s, snapshotDir: prep.snapshot.tree, brief: brief.text, deadline, traced: true, say, now: deps.now,
                check: (submission, trace, delivered) => {
                  const checked = checkSubmission({ change: full, scan, manifest, config, submission, lineCount, confidenceFloor: inputs.confidenceFloor, instructionFiles: instructions.files });
                  return { report: checked.ok ? checked.report : null, errors: checked.ok ? [] : checked.errors, notes: checked.ok ? [] : checked.notes, unread: singlePassModelCoverage({ change, briefSent: true, diffFiles: brief.diffFiles, toolLog: (trace as ToolLogEntry[]).map(modelToolEntry), delivered, lineCount }).unread, required: checked.required, disposed: checked.disposed };
                },
                deliver: (unread, earlier) => deliverRanges({ snapshotDir: prep.snapshot.tree, unread, earlier, secrets: p.secrets, change }),
                onRound: (round) => { const kept = redactStored({ ...round, by: "second" as const }, p.secrets); stagedRun.rounds.push(kept); ctx.emit({ type: "round", round: kept }); },
              }),
              evidence: async (s, t, startedAt) => modelEvidence({ role: "second", model: secondModel.model, session: s, talk: t, change, snapshot: { tree: prep.tree, before: after ?? before, after: await hashTree(prep.snapshot.tree) }, diffFiles: brief.diffFiles, lineCount, secrets: p.secrets, startedAt }),
            });
            clock.enter("finalize");
          }
          const calls = [...ctx.earlierCalls, ...stagedRun.usage.calls, ...(second?.evidence.attempts ?? [])];
          const progress = { paths: change.files.map((f) => f.path), unfinished: fileProgress({ paths: change.files.map((f) => f.path), units, finishedUnits: stagedRun.finishedUnits, unread: coverage.unread, unverifiedFiles: stagedRun.unverifiedFiles }).unfinished };
          return { ended: "model-reviewed", neighbourhood: neighbourhoodStatus(neighbourhood), causes: stagedRun.causes, progress, report, evidence, submission: stagedRun.submission, change: full, scan, secrets: p.secrets, usage: { calls, totals: usageTotals(calls) }, rounds: redactStored(stagedRun.rounds, p.secrets), ledger: redactStored(stagedRun.ledger, p.secrets), ...(second ? { second } : {}), ...(context ? { context: context.manifest } : {}), ...keyedResult(ctx, keyed), ...(stagedRun.answered ? {} : { unanswered: true as const }) };
        }
        const totals = stagedRun.usage.totals;
        const reviewer: ReviewerRecord = {
          driver: agent!.driver.name,
          version: agent!.version,
          ...tuned,
          ...(passed.length > 0 ? { passed } : {}),
          ...(switched ? { switched } : {}),
          pid: null,
          started_at: startedIso,
          ended_at: new Date(deps.now()).toISOString(),
          duration_ms: deps.now() - started,
          rounds: stagedRun.sessions.reduce((n, s) => n + s.rounds, 0),
          usage: {
            turns: stagedRun.sessions.reduce((n, s) => n + s.usage.turns, 0),
            input_tokens: totals.inputTokens,
            output_tokens: totals.outputTokens,
            ...(totals.freshInputTokens !== null ? { fresh_input_tokens: totals.freshInputTokens } : {}),
            ...(totals.cacheReadTokens !== null ? { cache_read_tokens: totals.cacheReadTokens } : {}),
            ...(totals.cacheWriteTokens !== null ? { cache_write_tokens: totals.cacheWriteTokens } : {}),
            cost_usd: totals.costUsd,
          },
          sessions: stagedRun.sessions,
        };
        const completion = redactStored(completionRecord({ change, reviewer, snapshot: { tree: prep.tree, before, after }, candidates: { total: stagedRun.required, disposed: stagedRun.disposed }, ...(stagedRun.isolatedUnchecked ? { isolatedUnchecked: stagedRun.isolatedUnchecked } : {}), coverage, trace: stagedRun.trace, submissionErrors: [], wholeRepo: false, missing: stagedRun.missing, traced, tools, ...(stagedBreached ? { boundary: true } : {}) }), p.secrets);
        report.completion = completion;
        if (completion.status !== "complete") report.verdict = "incomplete";
        return { ended: "reviewed", report, completion, display: buildDisplay({ change: full, secrets: p.secrets }), submission: stagedRun.submission, trace: redactStored(stagedRun.trace, p.secrets), change: full, secrets: p.secrets, whole: false, target: prep.target ?? null, usage: redactStored(withEarlier(ctx, stagedRun.usage), p.secrets), rounds: redactStored(stagedRun.rounds, p.secrets), verdicts: redactStored(stagedRun.verdicts, p.secrets), ledger: redactStored(stagedRun.ledger, p.secrets), ...(context ? { context: context.manifest } : {}), ...(stagedRun.answered ? {} : { unanswered: true as const }) };
      }
      let modelTalk: ModelSession | null = null;
      // An agent's usage is recorded round by round as its turns come back;
      // the turns reach the conversation unchanged.
      let metered: { session: ReviewerSession; calls(): CallRecord[] } | null = null;
      let pid: number | null = null;
      const attemptCalls: CallRecord[] = [];
      clock.enter("reviewer");
      let notStarted = refused ?? (stopped ? "the review stopped before the reviewer was started" : null);
      const acquireSeatSlot = sharedSessionPool !== null && ctx.seat !== null ? () => sharedSessionPool.acquire(`seat:${ctx.seat}`) : null;
      const startAgent = () => {
        const nextMetered = meterSession(agentReviewer(agent!.driver, { snapshotDir: prep.snapshot.tree, deadline, bin: agent!.bin, web: inputs.web, ...tuned, secrets: p.secrets }), { driver: agent!.driver.name, now: deps.now });
        const nextSession = register(nextMetered.session, ctx);
        const nextPid = nextMetered.session.pid;
        ctx.emit({ type: "started", driver: agent!.driver.name, version: agent!.version, pid: nextPid });
        say(`Reviewer: ${label} started${nextPid !== null ? ` (process ${nextPid})` : ""}; this takes several minutes`);
        return { metered: nextMetered, session: nextSession, pid: nextPid };
      };
      let releaseOneStepSlot: (() => void) | null = null;
      if (notStarted === null && (model || agent)) {
        releaseOneStepSlot = acquireSeatSlot ? await acquireSeatSlot() : null;
        if (stopped || deps.now() >= deadline) {
          releaseOneStepSlot?.();
          releaseOneStepSlot = null;
          notStarted = stopped ? "the review stopped before the reviewer was started" : (inputs.timedOut ?? TIMED_OUT);
        } else {
          try {
            if (model) {
              modelTalk = modelSession({
                reviewer: model.reviewer,
                role: "primary",
                budget: model.budget,
                box,
                now: deps.now,
                deadline,
                ...paced,
              });
              session = register(modelTalk, ctx);
              ctx.emit({ type: "started", driver: keyed?.provider ?? "model", version: model.reviewer.model, pid: null, ...(keyed ? { kind: "keyed" as const } : {}) });
              say(`Reviewer: ${label} started; this takes several minutes`);
            } else if (agent) {
              ({ metered, session, pid } = startAgent());
            }
          } catch (error) {
            releaseOneStepSlot?.();
            releaseOneStepSlot = null;
            throw error;
          }
        }
      }
      let startedIso = new Date(deps.now()).toISOString();
      const now = deps.now();
      // The findings below the threshold of each report that passed the checks.
      const hiddenOf = new WeakMap<Report, ReportFinding[]>();
      // The checks every answer passes, and the changed ranges a correction
      // round carries: the same for the primary and the second reviewer.
      const check: Parameters<typeof converse>[0]["check"] = (submission, trace, delivered) => {
        const r = checkSubmission({ change: full, scan, manifest, config, submission, lineCount, wholeRepo: prep.whole ? { lines: prep.whole.lines } : undefined, confidenceFloor: inputs.confidenceFloor, instructionFiles: instructions.files, ...(mode.tier ? { tier: true } : {}) });
        if (r.ok) hiddenOf.set(r.report, r.hidden);
        // A model reviewer's reads count once a request carrying them was sent.
        const unread = prep.whole
          ? []
          : model
            ? singlePassModelCoverage({ change, briefSent: true, diffFiles: brief.diffFiles, toolLog: (trace as ToolLogEntry[]).map(modelToolEntry), delivered, lineCount }).unread
            : singlePassCoverage({ change, diffFiles: brief.diffFiles, trace: traced ? trace : [], lineCount, delivered }).unread;
        return { report: r.ok ? r.report : null, errors: r.ok ? [] : r.errors, notes: r.ok ? [] : r.notes, unread, required: r.required, disposed: r.disposed };
      };
      const deliver: Parameters<typeof converse>[0]["deliver"] = (unread, earlier) => deliverRanges({ snapshotDir: prep.snapshot.tree, unread, earlier, secrets: p.secrets, change });
      // Every correction round, redacted as the report is (an answer or a
      // check error can quote a secret), kept and sent to the host at once.
      const rounds: CorrectionRound[] = [];
      const onRound = (by: ReviewerRole) => (round: Omit<CorrectionRound, "by">): void => {
        const kept = redactStored({ by, ...round }, p.secrets);
        rounds.push(kept);
        ctx.emit({ type: "round", round: kept });
      };
      // The second reviewer, once the primary is done: on the same brief,
      // snapshot, tools, checks, deadline and budget. Not after a budget
      // refusal, which has ended the review, and not when the primary was not
      // started.
      const secondReview = async (m: NonNullable<ReviewDeps["model"]>, primary: ModelSession | null, first: ModelReviewEvidence): Promise<SecondRun | null> => {
        // Never after a breach: a turn that crossed its boundary, or a
        // snapshot that changed under the primary.
        const isRequiredRefusal = (a: { outcome: string; reviewer?: string }) =>
          a.outcome === "refused" && a.reviewer !== "verifier:reconcile" && !a.reviewer?.endsWith(":deep");
        if (!m.second || primary === null || first.attempts.some(isRequiredRefusal) || breached || first.snapshot.after !== first.snapshot.before || modelToolBreached(first.toolLog)) return null;
        const releaseSecond = acquireSeatSlot ? await acquireSeatSlot() : null;
        if (stopped || deps.now() >= deadline) {
          releaseSecond?.();
          return null;
        }
        const reviewer = m.second;
        try {
          return await runSecondReviewer({
            reviewer,
            budget: m.budget,
            box,
            earlier: first.attempts,
            now: deps.now,
            deadline,
            ...secondPaced,
            started: (s) => {
              session = register(s, ctx);
              say(`Second reviewer: model ${reviewer.model} started`);
            },
            converse: (s) => converse({ session: s, snapshotDir: prep.snapshot.tree, brief: brief.text, deadline, traced: true, say, now: deps.now, check, deliver, onRound: onRound("second"), timedOut: inputs.timedOut }),
            evidence: async (s, t, startedAt) => modelEvidence({ role: "second", model: reviewer.model, session: s, talk: t, change, snapshot: { tree: prep.tree, before: first.snapshot.after ?? first.snapshot.before, after: await hashTree(prep.snapshot.tree) }, diffFiles: brief.diffFiles, lineCount, secrets: p.secrets, startedAt }),
          });
        } finally {
          releaseSecond?.();
        }
      };
      const runOneStep = async (): Promise<Conversation> => {
        if (session === null) {
          releaseOneStepSlot?.();
          releaseOneStepSlot = null;
          return { rounds: 0, trace: [], usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, report: null, checked: null, errors: [], required: 0, disposed: 0, failure: notStarted, submission: null, delivered: [], carried: [], startedAt: now, endedAt: now };
        }
        const active = session;
        return await converse({
          session: active,
          snapshotDir: prep.snapshot.tree,
          brief: brief.text,
          deadline,
          traced,
          say,
          now: deps.now,
          check,
          deliver,
          onRound: onRound("primary"),
          timedOut: inputs.timedOut,
        }).finally(async () => {
          try { await active.close(); }
          finally {
            releaseOneStepSlot?.();
            releaseOneStepSlot = null;
          }
        });
      };
      let talk = await runOneStep();
      // A breach the driver saw after the last answer, when no turn was left
      // to carry it, is the review's failure, as one in a turn is.
      let late = metered?.session.breach?.() ?? null;
      if (late !== null) {
        if (talk.boundary !== true) talk.failure = late;
        talk.boundary = true;
      }
      if (talk.boundary === true) breached = true;
      // Retry once when an agent session stopped on silence and time remains.
      if (agent && talk.failure === SILENCE_TIMED_OUT && !stopped && !breached && deps.now() < deadline && (await keptBoundary(talk.trace, [])) && !stopped) {
        attemptCalls.push(...(metered?.calls() ?? []));
        say(`Reviewer: ${label} produced no output for 5 minutes and was stopped; retrying once`);
        releaseOneStepSlot = acquireSeatSlot ? await acquireSeatSlot() : null;
        if (stopped || deps.now() >= deadline) {
          releaseOneStepSlot?.();
          releaseOneStepSlot = null;
        } else {
          try {
            ({ metered, session, pid } = startAgent());
          } catch (error) {
            releaseOneStepSlot?.();
            releaseOneStepSlot = null;
            throw error;
          }
          startedIso = new Date(deps.now()).toISOString();
          talk = await runOneStep();
          late = metered?.session.breach?.() ?? null;
          if (late !== null) {
            if (talk.boundary !== true) talk.failure = late;
            talk.boundary = true;
          }
          if (talk.boundary === true) breached = true;
        }
      }
      if (ctx.canRestart && seat !== null && cannotServe(talk.failure) && (await keptBoundary(talk.trace, modelTalk?.log ?? []))) return { restart: "failed", reason: talk.failure!, calls: [...attemptCalls, ...(metered?.calls() ?? modelTalk?.attempts ?? [])] };
      clock.enter("finalize");
      if (talk.failure !== null) warn(`openqodex: ${talk.failure}`);
      const common = await hashTree(prep.snapshot.tree);
      ctx.moved = common !== before;
      const after = copyIntact() ? common : null;
      const singlePassBoundary = breached || after === null || ctx.moved || (model ? modelToolBreached(modelTalk?.log ?? []) : traced && crossedBoundary(talk.trace, tools));
      // An answer taken before any boundary breach (late breach, snapshot change,
      // modified review copy, or outside/unallowed tool call) does not count,
      // as in stages.ts: discard its findings and dispositions while keeping
      // the candidate total and any submission errors.
      if (singlePassBoundary) {
        talk.report = null;
        talk.checked = null;
        talk.submission = null;
        talk.disposed = 0;
      }
      const answer = talk.report ?? talk.checked?.report;
      ctx.hidden = redactStored((answer && hiddenOf.get(answer)) ?? [], p.secrets);

      if (model) {
        const evidence = modelEvidence({ role: "primary", model: model.reviewer.model, session: modelTalk, talk, change, snapshot: { tree: prep.tree, before, after }, diffFiles: brief.diffFiles, lineCount, secrets: p.secrets, startedAt: startedIso });
        clock.enter("reviewer");
        const second = await secondReview(model, modelTalk, evidence);
        clock.enter("finalize");
        // The checked report, or an empty one; the model record goes in it
        // where the record is built (modelReport). A host that gave the clock
        // reads it again once it has finished the report.
        const notes = ctx.runNotes ? runNotes() : [];
        const report: Report = { ...(talk.report ?? talk.checked?.report ?? incompleteReport(full, scan, config, deps.now())), ...(notes.length ? { notes } : {}), impact, timings: clock.timings(), ...(mode.record ? { review_mode: mode.record } : {}), ...singleSent() };
        const calls = [...ctx.earlierCalls, ...evidence.attempts, ...(second?.evidence.attempts ?? [])];
        return { ended: "model-reviewed", neighbourhood: neighbourhoodStatus(neighbourhood), causes: [], progress: { paths: change.files.map((f) => f.path), unfinished: null }, report, evidence, submission: talk.report ? talk.submission : (talk.checked?.submission ?? talk.submission), change: full, scan, secrets: p.secrets, usage: { calls, totals: usageTotals(calls) }, rounds, ...(second ? { second } : {}), ...(context ? { context: context.manifest } : {}), ...keyedResult(ctx, keyed) };
      }

      const switched = ctx.switched && session !== null ? redactStored(ctx.switched, p.secrets) : undefined;
      const reviewer: ReviewerRecord | null = session === null ? null : {
        // The entry that served, which is not the first one tried after a fallback.
        driver: agent!.driver.name,
        version: agent!.version,
        ...tuned,
        ...(passed.length > 0 ? { passed } : {}),
        ...(switched ? { switched } : {}),
        pid,
        started_at: startedIso,
        ended_at: new Date(talk.endedAt).toISOString(),
        duration_ms: talk.endedAt - talk.startedAt,
        rounds: talk.rounds,
        usage: talk.usage,
      };
      const coverage = singlePassCoverage({ change, diffFiles: brief.diffFiles, trace: traced ? talk.trace : [], lineCount, delivered: talk.delivered });
      // Redacted like the report: a path or a tool input may hold a secret.
      const completion = redactStored(completionRecord({
        change,
        reviewer,
        snapshot: { tree: prep.tree, before, after },
        candidates: { total: talk.required, disposed: talk.disposed },
        coverage,
        trace: talk.trace,
        submissionErrors: talk.errors,
        wholeRepo: prep.whole !== undefined,
        failure: talk.failure,
        tools,
        traced,
        ...(breached ? { boundary: true } : {}),
      }), p.secrets);
      // An incomplete review keeps the findings of an answer that passed every
      // check: the report prints them as the findings so far.
      const notes = [...(ctx.runNotes ? runNotes() : [])];
      const report: Report = {
        ...(talk.report ?? talk.checked?.report ?? incompleteReport(full, scan, config, deps.now())),
        impact: prep.whole ? null : impact,
        completion,
        ...(switched ? { switched } : {}),
        ...(notes.length ? { notes } : {}),
        ...(mode.record ? { review_mode: mode.record } : {}),
        ...singleSent(),
      };
      if (completion.status !== "complete") report.verdict = "incomplete";

      // report.html's code, while the diff and the matched secrets are still
      // in memory: the change as a diff, or for the whole repository a few
      // lines of the redacted snapshot around each cited line.
      const display = prep.whole
        ? buildExcerptDisplay({
            changeId: change.id,
            cited: [
              ...report.findings,
              ...report.dropped.map((d) => (d.cited ? { ...d.cited, line_end: d.cited.line_number } : { file_path: d.candidate.filePath, line_number: d.candidate.lineStart, line_end: d.candidate.lineEnd })),
            ],
            read: snapshotText(prep.snapshot.tree),
            secrets: p.secrets,
          })
        : buildDisplay({ change: full, secrets: p.secrets });
      const calls = [...ctx.earlierCalls, ...attemptCalls, ...(metered?.calls() ?? [])];
      report.timings = clock.timings();
      return { ended: "reviewed", report, completion, display, submission: talk.submission, trace: talk.trace, change: full, secrets: p.secrets, whole: prep.whole !== undefined, target: prep.target ?? null, usage: { calls, totals: usageTotals(calls) }, ...(context ? { context: context.manifest } : {}) };
    };
    // A stand-in's name while it reviews, told apart from every seat's entry.
    // The seats' names are made again together once they end (runSeats).
    const liveName = (entry: ReviewerEntry): string => seatNames([...(set ?? []), entry]).at(-1)!;
    const hostMeta = (sentTo: readonly string[], keyless: readonly string[]) =>
      redactStored({
        ...(sentTo.length > 0 ? { sent_to: [...sentTo] } : {}),
        ...(keyless.length > 0 ? { keyless: [...keyless] } : {}),
      }, p.secrets);
    // One seat from its first entry to its result: an entry that cannot
    // serve hands over to `next`, which picks the entry that takes its place
    // (the list's next one, or side by side a stand-in). Every failover
    // attempt shares the run's one absolute deadline (`until`) so failing
    // over never resets the time budget.
    const seatLoop = async (ctx: SeatState, first: Seat | null, until: number, next: (failed: Seat) => Promise<{ picked: Seat | null; passed: PassedReviewer[] }>): Promise<SeatResult> => {
      let seat = first;
      for (;;) {
        const outcome = await reviewWith(seat, until, ctx);
        if (!("restart" in outcome)) return outcome;
        const failed: PassedReviewer = { ...entryOf(seat!.entry!), outcome: outcome.restart, reason: redact(outcome.reason) };
        ctx.passed.push(failed);
        ctx.earlierCalls.push(...outcome.calls);
        // A boundary check that failed (`skipped`) started no reviewer.
        if (outcome.restart === "failed") ctx.anyStarted = true;
        const failedTools = [...new Set(ctx.passed.filter((x) => x.outcome === "failed" && x.tool !== undefined).map((x) => x.tool!))];
        if (deps.now() >= until) {
          const timeoutReason = inputs.timedOut ?? TIMED_OUT;
          ctx.warn(redact(`openqodex: ${passedReason(failed)}; ${timeoutReason}`));
          const reasons = [...ctx.passed.map(passedReason), timeoutReason].map(redact);
          return { ended: "unavailable", reasons, change, scan, secrets: p.secrets, ...(ctx.anyStarted ? { started: true as const } : {}), ...(failedTools.length > 0 ? { failedTools } : {}), ...(ctx.earlierCalls.length > 0 ? { usage: { calls: ctx.earlierCalls, totals: usageTotals(ctx.earlierCalls) } } : {}), ...hostMeta(ctx.sentTo, ctx.keyless) };
        }
        const after = stopped ? { picked: null, passed: [] } : await next(seat!);
        ctx.passed.push(...after.passed);
        // Every line here goes through the run's redaction, the entries'
        // models included: a model value can match a secret.
        if (after.picked === null) {
          // Every listed entry was skipped before starting (for example Codex
          // logged in but failing its pre-start sandbox check): allow cloud
          // switch before declaring unavailable. Never after an entry started.
          if (!stopped && !ctx.anyStarted && ctx.switched === undefined && ctx.seat === null && list !== null && inputs.projectList === true) {
            const sw = await pickCloudSwitch({ projectList: true, list, passed: ctx.passed, drivers: deps.drivers, repoRoot, cache: readiness, all: inputs.all === true });
            if (sw !== null) {
              ctx.switched = redactStored(sw.switched, p.secrets);
              warn(redact(switchedLine(ctx.switched, "starting")));
              seat = { driver: sw.driver, version: sw.version, bin: sw.bin, entry: sw.entry, index: list.length };
              continue;
            }
          }
          ctx.warn(redact(`openqodex: ${passedReason(failed)}; no reviewer of the project's list is left`));
          const reasons = [...ctx.passed.map(passedReason), ...(stopped ? ["the review stopped"] : [])].map(redact);
          return { ended: "unavailable", reasons, change, scan, secrets: p.secrets, ...(ctx.anyStarted ? { started: true as const } : {}), ...(failedTools.length > 0 ? { failedTools } : {}), ...(ctx.earlierCalls.length > 0 ? { usage: { calls: ctx.earlierCalls, totals: usageTotals(ctx.earlierCalls) } } : {}), ...hostMeta(ctx.sentTo, ctx.keyless) };
        }
        seat = after.picked;
        if (ctx.seat !== null) ctx.name = liveName(seat.entry!);
        ctx.emit({ type: "reviewer-restarted", line: redact(`openqodex: ${passedReason(failed)}; the review starts again with ${entryLabel(seat.entry!)}`) });
      }
    };

    // Side by side: two or three seats, each reviewing the whole change on
    // its own, at the same time, then one report.
    //   1. choose: each entry that can start; one that cannot takes a
    //      stand-in at once; one with neither is unavailable
    //   2. every boundary check, one after another, before anything reads
    //   3. the snapshot's hash, once
    //   4. every seat together, sharing the review's one deadline
    //   5. the hash again, then the merge
    const runSeats = async (entries: readonly ReviewerEntry[]): Promise<ReviewCoreResult> => {
      const pool = list ?? [];
      const keyOf = (e: ReviewerEntry) => JSON.stringify(entryOf(e));
      // Entries a seat holds or has tried are never a stand-in. Taken before
      // any await, so two seats never take one stand-in.
      const tried = new Set(entries.map(keyOf));
      const standIn = async (): Promise<{ picked: Seat | null; passed: PassedReviewer[] }> => {
        const passed: PassedReviewer[] = [];
        for (let i = 0; i < pool.length; i++) {
          const e = pool[i]!;
          if (tried.has(keyOf(e))) continue;
          tried.add(keyOf(e));
          const r = await pickFrom([e], 0, deps.drivers, repoRoot, readiness, keyedPick, () => false);
          passed.push(...r.passed);
          if (r.picked !== null) return { picked: { ...r.picked, index: i }, passed };
        }
        return { picked: null, passed };
      };
      const names = seatNames(entries);
      // 1. The seats.
      clock.enter("reviewer");
      const seats: { ctx: SeatState; first: Seat | null }[] = [];
      for (const [i, entry] of entries.entries()) {
        const own = await pickFrom([entry], 0, deps.drivers, repoRoot, readiness, keyedPick, () => true);
        const passed = [...own.passed];
        let first = own.picked;
        if (first === null) {
          const other = await standIn();
          passed.push(...other.passed);
          first = other.picked;
        }
        const ctx = seatState(i + 1, own.picked === null && first !== null ? liveName(first.entry!) : names[i]!, passed, seatClock(clock));
        if (first === null) ctx.warn(redact(`openqodex: no reviewer can take this seat: ${passed.map(passedReason).join("; ")}`));
        seats.push({ ctx, first });
      }
      // 2. Each driver a seat or a stand-in may use proves its boundary
      // once, before the hash and before any seat starts.
      const prechecked = new Map<string, string | null>();
      const drivers = new Map<string, { driver: ReviewerDriver; bin: string }>();
      for (const s of seats) if (s.first !== null && "driver" in s.first) drivers.set(s.first.driver.name, { driver: s.first.driver, bin: s.first.bin });
      for (const e of pool) {
        if (e.tool === undefined || tried.has(keyOf(e))) continue;
        const can = await entryCanStart(e, deps.drivers, repoRoot, readiness);
        if (can.ok && !drivers.has(can.driver.name)) drivers.set(can.driver.name, { driver: can.driver, bin: can.bin });
      }
      // A check that throws fails that driver alone; the other seats go on.
      for (const [name, { driver, bin }] of drivers) {
        if (stopped) break;
        try {
          prechecked.set(name, (await driver.check?.({ snapshotDir: prep.snapshot.tree, bin, register: (cleanup) => (checking = cleanup) })) ?? null);
        } catch (error) {
          prechecked.set(name, `its boundary check failed: ${(error as Error).message.split("\n")[0]}`);
        }
      }
      // 3. The baseline every seat is checked against.
      clock.enter("brief");
      const baseline = await hashTree(prep.snapshot.tree);
      for (const s of seats) {
        s.ctx.prechecked = prechecked;
        s.ctx.baseline = baseline;
      }
      // 4. Every seat at once. A seat that cannot serve takes a stand-in in
      // the time left; it gets no fresh time. A reviewer error fails that
      // seat on its own while the others go on; a host event handler throw
      // (HostEventError) stops every seat and propagates out of the run.
      clock.enter("reviewer");
      const ran = await Promise.all(seats.map(async (s) => {
        const started = deps.now();
        const result: SeatResult = s.first === null
          ? { ended: "unavailable", reasons: s.ctx.passed.map(passedReason).map(redact), change, scan, secrets: p.secrets, ...hostMeta(s.ctx.sentTo, s.ctx.keyless) }
          : await seatLoop(s.ctx, s.first, deadline, () => standIn()).catch((error: unknown): SeatResult => {
              if (error instanceof HostEventError) throw error;
              return { ended: "unavailable", reasons: [redact(`the reviewer stopped on an error: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`)], change, scan, secrets: p.secrets, started: true, ...hostMeta(s.ctx.sentTo, s.ctx.keyless) };
            });
        return { ...s, result, durationMs: deps.now() - started };
      }));
      // 5. The hash again, then one report.
      clock.enter("finalize");
      const after = await hashTree(prep.snapshot.tree);
      const closed = ran.map((r, i) => closeSeat(r.ctx, r.result, entries[i]!));
      // Every seat's name from the entries that served, together, so a
      // stand-in of one tool and model with another seat shows its effort.
      seatNames(closed.map((c) => c.entry)).forEach((name, i) => (closed[i]!.name = name));
      const leadAt = closed.findIndex((c) => c.status === "boundary") >= 0
        ? closed.findIndex((c) => c.status === "boundary")
        : closed.findIndex((c) => c.status === "complete") >= 0
          ? closed.findIndex((c) => c.status === "complete")
          : closed.findIndex((c) => c.record !== null);
      const calls = ran.flatMap((r, i) => usageOf(r.result).calls.map((c) => ({ ...c, seat: closed[i]!.name })));
      if (leadAt < 0) {
        const started = ran.some((r) => r.result.ended === "unavailable" && r.result.started === true);
        const failedTools = [...new Set(ran.flatMap((r) => (r.result.ended === "unavailable" ? (r.result.failedTools ?? []) : [])))];
        const seats: SeatRun[] = closed.map((c, i) => ({ seat: i + 1, name: c.name, status: c.status, lead: false, result: ran[i]!.result }));
        const sentTo: string[] = [];
        for (const r of ran) for (const h of r.ctx.sentTo) if (!sentTo.includes(h)) sentTo.push(h);
        const keyless = sentTo.filter((h) => !ran.some((r) => r.ctx.sentTo.includes(h) && !r.ctx.keyless.includes(h)));
        return { ended: "unavailable", reasons: closed.flatMap((c) => c.reasons.map((line) => `${c.name}: ${line}`)), change, scan, secrets: p.secrets, ...(started ? { started: true as const } : {}), ...(failedTools.length > 0 ? { failedTools } : {}), ...(calls.length > 0 ? { usage: { calls, totals: usageTotals(calls) } } : {}), ...hostMeta(sentTo, keyless), seats };
      }
      const lead = closed[leadAt]!;
      let leadRecord = lead.record!;
      // A change to the snapshot (rule 7) fails the whole review, whichever
      // seat saw it, even one put back before the end: nobody can say which
      // seat wrote, or what the others then read. Every seat that ran is
      // out, with the reason, its record says so, and none of their findings
      // is used. A change to one seat's own review copy is that seat's
      // breach alone: its record says so, and the others stand.
      if (after !== baseline || ran.some((r) => r.ctx.moved)) {
        const moved = (r: AnyCompletionRecord): AnyCompletionRecord => ({ ...r, status: "incomplete", boundary: true as const, missing: r.missing.includes(SNAPSHOT_CHANGED) ? r.missing : [SNAPSHOT_CHANGED, ...r.missing], snapshot: { ...r.snapshot, after } }) as AnyCompletionRecord;
        for (const c of closed) {
          if (c.record === null || c.status === "boundary") continue;
          c.status = "boundary";
          c.reason = SNAPSHOT_CHANGED;
          c.record = moved(c.record);
        }
        leadRecord = moved(leadRecord);
      }
      // A seat that left its boundary gives the report no text: the
      // review's summary is the lead's, else the first other seat's that
      // answered within its boundary, else none.
      const trusted = (c: (typeof closed)[number]) => c.answered && c.status !== "boundary";
      const summary = (trusted(lead) ? lead : closed.find(trusted))?.report!.summary ?? null;
      const merged = mergeSeats(closed.map((c, i) => ({ index: i + 1, name: c.name, status: c.status, report: c.answered ? c.report : null, hidden: ran[i]!.ctx.hidden })), { config, base: { ...lead.report!, summary }, required: requiredCandidates(scan, config) });
      const notes = [...runNotes(), ...(merged.report.notes ?? [])];
      const records: SeatRecord[] = closed.map((c, i) => {
        const totals = usageOf(ran[i]!.result).totals;
        const tally = merged.tallies[i]!;
        return {
          name: c.name,
          label: c.label,
          kind: c.keyed ? "keyed" : "agent",
          lead: i === leadAt,
          status: c.status,
          ...(c.status !== "complete" ? { reason: c.reason } : {}),
          merged: tally.merged,
          findings: tally.findings,
          alone: tally.alone,
          summary: trusted(c) ? c.report!.summary : null,
          duration_ms: ran[i]!.durationMs,
          usage: { calls: totals.invoked, input_tokens: totals.inputTokens, output_tokens: totals.outputTokens, cost_usd: totals.costUsd },
          ...(ran[i]!.ctx.passed.length > 0 ? { passed: [...ran[i]!.ctx.passed] } : {}),
          ...(ran[i]!.ctx.sentTo.length > 0 ? { sent_to: [...ran[i]!.ctx.sentTo] } : {}),
          ...(ran[i]!.ctx.keyless.length > 0 ? { keyless: [...ran[i]!.ctx.keyless] } : {}),
          ...(i !== leadAt && c.record !== null ? { completion: c.record } : {}),
        };
      });
      const report: Report = redactStored({
        ...merged.report,
        completion: leadRecord,
        ...(leadRecord.status !== "complete" ? { verdict: "incomplete" as const } : {}),
        impact: prep.whole ? null : impact,
        seats: records,
        ...(notes.length > 0 ? { notes } : {}),
        timings: clock.timings(),
        ...(mode.record ? { review_mode: mode.record } : {}),
      }, p.secrets);
      const display = prep.whole
        ? buildExcerptDisplay({
            changeId: change.id,
            cited: [...report.findings, ...report.dropped.map((d) => (d.cited ? { ...d.cited, line_end: d.cited.line_number } : { file_path: d.candidate.filePath, line_number: d.candidate.lineStart, line_end: d.candidate.lineEnd }))],
            read: snapshotText(prep.snapshot.tree),
            secrets: p.secrets,
          })
        : buildDisplay({ change: full, secrets: p.secrets });
      const runs: SeatRun[] = closed.map((c, i) => ({ seat: i + 1, name: c.name, status: c.status, lead: i === leadAt, result: ran[i]!.result }));
      return { ended: "side-by-side", report, display, change: full, scan, secrets: p.secrets, whole: prep.whole !== undefined, target: prep.target ?? null, usage: { calls, totals: usageTotals(calls) }, seats: runs, ...(context ? { context: context.manifest } : {}) };
    };
    // One seat's result as the merge reads it: its report with its record
    // in it, how it ended and why. A keyed seat's record closes as the
    // command's single keyed review does.
    // `entry`: the entry that served the seat (a stand-in's, after a
    // takeover), which the seat's name is made from with every other seat's.
    const closeSeat = (ctx: SeatState, result: SeatResult, asked: ReviewerEntry) => {
      const served = result.ended === "reviewed" ? result.completion.reviewer : null;
      const keyed = result.ended === "model-reviewed" ? result.keyed : undefined;
      const standIn: ReviewerEntry | null = ctx.passed.length === 0 ? null : served ? { tool: served.driver, ...(served.model !== undefined ? { model: served.model } : {}), ...(served.effort !== undefined ? { effort: served.effort } : {}) } : keyed && result.ended === "model-reviewed" ? { provider: keyed.provider, model: result.evidence.model } : null;
      const entry = standIn ?? asked;
      if (result.ended === "unavailable") {
        const status: SeatStatus = result.started ? "failed" : "unavailable";
        return { name: ctx.name, entry: asked, label: entryLabel(asked), status, reason: result.reasons.join("; "), reasons: result.reasons, record: null, report: null, answered: false, keyed: asked.provider !== undefined || ctx.sentTo.length > 0 };
      }
      const { report, record } = result.ended === "model-reviewed"
        ? (() => { const c = closeModelReview(result, { config, name: ctx.name }); return { report: c.report, record: c.completion as AnyCompletionRecord }; })()
        : { report: result.report, record: result.completion as AnyCompletionRecord };
      // A staged review always writes a summary: it answered only when a
      // finder or verifier did.
      const answered = report.summary !== null && result.unanswered !== true;
      const status: SeatStatus = record.status === "complete"
        ? "complete"
        : record.boundary === true
          ? "boundary"
          : record.missing.some((m) => m.startsWith(TIMED_OUT) || (inputs.timedOut !== undefined && m.startsWith(inputs.timedOut)))
            ? "timed_out"
            : answered ? "incomplete" : "failed";
      return { name: ctx.name, entry, label: entryLabel(entry), status, reason: shortenedMissing(record.missing).join("; "), reasons: [] as string[], record, report, answered, keyed: result.ended === "model-reviewed" };
    };
    if (set !== null) return await finish(await runSeats(set));
    const only: Seat | null = chosen !== null && ("driver" in chosen || "keyed" in chosen) ? chosen : null;
    const one = seatState(null, only?.entry ? entryName(only.entry) : "", chosen !== null && "passed" in chosen ? [...chosen.passed] : [], clock);
    if (chosenSwitched !== undefined) one.switched = chosenSwitched;
    return await finish(await seatLoop(one, only, deadline, (failed) => pickFrom(list!, failed.index + 1, deps.drivers, repoRoot, readiness, keyedPick)));
  } catch (error) {
    if (error instanceof HostEventError) throw error.thrown;
    throw error;
  } finally {
    over = true;
    try { await prepHandle?.close(); } catch { /* Other cleanup must still run. */ }
    for (const live of liveSessions) { try { await live.close(); } catch { /* Other cleanup must still run. */ } }
    // A finished review is the result; a leftover temporary patch is not.
    try { for (const change of changes) cleanupDiffs(change); }
    catch { /* private to this user; removed with the host's temp folder */ }
    finally {
      try { graphLease?.release(); }
      finally {
        if (snapshot !== null) {
          clearLineIndexes((snapshot as Snapshot).tree);
          await deps.snapshots.remove(repoRoot, snapshot as Snapshot);
        }
      }
    }
  }
}

// ---------- reviewChange: one change in a host's clone, server profile ----------

// How long a review may run when the host gives no budget.

// Inputs and options this version does not take, or cannot use as given,
// refused with what to do instead: nothing given is ever ignored.
function refuseUnsupported(input: ReviewChangeInput, reviewer: Reviewer, options: ReviewChangeOptions): void {
  if (input.previousReviewedSha !== undefined && typeof input.previousReviewedSha !== "string") throw new OpenQodexError("reviewChange: previousReviewedSha must be a commit id");
  if (input.fullReviewRequested !== undefined && typeof input.fullReviewRequested !== "boolean") throw new OpenQodexError("reviewChange: fullReviewRequested must be true or false");
  // The scopes are checked the way the review will use them.
  if (input.scopes !== undefined) admitted(input.scopes, []);
  if ((options.profile as string) !== "server") throw new OpenQodexError('reviewChange runs the "server" profile only; the laptop review is the openqodex review command');
  if (options.tools?.web !== false || options.tools?.shell !== false) throw new OpenQodexError("the server profile gives the reviewer no web and no shell tool: pass tools: { web: false, shell: false }");
  if ((options.scanners as string) !== "preinstalled") throw new OpenQodexError('the server profile installs no scanner: pass scanners: "preinstalled"');
  for (const key of ["workDir", "installRoot"] as const) {
    if (typeof options[key] !== "string" || !isAbsolute(options[key])) throw new OpenQodexError(`reviewChange: ${key} must be an absolute path`);
  }
  const floor = options.confidenceFloor;
  if (floor !== undefined && !(typeof floor === "number" && Number.isFinite(floor) && floor >= 0 && floor <= 1)) throw new OpenQodexError("reviewChange: confidenceFloor must be a number from 0 to 1");
  // No model call is made that no budget authorized.
  const budget = options.budget as Partial<Budget> | undefined;
  if (budget === undefined || budget === null || typeof budget.authorize !== "function" || !(typeof budget.deadlineMs === "number" && budget.deadlineMs > 0)) {
    throw new OpenQodexError("reviewChange: the server profile needs a budget: { authorize, deadlineMs } with an authorize function and a deadlineMs above 0");
  }
  if (reviewer?.kind !== "model") throw new OpenQodexError("the server profile takes a model reviewer (kind: \"model\"); agent reviewers run on the laptop");
  if (typeof reviewer.model !== "string" || reviewer.model === "" || !Number.isInteger(reviewer.maxOutputTokens) || reviewer.maxOutputTokens < 1 || typeof reviewer.complete !== "function") {
    throw new OpenQodexError("reviewChange: a model reviewer needs a model name, a whole maxOutputTokens of 1 or more and a complete function");
  }
  refuseSecond(options.secondReviewer);
  if (options.mode !== undefined && options.mode !== "one-step" && options.mode !== "staged" && options.mode !== "auto") {
    throw new OpenQodexError('reviewChange: mode must be "one-step", "staged" or "auto"');
  }
  refuseRetry(options.retry);
  if (input.context !== undefined) checkContext(input.context);
  if (input.instructions !== undefined) {
    if (typeof input.instructions !== "string") throw new OpenQodexError("reviewChange: instructions must be text");
    const bytes = Buffer.byteLength(input.instructions, "utf8");
    if (bytes > INSTRUCTIONS_MAX_BYTES) throw new OpenQodexError(`reviewChange: the instructions are ${bytes} bytes, over the ${INSTRUCTIONS_MAX_BYTES / 1024} KB limit; they are refused, never cut: shorten them so every instruction reaches the review`);
  }
}

// The most the owners' instructions a host gives may hold. The laptop's
// instructions file stays at 32 KB; a host keeps longer notes. Every finder
// brief still holds to MAX_BRIEF_BYTES (units.ts): long instructions leave
// less of it for the diff, and a part that cannot fit is named as unread.
const INSTRUCTIONS_MAX_BYTES = 128 * 1024;

// The second reviewer obeys the primary's rules: a model, in this profile.
function refuseSecond(second: Reviewer | undefined): void {
  if (second === undefined) return;
  if (second?.kind !== "model") throw new OpenQodexError("the server profile takes a model second reviewer (kind: \"model\"); agent reviewers run on the laptop");
  if (typeof second.model !== "string" || second.model === "" || !Number.isInteger(second.maxOutputTokens) || second.maxOutputTokens < 1 || typeof second.complete !== "function") {
    throw new OpenQodexError("reviewChange: the second reviewer needs a model name, a whole maxOutputTokens of 1 or more and a complete function");
  }
}

function refuseRetry(retry: HostRetryOptions | undefined): void {
  if (retry === undefined) return;
  if (retry === null || typeof retry !== "object" || typeof retry.classify !== "function") {
    throw new OpenQodexError("reviewChange: retry needs a classify function");
  }
  if (retry.delaysMs !== undefined) {
    if (!Array.isArray(retry.delaysMs) || !retry.delaysMs.every((d) => typeof d === "number" && Number.isFinite(d) && d >= 0)) {
      throw new OpenQodexError("reviewChange: retry.delaysMs must be a list of numbers of 0 or more");
    }
  }
  if (retry.perSeat !== undefined && !(typeof retry.perSeat === "number" && Number.isInteger(retry.perSeat) && retry.perSeat >= 0)) {
    throw new OpenQodexError("reviewChange: retry.perSeat must be a whole number of 0 or more");
  }
}

function hostRetryPolicy(retry: HostRetryOptions): RetryPolicy {
  return {
    ...DEFAULT_RETRY,
    ...(retry.delaysMs !== undefined ? { delaysMs: [...retry.delaysMs] } : {}),
    ...(retry.perSeat !== undefined ? { perSeat: retry.perSeat } : {}),
  };
}

// A review that stopped before a reviewer could be given the change: no
// finding, no usage, nothing examined, and outputs that say why. `cause`:
// the code of an incomplete stop. `scope`: the decision, when the proofs got
// that far. `scan`: the scan record, when the scanners ran before it stopped.
function stoppedResult(stop: "nothing_to_review" | IncompleteCause, reason: string, scope: ReviewScope | null = null, notes: string[] = [], scan: ReviewResult["scan"] = null): Untimed {
  const outcome = stop === "nothing_to_review" ? { status: "nothing_to_review" as const } : { status: "incomplete" as const, incomplete: stoppedDetail(stop) };
  const { status } = outcome;
  const lead = status === "nothing_to_review" ? "Nothing to review" : "Review incomplete";
  return {
    ...outcome,
    reason,
    reasonCode: stop,
    filesExamined: 0,
    hunksExamined: 0,
    finishedFiles: null,
    unfinishedFiles: null,
    neighbourhood: null,
    scope,
    findings: [],
    possible: [],
    dispositions: [],
    summary: null,
    coverage: null,
    scannerVersions: {},
    trace: [],
    usage: { calls: [], totals: usageTotals([]) },
    rounds: [],
    evidence: null,
    completion: null,
    notes,
    disagreements: [],
    context: [],
    scan,
    render: {
      markdown: () => `# ${lead}\n\n${display(reason)}\n`,
      sarif: () => `${JSON.stringify({ $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0", runs: [{ tool: { driver: { name: "openqodex", rules: [] } }, results: [], properties: { status, reason } }] }, null, 2)}\n`,
      json: () => `${JSON.stringify({ status, reason }, null, 2)}\n`,
    },
  };
}

// The findings that passed every check, in the result's shape; `foundBy[i]`
// names the reviewers that raised the i-th.
function resultFindings(findings: Report["findings"], foundBy: string[][]): ResultFinding[] {
  return findings.map((f, i) => ({
    file: f.file_path,
    lineStart: f.line_number,
    lineEnd: f.line_end ?? f.line_number,
    title: f.title,
    problem: `${f.problem ?? f.description}${otherPlaces(f)}`,
    consequence: f.consequence ?? "",
    fix: f.fix ?? "",
    suggestedChange: f.suggested_change,
    severity: f.severity,
    category: f.category,
    confidence: f.confidence ?? 0,
    foundBy: foundBy[i] ?? [],
    source: f.source,
    candidate: f.candidate,
    ...(f.evidence ? { evidence: f.evidence.map((e) => ({ file: e.file_path, line: e.line_number })) } : {}),
    ...(f.rule ? { rule: f.rule } : {}),
  }));
}

// What the reviewer did with each scanner candidate, from an answer that
// passed every check: raised (the finding's file and line) or dropped (the
// reason and the line that shows why). A staged review's submission drops the
// ones this change is not known to have caused: of those, a possible issue or a
// note the report shows is raised all the same, and the others are dropped for
// the reason given there.
function dispositionsOf(report: Report, submission: unknown, scan: ScanResult, config: Config, by: Disposition["by"] = "primary"): Disposition[] {
  const byId = new Map(scan.candidates.map((c) => [c.id, c]));
  const out = new Map<string, Disposition>();
  const { findings = [], dropped = [] } = submission as Partial<SubmissionV2>;
  for (const f of [...findings, ...report.possible, ...(report.observations ?? [])]) {
    const c = f.candidate ? byId.get(f.candidate) : undefined;
    if (c && !out.has(c.id)) out.set(c.id, { candidate: c.id, token: c.token, file: c.filePath, line: c.lineStart, outcome: "raised", reason: null, cited: { file: f.file_path, line: f.line_number }, by });
  }
  const others = requiredCandidates(scan, config).flatMap((c) => dropped.filter((d) => d.candidate === c.id).map((cited) => ({ candidate: c, reason: cited.reason, cited })));
  for (const { candidate: c, reason, cited } of [...report.dropped, ...others]) {
    if (!out.has(c.id)) out.set(c.id, { candidate: c.id, token: c.token, file: c.filePath, line: c.lineStart, outcome: "dropped", reason, cited: cited ? { file: cited.file_path, line: cited.line_number } : null, by });
  }
  return [...out.values()];
}

// Reviews the change from `input.mergeBaseSha` to `input.headSha` in the
// host's clone with a model reviewer, in the server profile: the merge base
// proved first, and the previous review's commit, which decides between a
// delta and a full review (incremental.ts); the change, the snapshot, the
// scanners, the graph, the tools and the context kept inside
// `input.scopes` (scoped.ts); the snapshot, the head's admitted files
// written under `options.workDir`, nothing written in the clone; scanners
// only as preinstalled under
// `options.installRoot`; chosen convention files read from the merge base inside the scopes (the host
// gives the config); the brain's five tools and no others; the budget asked
// before every model call. Nothing is printed, no signal handler is added
// and no environment variable is written; progress lines go to
// `options.onProgress`. A proof that fails, or a clone that lacks what the
// review needs, ends as incomplete with the reason, never as a throw; a
// call this version cannot serve throws at once. `runtimeVersion`: the
// version the manifest names (the library entry passes the package's).
export async function reviewChange(input: ReviewChangeInput, reviewer: Reviewer, options: ReviewChangeOptions, runtimeVersion = "unknown", workerUrl?: URL): Promise<ReviewResult> {
  refuseUnsupported(input, reviewer, options);
  // One deadline for the whole review, fixed before any work.
  const deadlineAt = Date.now() + options.budget.deadlineMs;
  // The result's timings run from here. Proving the merge base and the
  // previous review's commit is working out the change.
  const clock = phaseClock(Date.now);
  clock.enter("change");
  const model = reviewer as ModelReviewer;
  const say = options.onProgress ?? (() => {});
  const decision = await decideIncremental({
    clonePath: input.clonePath,
    mergeBaseSha: input.mergeBaseSha,
    headSha: input.headSha,
    ...(input.previousReviewedSha !== undefined ? { previousReviewedSha: input.previousReviewedSha } : {}),
    ...(input.fullReviewRequested !== undefined ? { fullReviewRequested: input.fullReviewRequested } : {}),
  });
  if (!decision.ok) return timed({ result: stoppedResult("merge_base_unproven", decision.reason), report: null }, clock);
  const config = structuredClone(input.config ?? DEFAULT_CONFIG);
  config.instructionsFiles ??= [];
  // Everything the review writes besides its snapshot: the change source's
  // temporary folders and the scanners' caches, temporary folders, HOME and
  // TMPDIR (scanners/src/scratch.ts). Removed when the review ends.
  const scratch = join(options.workDir, "scratch");
  mkdirSync(join(scratch, "tmp"), { recursive: true, mode: 0o700 });
  let done: Reviewed;
  try {
    done = await reviewInScope(input, model, options, runtimeVersion, decision, config, scratch, say, deadlineAt, clock, workerUrl);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return timed(done, clock);
}

// A result before the clock is read, and the report its renderers draw
// from (null for a review that stopped before a reviewer was given the
// change).
// An incomplete result carries its structured cause, and no other result
// does: a new result path that leaves it out, or sets it on a complete
// review, does not compile. Every count is required by ReviewResult itself.
type Untimed = Omit<ReviewResult, "timings" | "status" | "incomplete"> & ({ status: "incomplete"; incomplete: IncompleteDetail } | { status: Exclude<ReviewStatus, "incomplete">; incomplete?: never });
type Reviewed = { result: Untimed; report: Report | null };

// The result with the clock read now, once the result is built and the
// scratch folder removed, just before reviewChange returns; the report its
// JSON rendering draws from holds the same reading.
function timed(done: Reviewed, clock: PhaseClock): ReviewResult {
  const timings = clock.timings();
  if (done.report !== null) done.report.timings = timings;
  return { ...done.result, timings };
}

// The review once the merge base is proved, its decision made and its
// scratch folder there.
async function reviewInScope(
  input: ReviewChangeInput,
  model: ModelReviewer,
  options: ReviewChangeOptions,
  runtimeVersion: string,
  decision: Extract<IncrementalDecision, { ok: true }>,
  config: Config,
  scratch: string,
  say: (line: string) => void,
  deadlineAt: number,
  clock: PhaseClock,
  workerUrl?: URL,
): Promise<Reviewed> {
  const prepHook = (options as unknown as Record<symbol, unknown>)[INTERNAL_PREP_HOOK] as InternalPrepHook | undefined;
  const scope = serverScope({
    clonePath: input.clonePath,
    workDir: options.workDir,
    ...(input.scopes !== undefined ? { scopes: input.scopes } : {}),
    exclude: config.exclude,
    decision,
    tempRoot: join(scratch, "tmp"),
  });
  // The scan record as soon as the scanners have run, so a review that
  // stops after them still carries it.
  let scan: ReviewResult["scan"] = null;
  let instructionNotes: string[] = [];
  const stoppedNotes = () => [...instructionNotes, ...scope.notes()];
  let r: ReviewCoreResult;
  try {
    const conventions = await resolveInstructionFiles({ repoRoot: input.clonePath, paths: config.instructionsFiles ?? [], owners: input.instructions ?? "", source: decision.mergeBase.sha, admit: withinScopes(input.scopes) });
    const resolveTool = createToolResolver({ allowInstall: false, installBudgetMs: null, installRoot: options.installRoot });
    // A stated intent item is scanned for secrets as the laptop's is: the
    // change's own secrets are not enough for a pull request's text.
    const intent = input.context !== undefined ? await guardIntent(input.context, { resolveTool, scratchRoot: scratch, deadlineAt }) : null;
    instructionNotes = [...conventions.notes, ...(intent?.notes ?? [])];
    r = await runReviewCore(
      {
        repoRoot: input.clonePath,
        config,
        scope: {},
        target: input.headSha,
        noGraph: false,
        reviewer: "auto",
        web: false,
        timeoutMs: options.budget.deadlineMs,
        deadlineAt,
        runtimeVersion,
        ...(options.confidenceFloor !== undefined ? { confidenceFloor: options.confidenceFloor } : {}),
        ...(intent !== null ? { context: intent.items } : {}),
        ...(options.mode !== undefined ? { mode: serverMode(options.mode) } : {}),
        ...(options.checkpoint !== undefined ? { checkpoint: options.checkpoint } : {}),
      },
      {
        drivers: [],
        snapshots: scope.snapshots,
        scoped: scope.scoped,
        scratchRoot: scratch,
        customScanners: "off",
        resolveTool,
        resolveTarget: async () => ({ headSha: input.headSha, baseRef: "the merge base", baseSource: "the host", baseSha: input.mergeBaseSha, mergeBase: input.mergeBaseSha, notes: [], release: async () => {} }),
        // The owners' instructions the host gave, quoted as the laptop quotes
        // its file. Chosen convention files come from the merge base inside the scopes.
        instructions: async (secrets) => {
          return { ...conventions, notes: instructionNotes, text: redactSecrets(input.instructions ?? "", secrets), from: "host" as const };
        },
        onEvent: (e) => {
          if (e.type === "progress" || e.type === "warning") say(e.line);
          else if (e.type === "prepared") scan = scanRecord(e.scan, e.secrets);
        },
        now: Date.now,
        clock,
        serverPrep: (args) => runServerPrepInWorker({ ...args, ...(workerUrl !== undefined ? { workerUrl } : {}), ...(prepHook !== undefined ? { hook: prepHook } : {}) }),
        model: {
          reviewer: model,
          budget: options.budget,
          ...(options.secondReviewer ? { second: options.secondReviewer as ModelReviewer } : {}),
          ...(options.retry ? { retry: { policy: hostRetryPolicy(options.retry), classify: (error) => options.retry!.classify(error) } } : {}),
        },
      },
    );
  } catch (error) {
    // What the clone could not give (a partial clone's missing tree or
    // file), or a step that could not run, ends the review with its reason.
    if (error instanceof MissingObjects) return { result: stoppedResult("missing_objects", error.message, decision.scope, stoppedNotes(), scan), report: null };
    if (error instanceof OpenQodexError) {
      const partialClone = /partial clone/.test(error.message);
      return { result: stoppedResult(partialClone ? "missing_objects" : "setup_failed", partialClone ? `missing objects: ${error.message}` : error.message, decision.scope, stoppedNotes(), scan), report: null };
    }
    throw error;
  }
  if (r.ended === "nothing") {
    const since = decision.scope.kind === "delta" ? "since the previously reviewed commit" : "since the merge base";
    if (r.lineless) return { result: stoppedResult("nothing_to_review", `nothing to review: the head changes no line a reviewer can read ${since} (only binary files, renames or mode changes)`, decision.scope, stoppedNotes()), report: null };
    return { result: stoppedResult("nothing_to_review", `nothing to review: the head adds no change ${since}${input.scopes !== undefined ? " inside the review's scopes" : ""}`, decision.scope, stoppedNotes()), report: null };
  }
  if (r.ended !== "model-reviewed") return { result: stoppedResult(r.ended === "unavailable" ? "reviewer_unavailable" : "setup_failed", r.ended === "unavailable" ? r.reasons.join("; ") : "an agent reviewer ran where a model reviewer was given", decision.scope, stoppedNotes(), scan), report: null };
  const { report, completion, foundBy, dispositions } = closeModelReview(r, { config, name: model.model, notes: scope.notes() });
  const second = r.second ?? null;
  const complete = completion.status === "complete";
  const incomplete = complete ? null : incompleteDetail({ evidence: r.evidence, calls: r.usage.calls, staged: r.causes });
  // The files a reviewer was shown or read: from the range list, or, for a
  // single pass, which saves none, each changed file with a range not unread.
  const cover = r.evidence.coverage;
  const unread = new Set(cover.unread.map((h) => `${h.path}:${h.start}:${h.end}`));
  const examined = cover.inventory
    ? cover.inventory.filter((h) => h.by !== undefined).map((h) => h.path)
    : cover.covered === 0 ? [] : [...changedHunks(r.change).filter((h) => !unread.has(`${h.path}:${h.start}:${h.end}`)).map((h) => h.path), ...(r.change.uncovered ?? []).filter((path) => !cover.unread.some((h) => h.path === path))];
  const outcome = incomplete ? { status: "incomplete" as const, reason: shortenedMissing(completion.missing).join("; "), incomplete } : { status: report.verdict === "blocked" ? "complete_blocking" as const : "complete" as const };
  // A single pass finishes every file or none. A cause that puts every
  // answer in doubt (the snapshot or the boundary broken, a secret in the
  // change) leaves no file finished, so a host reading only these lists
  // reads every file again. An incomplete review that names no unfinished
  // file leaves every file unfinished, so no gap is ever skipped next time.
  const doubted = incomplete?.causes.some((c) => c === "boundary_breach" || c === "secret_in_change") === true;
  const open = doubted ? r.progress.paths : r.progress.unfinished ?? (complete ? [] : r.progress.paths);
  const unfinished = new Set(incomplete && open.length === 0 ? r.progress.paths : open);
  const result: Untimed = {
    ...outcome,
    reasonCode: incomplete?.cause ?? null,
    filesExamined: new Set(examined).size,
    hunksExamined: r.evidence.coverage.covered,
    finishedFiles: redactStored(r.progress.paths.filter((p) => !unfinished.has(p)), r.secrets),
    unfinishedFiles: redactStored(r.progress.paths.filter((p) => unfinished.has(p)), r.secrets),
    neighbourhood: r.neighbourhood,
    scope: decision.scope,
    findings: resultFindings(report.findings, foundBy),
    possible: resultFindings(report.possible, report.possible.map((f) => f.found_by ?? [model.model])),
    dispositions: redactStored(dispositions, r.secrets),
    summary: report.summary,
    coverage: r.evidence.coverage,
    scannerVersions: Object.fromEntries(r.scan.scanners.map((s) => [s.scanner, s.version])),
    trace: [...r.evidence.toolLog, ...(second?.evidence.toolLog ?? [])],
    usage: r.usage,
    rounds: r.rounds,
    evidence: r.evidence,
    completion,
    notes: report.notes ?? [],
    disagreements: completion.disagreements ?? [],
    context: r.context ?? [],
    scan,
    ...(report.review_mode !== undefined ? { reviewMode: report.review_mode } : {}),
    render: reviewRender(report),
  };
  return { result, report };
}

// Opt-in review mode for reviewChange: auto uses the shared AUTO_LIMITS;
// one-step and staged override config.stages. Omitted mode passes nothing,
// keeping the config default and omitting reviewMode from the result.
function serverMode(mode: NonNullable<ReviewChangeOptions["mode"]>): ReviewModeInput {
  if (mode === "auto") return { pick: "auto", limits: AUTO_LIMITS };
  return { pick: mode, source: "flag" };
}

// The closing steps of a model review, for the library and the command
// alike: the model record (the second reviewer's beside it, and a keyed
// provider's name, host and passed entries), the second reviewer's work
// joined when its own review completed, and the report with the record in
// it. `name`: the primary model's name, for who found each finding.
// `notes`: the host's own notes, after the report's and the record's.
export function closeModelReview(r: Extract<ReviewCoreResult, { ended: "model-reviewed" }>, opts: { config: Config; name: string; notes?: string[] }): { report: Report; completion: ModelCompletionRecord; foundBy: string[][]; dispositions: Disposition[] } {
  // Only an answer that passed every check has dispositions; the empty
  // report of one that did not has no summary.
  const answered = r.report.summary !== null;
  const dispositions = answered ? dispositionsOf(r.report, r.submission, r.scan, opts.config) : [];
  const second = r.second ?? null;
  let completion = modelRecord(r.evidence, { second: second?.evidence ?? null, secrets: r.secrets, change: r.change, ...(r.keyed ? { keyed: { where: r.keyed, ...(r.passed ? { passed: r.passed } : {}) } } : {}) });
  let checked = r.report;
  let foundBy = r.report.findings.map((f) => f.found_by ?? [opts.name]);
  let disagreements: ReviewResult["disagreements"] = [];
  let secondDropped: Report["dropped"] | null = null;
  if (second) {
    // The second reviewer's work joins only when its own review completed.
    // One that failed is advisory: its record and a note stay, and nothing
    // it answered changes the primary's findings, dispositions or verdict.
    const joined = second.report !== null && completion.second?.status === "complete" ? second.report : null;
    if (joined) {
      const theirs = dispositionsOf(joined, second.submission, r.scan, opts.config, "second");
      const merged = mergeFindings({ name: opts.name, findings: r.report.findings }, { name: second.name, findings: joined.findings });
      // A candidate the second reviewer raised or dropped is no longer
      // unchecked, even when the primary never answered.
      const disposed = new Set(theirs.map((d) => d.candidate));
      const { pre_existing = [], ...primary } = r.report;
      const older = possibleAfterSecond(pre_existing, merged);
      checked = { ...primary, findings: merged.findings, possible: possibleAfterSecond(primary.possible, merged), ...(older.length > 0 ? { pre_existing: older } : {}), not_reviewed: r.report.not_reviewed.filter((c) => !disposed.has(c.id)), ...(answered ? { verdict: verdictFor(opts.config.blockOnSeverity, merged.findings.map((f) => f.severity)) } : {}) };
      foundBy = merged.foundBy;
      if (answered) disagreements = disagreementsOf({ name: opts.name, dispositions }, { name: second.name, dispositions: theirs });
      dispositions.push(...theirs);
      secondDropped = joined.dropped;
    }
    completion = withSecondReviewer(completion, disagreements, r.secrets);
  }
  const notes = [...(r.report.notes ?? []), ...(completion.notes ?? []), ...(opts.notes ?? [])];
  // Every renderer gets who found each finding, the second reviewer's
  // dropped candidates and the notes, as the result holds them, and the
  // timings reviewChange reads last (timed).
  const report = modelReport(
    redactStored(
      {
        ...checked,
        findings: r.evidence.sessions && !second ? checked.findings : checked.findings.map((f, i) => ({ ...f, found_by: foundBy[i] ?? [] })),
        possible: r.evidence.sessions && !second ? checked.possible : checked.possible.map((f) => ({ ...f, found_by: [opts.name] })),
        ...(secondDropped ? { second_dropped: secondDropped } : {}),
        ...(notes.length > 0 ? { notes } : {}),
      },
      r.secrets,
    ),
    completion,
  );
  return { report, completion, foundBy, dispositions };
}

// The scan record a host reads (ReviewResult.scan): the scan as the command
// writes it to scan.json, redacted again with every secret the run matched
// (a delta review's secrets of the whole change included), less the
// secrets' fingerprints.
function scanRecord(scan: ScanResult, secrets: string[]): ReviewResult["scan"] {
  const { secretFingerprints: _, ...record } = redactStored(scan, secrets);
  return record;
}
