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
import { join, relative, resolve } from "node:path";
import { MAX_DIFF_BYTES, OpenQodexError, STATE_DIR, gateReceipt, openReportDir, phaseClock, redactSecrets, renderUnavailableHtml, resolveInstructionRef, writeLatest, writeReportFiles } from "@openqodex/core";
import type { ChangeScope, Config, Latest, ReviewerSessionRecord, Severity } from "@openqodex/core";
import { DEPTH_ENV, TIMED_OUT, claudeDriver, codexDriver, cursorDriver, redactStored, reviewerOrder, runReviewCore } from "@openqodex/review";
import { loadConfig, passedLines } from "@openqodex/core";
import type { AutoLimits, CorrectionRound, ReviewCoreResult, ReviewDeps, ReviewerDriver, ReviewModeInput } from "@openqodex/review";
import { createToolResolver } from "@openqodex/scanners";
import { announceRepoFiles } from "./agents/repo-folder.js";
import { checkoutOwner, laptopSnapshots } from "./checkout.js";
import { EXIT_OK, EXIT_TOOL_FAILED } from "./exit-codes.js";
import { scannerList } from "./flags.js";
import type { GlobalFlags } from "./flags.js";
import { INSTALL_BUDGET_MS, emitReview, exitFor, graphStore, loadRepo, ownersInstructions, progress, reportFolderWriter, reviewOutputs, warn, writeReportHtml } from "./pipeline.js";
import { keepRunStateOutOfRepo, noteScan } from "./feedback.js";
import { directRunner, launcherPath, launcherRunner, launcherStarted, openqodexHomeDir, shQuote } from "./launcher.js";
import { writeHomeLastReview, writeHomeReceipt } from "./receipts.js";
import { listReadiness, projectNamesReviewers, reviewerChoice } from "./reviewers/list.js";
import { personalWebOff, userConfigNotes } from "./reviewers/settings.js";
import { conventionHint } from "./instructions.js";
import { readIntentFile, statedIntent } from "./intent.js";
import { dropTempRef, resolveTarget } from "./target.js";
import { dispatch, record, recordCommand } from "./telemetry/dispatch.js";
import { reviewProps, type ReviewInput } from "./telemetry/events.js";

// How long a review runs before its reviewer is stopped, when --timeout
// does not say: a change, a branch or a pull request, and the whole
// repository (--all).
export const CHANGE_TIMEOUT_SECONDS = 1800;
export const ALL_TIMEOUT_SECONDS = 7200;

// The line a review stopped at its cap prints and reports: the cap in whole
// minutes (else in seconds), and the flag that raises it.
function timedOutLine(timeoutMs: number): string {
  const seconds = Math.round(timeoutMs / 1000);
  const cap = seconds % 60 === 0 ? `${seconds / 60} minute` : `${seconds} second`;
  return `${TIMED_OUT} at the ${cap} cap; pass --timeout <seconds> to allow more`;
}

// What `--stages auto` holds a change to before it picks one-step: the size
// the benchmark measured, the diff text the one-step brief carries, and the
// most scanner candidates a one-step review answered well there.
export const AUTO_LIMITS: AutoLimits = { lines: 30, diffBytes: MAX_DIFF_BYTES, candidates: 15 };

// --stages, or review.stages without it: the mode the core runs this review in.
export function reviewMode(stages: ReviewOptions["stages"], config: Config): ReviewModeInput {
  if (stages === "auto") return { pick: "auto", limits: AUTO_LIMITS };
  if (stages !== undefined) return { pick: stages, source: "flag" };
  return { pick: config.stages ? "staged" : "one-step", source: "config" };
}

// The order `auto` tries them in, after the agent running the command.
const DRIVERS: ReviewerDriver[] = [claudeDriver, codexDriver, cursorDriver];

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
};

// The agents' names as a developer knows them.
export const REVIEWER_LABELS: Record<string, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor" };

export type Readiness = { ready: { name: string; version: string } | null; reasons: string[] };

// The reviewer a review started now would use, by the same choice and order
// as `review`: the project's list when it has one, each entry checked as a
// review checks it, else `auto` with every driver's detect() run at once;
// or, when none can start, each one's reason and fix. Nothing is started.
export async function reviewerReadiness(repoRoot: string, drivers: ReviewerDriver[] = DRIVERS): Promise<Readiness> {
  const listed = loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ }).config.reviewers;
  if (listed !== undefined) {
    const rows = await listReadiness(listed, drivers, repoRoot);
    const first = rows.find((r) => r.version !== null);
    if (first !== undefined) return { ready: { name: first.entry.tool, version: first.version! }, reasons: [] };
    return { ready: null, reasons: rows.map((r) => `${r.label}: ${r.line}`) };
  }
  const choice = "auto";
  const order = reviewerOrder(choice, drivers);
  const found = await Promise.all(order.map((d) => d.detect(repoRoot)));
  const reasons: string[] = [];
  for (const [i, d] of found.entries()) {
    if (d.ok) return { ready: { name: order[i].name, version: d.version }, reasons: [] };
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
export function laptopParts(o: ReviewOptions, repoRoot: string, config: Config): Omit<ReviewDeps, "onEvent" | "onStop"> {
  const resolveTool = createToolResolver({ allowInstall: !o.flags.noInstall, installBudgetMs: o.installBudgetMs ?? INSTALL_BUDGET_MS, onProgress: progress(o.flags) });
  return {
    drivers: o.drivers ?? DRIVERS,
    snapshots: laptopSnapshots(o.reportDir === undefined),
    diffTempRoot: join(openqodexHomeDir(), "tmp"),
    resolveTool,
    intent: statedIntent({ resolveTool, ...(o.intentFile !== undefined ? { intentFile: readIntentFile(o.intentFile) } : {}) }),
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
  };
}

// The two-step review through the agent the developer works in, for when no
// reviewer can start: the same scope, folder, config and network limits,
// through the launcher, the pinned npx form, or a local build's own node and
// entry file (directRunner).
function fallbackCommand(o: ReviewOptions): string {
  const runner = launcherStarted() ? launcherRunner(launcherPath(openqodexHomeDir())) : directRunner();
  const base = o.base ?? o.scope.base;
  const scope = o.all
    ? ["--all"]
    : [...(o.target !== undefined ? [shQuote(o.target)] : []), ...(base !== undefined ? ["--base", shQuote(base)] : []), ...(o.scope.uncommitted ? ["--uncommitted"] : [])];
  const f = o.flags;
  const kept = [
    ...(f.cwd !== process.cwd() ? ["--cwd", shQuote(f.cwd)] : []),
    ...(f.config !== undefined ? ["--config", shQuote(resolve(f.config))] : []),
    ...(f.offline ? ["--offline"] : []),
    ...(f.noInstall ? ["--no-install"] : []),
  ];
  return [runner, "review", "--agent", ...scope, ...kept].join(" ");
}

type RunFolder = { dir: string; shown: string; write: (files: Record<string, string>) => void };

// Where a run's files go: a new folder under .openqodex/reviews/ in the
// repository, or with --report-dir that folder alone, so nothing under
// .openqodex/ in the checkout is created, read or written (a branch can
// commit links there). `shown`: the folder as the receipts name it.
// `reportWriter`: the --report-dir writer, made when the run began, so its
// folder was checked before anything else ran.
function runFolder(o: ReviewOptions, repoRoot: string, shortId: string, reportWriter: ((files: Record<string, string>) => void) | null): RunFolder {
  if (o.reportDir !== undefined && reportWriter !== null) {
    const dir = resolve(o.reportDir);
    return { dir, shown: dir, write: reportWriter };
  }
  const dir = openReportDir(repoRoot, shortId);
  return { dir, shown: relative(repoRoot, dir), write: (files) => writeReportFiles(repoRoot, dir, files, PRIVATE) };
}

export async function runReview(o: ReviewOptions): Promise<number> {
  if (process.env[DEPTH_ENV]) throw new OpenQodexError("openqodex review cannot run inside an openqodex reviewer");
  // The report's timings run from here; the core times each phase on it.
  const clock = phaseClock(Date.now);
  const say = progress(o.flags);
  const loaded = await loadRepo(o.flags, o.reportDir === undefined);
  const repoRoot = loaded.repoRoot;
  const instructionsRef = o.instructionsRef === undefined ? undefined : await resolveInstructionRef(repoRoot, o.instructionsRef);
  const config: Config = o.blockOn === undefined ? loaded.config : { ...loaded.config, blockOnSeverity: o.blockOn };
  // A project with no reviewer list, reviewed without --reviewer: one note
  // in the receipt and the report names the pick and how to pin the list.
  // Not with --report-dir or --config, which read another settings file.
  // Read now, not at the end: the settings file may be edited, even broken,
  // while the reviewer works, and the finished review must still be saved.
  const unlisted = o.reviewer === undefined && o.reportDir === undefined && o.flags.config === undefined && config.reviewers === undefined && !projectNamesReviewers(repoRoot);
  if (o.reportDir === undefined) {
    const hint = conventionHint(repoRoot, config.instructionsFiles);
    if (hint) warn(hint);
  }
  const owner = checkoutOwner(repoRoot);
  if (owner !== null) throw new OpenQodexError(`this folder is the temporary checkout of a review; run review from ${owner}`);
  // A --report-dir reached through a link stops the run here, before
  // anything is made, scanned or written.
  const reportWriter = o.reportDir === undefined ? null : reportFolderWriter(o.reportDir, repoRoot);
  // A flag that does not name a reviewer stops the run before any file is
  // made, and before the scanner lists are read.
  const choice = reviewerChoice(o.reviewer, o.reviewerEffort, config.reviewers);
  if (o.reportDir === undefined) announceRepoFiles(repoRoot);
  else keepRunStateOutOfRepo();
  for (const w of userConfigNotes(undefined, repoRoot)) warn(`openqodex: ${w}`);
  // A retired personal reviewer_web: off still holds (settings.ts).
  const web = o.web ?? (config.reviewerWeb === false || personalWebOff() ? false : true);
  const parts = laptopParts({ ...o, instructionsRef }, repoRoot, config);
  if (typeof choice === "string") reviewerOrder(choice, parts.drivers);
  const only = scannerList("--only", o.only);
  const skip = scannerList("--skip", o.skip);

  // Set as the core goes: the run folder once the change is known, and the
  // raw matched secrets, for every redaction done here.
  let folder: RunFolder | null = null;
  let secrets: string[] = [];
  const write = (files: Record<string, string>): void => (folder as RunFolder | null)!.write(files);
  const writeStagedBrief = (role: string, text: string): void => {
    const dir = join(folder!.dir, "briefs");
    const files = { [`${role.replace(/:/g, "-")}.md`]: redact(text) };
    if (reportWriter) reportFolderWriter(dir, repoRoot)(files);
    else writeReportFiles(repoRoot, dir, files, PRIVATE);
  };
  // The one redaction every output of this run goes through (redact.ts:
  // each matched secret and each line of a multi-line one).
  const redact = (text: string): string => redactSecrets(text, secrets);
  // Every run folder records whether a reviewer started and its sessions.
  // A caller tells
  // a review that stopped from one that never began without reading stderr.
  const noteReviewer = (record: { started: boolean; reasons?: string[]; driver?: string; version?: string; model?: string; effort?: string; passed?: string[]; sessions?: ReviewerSessionRecord[] }): void => {
    write({ "reviewer.json": `${JSON.stringify(redactStored(record, secrets))}\n` });
  };
  const sessions: ReviewerSessionRecord[] = [];
  let reviewer: { driver: string; version: string } | null = null;
  // rounds.json: every correction round sent to the reviewer, already
  // redacted by the core, written when the reviewer starts and again as
  // each round goes, so a run stopped part way still holds the rounds sent.
  // The finished staged run replaces arrival order with session order.
  // A record of the review, not the review: a write that fails is named
  // once on stderr and the review goes on.
  const rounds: CorrectionRound[] = [];
  let roundsFailed = false;
  const writeRounds = (saved = rounds): void => {
    try {
      write({ "rounds.json": `${JSON.stringify(saved, null, 2)}\n` });
    } catch (error) {
      if (!roundsFailed) warn(`openqodex: could not write rounds.json, so this run's correction rounds are not saved: ${redact((error as Error).message.split("\n")[0] ?? "")}`);
      roundsFailed = true;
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
  const finish = (result: ReviewCoreResult): number => {
    if (result.ended === "nothing") {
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
      const reasons = redactStored(result.reasons, secrets);
      const path = redact(join(dir, "unchecked-candidates.json"));
      const fallback = redact(fallbackCommand(o));
      write({
        "unchecked-candidates.json": `${JSON.stringify({ label: "unchecked scanner candidates, not a review: no reviewer checked them", change_id: result.change.id, candidates: result.scan.candidates }, null, 2)}\n`,
        "report.html": renderUnavailableHtml({ changeId: result.change.id, reasons, candidatesPath: path, fallback, version: __OPENQODEX_VERSION__ }),
      });
      // A list whose entries all failed after one started: the record says
      // a reviewer started, and the calls those runs made are kept.
      noteReviewer({ started: result.started === true, reasons });
      if (result.usage) write({ "usage.json": `${JSON.stringify(redactStored(result.usage, secrets), null, 2)}\n` });
      warn(result.started ? "Full review unavailable: every reviewer of the project's list failed or was passed over." : "Full review unavailable: openqodex could not start a reviewer.");
      for (const line of reasons) warn(`- ${line}`);
      warn(`Unchecked scanner candidates, not a review: ${path}`);
      warn(`To review with the agent you are in instead, run \`${fallback}\` and follow the brief it prints.`);
      warn(`Status page: ${redact(join(dir, "report.html"))}`);
      if (o.end) o.end.ended = "unavailable";
      return EXIT_TOOL_FAILED;
    }

    // The command passes no model reviewer, so the core never ends this way here.
    if (result.ended === "model-reviewed") throw new OpenQodexError("the review core ended with a model reviewer, which the command never gives it");
    const { completion, change } = result;
    if (result.rounds) writeRounds(result.rounds);
    // verdicts.json: each candidate a staged review's verifiers were given,
    // with its verdict, reason and what the review did with it. A record of
    // the review like rounds.json: a write that fails warns and goes on.
    if (result.verdicts) {
      try {
        write({ "verdicts.json": `${JSON.stringify(result.verdicts, null, 2)}\n` });
      } catch (error) {
        warn(`openqodex: could not write verdicts.json, so this run's verifier verdicts are not saved: ${redact((error as Error).message.split("\n")[0] ?? "")}`);
      }
    }
    const served = completion.reviewer;
    const picked = unlisted && served !== null ? (REVIEWER_LABELS[served.driver] ?? served.driver) : null;
    const report = picked === null ? result.report : { ...result.report, notes: [...(result.report.notes ?? []), `Reviewer list: none set for this project, so the automatic order picked ${picked}. Run \`openqodex init\` to pin the reviewers for the whole team.`] };
    noteReviewer({ started: served !== null, driver: served?.driver, version: served?.version, model: served?.model, effort: served?.effort, ...(served?.passed?.length ? { passed: passedLines(served.passed) } : {}), sessions: served?.sessions });
    const shown = (folder as RunFolder | null)!.shown;
    // Every file, record and line printed from here on is drawn from `out`.
    const out = reviewOutputs({ report, display: result.display, dir, redact, version: __OPENQODEX_VERSION__ });
    const { "report.html": html, ...files } = out.files;

    write({
      ...files,
      "usage.json": `${JSON.stringify(redactStored(result.usage, secrets), null, 2)}\n`,
      "submission.json": `${JSON.stringify(redactStored(result.submission, secrets), null, 2)}\n`,
      "trace.json": `${JSON.stringify(redactStored(result.trace, secrets), null, 2)}\n`,
    });
    if (!writeReportHtml(write, html!)) {
      htmlFailed = true;
      if (o.end) {
        o.end.ended = "incomplete";
        o.end.why = "report.html could not be written";
      }
      return EXIT_TOOL_FAILED;
    }
    const receipt: Latest = {
      dir: shown,
      change_id: change.id,
      kind: "review",
      finalized: completion.status === "complete",
      verdict: completion.status === "complete" ? report.verdict : null,
      completion: completion.status,
    };
    // The push gate's receipt is the developer's own change only. With
    // --report-dir no receipt is written in the checkout; the one in the
    // developer's home still is.
    const inCheckout = o.reportDir === undefined;
    if (result.whole) {
      if (inCheckout) writeReportFiles(repoRoot, join(repoRoot, STATE_DIR), { "latest-all.json": `${JSON.stringify(receipt, null, 2)}\n` });
    } else if (result.target === null) {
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
      let stages: boolean | null = config.stages;
      if (o.flags.config !== undefined) {
        try {
          stages = loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ }).config.stages;
        } catch (error) {
          stages = null;
          warn(`openqodex: could not read the repository's config, so this review is not recorded for the push hooks: ${(error as Error).message.split("\n")[0]}`);
        }
      }
      const required = stages ? "staged" : "one-step";
      const ran = out.report.review_mode?.mode;
      if (stages !== null && ran !== undefined && ran !== required) {
        warn(`openqodex: this review ran ${ran}, and review.stages: ${stages} needs a ${required} review before a push, so it is not recorded for the push hooks.`);
      } else if (stages !== null) {
        try {
          writeHomeReceipt(openqodexHomeDir(), repoRoot, gateReceipt(out.report, completion.status, shown, out.paths.html, config));
        } catch (error) {
          warn(`openqodex: could not record this review for the push hooks: ${(error as Error).message.split("\n")[0]}`);
        }
      }
    }
    // The review `openqodex findings` reads, whatever kind it was, with the
    // hash of the report.json it may print.
    try {
      writeHomeLastReview(openqodexHomeDir(), repoRoot, { dir, shown: redact(dir), changeId: change.id, reportSha256: out.reportSha256 });
    } catch (error) {
      warn(`openqodex: could not record this review for openqodex findings: ${(error as Error).message.split("\n")[0]}`);
    }
    emitReview(out.report, o.flags, repoRoot, out.paths);
    if (o.end) o.end.ended = completion.status === "complete" ? "finished" : "incomplete";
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
        record("review.completed", () => reviewProps({ ...usage, ended: "error", cleanupFailed: false, exitCode, reviewer: reviewer?.driver ?? null }));
        return;
      }
      const ended = result.ended === "nothing" ? "nothing" : result.ended === "unavailable" ? "unavailable" : htmlFailed || o.end?.ended === "incomplete" || (result.ended === "reviewed" && result.completion.status !== "complete") ? "incomplete" : "finished";
      const calls = result.ended === "nothing" ? undefined : result.usage?.calls;
      const totals = result.ended === "nothing" ? undefined : result.usage?.totals;
      record("review.completed", () => reviewProps({
        ...usage,
        ended,
        cleanupFailed,
        exitCode,
        reviewer: reviewer?.driver ?? null,
        ...(reviewer ? { reviewerVersion: reviewer.version } : {}),
        completion: result.ended === "reviewed" ? result.completion : null,
        report: result.ended === "reviewed" ? result.report : null,
        ...(calls !== undefined ? { modelsReported: calls.map((c) => c.model) } : {}),
        inputTokens: totals?.inputTokens,
        outputTokens: totals?.outputTokens,
      }));
    } catch {
      // never a reason to fail
    }
  };
  try {
    await runReviewCore(
      { repoRoot, config, scope: o.scope, all: o.all, target: o.target, overlay: o.overlay, only, skip, noGraph: o.noGraph, reviewer: choice, web, timeoutMs: o.timeoutMs, timedOut: timedOutLine(o.timeoutMs), runtimeVersion: __OPENQODEX_VERSION__, mode: reviewMode(o.stages, config) },
      {
        ...parts,
        clock,
        onEvent: (e) => {
          if (e.type === "progress") say(e.line);
          else if (e.type === "warning") warn(e.line);
          else if (e.type === "scan") noteScan(repoRoot, e.scan);
          else if (e.type === "prepared") {
            secrets = e.secrets;
            if (o.end) o.end.installing = e.scan.scanners.filter((s) => s.status === "installing").map((s) => s.scanner);
            folder = runFolder(o, repoRoot, e.change.shortId, reportWriter);
          } else if (e.type === "brief") {
            write({
              "manifest.json": `${JSON.stringify(e.manifest, null, 2)}\n`,
              "scan.json": `${JSON.stringify(e.scan, null, 2)}\n`,
              "brief.md": e.brief,
              "impact.json": `${JSON.stringify(e.impact, null, 2)}\n`,
            });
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
            reviewer = { driver: e.driver, version: e.version };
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
              record("review.completed", () => reviewProps({ ...usage, ended: "interrupted", cleanupFailed: false, exitCode: exit, reviewer: reviewer?.driver ?? null, ...(reviewer ? { reviewerVersion: reviewer.version } : {}) }));
              recordCommand({ exitCode: exit, threw: false, interrupted: true });
              dispatch();
            } catch {
              // never a reason to fail
            }
            process.exit(exit);
          };
          process.once("SIGINT", onSignal);
          process.once("SIGTERM", onSignal);
        },
        onResult: (result) => {
          try {
            code = finish(result);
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
    // A result kept, then a failure: the review was written and its cleanup failed.
    noteReview(kept, EXIT_TOOL_FAILED, kept !== null);
    throw error;
  } finally {
    offSignals();
  }
}
