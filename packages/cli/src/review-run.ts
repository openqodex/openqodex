// `openqodex review`: the whole review in one run, owned by the tool.
//
// The review itself (prepare, scan, redact, review, check, report, clean)
// is @openqodex/review's runReviewCore. This file is the command around it:
//   before    the flags and the repository's config turned into the core's
//             inputs (the reviewer list, its web tools), the team files,
//             the --report-dir folder checked before anything runs
//   parts     the laptop's parts the core runs with: snapshots under
//             <openqodex home>/checkouts/, scanners from the pinned table
//             with the install wait, the graph's kept store, the owners'
//             instructions, the reviewer drivers
//   during    every line printed, the run folder written as the core goes,
//             and the signal handlers that stop the reviewer and remove the
//             snapshot
//   after     the report files, the receipts and the records in the home,
//             the receipt printed, the exit code
//
// The developer's files are never written. A tool failure, an incomplete
// review and a missing reviewer all exit 2.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { totalmem } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { OpenQodexError, STATE_DIR, buildDisplay, diffReportFindings, gateReceipt, getChange, isLedgerRecord, openReportDir, reviewPolicyHash, reviewerPolicy, phaseClock, redactSecrets, renderUnavailableHtml, resolveInstructionRef, unchangedUntrackedPaths, writeLatest, writeReportFiles } from "@openqodex/core";
import type { Change, ChangeScope, Config, Display, HtmlUsage, Latest, LedgerRecord, ModelCompletionRecord, PassedReviewer, Report, ReviewerEntry, ReviewerSessionRecord, RunTarget, Severity, SwitchedReviewer, UnavailableOffer } from "@openqodex/core";
import { AUTO_LIMITS, DEPTH_ENV, TIMED_OUT, closeModelReview, openaiChatReviewer, pickCloudSwitch, redactStored, reviewerOrder, runReviewCore } from "@openqodex/review";
import { ANTIGRAVITY_DEFAULT_MODEL, REVIEWER_NAMES, defaultReviewerEffort, entryName, hostReviewer, loadConfig, passedLines, reviewerLabel, reviewerSpec, seatNames } from "@openqodex/core";
import { machineProviders, resolveProvider, untrustedHomeLines } from "./providers.js";
import type { CheckpointReviewer, CorrectionRound, ReviewCoreResult, ReviewDeps, ReviewerDriver, ReviewModeInput, StagedCheckpoint } from "@openqodex/review";
import { createToolResolver } from "@openqodex/scanners";
import { announceRepoFiles } from "./agents/repo-folder.js";
import { checkoutOwner, laptopSnapshots } from "./checkout.js";
import { cleanup } from "./cleanup.js";
import { EXIT_OK, EXIT_TOOL_FAILED } from "./exit-codes.js";
import { scannerList } from "./flags.js";
import type { GlobalFlags } from "./flags.js";
import { emptyCounts, readRepoHistorySummary, resolveReviewHistoryLine, severityCounts, type ReviewHistoryDraft } from "./history.js";
import { INSTALL_BUDGET_MS, emitReview, exitFor, graphStore, isPathInside, loadRepo, ownersInstructions, progress, removeDiffs, reportFolderWriter, reviewOutputs, warn, writeReportHtml } from "./pipeline.js";
import type { ClearFolderRule, ReportFolderWriter } from "./pipeline.js";
import { keepRunStateOutOfRepo, noteScan } from "./feedback.js";
import { directRunner, launcherPath, launcherRunner, launcherStarted, openqodexHomeDir, shQuote } from "./launcher.js";
import { prepare } from "./prepare.js";
import { repoPrCommentOff } from "./pr-comment.js";
import { deleteHomeCheckpoint, readHomeCheckpoint, readHomeReceipts, readVerifiedLastReport, writeHomeCheckpoint, writeHomeLastReview, writeHomeReceipt } from "./receipts.js";
import { isCiEnvironment, listReadiness, projectNamesReviewers, sideBySideChoice } from "./reviewers/list.js";
import { SWITCHED, machineDrivers } from "./reviewers/allowed.js";
import { personalWebOff, userConfigNotes } from "./reviewers/settings.js";
import { conventionHint } from "./instructions.js";
import { readIntentFile, statedIntent, type IntentFile } from "./intent.js";
import { dropTempRef, resolveTarget } from "./target.js";
import { dispatch, record, recordCommand } from "./telemetry/dispatch.js";
import { reviewProps, type ReviewInput } from "./telemetry/events.js";
import { maybeStartReviewUpdate } from "./update/trigger.js";

// How long a review runs before its reviewer is stopped, when --timeout
// does not say: a change, a branch or a pull request, and the whole
// repository (--all).
export const CHANGE_TIMEOUT_SECONDS = 1800;
export const ALL_TIMEOUT_SECONDS = 7200;

// The line a review stopped at its cap prints and reports: the cap in whole
// minutes (else in seconds), and the flag that raises it.
// A staged finder gets half of it.
function timedOutLine(timeoutMs: number, part = ""): string {
  const seconds = Math.round(timeoutMs / 1000);
  const cap = seconds % 60 === 0 ? `${seconds / 60} minute` : `${seconds} second`;
  return `${TIMED_OUT} at the ${part}${cap} cap; pass --timeout <seconds> to allow more`;
}

// --stages, or review.stages without it: the mode the core runs this review in.
export function reviewMode(stages: ReviewOptions["stages"], config: Config): ReviewModeInput {
  if (stages === "auto") return { pick: "auto", limits: AUTO_LIMITS };
  if (stages !== undefined) return { pick: stages, source: "flag" };
  return { pick: config.stages ? "staged" : "one-step", source: "config" };
}

// Every file a review writes in its run folder may quote the code under review.
const PRIVATE = 0o600;

export type ReviewOptions = {
  flags: GlobalFlags;
  scope: ChangeScope;
  target?: string;
  base?: string;
  all?: boolean;
  only?: string;
  skip?: string;
  noGraph: boolean;
  // --reviewer: auto, a tool, or <tool>:<model>; when left out, the
  // project's review.reviewers, else auto (reviewers/list.ts).
  reviewer?: string;
  timeoutMs: number;
  // The drivers to choose from; tests pass a model provider stand-in.
  drivers?: ReviewerDriver[];
  // Files to review as they were before `init` wrote them (getChange overlay).
  overlay?: { path: string; content: string | null }[];
  // --block-on-severity: wins over review.block_on_severity in the config, as for scan.
  blockOn?: Severity;
  // --instructions: the owners' instructions from this file instead of the
  // repository's .openqodex/custom-instructions.md (the Action passes the
  // base branch's copy, so a pull request cannot supply its own).
  instructions?: string;
  instructionsRef?: string;
  // --report-dir: every file of this run goes to this folder alone, and
  // nothing under .openqodex/ in the checkout is created, read or written
  // (without --config and --instructions, the built-in defaults and no
  // instructions), so a caller takes this run's report and never one a
  // branch planted there, and a link a branch committed there cannot stop
  // the run.
  // reviewer.json there says whether a reviewer started (and which), and
  // why none could when none did.
  reportDir?: string;
  // --reviewer-web: the reviewer's web tools for this run, over the
  // project's review.reviewer_web.
  web?: boolean;
  // --reviewer-effort: with --reviewer <tool>[:<model>], that one entry's
  // reasoning effort for this run.
  reviewerEffort?: string;
  // Side by side for this run: two or three entries that each review the
  // whole change on their own. Left out, the project's review.side_by_side.
  sideBySide?: ReviewerEntry[];
  // Filled with how the review ended, beside the exit code, which cannot
  // tell an incomplete review from one that never had a reviewer.
  end?: ReviewEnd;
  // How long a scanner still downloading is waited for; the scan's default
  // (INSTALL_BUDGET_MS) when left out.
  installBudgetMs?: number;
  // The first review `init` runs, for the usage data.
  fromInit?: boolean;
  // --intent-file: what the author says the change does, from this file,
  // in place of the pull request's text or the commit messages (intent.ts).
  intentFile?: string;
  // --stages: this run's mode over review.stages. `auto` picks one-step for
  // a small change (AUTO_LIMITS). The push gate still requires the mode
  // review.stages sets.
  stages?: "one-step" | "staged" | "auto";
  // --deep: review.deep for this run, on. The reviewer's effort stays.
  deep?: boolean;
  // --reuse: reopen the last verified report with 0 tokens when change and policy match.
  reuse?: boolean;
  // --fresh: ignore any saved mid-review checkpoint and start fresh.
  fresh?: boolean;
};

// `keyed`: the first entry that can start is a keyed provider, reached at
// that host. `also`: with a side by side set, every other seat that can
// start, in order. `noWholeRepo`: only keyed providers can start, and none
// can review the whole repository yet. `providersListed`: the project's
// list or set names a keyed provider, so a reason may be its setup, not a
// missing login tool.
export type ReadyReviewer = { name: string; version: string; model?: string; effort?: string; keyed?: { host: string } };
export type Readiness = { ready: ReadyReviewer | null; also?: ReadyReviewer[]; noWholeRepo?: true; reasons: string[]; providersListed?: true; switched?: SwitchedReviewer };

// The reviewer a review started now would use, by the same choice and order
// as `review`: the project's list when it has one, each entry checked as a
// review checks it, else `auto` with every driver's detect() run at once;
// or, when none can start, each one's reason and fix. Nothing is started.
export async function reviewerReadiness(repoRoot: string, drivers: readonly ReviewerDriver[] = machineDrivers()): Promise<Readiness> {
  const loaded = loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ }).config;
  // Side by side: the seats first, then the list that stands in for them.
  const listed = loaded.sideBySide !== undefined ? [...loaded.sideBySide, ...(loaded.reviewers ?? [])] : loaded.reviewers;
  if (listed !== undefined) {
    const seats = loaded.sideBySide?.length;
    const rows = await listReadiness(listed, drivers, repoRoot, (i) => (seats === undefined ? i === 0 : i < seats));
    const usable = rows.filter((r) => r.version !== null);
    if (usable.length > 0) {
      const one = (r: (typeof rows)[number]): ReadyReviewer => {
        const model = r.entry.model ?? (r.entry.tool === "antigravity" ? ANTIGRAVITY_DEFAULT_MODEL : undefined);
        const effort = r.entry.tool !== undefined ? (r.entry.effort ?? defaultReviewerEffort(r.entry.tool)) : undefined;
        return {
          name: entryName(r.entry),
          version: r.version!,
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(r.host !== undefined ? { keyed: { host: r.host } } : {}),
        };
      };
      // A seat that cannot start takes the next ready entry of the list it
      // does not hold, as the review gives it a stand-in.
      const held = new Set(rows.slice(0, seats ?? 0).map((r) => JSON.stringify(r.entry)));
      const spare = rows.slice(seats ?? rows.length).filter((r) => {
        const key = JSON.stringify(r.entry);
        if (held.has(key)) return false;
        held.add(key);
        return r.version !== null;
      });
      const seatsReady = seats === undefined ? [] : rows.slice(0, seats).flatMap((r) => (r.version !== null ? [r] : spare.length > 0 ? [spare.shift()!] : []));
      return {
        ready: one(seatsReady[0] ?? usable[0]!),
        ...(seatsReady.length > 1 ? { also: seatsReady.slice(1).map(one) } : {}),
        // A keyed provider cannot review the whole repository yet, nor can
        // a reviewer with no tool to list or search files.
        ...(usable.every((r) => r.entry.provider !== undefined || reviewerSpec(r.entry.tool)?.wholeRepo === false) ? { noWholeRepo: true as const } : {}),
        reasons: [],
      };
    }
    if (loaded.sideBySide === undefined) {
      const passed: PassedReviewer[] = rows.map((r) => ({ ...r.entry, outcome: "skipped" as const, reason: r.reason ?? r.line }));
      const sw = await pickCloudSwitch({ projectList: true, list: listed, passed, drivers, repoRoot });
      if (sw !== null) {
        const effort = defaultReviewerEffort(sw.driver.name);
        return {
          ready: { name: sw.driver.name, version: sw.version, ...(effort !== undefined ? { effort } : {}) },
          switched: sw.switched,
          reasons: [],
        };
      }
    }
    return { ready: null, reasons: rows.map((r) => `${r.label}: ${r.line}`), ...(listed.some((e) => e.provider !== undefined) ? { providersListed: true as const } : {}) };
  }
  const choice = "auto";
  const order = reviewerOrder(choice, drivers);
  const found = await Promise.all(order.map((d) => d.detect(repoRoot)));
  const reasons: string[] = [];
  for (const [i, d] of found.entries()) {
    if (d.ok) {
      const name = order[i].name;
      const model = name === "antigravity" ? ANTIGRAVITY_DEFAULT_MODEL : undefined;
      const effort = defaultReviewerEffort(name);
      return { ready: { name, version: d.version, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) }, reasons: [] };
    }
    reasons.push(`${order[i].name}: ${d.missing}; ${d.fix}`);
  }
  return { ready: null, reasons: reasons.length > 0 ? reasons : [`${choice}: no driver of that name`] };
}

// How a review ended, for the caller that must say so (init's first review),
// why when that is not plain from `ended`, and the scanners it left out
// because they were still downloading.
export type ReviewEnd = { ended: "finished" | "incomplete" | "unavailable" | "nothing"; why?: string; installing: string[] };

// The laptop's parts the review core runs with, for this command's options:
// the drivers, snapshots under <openqodex home>/checkouts/, scanners from
// the pinned table (installed on first use unless --no-install, waited for
// up to the install budget), a branch or pull request resolved as `review
// <target>` does, the graph's kept store unless --report-dir, and the
// owners' instructions (none with --report-dir and no --instructions, never
// the checkout's file). The lines and the signal stop are the caller's.
export function laptopParts(o: ReviewOptions, repoRoot: string, config: Config, preloadedIntentFile?: IntentFile | null): Omit<ReviewDeps, "onEvent" | "onStop"> {
  const resolveTool = createToolResolver({ allowInstall: !o.flags.noInstall, installBudgetMs: o.installBudgetMs ?? INSTALL_BUDGET_MS, onProgress: progress(o.flags) });
  const intentFile = preloadedIntentFile !== undefined ? preloadedIntentFile : (o.intentFile !== undefined ? readIntentFile(o.intentFile) : null);
  return {
    drivers: o.drivers ?? machineDrivers(),
    snapshots: laptopSnapshots(o.reportDir === undefined),
    diffTempRoot: join(openqodexHomeDir(), "tmp"),
    resolveTool,
    intent: statedIntent({ resolveTool, ...(intentFile !== null ? { intentFile } : {}) }),
    resolveTarget: async (spec) => {
      const t = await resolveTarget({ repoRoot, spec, offline: o.flags.offline, base: o.base, defaultBase: config.defaultBase });
      return {
        ...t,
        release: async () => {
          if (t.tmpRef !== null) await dropTempRef(repoRoot, t.tmpRef);
        },
      };
    },
    graphStore: o.reportDir === undefined ? () => graphStore(repoRoot, config) : undefined,
    instructions: (secrets) => ownersInstructions(repoRoot, secrets, o.instructions, { paths: config.instructionsFiles, source: o.instructionsRef ?? (o.reportDir === undefined ? "work tree" : "none"), readOwners: o.reportDir === undefined }),
    now: Date.now,
    models: (entry) => keyedSeat(entry.provider, entry.model, repoRoot),
  };
}

// A list's keyed provider, resolved from this machine only when the review
// reaches it (providers.ts): its chat client, where it sends, and whether
// it may take over from an entry above it. The key stays in the client.
function keyedSeat(name: string, model: string, repoRoot: string): ReturnType<NonNullable<ReviewDeps["models"]>> {
  const r = resolveProvider(name, model, { repoRoot });
  if (!r.ok) return r;
  return { ok: true, reviewer: openaiChatReviewer({ name: r.name, baseUrl: r.baseUrl, keyEnv: r.keyEnv, key: r.key, model: r.model, maxOutputTokens: r.maxOutputTokens }), host: r.host, baseUrl: r.baseUrl, keyEnv: r.keyEnv, fallback: r.fallback };
}

// The two-step review through the agent the developer works in, for when no
// reviewer can start: the same scope, folder, config and network limits,
// through the launcher, the pinned npx form, or a local build's own node and
// entry file (directRunner).
function fallbackCommand(o: ReviewOptions, repoRoot: string): string {
  const runner = launcherStarted() ? launcherRunner(launcherPath(openqodexHomeDir())) : directRunner();
  const base = o.base ?? o.scope.base;
  // review --agent refuses --committed; omit it, add --tracked-only so
  // untracked files stay out, and note that it also covers uncommitted edits.
  const scope = o.all
    ? ["--all"]
    : [...(o.target !== undefined ? [shQuote(o.target)] : []), ...(base !== undefined ? ["--base", shQuote(base)] : []), ...(o.scope.uncommitted ? ["--uncommitted"] : []), ...(o.scope.trackedOnly || o.scope.committed ? ["--tracked-only"] : [])];
  const f = o.flags;
  const kept = [
    ...(f.cwd !== process.cwd() ? ["--cwd", shQuote(f.cwd)] : []),
    ...(f.config !== undefined ? ["--config", shQuote(resolve(repoRoot, f.config))] : []),
    ...(f.offline ? ["--offline"] : []),
    ...(f.noInstall ? ["--no-install"] : []),
  ];
  return [runner, "review", "--agent", ...scope, ...kept].join(" ");
}

// One-time separate review command for the host agent when the project's list
// or side-by-side set does not name it. Preserves every flag the developer
// gave that `review --reviewer` accepts, including --reviewer-web off and
// --committed.
function offerCommand(o: ReviewOptions, host: string, repoRoot: string): string {
  const runner = launcherStarted() ? launcherRunner(launcherPath(openqodexHomeDir())) : directRunner();
  const base = o.base ?? o.scope.base;
  const scope = o.all
    ? ["--all"]
    : [
        ...(o.target !== undefined ? [shQuote(o.target)] : []),
        ...(base !== undefined ? ["--base", shQuote(base)] : []),
        ...(o.scope.uncommitted ? ["--uncommitted"] : []),
        ...(o.scope.trackedOnly ? ["--tracked-only"] : []),
        ...(o.scope.committed ? ["--committed"] : []),
      ];
  const defaultTimeoutMs = (o.all ? ALL_TIMEOUT_SECONDS : CHANGE_TIMEOUT_SECONDS) * 1000;
  const f = o.flags;
  const kept = [
    ...(o.only !== undefined ? ["--only", shQuote(o.only)] : []),
    ...(o.skip !== undefined ? ["--skip", shQuote(o.skip)] : []),
    ...(o.noGraph ? ["--no-graph"] : []),
    ...(o.web !== undefined ? ["--reviewer-web", o.web ? "on" : "off"] : []),
    ...(o.timeoutMs !== defaultTimeoutMs ? ["--timeout", String(Math.max(1, Math.round(o.timeoutMs / 1000)))] : []),
    ...(o.blockOn !== undefined ? ["--block-on-severity", o.blockOn] : []),
    ...(o.instructions !== undefined ? ["--instructions", shQuote(resolve(repoRoot, o.instructions))] : []),
    ...(o.instructionsRef !== undefined ? ["--instructions-ref", shQuote(o.instructionsRef)] : []),
    ...(o.reportDir !== undefined ? ["--report-dir", shQuote(resolve(o.reportDir))] : []),
    ...(o.intentFile !== undefined ? ["--intent-file", shQuote(resolve(o.intentFile))] : []),
    ...(o.deep ? ["--deep"] : []),
    ...(o.stages !== undefined && !(o.deep && o.stages === "staged") ? ["--stages", o.stages] : []),
    ...(o.fresh ? ["--fresh"] : []),
    ...(o.reuse ? ["--reuse"] : []),
    ...(f.cwd !== process.cwd() ? ["--cwd", shQuote(f.cwd)] : []),
    ...(f.config !== undefined ? ["--config", shQuote(resolve(repoRoot, f.config))] : []),
    ...(f.format !== "terminal" ? ["--format", f.format] : []),
    ...(f.output !== undefined ? ["--output", shQuote(resolve(f.output))] : []),
    ...(f.quiet ? ["--quiet"] : []),
    ...(f.verbose ? ["--verbose"] : []),
    ...(f.offline ? ["--offline"] : []),
    ...(f.noInstall && !f.offline ? ["--no-install"] : []),
  ];
  return [runner, "review", "--reviewer", host, ...scope, ...kept].join(" ");
}

// Known top-level files and folders a review writes into its run folder.
// When --report-dir reuses an existing OpenQodex report folder outside the
// repository, clearing only these through the checked folder guard keeps
// earlier run outputs from surviving beside the new report, while leaving
// unrelated files and any folder inside the repository untouched.
export const RUN_FILES = [
  "report.html",
  "report.md",
  "report.json",
  "report.sarif",
  "manifest.json",
  "scan.json",
  "brief.md",
  "impact.json",
  "reviewer.json",
  "rounds.json",
  "verdicts.json",
  "ledger.json",
  "usage.json",
  "submission.json",
  "trace.json",
  "units.json",
  "unchecked-candidates.json",
] as const;

export const RUN_DIRS = ["briefs", "digests", "seats"] as const;

export const SEAT_FILES = [
  "reviewer.json",
  "rounds.json",
  "verdicts.json",
  "ledger.json",
  "usage.json",
  "submission.json",
  "trace.json",
] as const;

export const RUN_BRIEF_FILE_RE = /^(?:finder|verifier)-[A-Za-z0-9._-]+\.md$/;
export const RUN_DIGEST_FILE_RE = /^u\d+\.md$/;
export const RUN_SEAT_DIR_RE = /^\d+(?:-[A-Za-z0-9._-]+)?$/;

const RUN_DIR_RULES: Readonly<Record<(typeof RUN_DIRS)[number], ClearFolderRule>> = {
  briefs: { filePattern: RUN_BRIEF_FILE_RE },
  digests: { filePattern: RUN_DIGEST_FILE_RE },
  seats: {
    folderPattern: {
      match: RUN_SEAT_DIR_RE,
      removeSymlink: true,
      rule: {
        files: SEAT_FILES,
        folders: { briefs: { filePattern: RUN_BRIEF_FILE_RE } },
      },
    },
  },
};

function isReviewerRecord(raw: Buffer | null): boolean {
  if (raw === null) return false;
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && typeof (parsed as { started?: unknown }).started === "boolean";
  } catch {
    return false;
  }
}

function clearReusedReportDir(reportWriter: ReportFolderWriter, repoRoot: string): void {
  if (!lstatSync(reportWriter.dir, { throwIfNoEntry: false })?.isDirectory()) return;
  if (isPathInside(reportWriter.dir, repoRoot)) {
    warn(`openqodex: --report-dir ${reportWriter.dir} is inside the repository; skipping cleanup of earlier files`);
    return;
  }
  let raw: Buffer | null = null;
  try {
    raw = reportWriter.read("reviewer.json");
  } catch {
    return;
  }
  if (!isReviewerRecord(raw)) return;
  reportWriter.clear(RUN_FILES, RUN_DIR_RULES);
}

// Removes the ledger.json an earlier run left, for a run that has none. The
// cleanup above skips a folder inside the repository, where the file can be
// the developer's own: delete only after validating a full OpenQodex ledger.
function clearEarlierLedger(dir: string, repoRoot: string): void {
  try {
    const folder = reportFolderWriter(dir, repoRoot);
    const raw = folder.read("ledger.json", 32 * 1024 * 1024);
    if (raw !== null && isLedgerRecord(JSON.parse(raw.toString("utf8")))) folder.clear(["ledger.json"]);
  } catch {
    // not a file a run wrote
  }
}

type RunFolder = { dir: string; shown: string; write: (files: Record<string, string>) => void };

// Where a run's files go: a new folder under .openqodex/reviews/ in the
// repository, or with --report-dir that folder alone, so nothing under
// .openqodex/ in the checkout is created, read or written (a branch can
// commit links there). `shown`: the folder as the receipts name it.
// `reportWriter`: the --report-dir writer, made when the run began, so its
// folder was checked before anything else ran.
function runFolder(o: ReviewOptions, repoRoot: string, shortId: string, reportWriter: ReportFolderWriter | null, clearReportDir: () => void): RunFolder {
  if (o.reportDir !== undefined && reportWriter !== null) {
    clearReportDir();
    return { dir: reportWriter.dir, shown: reportWriter.dir, write: reportWriter };
  }
  const dir = openReportDir(repoRoot, shortId);
  return { dir, shown: relative(repoRoot, dir), write: (files) => writeReportFiles(repoRoot, dir, files, PRIVATE) };
}

// Laptops with 8 GB RAM (8 GiB = 8.589 GB decimal) run 3 concurrent staged
// reviewer sessions; larger laptops run 4. Library callers stay at 4.
export const LOW_RAM_SESSION_BYTES = 8.5 * 1024 * 1024 * 1024;
export function sessionConcurrencyForMemory(totalMemBytes: number): number {
  return totalMemBytes <= LOW_RAM_SESSION_BYTES ? 3 : 4;
}

export async function runReview(o: ReviewOptions): Promise<number> {
  if (process.env[DEPTH_ENV]) throw new OpenQodexError("openqodex review cannot run inside an openqodex reviewer");
  // Start the daily update check at the very top of a review (before config
  // load) so a version whose review crashes can still update itself.
  maybeStartReviewUpdate(o.flags.offline);
  // Machine housekeeping runs first in every review; one cheap stamp check on
  // the normal path, never throws, never stops a review.
  await prepare({ home: openqodexHomeDir(), warn });
  // The report's timings run from here; the core times each phase on it.
  const reviewStartedAt = Date.now();
  const clock = phaseClock(Date.now);
  const say = progress(o.flags);
  const loaded = await loadRepo(o.flags, o.reportDir === undefined);
  const repoRoot = loaded.repoRoot;
  const owner = checkoutOwner(repoRoot);
  if (owner !== null) throw new OpenQodexError(`this folder is the temporary checkout of a review; run review from ${owner}`);
  // Repo housekeeping: history ignore, Option B default reviewer fill-in, and
  // first-time PR comment notice check.
  let loadedConfig = loaded.config;
  const shouldAutoFill = o.reportDir === undefined && o.flags.config === undefined && o.reviewer === undefined && o.sideBySide === undefined && !o.fromInit && !isCiEnvironment();
  const preparedRepo = await prepare({
    home: openqodexHomeDir(),
    repoRoot,
    skipMachine: true,
    configPath: loaded.configPath,
    reviewerEntries: o.flags.config === undefined && !o.fromInit ? [...(loadedConfig.reviewers ?? []), ...(loadedConfig.sideBySide ?? [])] : undefined,
    autoFill: shouldAutoFill,
    drivers: o.drivers ?? machineDrivers(),
    reportDir: o.reportDir,
    prCommentOff: loadedConfig.prComment === false || (o.reportDir === undefined && o.flags.config !== undefined && repoPrCommentOff(repoRoot)),
    warn,
  });
  if (preparedRepo.configUpdated) {
    loadedConfig = loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ }).config;
  }
  const emitClosingLine = (line: string): void => {
    if (o.flags.format === "terminal" && o.flags.output === undefined) process.stdout.write(`${line}\n`);
    else warn(line);
  };
  let noticeShown = false;
  const emitCommentNoticeOnce = (): void => {
    if (noticeShown || preparedRepo.commentNotice === null) return;
    noticeShown = true;
    emitClosingLine(preparedRepo.commentNotice);
    preparedRepo.markNoticeShown();
  };
  const instructionsRef = o.instructionsRef === undefined ? undefined : await resolveInstructionRef(repoRoot, o.instructionsRef);
  const config: Config = { ...loadedConfig, ...(o.blockOn !== undefined ? { blockOnSeverity: o.blockOn } : {}), ...(o.deep ? { deep: true } : {}) };
  // A project with no reviewer list, reviewed without --reviewer: one note
  // in the receipt and the report names the pick and how to pin the list.
  // Not with --report-dir or --config, which read another settings file.
  // Read now, not at the end: the settings file may be edited, even broken,
  // while the reviewer works, and the finished review must still be saved.
  const unlisted = o.reviewer === undefined && o.reportDir === undefined && o.flags.config === undefined && config.reviewers === undefined && config.sideBySide === undefined && !projectNamesReviewers(repoRoot);
  if (o.reportDir === undefined) {
    const hint = conventionHint(repoRoot, config.instructionsFiles);
    if (hint) warn(hint);
  }
  // A --report-dir reached through a link stops the run here, before
  // anything is made, scanned or written.
  const reportWriter = o.reportDir === undefined ? null : reportFolderWriter(o.reportDir, repoRoot);
  let reportDirCleared = false;
  const clearReportDirOnce = (): void => {
    if (reportDirCleared || reportWriter === null) return;
    reportDirCleared = true;
    clearReusedReportDir(reportWriter, repoRoot);
  };
  // A flag that does not name a reviewer stops the run before any file is
  // made, and before the scanner lists are read.
  // A flag naming no reviewer may name a provider this machine defines.
  // `--reviewer a,b` names each seat as --reviewer names one reviewer.
  const flagNames = o.reviewer?.split(",").map((part) => part.trim().split(":")[0]!) ?? [];
  // A name the machine wrote with a problem counts as defined, so the review
  // names that problem. When the home or its file cannot be read, no name is
  // known, and every provider name goes on to say why.
  const machine = flagNames.some((n) => n !== "auto" && !REVIEWER_NAMES.includes(n)) ? machineProviders() : undefined;
  const defined = machine === undefined || !machine.trust.ok || machine.fileProblem !== null ? undefined : [...machine.definitions.keys(), ...machine.problems.keys()];
  // Who reviews side by side: --reviewer a,b, else the caller's set, else
  // the project's review.side_by_side; one --reviewer name turns it off.
  const picked = sideBySideChoice(o.reviewer, o.reviewerEffort, o.sideBySide ?? config.sideBySide, config.reviewers, undefined, defined);
  const choice = picked.choice;
  const projectList =
    o.reviewer === undefined &&
    picked.seats === null &&
    o.flags.config === undefined &&
    o.reportDir === undefined &&
    config.reviewers !== undefined &&
    config.reviewers.length > 0;
  // A list or a set naming a keyed provider, on a machine whose home no
  // repository must be able to write: the four lines, once, before the
  // review.
  // The same when it names a reviewer the machine must switch on, so the
  // developer learns why allow_reviewers was not read.
  const named = [...(typeof choice === "string" ? [] : choice), ...(picked.seats ?? [])];
  const keyedNamed = named.some((e) => e.provider !== undefined);
  const switchNamed = named.some((e) => e.tool !== undefined && SWITCHED.includes(e.tool)) || (typeof choice === "string" && SWITCHED.includes(choice));
  if (keyedNamed || switchNamed) {
    const trust = (machine ?? machineProviders()).trust;
    if (!trust.ok) for (const line of untrustedHomeLines(trust, { keyed: keyedNamed, switched: switchNamed })) warn(line);
  }
  if (o.reportDir === undefined) announceRepoFiles(repoRoot);
  else keepRunStateOutOfRepo();
  for (const w of userConfigNotes(undefined, repoRoot)) warn(`openqodex: ${w}`);
  // A retired personal reviewer_web: off still holds (settings.ts).
  const personalOff = personalWebOff();
  const web = o.web ?? (config.reviewerWeb === false || personalOff ? false : true);
  let resolvedInstructionsHash: string | null = null;
  const loadedIntentFile = o.intentFile !== undefined ? readIntentFile(o.intentFile) : null;
  const currentIntentHash =
    loadedIntentFile !== null
      ? createHash("sha256").update(loadedIntentFile.text, "utf8").digest("hex")
      : null;
  const baseParts = laptopParts({ ...o, instructionsRef }, repoRoot, config, loadedIntentFile);
  const only = scannerList("--only", o.only);
  const skip = scannerList("--skip", o.skip);
  const parts: Omit<ReviewDeps, "onEvent" | "onStop"> = {
    ...baseParts,
    instructions: async (s) => {
      const resolved = await baseParts.instructions!(s);
      resolvedInstructionsHash = resolved.hash;
      return resolved;
    },
  };
  if (typeof choice === "string") reviewerOrder(choice, parts.drivers);

  // Set as the core goes: the run folder once the change is known, and the
  // raw matched secrets, for every redaction done here.
  let folder: RunFolder | null = null;
  let secrets: string[] = [];
  const write = (files: Record<string, string>): void => (folder as RunFolder | null)!.write(files);
  // Files under a folder of the run folder (a seat's, or its briefs).
  const writeIn = (dir: string, files: Record<string, string>): void => {
    if (reportWriter) reportFolderWriter(dir, repoRoot)(files);
    else writeReportFiles(repoRoot, dir, files, PRIVATE);
  };
  const writeStagedBrief = (role: string, text: string, under = ""): void => {
    writeIn(join(folder!.dir, under, "briefs"), { [`${role.replace(/:/g, "-")}.md`]: redact(text) });
  };
  // The one redaction every output of this run goes through (redact.ts:
  // each matched secret and each line of a multi-line one).
  const redact = (text: string): string => redactSecrets(text, secrets);
  // Every run folder records whether a reviewer started and its sessions.
  // A caller tells
  // a review that stopped from one that never began without reading stderr.
  type ReviewerNote = { started: boolean; reasons?: string[]; driver?: string; version?: string; kind?: "keyed"; host?: string; model?: string; effort?: string; passed?: string[]; switched?: SwitchedReviewer; sent_to?: string[]; keyless?: string[]; sessions?: ReviewerSessionRecord[]; seats?: { name: string; status: string; folder: string; sent_to?: string[]; keyless?: string[] }[] };
  const noteReviewer = (record: ReviewerNote, under = ""): void => {
    const file = { "reviewer.json": `${JSON.stringify(redactStored(record, secrets))}\n` };
    if (under === "") write(file);
    else writeIn(join(folder!.dir, under), file);
  };
  // Side by side: each seat's live records, in its own folder of the run
  // folder from its first event on, so two seats never share a path:
  // seats/<n>-<name>/ with reviewer.json, rounds.json and briefs/.
  const seatSet = picked.seats;
  // The push hooks count only a run under the checkout's own reviewers, set
  // and web setting, which they read whatever settings this run read. A
  // --reviewer, --reviewer-web or --config that differs writes no record,
  // so it never replaces one the checkout's settings earned.
  let checkout: Config | null = loadedConfig;
  let checkoutProblem: string | null = null;
  if (o.flags.config !== undefined || o.reportDir !== undefined) {
    try {
      checkout = loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ }).config;
    } catch (error) {
      checkout = null;
      checkoutProblem = (error as Error).message.split("\n")[0] ?? "";
    }
  }
  const ran = typeof choice === "string" ? (choice === "auto" ? [] : [{ tool: choice }]) : [...choice];
  const effectiveReviewerPolicy = reviewerPolicy({ ...config, reviewers: ran, reviewerWeb: web, sideBySide: seatSet ?? undefined });
  const currentPolicyHashFor = (instHash: string | null): string =>
    reviewPolicyHash(config, { instructionsHash: instHash, only, skip }, effectiveReviewerPolicy);
  const underPolicy = checkout !== null && reviewerPolicy({ ...checkout, reviewers: ran, reviewerWeb: web, sideBySide: seatSet ?? undefined }) === reviewerPolicy(checkout);
  const personalWebOnly = !underPolicy && checkout !== null && o.web === undefined && personalOff && config.reviewerWeb !== false && reviewerPolicy({ ...checkout, reviewers: ran, reviewerWeb: true, sideBySide: seatSet ?? undefined }) === reviewerPolicy(checkout);

  // Pre-scan check for zero-cost --reuse, cross-run finding diffs, and lazy
  // reviewer-bound checkpoint resume. Ordinary runs (!o.reuse) do zero upfront
  // git or instructions work.
  const canCheckPrevious = o.reportDir === undefined && !o.all && o.target === undefined && !seatSet;
  const verifiedLast = canCheckPrevious ? readVerifiedLastReport(openqodexHomeDir(), repoRoot) : null;
  const previousReport = verifiedLast !== null && verifiedLast.report.verdict !== "incomplete" ? verifiedLast.report : null;
  const expectedReuseMode =
    o.stages === "one-step" || o.stages === "staged"
      ? o.stages
      : o.stages === "auto"
        ? null
        : config.stages
          ? "staged"
          : "one-step";
  const matchesVerifiedLast = (changeId: string, policyHash: string): boolean =>
    verifiedLast !== null &&
    verifiedLast.last.change_id === changeId &&
    verifiedLast.last.policy_hash === policyHash &&
    (verifiedLast.last.intent_hash ?? null) === currentIntentHash &&
    (verifiedLast.last.scope === undefined ? verifiedLast.report.base.ref !== "all" : verifiedLast.last.scope === "change") &&
    verifiedLast.last.tool_version === __OPENQODEX_VERSION__ &&
    verifiedLast.last.verdict !== undefined &&
    verifiedLast.last.verdict !== "incomplete" &&
    verifiedLast.report.verdict !== "incomplete" &&
    verifiedLast.report.block_on_severity === config.blockOnSeverity &&
    (expectedReuseMode === null ||
      verifiedLast.report.review_mode === undefined ||
      verifiedLast.report.review_mode.mode === expectedReuseMode);
  if (o.reuse) {
    let preChangeId: string | null = null;
    let preInstructionsHash: string | null = null;
    if (canCheckPrevious && verifiedLast !== null) {
      try {
        const preChange = await getChange({ repoRoot, scope: o.scope, exclude: config.exclude, defaultBase: config.defaultBase, overlay: o.overlay });
        try {
          if (preChange.files.length > 0) preChangeId = preChange.id;
        } finally {
          removeDiffs(preChange);
        }
        if (preChangeId !== null) {
          const preInst = await baseParts.instructions!([]);
          preInstructionsHash = preInst.hash;
        }
      } catch {
        // Let runReviewCore report git or instruction errors on the normal path.
      }
    }
    const prePolicyHash = preChangeId !== null ? currentPolicyHashFor(preInstructionsHash) : null;
    if (preChangeId !== null && prePolicyHash !== null && matchesVerifiedLast(preChangeId, prePolicyHash) && verifiedLast !== null) {
      warn(`Reopened verified report from ${verifiedLast.last.shown} (0 tokens used).`);
      emitReview(verifiedLast.report, o.flags, repoRoot, {
        html: join(verifiedLast.last.dir, "report.html"),
        md: join(verifiedLast.last.dir, "report.md"),
      });
      emitCommentNoticeOnce();
      if (o.end) o.end.ended = "finished";
      return exitFor(verifiedLast.report);
    }
    warn("No verified report matches this change and policy; running a fresh review.");
  }
  let reuseHintShown = false;
  const touchedCheckpointKeys = new Set<string>();
  let savedCheckpointSteps = { finders: 0, verifiers: 0 };
  const checkpointKeyFor = (ctx: { changeId: string; reviewer: CheckpointReviewer }): string =>
    createHash("sha256")
      .update(
        JSON.stringify({
          v: 1,
          changeId: ctx.changeId,
          policyHash: currentPolicyHashFor(resolvedInstructionsHash),
          intentHash: currentIntentHash,
          toolVersion: __OPENQODEX_VERSION__,
          reviewer: {
            driver: ctx.reviewer.driver,
            version: ctx.reviewer.version ?? null,
            model: ctx.reviewer.model ?? null,
            effort: ctx.reviewer.effort ?? null,
          },
          mode: "staged",
        }),
      )
      .digest("hex");
  const seatFolderNames = seatSet ? seatNames(seatSet).map((n, i) => `${i + 1}-${n.replace(/[^A-Za-z0-9._-]+/g, "-")}`) : [];
  type SeatLive = { sessions: ReviewerSessionRecord[]; rounds: CorrectionRound[]; reviewer: { driver: string; version: string; kind?: "keyed" } | null; under: string };
  const seatLive = new Map<number, SeatLive>();
  const liveOf = (seat: number): SeatLive => {
    let live = seatLive.get(seat);
    if (live === undefined) {
      live = { sessions: [], rounds: [], reviewer: null, under: join("seats", seatFolderNames[seat - 1] ?? `${seat}`) };
      seatLive.set(seat, live);
    }
    return live;
  };
  const sessions: ReviewerSessionRecord[] = [];
  let reviewer: { driver: string; version: string; kind?: "keyed" } | null = null;
  // The reviewer as usage data names it: a keyed provider's name and model
  // never leave the machine.
  const reviewerProps = (): { reviewer: string | null; reviewerVersion?: string } =>
    reviewer?.kind === "keyed" ? { reviewer: "keyed" } : { reviewer: reviewer?.driver ?? null, ...(reviewer ? { reviewerVersion: reviewer.version } : {}) };
  // rounds.json: every correction round sent to the reviewer, already
  // redacted by the core, written when the reviewer starts and again as
  // each round goes, so a run stopped part way still holds the rounds sent.
  // The finished staged run replaces arrival order with session order.
  // A record of the review, not the review: a write that fails is named
  // once on stderr and the review goes on.
  const rounds: CorrectionRound[] = [];
  let roundsFailed = false;
  const writeRounds = (saved = rounds, under = ""): void => {
    try {
      const file = { "rounds.json": `${JSON.stringify(saved, null, 2)}\n` };
      if (under === "") write(file);
      else writeIn(join(folder!.dir, under), file);
    } catch (error) {
      if (!roundsFailed) warn(`openqodex: could not write rounds.json, so this run's correction rounds are not saved: ${redact((error as Error).message.split("\n")[0] ?? "")}`);
      roundsFailed = true;
    }
  };
  // verdicts.json: each candidate a staged review's verifiers were given,
  // with its verdict, reason and what the review did with it. A record of
  // the review like rounds.json: a write that fails warns and goes on.
  const writeVerdicts = (verdicts: unknown, under = ""): void => {
    try {
      const file = { "verdicts.json": `${JSON.stringify(verdicts, null, 2)}\n` };
      if (under === "") write(file);
      else writeIn(join(folder!.dir, under), file);
    } catch (error) {
      warn(`openqodex: could not write verdicts.json, so this run's verifier verdicts are not saved: ${redact((error as Error).message.split("\n")[0] ?? "")}`);
    }
  };
  // ledger.json: every step of every candidate of a staged review, a record
  // of the review like the two above. A run that has none leaves none.
  const writeLedger = (ledger: LedgerRecord | undefined, under = ""): void => {
    if (ledger === undefined) {
      if (o.reportDir !== undefined) clearEarlierLedger(join(folder!.dir, under), repoRoot);
      return;
    }
    try {
      const file = { "ledger.json": `${JSON.stringify(ledger, null, 2)}\n` };
      if (under === "") write(file);
      else writeIn(join(folder!.dir, under), file);
    } catch (error) {
      warn(`openqodex: could not write ledger.json, so this run's candidate ledger is not saved: ${redact((error as Error).message.split("\n")[0] ?? "")}`);
    }
  };
  // Ctrl-C or a kill: the core's stop ends the reviewer's process group and
  // removes the snapshot, synchronously, since the process exits right after.
  let onSignal: ((signal: NodeJS.Signals) => void) | null = null;
  const offSignals = (): void => {
    const handler = onSignal as ((signal: NodeJS.Signals) => void) | null;
    if (handler !== null) {
      process.off("SIGINT", handler);
      process.off("SIGTERM", handler);
    }
  };
  // Everything the run writes and prints from its result, before the core
  // removes the snapshot: a cleanup that fails then fails the command after
  // the review is on disk, recorded and printed.
  // report.html could not be written: the review exits 2 and is not finished.
  let htmlFailed = false;
  // A keyed review's closed record and report, for its usage data.
  let keyedClosed: { report: Report; completion: ModelCompletionRecord } | null = null;
  // Metadata for this review's history line, filled by writeOutputs and written
  // by cleanup() after the review finishes.
  let historyDraft: ReviewHistoryDraft | null = null;
  let preparedChange: { id: string; base: string | null } | null = null;
  // Existing per-repository history for the report.html strip, read once before
  // the run starts; null when no history file exists, in CI, or with --report-dir.
  const repoHistory = await readRepoHistorySummary(repoRoot, { reportDir: o.reportDir }).catch(() => null);
  // The files, receipts and records every reviewed run writes from its
  // report: report.json, report.md, report.html and the rest, the push
  // hooks' record and the one openqodex findings reads. False when
  // report.html could not be written.
  const writeOutputs = (report: Report, display: Display | null, status: "complete" | "incomplete", extra: Record<string, string>, change: Pick<Change, "id" | "entries">, whole: boolean, target: RunTarget | null, runUsage?: HtmlUsage | null): { ok: boolean; out: ReturnType<typeof reviewOutputs> } => {
    const dir = (folder as RunFolder | null)!.dir;
    const shown = (folder as RunFolder | null)!.shown;
    const out = reviewOutputs({ report, display, dir, redact, version: __OPENQODEX_VERSION__, usage: runUsage ?? null, history: repoHistory });
    const { "report.html": html, ...files } = out.files;
    write({ ...files, ...extra });
    const recordHistoryDraft = (finalStatus: "complete" | "incomplete"): void => {
      const keyed = keyedClosed !== null || out.report.completion?.contract === "openqodex-model-review-1";
      const keyedCalled =
        out.report.completion?.contract === "openqodex-model-review-1"
          ? out.report.completion.reviewer.calls > 0
          : keyedClosed !== null && keyedClosed.completion.reviewer.calls > 0;
      historyDraft = {
        v: 1,
        type: "review",
        started_at: new Date(reviewStartedAt).toISOString(),
        run: basename(dir),
        change: change.id,
        base: whole ? (out.report.base.sha || null) : out.report.base.sha,
        targetHead: target?.head_sha ?? null,
        scope: whole ? "all" : target !== null ? "target" : "change",
        status: finalStatus,
        verdict: finalStatus === "incomplete" ? "incomplete" : out.report.verdict,
        counts: finalStatus === "incomplete" ? emptyCounts() : severityCounts(out.report),
        reviewer: keyed ? (keyedCalled ? "keyed" : null) : reviewerProps().reviewer,
        mode: out.report.review_mode?.mode ?? (usage.staged ? "staged" : "one-step"),
        ms: out.report.timings?.total_ms ?? Math.max(0, Date.now() - reviewStartedAt),
      };
    };
    if (!writeReportHtml(write, html!)) {
      htmlFailed = true;
      recordHistoryDraft("incomplete");
      if (o.end) {
        o.end.ended = "incomplete";
        o.end.why = "report.html could not be written";
      }
      return { ok: false, out };
    }
    recordHistoryDraft(status);
    const receipt: Latest = { dir: shown, change_id: change.id, kind: "review", finalized: status === "complete", verdict: status === "complete" ? report.verdict : null, completion: status };
    // The push gate's receipt is the developer's own change only. With
    // --report-dir no receipt is written in the checkout; the one in the
    // developer's home still is.
    const inCheckout = o.reportDir === undefined;
    if (whole) {
      if (inCheckout) writeReportFiles(repoRoot, join(repoRoot, STATE_DIR), { "latest-all.json": `${JSON.stringify(receipt, null, 2)}\n` });
    } else if (target === null) {
      // A link a branch put at .openqodex/latest.json stops this record only,
      // never the review: the report is written, and the push hooks trust the
      // record in the developer's home below.
      if (inCheckout) {
        try {
          writeLatest(repoRoot, receipt);
        } catch (error) {
          warn(`openqodex: could not write the review record in .openqodex: ${(error as Error).message.split("\n")[0]}`);
        }
      }
      // The record the push hooks trust, in the developer's home: a branch
      // cannot plant it the way it can carry files under .openqodex/. A review
      // run in another mode than the repository's review.stages requires
      // (--stages, or a --config file that sets another) writes none, so it
      // never replaces the receipt the push gate counts. A repository config
      // that cannot load writes none either: the push hooks cannot read it.
      const required = checkout?.stages ? "staged" : "one-step";
      const ranMode = out.report.review_mode?.mode;
      if (checkoutProblem !== null) warn(`openqodex: could not read the repository's config, so this review is not recorded for the push hooks: ${checkoutProblem}`);
      else if (personalWebOnly) warn("openqodex: this review is not recorded for the push hooks: your personal reviewer_web: off in ~/.openqodex/config.yaml turned the web tools off, and the project's config leaves them on. Move that line into the project's config, or pass --reviewer-web on.");
      else if (!underPolicy) warn("openqodex: this review is not recorded for the push hooks: it ran with other reviewer settings than the project's; run openqodex review without --reviewer or --reviewer-web for one that is");
      else if (ranMode !== undefined && ranMode !== required) warn(`openqodex: this review ran ${ranMode}, and review.stages: ${checkout!.stages} needs a ${required} review before a push, so it is not recorded for the push hooks.`);
      else {
        try {
          writeHomeReceipt(
            openqodexHomeDir(),
            repoRoot,
            // A --deep review does all an ordinary one does, so it counts for
            // the project's own setting, deep or not.
            gateReceipt(out.report, status, shown, out.paths.html, o.deep ? { ...config, deep: checkout?.deep } : config, {
              change,
              // Omit policy_hash on incomplete receipts (such as unavailable
              // runs that returned before instructions were loaded) so push
              // checks report "the last review was incomplete" instead of a
              // spurious policy mismatch.
              ...(status !== "incomplete" ? { policyInstructions: { instructionsHash: resolvedInstructionsHash, only, skip } } : {}),
              toolVersion: __OPENQODEX_VERSION__,
            }),
          );
        } catch (error) {
          warn(`openqodex: could not record this review for the push hooks: ${(error as Error).message.split("\n")[0]}`);
        }
      }
    }
    // The review `openqodex findings` reads, whatever kind it was, with the
    // hash of the report.json it may print.
    try {
      const savedPolicyHash = status !== "incomplete" ? currentPolicyHashFor(resolvedInstructionsHash) : undefined;
      const savedScope = whole ? "all" : target !== null ? "target" : "change";
      const savedBase = out.report.base.sha || null;
      writeHomeLastReview(openqodexHomeDir(), repoRoot, {
        dir,
        shown: redact(dir),
        changeId: change.id,
        reportSha256: out.reportSha256,
        ...(savedPolicyHash !== undefined ? { policyHash: savedPolicyHash } : {}),
        toolVersion: __OPENQODEX_VERSION__,
        verdict: status === "incomplete" ? "incomplete" : out.report.verdict,
        base: savedBase,
        scope: savedScope,
        intentHash: currentIntentHash,
      });
    } catch (error) {
      warn(`openqodex: could not record this review for openqodex findings: ${(error as Error).message.split("\n")[0]}`);
    }
    return { ok: true, out };
  };
  // Side by side: the merged report as any review's, and each seat's own
  // records in its folder. The top-level reviewer.json keeps its shape (the
  // lead's values) with every seat's name and status beside them, and
  // usage.json holds every seat's calls, each with its seat's name.
  // Each seat's final records in its folder, and the lead's note (none
  // when no seat could review).
  type SeatRun = Extract<ReviewCoreResult, { ended: "side-by-side" }>["seats"][number];
  const writeSeats = (seats: readonly SeatRun[]): ReviewerNote => {
    let leadNote: ReviewerNote = { started: false };
    for (const seat of seats) {
      const under = liveOf(seat.seat).under;
      const r = seat.result;
      const seatFiles = (files: Record<string, string>) => writeIn(join(folder!.dir, under), files);
      let note: ReviewerNote;
      if (r.ended === "unavailable") {
        note = {
          started: r.started === true,
          reasons: redactStored(r.reasons, secrets),
          ...(r.sent_to?.length ? { sent_to: r.sent_to } : {}),
          ...(r.keyless?.length ? { keyless: r.keyless } : {}),
        };
        if (r.usage) seatFiles({ "usage.json": `${JSON.stringify(redactStored(r.usage, secrets), null, 2)}\n` });
        if (o.reportDir !== undefined) {
          const seatDir = join(folder!.dir, under);
          if (lstatSync(seatDir, { throwIfNoEntry: false })?.isDirectory()) {
            reportFolderWriter(seatDir, repoRoot).clear(["verdicts.json", "rounds.json"]);
            clearEarlierLedger(seatDir, repoRoot);
          }
        }
      } else if (r.ended === "model-reviewed") {
        note = { started: true, driver: r.keyed?.provider, version: r.evidence.model, kind: "keyed", host: r.keyed?.host, ...(r.passed?.length ? { passed: passedLines(r.passed) } : {}), sessions: r.evidence.sessions };
        writeRounds(r.rounds, under);
        writeVerdicts([], under);
        writeLedger(r.ledger, under);
        seatFiles({ "usage.json": `${JSON.stringify(redactStored(r.usage, secrets), null, 2)}\n`, "submission.json": `${JSON.stringify(redactStored(r.submission, secrets), null, 2)}\n`, "trace.json": `${JSON.stringify(redactStored(r.evidence.toolLog, secrets), null, 2)}\n` });
      } else {
        const served = r.completion.reviewer;
        note = { started: served !== null, driver: served?.driver, version: served?.version, model: served?.model, effort: served?.effort, ...(served?.passed?.length ? { passed: passedLines(served.passed) } : {}), sessions: served?.sessions };
        writeRounds(r.rounds ?? liveOf(seat.seat).rounds, under);
        writeVerdicts(r.verdicts ?? [], under);
        writeLedger(r.ledger, under);
        seatFiles({ "usage.json": `${JSON.stringify(redactStored(r.usage, secrets), null, 2)}\n`, "submission.json": `${JSON.stringify(redactStored(r.submission, secrets), null, 2)}\n`, "trace.json": `${JSON.stringify(redactStored(r.trace, secrets), null, 2)}\n` });
      }
      noteReviewer(note, under);
      if (seat.lead) {
        leadNote = note;
        const lr = seat.result;
        if (lr.ended === "reviewed") write({ "submission.json": `${JSON.stringify(redactStored(lr.submission, secrets), null, 2)}\n`, "trace.json": `${JSON.stringify(redactStored(lr.trace, secrets), null, 2)}\n` });
        else if (lr.ended === "model-reviewed") write({ "submission.json": `${JSON.stringify(redactStored(lr.submission, secrets), null, 2)}\n`, "trace.json": `${JSON.stringify(redactStored(lr.evidence.toolLog, secrets), null, 2)}\n` });
      }
    }
    return leadNote;
  };
  // Each seat's name, how it ended, and its folder: named after the entry
  // asked for, which a stand-in's name may not match.
  const seatList = (seats: readonly SeatRun[]) => seats.map((s) => ({
    name: s.name,
    status: s.status,
    folder: liveOf(s.seat).under.split(sep).join("/"),
    ...(s.result.ended === "unavailable" && s.result.sent_to?.length ? { sent_to: redactStored(s.result.sent_to, secrets) } : {}),
    ...(s.result.ended === "unavailable" && s.result.keyless?.length ? { keyless: redactStored(s.result.keyless, secrets) } : {}),
  }));
  const finishSeats = (result: Extract<ReviewCoreResult, { ended: "side-by-side" }>): number => {
    const { report } = result;
    const status = report.completion?.status === "complete" ? "complete" : "incomplete";
    const leadNote = writeSeats(result.seats);
    // Side-by-side seats write their own rounds.json, verdicts.json and
    // ledger.json inside seats/<n>-<name>/; clear top-level files so a reused
    // --report-dir does not keep an earlier single-reviewer run's records.
    writeRounds([]);
    writeVerdicts([]);
    writeLedger(undefined);
    noteReviewer({ ...leadNote, seats: seatList(result.seats) });
    const redactedUsage = redactStored(result.usage, secrets);
    const written = writeOutputs(report, result.display, status, { "usage.json": `${JSON.stringify(redactedUsage, null, 2)}\n` }, result.change, result.whole, result.target, redactedUsage);
    if (!written.ok) return EXIT_TOOL_FAILED;
    emitReview(written.out.report, o.flags, repoRoot, written.out.paths);
    emitCommentNoticeOnce();
    if (o.end) o.end.ended = status === "complete" ? "finished" : "incomplete";
    return exitFor(report);
  };
  const finish = async (result: ReviewCoreResult): Promise<number> => {
    if (result.ended === "nothing") {
      clearReportDirOnce();
      if (o.end) o.end.ended = "nothing";
      return EXIT_OK;
    }
    const dir = (folder as RunFolder | null)!.dir;

    // No reviewer can start: the scanner candidates are saved as unchecked,
    // never as a review, and the fallback through the agent the developer is in is named.
    // report.html then says the review is unavailable and why; it is not a review.
    // Paths and commands are printed and written through the same redaction
    // as the report: a secret can sit in a folder name.
    if (result.ended === "unavailable") {
      writeLedger(undefined);
      const reasons = redactStored(result.reasons, secrets);
      const path = redact(join(dir, "unchecked-candidates.json"));
      const fallback = redact(fallbackCommand(o, repoRoot));
      const fallbackNote = o.scope.committed ? "It also covers your uncommitted edits." : undefined;
      const host = hostReviewer();
      const failedSet = new Set(result.failedTools ?? []);
      const projectSelected = o.reviewer === undefined && ((config.reviewers !== undefined && config.reviewers.length > 0) || seatSet !== null);
      let offer: UnavailableOffer | undefined;
      let offerLine: string | null = null;
      if (
        projectSelected &&
        host !== null &&
        !named.some((e) => e.tool === host) &&
        !failedSet.has(host) &&
        !(o.all && reviewerSpec(host)?.wholeRepo === false)
      ) {
        const hostDriver = parts.drivers.find((d) => d.name === host);
        if (hostDriver !== undefined) {
          const detected = await hostDriver.detect(repoRoot).catch(() => ({ ok: false as const }));
          if (detected.ok) {
            const label = reviewerLabel(host);
            const command = redact(offerCommand(o, host, repoRoot));
            const agentCountsForPush =
              config.blockOnSeverity !== null &&
              seatSet === null &&
              !o.all &&
              o.target === undefined &&
              !o.scope.committed &&
              !o.scope.uncommitted &&
              o.flags.config === undefined;
            const note = agentCountsForPush
              ? "That review does not count for the push check. The `review --agent` route below counts for the push check."
              : "That review does not count for the push check.";
            offer = { label, command, note };
            offerLine = `${label} is ready here, but this project's reviewer list does not name it. To have a separate ${label} review this change once, run \`${command}\`. ${note}`;
          }
        }
      }
      const sentToEntries = result.seats
        ? result.seats.flatMap((s) => s.result.ended === "unavailable" && s.result.sent_to?.length
          ? [{ seat: s.name, hosts: redactStored(s.result.sent_to, secrets), ...(s.result.keyless?.length ? { keyless: redactStored(s.result.keyless, secrets) } : {}) }]
          : [])
        : result.sent_to?.length
          ? [{ hosts: redactStored(result.sent_to, secrets), ...(result.keyless?.length ? { keyless: redactStored(result.keyless, secrets) } : {}) }]
          : [];
      write({
        "unchecked-candidates.json": `${JSON.stringify({ label: "unchecked scanner candidates, not a review: no reviewer checked them", change_id: result.change.id, candidates: result.scan.candidates }, null, 2)}\n`,
        "report.html": renderUnavailableHtml({
          changeId: result.change.id,
          reasons,
          candidatesPath: path,
          fallback,
          ...(fallbackNote !== undefined ? { fallbackNote } : {}),
          ...(offer !== undefined ? { offer } : {}),
          version: __OPENQODEX_VERSION__,
          ...(sentToEntries.length > 0 ? { sentTo: sentToEntries } : {}),
        }),
      });
      // A list whose entries all failed after one started: the record says
      // a reviewer started, and the calls those runs made are kept. Side by
      // side, each seat's folder gets its final records too.
      if (result.seats) writeSeats(result.seats);
      noteReviewer({
        started: result.started === true,
        reasons,
        ...(result.sent_to?.length ? { sent_to: result.sent_to } : {}),
        ...(result.keyless?.length ? { keyless: result.keyless } : {}),
        ...(result.seats ? { seats: seatList(result.seats) } : {}),
      });
      if (result.usage) write({ "usage.json": `${JSON.stringify(redactStored(result.usage, secrets), null, 2)}\n` });
      const fallbackLine = `To review with the agent you are in instead, run \`${fallback}\` and follow the brief it prints.${fallbackNote ? ` ${fallbackNote}` : ""}`;
      warn(result.started ? "Full review unavailable: every reviewer of the project's list failed or was passed over." : "Full review unavailable: openqodex could not start a reviewer.");
      if (host !== null) {
        if (offerLine !== null) warn(offerLine);
        warn(fallbackLine);
        for (const line of reasons) warn(`- ${line}`);
        warn(`Unchecked scanner candidates, not a review: ${path}`);
        warn(`Status page: ${redact(join(dir, "report.html"))}`);
      } else {
        for (const line of reasons) warn(`- ${line}`);
        warn(`Unchecked scanner candidates, not a review: ${path}`);
        warn(fallbackLine);
        warn(`Status page: ${redact(join(dir, "report.html"))}`);
      }
      if (o.end) o.end.ended = "unavailable";
      return EXIT_TOOL_FAILED;
    }

    if (result.ended === "side-by-side") return finishSeats(result);

    // A model result is a keyed provider's: the command passes no model of
    // its own. Its record and report close as the library's do.
    let report: Report;
    let status: "complete" | "incomplete";
    let display: Display | null;
    let trace: unknown;
    let whole: boolean;
    let target: RunTarget | null;
    const { change } = result;
    if (result.ended === "model-reviewed") {
      const closed = closeModelReview(result, { config, name: result.evidence.model });
      keyedClosed = closed;
      report = closed.report;
      status = closed.completion.status;
      display = buildDisplay({ change, secrets });
      trace = result.evidence.toolLog;
      whole = false;
      target = result.target ?? null;
      writeRounds(result.rounds);
      writeVerdicts([]);
      writeLedger(result.ledger);
      noteReviewer({ started: true, driver: result.keyed?.provider, version: result.evidence.model, kind: "keyed", host: result.keyed?.host, ...(report.sent_to?.length ? { sent_to: report.sent_to } : {}), ...(report.keyless?.length ? { keyless: report.keyless } : {}), ...(result.passed?.length ? { passed: passedLines(result.passed) } : {}), sessions: result.evidence.sessions });
    } else {
      const { completion } = result;
      writeRounds(result.rounds ?? rounds);
      // Written on every completed review, empty when this run had no
      // verifier verdicts (not staged): a reused --report-dir must not keep
      // an earlier run's verdicts beside this report, where a reader would
      // take them for its own.
      writeVerdicts(result.verdicts ?? []);
      writeLedger(result.ledger);
      const served = completion.reviewer;
      const picked = unlisted && served !== null ? reviewerLabel(served.driver) : null;
      report = picked === null ? result.report : { ...result.report, notes: [...(result.report.notes ?? []), `Reviewer list: none set for this project, so the automatic order picked ${picked}. Run \`openqodex init\` to pin the reviewers for the whole team.`] };
      noteReviewer({ started: served !== null, driver: served?.driver, version: served?.version, model: served?.model, effort: served?.effort, ...(report.sent_to?.length ? { sent_to: report.sent_to } : {}), ...(report.keyless?.length ? { keyless: report.keyless } : {}), ...(served?.passed?.length ? { passed: passedLines(served.passed) } : {}), ...(served?.switched ? { switched: served.switched } : {}), sessions: served?.sessions });
      status = completion.status;
      display = result.display;
      trace = result.trace;
      whole = result.whole;
      target = result.target;
    }
    // Every file, record and line printed from here on is drawn from `out`.
    const redactedUsage = redactStored(result.usage, secrets);
    const written = writeOutputs(report, display, status, {
      "usage.json": `${JSON.stringify(redactedUsage, null, 2)}\n`,
      "submission.json": `${JSON.stringify(redactStored(result.submission, secrets), null, 2)}\n`,
      "trace.json": `${JSON.stringify(redactStored(trace, secrets), null, 2)}\n`,
    }, change, whole, target, redactedUsage);
    if (!written.ok) return EXIT_TOOL_FAILED;
    const { out } = written;
    const breachedRun =
      result.ended === "model-reviewed"
        ? result.evidence.boundary === true || result.causes.some((c) => c.cause === "boundary_breach")
        : result.completion.boundary === true;
    if (touchedCheckpointKeys.size > 0) {
      if (status === "complete" || breachedRun) {
        for (const key of touchedCheckpointKeys) {
          deleteHomeCheckpoint(openqodexHomeDir(), repoRoot, key);
        }
        savedCheckpointSteps = { finders: 0, verifiers: 0 };
      } else if (savedCheckpointSteps.finders + savedCheckpointSteps.verifiers > 0) {
        const savedParts: string[] = [];
        if (savedCheckpointSteps.finders > 0) {
          savedParts.push(`${savedCheckpointSteps.finders} finder ${savedCheckpointSteps.finders === 1 ? "pass" : "passes"}`);
        }
        if (savedCheckpointSteps.verifiers > 0) {
          savedParts.push(`${savedCheckpointSteps.verifiers} verifier ${savedCheckpointSteps.verifiers === 1 ? "batch" : "batches"}`);
        }
        warn(
          `Saved progress (${savedParts.join(", ")}); re-run the same command to resume, or pass --fresh to start over.`,
        );
      }
    }
    const currentScope = whole ? "all" : target !== null ? "target" : "change";
    const currentBase = out.report.base.sha || null;
    const prevScope =
      verifiedLast?.last.scope ??
      (verifiedLast?.report.base.ref === "all" ? "all" : "change");
    const prevBase =
      verifiedLast?.last.base !== undefined
        ? verifiedLast.last.base
        : (verifiedLast?.report.base.sha || null);
    const findingDiff =
      status === "complete" && previousReport !== null && prevScope === currentScope && prevBase === currentBase
        ? diffReportFindings(previousReport.findings, out.report.findings)
        : null;
    emitReview(out.report, o.flags, repoRoot, out.paths, undefined, findingDiff);
    emitCommentNoticeOnce();
    if (o.end) o.end.ended = status === "complete" ? "finished" : "incomplete";
    return exitFor(report);
  };
  let code: number = EXIT_OK;
  // The usage data of this review: recorded once the core call returned or
  // threw, so a review is never counted as done before its cleanup.
  let kept: ReviewCoreResult | null = null;
  const usage: Pick<ReviewInput, "mode" | "scope" | "fromInit" | "staged" | "web"> = { mode: "reviewer", scope: o.all ? "all" : o.target !== undefined ? "target" : "change", fromInit: o.fromInit === true, staged: false, web };
  const noteReview = (result: ReviewCoreResult | null, exitCode: number, cleanupFailed: boolean): void => {
    try {
      if (result === null) {
        record("review.completed", () => reviewProps({ ...usage, ended: "error", cleanupFailed: false, exitCode, reviewer: reviewerProps().reviewer }));
        return;
      }
      const ended = result.ended === "nothing" ? "nothing" : result.ended === "unavailable" ? "unavailable" : htmlFailed || o.end?.ended === "incomplete" || (result.ended === "reviewed" && result.completion.status !== "complete") || (keyedClosed !== null && keyedClosed.completion.status !== "complete") || (result.ended === "side-by-side" && result.report.completion?.status !== "complete") ? "incomplete" : "finished";
      // Side by side: the lead's record and the merged report, and two counts.
      const merged = result.ended === "side-by-side" ? result.report : null;
      const leadRecord = merged?.completion ?? null;
      // A keyed provider's name and host never leave the machine.
      const keyed = result.ended === "model-reviewed" || leadRecord?.contract === "openqodex-model-review-1";
      const calls = result.ended === "nothing" ? undefined : result.usage?.calls;
      const totals = result.ended === "nothing" ? undefined : result.usage?.totals;
      const hasUsage = calls !== undefined && calls.some((c) => c.outcome === "ok" || c.inputTokens !== null || c.outputTokens !== null || (c.costUsd !== undefined && c.costUsd !== null));
      record("review.completed", () => reviewProps({
        ...usage,
        ended,
        cleanupFailed,
        exitCode,
        // No completion names a keyed reviewer that started and failed: the
        // first one to start decides, as for a stopped review.
        ...(keyed ? { reviewer: "keyed" } : reviewerProps()),
        completion: result.ended === "reviewed" ? result.completion : merged ? leadRecord : (keyedClosed?.completion ?? null),
        report: result.ended === "reviewed" ? result.report : (merged ?? keyedClosed?.report ?? null),
        ...(merged?.seats ? { seats: merged.seats.length, seatsComplete: merged.seats.filter((x) => x.status === "complete").length } : {}),
        ...(calls !== undefined ? { modelsReported: calls.map((c) => c.model) } : {}),
        ...(hasUsage ? {
          inputTokens: totals?.inputTokens,
          outputTokens: totals?.outputTokens,
          freshInputTokens: totals?.freshInputTokens,
          cacheReadTokens: totals?.cacheReadTokens,
          cacheWriteTokens: totals?.cacheWriteTokens,
          costUsd: totals?.costUsd,
        } : {}),
      }));
    } catch {
      // never a reason to fail
    }
  };
  const checkpoint: StagedCheckpoint | undefined = canCheckPrevious
    ? {
        load: (ctx) => {
          const key = checkpointKeyFor(ctx);
          touchedCheckpointKeys.add(key);
          savedCheckpointSteps = { finders: 0, verifiers: 0 };
          if (o.fresh) {
            deleteHomeCheckpoint(openqodexHomeDir(), repoRoot, key);
            return null;
          }
          const loadedCp = readHomeCheckpoint(openqodexHomeDir(), repoRoot, key);
          if (
            loadedCp !== null &&
            loadedCp.changeId === ctx.changeId &&
            loadedCp.reviewer?.driver === ctx.reviewer.driver &&
            (loadedCp.reviewer.version ?? null) === (ctx.reviewer.version ?? null) &&
            (loadedCp.reviewer.model ?? null) === (ctx.reviewer.model ?? null) &&
            (loadedCp.reviewer.effort ?? null) === (ctx.reviewer.effort ?? null)
          ) {
            savedCheckpointSteps = { finders: loadedCp.finders.length, verifiers: loadedCp.verifiers.length };
            return loadedCp;
          }
          return null;
        },
        save: (data, ctx) => {
          const key = checkpointKeyFor(ctx);
          touchedCheckpointKeys.add(key);
          const written = writeHomeCheckpoint(openqodexHomeDir(), repoRoot, key, data);
          if (written) {
            savedCheckpointSteps = { finders: data.finders.length, verifiers: data.verifiers.length };
          }
          return written;
        },
      }
    : undefined;
  let threw = false;
  try {
    await runReviewCore(
      { repoRoot, config, scope: o.scope, all: o.all, target: o.target, overlay: o.overlay, only, skip, noGraph: o.noGraph, reviewer: choice, projectList, ...(seatSet ? { sideBySide: seatSet } : {}), web, timeoutMs: o.timeoutMs, timedOut: timedOutLine(o.timeoutMs), findTimedOut: timedOutLine(o.timeoutMs, "finders' half of the "), runtimeVersion: __OPENQODEX_VERSION__, mode: reviewMode(o.stages, config), sessionConcurrency: sessionConcurrencyForMemory(totalmem()), ...(checkpoint ? { checkpoint } : {}) },
      {
        ...parts,
        unchangedUntracked: ({ change, instructionsHash }) => {
          if (o.reportDir !== undefined || o.all || o.target !== undefined) return new Set();
          if (!underPolicy) return new Set();
          const policyHash = reviewPolicyHash(config, { instructionsHash, only, skip });
          const receipts = readHomeReceipts(openqodexHomeDir(), repoRoot, 20);
          return unchangedUntrackedPaths({ change, receipts, policyHash, toolVersion: __OPENQODEX_VERSION__ });
        },
        clock,
        onEvent: (e) => {
          if (e.type === "progress") say(e.line);
          else if (e.type === "warning") warn(e.line);
          else if (e.type === "scan") noteScan(repoRoot, e.scan);
          else if (e.type === "prepared") {
            secrets = e.secrets;
            if (o.end) o.end.installing = e.scan.scanners.filter((s) => s.status === "installing").map((s) => s.scanner);
            folder = runFolder(o, repoRoot, e.change.shortId, reportWriter, clearReportDirOnce);
            preparedChange = { id: e.change.id, base: e.change.baseSha || null };
          } else if (e.type === "brief") {
            if (!o.reuse && !o.fresh && !reuseHintShown && canCheckPrevious) {
              const changeId = preparedChange?.id ?? e.manifest.change_id;
              const policyHash = currentPolicyHashFor(e.manifest.instructions_hash ?? null);
              if (matchesVerifiedLast(changeId, policyHash)) {
                reuseHintShown = true;
                say("Note: an identical verified review already exists for this change; pass --reuse to reopen it with 0 tokens.");
              }
            }
            write({
              "manifest.json": `${JSON.stringify(e.manifest, null, 2)}\n`,
              "scan.json": `${JSON.stringify(e.scan, null, 2)}\n`,
              "brief.md": e.brief,
              "impact.json": `${JSON.stringify(e.impact, null, 2)}\n`,
            });
          } else if ((e.type === "started" || e.type === "session-ended" || e.type === "round" || e.type === "reviewer-restarted" || e.type === "staged-brief") && e.seat !== undefined) {
            // Side by side: the seat's own records, in its own folder.
            const live = liveOf(e.seat);
            if (e.type === "staged-brief") writeStagedBrief(e.role, e.brief, live.under);
            else if (e.type === "started") {
              live.reviewer = { driver: e.driver, version: e.version, ...(e.kind ? { kind: e.kind } : {}) };
              // The first seat to start also writes the top-level record, so
              // a run stopped part way reads as one that started.
              if (reviewer === null) noteReviewer({ started: true, ...live.reviewer });
              reviewer ??= live.reviewer;
              if (e.role) live.sessions.push({ role: e.role, rounds: 0, usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, failure: "the session had not ended when this was written" });
              noteReviewer({ started: true, ...live.reviewer, sessions: live.sessions }, live.under);
              writeRounds(live.rounds, live.under);
            } else if (e.type === "session-ended") {
              const index = live.sessions.findIndex((x) => x.role === e.session.role);
              if (index < 0) live.sessions.push(e.session);
              else live.sessions[index] = e.session;
              noteReviewer({ started: true, ...live.reviewer!, sessions: live.sessions }, live.under);
            } else if (e.type === "round") {
              live.rounds.push(e.round);
              writeRounds(live.rounds, live.under);
            } else {
              // Only this seat starts again: the other seats' records stay.
              warn(e.line);
              live.sessions.length = 0;
              live.rounds.length = 0;
              writeRounds(live.rounds, live.under);
            }
          } else if (e.type === "staged-units") {
            // Only a review that ran in stages says so: a whole-repository
            // review, or one with nothing to split, runs as one pass.
            usage.staged = true;
            write({ "units.json": `${JSON.stringify(redactStored(e.units, secrets), null, 2)}\n` });
            const digests = e.units.filter((unit) => unit.digest);
            if (digests.length) {
              const dir = join(folder!.dir, "digests");
              const files = Object.fromEntries(digests.map((unit) => [`${unit.id}.md`, redact([
                `# ${unit.id}: structural summary coverage (${unit.digest!.kind})`,
                unit.digest!.text,
                "Processed ranges:",
                ...unit.hunks.filter((h) => unit.digest!.processed.includes(h.id)).map((h) => `${h.id} ${h.path}:${h.start}-${h.end}`),
                "Omissions:",
                ...unit.digest!.omitted.map((o) => `${o.path}:${o.lines.join("-")}: ${o.why}`),
              ].join("\n\n") + "\n")]));
              if (reportWriter) reportFolderWriter(dir, repoRoot)(files);
              else writeReportFiles(repoRoot, dir, files, PRIVATE);
            }
          } else if (e.type === "staged-brief") {
            writeStagedBrief(e.role, e.brief);
          } else if (e.type === "started") {
            reviewer = { driver: e.driver, version: e.version, ...(e.kind ? { kind: e.kind } : {}) };
            if (e.role) sessions.push({ role: e.role, rounds: 0, usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, failure: "the session had not ended when this was written" });
            noteReviewer({ started: true, ...reviewer, sessions });
            writeRounds();
          } else if (e.type === "session-ended") {
            const index = sessions.findIndex((s) => s.role === e.session.role);
            if (index < 0) sessions.push(e.session);
            else sessions[index] = e.session;
            noteReviewer({ started: true, ...reviewer!, sessions });
          } else if (e.type === "round") {
            rounds.push(e.round);
            writeRounds();
          } else if (e.type === "reviewer-restarted") {
            // The next entry starts from nothing: the records of the runs
            // before it are dropped, as their answers are.
            warn(e.line);
            savedCheckpointSteps = { finders: 0, verifiers: 0 };
            sessions.length = 0;
            rounds.length = 0;
            writeRounds();
          }
        },
        onStop: (stop) => {
          onSignal = (signal) => {
            stop();
            const exit = signal === "SIGINT" ? 130 : 143;
            // spawn has started the worker by the time it returns, so the
            // events of a stopped review still leave.
            try {
              record("review.completed", () => reviewProps({ ...usage, ended: "interrupted", cleanupFailed: false, exitCode: exit, ...reviewerProps() }));
              recordCommand({ exitCode: exit, threw: false, interrupted: true });
              dispatch();
            } catch {
              // never a reason to fail
            }
            // Cleanup and history writes spawn git subprocesses, so a signal
            // does nothing for them; the next review still trims and prunes.
            process.exit(exit);
          };
          process.once("SIGINT", onSignal);
          process.once("SIGTERM", onSignal);
        },
        onResult: async (result) => {
          try {
            code = await finish(result);
            // Kept only once its report is written: a failure in finish is
            // an error, not a finished review whose cleanup failed.
            kept = result;
          } finally {
            offSignals();
          }
        },
      },
    );
    noteReview(kept, code, false);
    return code;
  } catch (error) {
    threw = true;
    // A result kept, then a failure: the review was written and its cleanup failed.
    noteReview(kept, EXIT_TOOL_FAILED, kept !== null);
    throw error;
  } finally {
    offSignals();
    // Cleanup runs on every outcome (success, nothing, unavailable, or throw).
    // A failure inside cleanup warns once and never replaces the original error or exit code.
    try {
      const prepared = preparedChange as { id: string; base: string | null } | null;
      const draft: ReviewHistoryDraft | null =
        historyDraft ??
        (threw
          ? {
              v: 1,
              type: "review",
              started_at: new Date(reviewStartedAt).toISOString(),
              run: folder !== null ? basename((folder as RunFolder).dir) : null,
              change: prepared?.id ?? null,
              base: prepared?.base ?? null,
              scope: usage.scope,
              status: "failed",
              verdict: null,
              counts: null,
              reviewer: reviewerProps().reviewer,
              mode: usage.staged ? "staged" : null,
              ms: Math.max(0, Date.now() - reviewStartedAt),
            }
          : null);
      const history = await resolveReviewHistoryLine(repoRoot, draft, { reportDir: o.reportDir }).catch(() => null);
      await cleanup({
        repoRoot,
        home: openqodexHomeDir(),
        reportDir: o.reportDir,
        config,
        offline: o.flags.offline,
        noticeJustShown: noticeShown,
        history,
        warn,
        onComment: emitClosingLine,
      });
    } catch {
      // cleanup() already warns once; never replace the original error or exit code.
    }
  }
}
