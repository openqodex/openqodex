// What runs after every command: the one-line notices on stderr, and the
// start of a detached update worker after `review`, `scan`, `hook check` and
// `hook pre-push` run through the launcher. It reads two small files and at
// most spawns a process: no timer, no network, no lock wait. It never throws
// and never touches the exit code or stdout.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { openqodexHome } from "@openqodex/scanners";
import { staleLine } from "../agents/stale.js";
import { hookExitedSilently } from "../commands/hook.js";
import { launcherStarted } from "../launcher.js";
import { noticesBetween } from "../notices.js";
import { readState, updateState, updatesAllowed, type UpdateState } from "./state.js";

// The hidden argument a finalize handoff passes to the runtime that wrote the brief.
export const HANDED_OFF = "--handed-off";

const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = DAY_MS;

function ageMs(iso: string | null, now: number): number {
  const at = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isFinite(at) ? now - at : Number.POSITIVE_INFINITY;
}

function newer(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
}

function days(ms: number): string {
  const n = Math.floor(ms / DAY_MS);
  return n === 0 ? "today" : n === 1 ? "1 day ago" : `${n} days ago`;
}

// For a pinned run (npx, a project-scope file): one line when the state a
// launcher install left says a newer version is out. Nothing without state.
export function pinnedNote(state: UpdateState, running: string, now = Date.now()): string | null {
  if (state.latestSeen === null || !newer(state.latestSeen, running)) return null;
  return `the pinned version ${running} is behind ${state.latestSeen} (seen at the last check, ${days(ageMs(state.checkedAt, now))})`;
}

let updateStartedThisRun = false;

export function resetUpdateTrigger(): void {
  updateStartedThisRun = false;
}

// Starts the worker when a check is due, exactly as the scanner installs start
// theirs: detached, no stdio, spawn errors swallowed, unref'd.
export function maybeStartUpdate(home: string, state: UpdateState): void {
  if (updateStartedThisRun) return;
  if (!updatesAllowed(home, process.env).allowed) return;
  // A check time in the future (a clock that moved back) counts as due.
  const age = ageMs(state.checkedAt, Date.now());
  if (age >= 0 && age < CHECK_EVERY_MS) return;
  const entry = process.argv[1];
  if (entry === undefined) return;
  updateStartedThisRun = true;
  const child = spawn(process.execPath, [resolve(entry), "__update"], {
    cwd: homedir(),
    detached: true,
    stdio: "ignore",
    env: { ...process.env, OPENQODEX_HOME: home },
  });
  child.once("error", () => undefined);
  child.unref();
}

// Starts the daily update check at the top of a review, before config load, so
// a version whose review breaks can still update itself.
export function maybeStartReviewUpdate(offline: boolean): void {
  try {
    if (offline || !launcherStarted()) return;
    const home = openqodexHome();
    maybeStartUpdate(home, readState(home));
  } catch {
    // Updating is never a reason for a command to fail.
  }
}

// The pending notice, printed once by the version it is for, then cleared.
// update.json is not locked: two commands at once may both print it. After a
// switch it is followed by the notices of every release after the version
// switched from (src/notices.ts), and by how many files OpenQodex wrote this
// version would write differently, which `init` refreshes (agents/stale.ts).
function notices(home: string, state: UpdateState): void {
  if (state.notice === null || state.notice.version !== __OPENQODEX_VERSION__) return;
  const lines = [state.notice.text];
  // Workers of earlier releases name the old version only in their text.
  const from = state.notice.from ?? /^openqodex updated to \S+ \(was (\d+\.\d+\.\d+)\)/.exec(state.notice.text)?.[1];
  if (from !== undefined) {
    for (const n of noticesBetween(from, __OPENQODEX_VERSION__)) lines.push(`  ${n.version}: ${n.text}`);
    const stale = staleLine(homedir(), home);
    if (stale !== null) lines.push(stale);
  }
  process.stderr.write(`${lines.join("\n")}\n`);
  updateState(home, { notice: null });
}

export function afterCommand(name: string, args: string[]): void {
  try {
    // A finalize handed to the runtime that wrote the brief: its parent speaks.
    if (args.includes(HANDED_OFF)) return;
    const home = openqodexHome();
    const state = readState(home);
    const sub = name === "hook" ? args[0] : undefined;
    if (!launcherStarted()) {
      const note = name === "review" || name === "scan" ? pinnedNote(state, __OPENQODEX_VERSION__) : null;
      if (note !== null) process.stderr.write(`openqodex: ${note}\n`);
      return;
    }
    // The agent hook's stderr is not shown on success, and a silent Git hook
    // (no settings file, --hook none, or config-hook step-aside) must print
    // nothing, so a notice there would leak or be marked seen unseen.
    if (!(name === "hook" && (sub === "check" || hookExitedSilently()))) notices(home, state);
    // --offline is read from the arguments too: it counts even where the
    // command's own flag parsing never reached it.
    if (args.includes("--offline")) return;
    if (name === "review" || name === "scan" || (name === "hook" && (sub === "check" || sub === "pre-push" || sub === "pre-push-global"))) maybeStartUpdate(home, state);
  } catch {
    // Updating is never a reason for a command to fail.
  }
}

// Starts the daily update check when a review crashes before reaching its
// normal exit, so a broken review can still update itself. Never starts a
// second worker if the top of runReview already started one.
export function afterCrash(name: string, args: string[]): void {
  try {
    if (name !== "review") return;
    if (args.includes(HANDED_OFF) || args.includes("--offline")) return;
    if (!launcherStarted()) return;
    const home = openqodexHome();
    maybeStartUpdate(home, readState(home));
  } catch {
    // Updating is never a reason for a command to fail.
  }
}
