// The review `init` ends with, after the install boundary is released: of
// the change when the repository has one, else the three next commands (no
// interactive clean-repo menu). It runs in this process and never throws:
// init's exit code is about the install. It ends with one line,
// "First review: <how it ended>".
//
// init has just started the downloads of the scanners this repo calls for.
// The review joins them, as any review joins a download in progress, for up
// to FIRST_REVIEW_INSTALL_WAIT_MS, then names the ones still downloading;
// it resolves only the scanners its own change calls for.
import { isAbsolute, relative, resolve } from "node:path";
import { getChange, loadConfig, resolveDefaultBase, safeGit } from "@openqodex/core";
import { removeDiffs } from "../pipeline.js";
import { parseFlags } from "../flags.js";
import { CHANGE_TIMEOUT_SECONDS, reviewerReadiness, runReview } from "../review-run.js";
import type { ReadyReviewer, ReviewEnd, ReviewOptions } from "../review-run.js";
import { machineDrivers } from "../reviewers/allowed.js";
import type { ReviewerDriver } from "@openqodex/review";

// How long the first review waits for a scanner still downloading. A
// review's usual 45 seconds left semgrep, osv-scanner and hadolint out of the
// demo's first run on an Apple Silicon Mac (measured 2026-10-07): the first
// review had the fewest scanners of any. Two minutes covers the big downloads on an
// ordinary line and still bounds the wait; the review itself takes a few minutes.
export const FIRST_REVIEW_INSTALL_WAIT_MS = 120_000;

// How the first review ended: it ran to a complete report (finished), ran
// and was not complete (incomplete), was not run (skipped, with the reason),
// or found no reviewer that could start (unavailable).
export type FirstReview = "finished" | "incomplete" | "skipped" | "unavailable";

function out(line = ""): void {
  process.stdout.write(`${line}\n`);
}

export function firstReviewLine(ended: FirstReview, why?: string): void {
  out(`First review: ${ended}${why !== undefined ? ` (${why})` : ""}.`);
}

function formatReviewerStart(ready: ReadyReviewer, also: readonly ReadyReviewer[] | undefined, configLabel: string, switched = false): string {
  const one = (r: ReadyReviewer): string => {
    const details = [...(r.model !== undefined ? [r.model] : []), ...(r.effort !== undefined ? [`effort ${r.effort}`] : [])];
    return details.length > 0 ? `${r.name} (${details.join(", ")})` : r.name;
  };
  const all = [ready, ...(also ?? [])];
  if (switched) return `${all.length > 1 ? "Reviewers" : "Reviewer"}: ${all.map(one).join(", ")}`;
  return `${all.length > 1 ? "Reviewers" : "Reviewer"}: ${all.map(one).join(", ")} from ${configLabel}`;
}

async function hasHeadCommit(repoRoot: string): Promise<boolean> {
  const r = await safeGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  return r.code === 0 && r.stdout.toString("utf8").trim() !== "";
}

async function hasUpstream(repoRoot: string): Promise<boolean> {
  const r = await safeGit(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  return r.code === 0 && r.stdout.toString("utf8").trim() !== "";
}

async function currentBranch(repoRoot: string): Promise<string | null> {
  const r = await safeGit(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
  const name = r.code === 0 ? r.stdout.toString("utf8").trim() : "";
  return name === "" ? null : name;
}

// The default branch to suggest in `--base <ref>` when the current branch has
// no upstream. Reuses the change source's default-base lookup and returns null
// when the current branch is already the default branch or no default exists.
export async function noUpstreamBaseHint(repoRoot: string, defaultBase: string | null): Promise<string | null> {
  const found = await resolveDefaultBase(repoRoot, defaultBase);
  if (found === null) return null;
  const branch = await currentBranch(repoRoot);
  const defaultName = found.ref.replace(/^origin\//, "");
  if (branch !== null && (branch === found.ref || branch === defaultName)) return null;
  return found.ref;
}

export async function reviewAfterInit(o: {
  repoRoot: string;
  // The command the developer types: the launcher, or the pinned npx form.
  runner: string;
  // The files init wrote in this run, by absolute path, each with its text
  // from before init wrote it (null when init created it). The review takes
  // them as they were, so a developer's own earlier edit to CLAUDE.md is
  // reviewed and the section init added to it is not.
  initFiles?: Map<string, string | null>;
  // Tests pass a model provider stand-in.
  drivers?: ReviewerDriver[];
  // FIRST_REVIEW_INSTALL_WAIT_MS unless a test asks for less.
  installWaitMs?: number;
  // Filled with why the review was skipped, for the usage data.
  end?: { why?: string };
  // False when no reviewer that can start can review the whole repository.
  wholeRepo?: boolean;
}): Promise<FirstReview> {
  const ended = await firstReview(o);
  firstReviewLine(ended.ended, ended.why);
  if (o.end) o.end.why = ended.why;
  return ended.ended;
}

async function firstReview(o: Parameters<typeof reviewAfterInit>[0]): Promise<{ ended: FirstReview; why?: string }> {
  try {
    if (!(await hasHeadCommit(o.repoRoot))) {
      return { ended: "skipped", why: "no commit yet; commit once, then run review" };
    }
    const { global } = parseFlags(["--cwd", o.repoRoot], {});
    const installBudgetMs = o.installWaitMs ?? FIRST_REVIEW_INSTALL_WAIT_MS;
    const loaded = loadConfig(o.repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ });
    const config = loaded.config;
    const configLabel = loaded.path !== null ? relative(resolve(o.repoRoot), resolve(loaded.path)) : "built-in defaults";
    const review = async (extra: Partial<ReviewOptions>): Promise<{ ended: FirstReview; why?: string }> => {
      const readiness = await reviewerReadiness(o.repoRoot, o.drivers ?? machineDrivers());
      if (readiness.ready !== null) out(formatReviewerStart(readiness.ready, readiness.also, configLabel, readiness.switched !== undefined));
      const end: ReviewEnd = { ended: "nothing", installing: [] };
      await runReview({ flags: global, scope: {}, noGraph: false, timeoutMs: CHANGE_TIMEOUT_SECONDS * 1000, drivers: o.drivers, end, installBudgetMs, fromInit: true, ...extra });
      if (end.installing.length > 0) out(`Still downloading: ${end.installing.join(", ")}. The next review includes them once they finish.`);
      return end.ended === "nothing" ? { ended: "skipped", why: "nothing to review" } : { ended: end.ended, why: end.why };
    };
    const overlay = [...(o.initFiles ?? new Map<string, string | null>())]
      .map(([path, content]) => ({ path: relative(resolve(o.repoRoot), resolve(path)), content }))
      .filter((f) => f.path !== "" && !f.path.startsWith("..") && !isAbsolute(f.path));
    const change = await getChange({ repoRoot: o.repoRoot, scope: {}, exclude: config.exclude, defaultBase: config.defaultBase, overlay });
    try {
      if (change.files.length > 0) {
        const files = change.files.length;
        const limitMinutes = Math.round(CHANGE_TIMEOUT_SECONDS / 60);
        out();
        out(`Reviewing your change now (${files} ${files === 1 ? "file" : "files"}). A large change takes longer, up to ${limitMinutes} minutes. Ctrl-C stops it and loses nothing.`);
        return await review({ overlay });
      }
      out();
      if (change.baseRef === "HEAD" && !(await hasUpstream(o.repoRoot))) {
        const hintBase = await noUpstreamBaseHint(o.repoRoot, config.defaultBase);
        out(`No change to review against ${change.baseRef}. This branch has no upstream.`);
        if (hintBase !== null) out(`To include its commits, run: ${o.runner} review --base ${hintBase}`);
        out("To review something else, run one of these:");
      } else {
        out("No change to review here. To review something else, run one of these:");
      }
      if (o.wholeRepo !== false) out(`  ${o.runner} review --all          the whole repository`);
      out(`  ${o.runner} review '#<number>'    a pull request`);
      out(`  ${o.runner} review <branch>       a branch`);
      return { ended: "skipped", why: "no change to review" };
    } finally { removeDiffs(change); }
  } catch (error) {
    process.stderr.write(`openqodex: the review after init did not run: ${error instanceof Error ? error.message : String(error)}\n`);
    return { ended: "incomplete", why: "the review stopped with an error, shown above" };
  }
}
