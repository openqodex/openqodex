// The reviewer driver seam. A driver starts one coding agent as a separate
// process, with no window, to review one snapshot: it says whether its agent
// is installed and logged in, starts it without a shell in a process group of
// its own, hands it text and returns the agent's final answer with the trace
// of every tool call the agent reported. Nothing a driver returns is trusted
// as a claim: the run checks the trace and the answer with scripts.
//
// Claude Code (claude.ts) and Codex (codex.ts) are enabled. Cursor
// (cursor.ts) failed checks with its real binary and says so from detect();
// docs/internal-reviewer-drivers.md records the runs. A driver is enabled
// once its isolation was shown with the real binary.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import type { ReviewerUsage } from "@openqodex/core";
import { redactSecrets } from "@openqodex/core";
import type { CallRecord, ToolLogEntry } from "../usage.js";
import type { OwnFiles, ToolCall } from "./trace.js";

// Set in every reviewer's environment. A `review` that starts with it set
// refuses: a review never starts another review.
export const DEPTH_ENV = "OPENQODEX_REVIEW_DEPTH";

// The failure of a turn the review's deadline stopped, whichever stop fired
// first: the driver's, the conversation's or the model loop's. The
// conversation reports it as the host words it (ReviewInputs.timedOut).
export const TIMED_OUT = "the reviewer timed out and was stopped";

// How long an active reviewer turn may emit zero bytes on stdout and stderr
// before the driver stops it so the review can retry once instead of hanging
// until the total deadline. Constant, not a config key.
export const SILENCE_TIMEOUT_MS = 300_000;
export const SILENCE_TIMED_OUT = "the reviewer produced no output for 5 minutes and was stopped";

// Per-turn silence watchdog shared by the agent drivers. Armed only while a
// `send` call is active, reset on every non-empty stdout or stderr chunk, and
// cleared (and unref'd) so it never keeps the Node event loop alive.
export type SilenceWatchdog = {
  arm(): void;
  touch(): void;
  disarm(): void;
};

export function createSilenceWatchdog(timeoutMs: number, onSilence: () => void): SilenceWatchdog {
  const ms = Math.max(0, timeoutMs);
  let timer: NodeJS.Timeout | null = null;
  let armed = false;
  const clear = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const schedule = (): void => {
    clear();
    timer = setTimeout(() => {
      timer = null;
      if (!armed) return;
      armed = false;
      onSilence();
    }, ms);
    timer.unref();
  };
  return {
    arm(): void {
      armed = true;
      schedule();
    },
    touch(): void {
      if (armed) schedule();
    },
    disarm(): void {
      armed = false;
      clear();
    },
  };
}

// What a program on Windows needs beside a driver's own allowlist: the home
// folder, the app data folders, the system folder, the temporary folder,
// and how programs are named and started.
const WINDOWS_ENV = ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "PATHEXT", "COMSPEC", "TEMP", "TMP"];

// `name` is on the allowlist `names`. On Windows a variable's name has no
// case (Node lists the path as `Path`), so the match ignores case there and
// the Windows variables above are added.
export function onAllowlist(names: string[], name: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return names.includes(name);
  const upper = name.toUpperCase();
  return [...names, ...WINDOWS_ENV].some((n) => n.toUpperCase() === upper);
}

// The words a reviewer uses when its login ran out of use: Claude Code's
// "You've hit your limit" and "usage limit reached", Codex's "You've hit
// your usage limit". A rate limit is a short wait instead, and checked first.
const RATE_LIMIT = /rate limit|rate_limit|too many requests|\bHTTP 429\b/i;
const PLAN_LIMIT = /usage limit|plan limit|limit reached|hit your (\S+ )?limit|billing_error|credits_required/i;
// The words of a reviewer whose model cannot be used by this login, as the
// real agents print them: Claude Code's "There's an issue with the selected
// model (x). It may not exist or you may not have access to it." with the
// API error model_not_found (Claude Code 2.1.331), and Codex's "The 'x'
// model is not supported when using Codex with a ChatGPT account."
// (codex-cli 0.171.0). Not authorized for a model is the same. A bare
// not_found_error is not enough: it can name another missing resource.
const MODEL_UNAVAILABLE = /model_not_found|issue with the selected model|model is not supported|not supported when using codex|unrecognized_model|(do not|don't|does not) have access to (the |this )?model|not (authorized|allowed) to use (the |this )?model/i;
// The API is overloaded (Claude's 529 overloaded_error): this model cannot
// serve now, another may.
const OVERLOADED = /overloaded/i;

// The failure of a turn the reviewer itself ended with an error, from the
// reviewer's own message, so the receipt says what happened and, for a
// limit, when it resets, also when the reset is on a later line. The
// scanners' `secrets` are removed first, while the message is whole; then
// it is put on one line and cut at 200 characters. `fallback` stands in
// when the reviewer sent no message.
export function reviewerError(message: string | null, fallback = "unknown", secrets: string[] = []): string {
  const whole = message === null ? "" : redactSecrets(message, secrets).replace(/\s+/g, " ").trim();
  const said = whole.slice(0, 200) || fallback;
  const kind = servingKind(whole);
  return kind !== null ? servingFailure(kind, said)! : `the reviewer stopped with an error (${said})`;
}

// The serving failure a reviewer's own words name, or null.
export function servingKind(text: string): "rate-limit" | "plan-limit" | "model-unavailable" | "overloaded" | null {
  if (RATE_LIMIT.test(text)) return "rate-limit";
  if (PLAN_LIMIT.test(text)) return "plan-limit";
  if (MODEL_UNAVAILABLE.test(text)) return "model-unavailable";
  return OVERLOADED.test(text) ? "overloaded" : null;
}

const MODEL_CANNOT_SERVE = "the reviewer's model cannot serve this review";

// The failure line of a reviewer whose model cannot serve the review, for a
// login tool's own words (reviewerError) and a keyed provider's failure kind
// (model-loop.ts) alike, so both read the same and cannotServe() matches
// both. Null for a kind that says nothing about the model: the session
// fails as any failure does, and the list does not move on.
export function servingFailure(kind: string, said: string): string | null {
  switch (kind) {
    case "rate-limit":
      return `the reviewer hit a rate limit (${said})`;
    case "plan-limit":
      return `the reviewer hit its usage or plan limit (${said})`;
    case "model-unavailable":
      return `${MODEL_CANNOT_SERVE}: it does not exist or this login has no access to it (${said})`;
    case "overloaded":
      return `${MODEL_CANNOT_SERVE}: it is overloaded (${said})`;
    case "key-refused":
      return `${MODEL_CANNOT_SERVE}: the provider refused the key (${said})`;
    case "too-large":
      return `${MODEL_CANNOT_SERVE}: the review is larger than its context (${said})`;
    case "unreachable":
      return `${MODEL_CANNOT_SERVE}: nothing answered at its address (${said})`;
    case "network":
      return `${MODEL_CANNOT_SERVE}: the connection kept failing (${said})`;
    case "signed-out":
      return `${MODEL_CANNOT_SERVE}: ${said}`;
    default:
      return null;
  }
}

// The failure names a rate, usage or plan limit (reviewerError).
export function namesLimit(failure: string): boolean {
  return failure.startsWith("the reviewer hit ");
}

// The failure says this reviewer's model cannot serve the review: a rate,
// usage or plan limit, a model this login does not have, or an overloaded
// API. A project's reviewer list then starts the review again on its next
// entry. A timeout, a crash or any other error says nothing about the
// model, so it never does.
export function cannotServe(failure: string | null): boolean {
  return failure !== null && (namesLimit(failure) || failure.startsWith(MODEL_CANNOT_SERVE));
}

// The words of a failure that says the reviewer left its boundary: it read
// outside the snapshot, used a tool it was not given, asked for a path
// outside the review's scopes, or the snapshot changed while it read. A
// driver that kills its own session for a breach says so in these words.
// A driver that could not read the reviewer's output to its end could not
// check it either, and says so as a breach (UNREAD_OUTPUT).
export const SNAPSHOT_CHANGED = "the snapshot changed while the reviewer read it";
export const UNREAD_OUTPUT = "the reviewer's output was not read to its end";
export const BREACH = new RegExp(`read outside the snapshot|used a tool it was not given|returned a tool call the brain did not define|asked for a path outside the review's scopes|${SNAPSHOT_CHANGED}|${UNREAD_OUTPUT}`);

// The failure line names a boundary breach (BREACH).
export function isBreach(failure: string | null): boolean {
  return failure !== null && BREACH.test(failure);
}

// The turn ended in a boundary breach: its driver flagged it, or its
// failure says so. Such a turn fails the whole review as incomplete, for
// every reviewer, whatever `traced` says: it is never retried, and a list
// never moves past it.
export function boundaryTurn(turn: Pick<Turn, "failure" | "boundary">): boolean {
  return turn.boundary === true || isBreach(turn.failure);
}

// The start of the failure of a Claude Code turn whose start-up event the
// driver could not check. Every session of that reviewer fails the same way.
export const START_UNCHECKED = "the reviewer's start-up could not be checked";
export function startUnchecked(failure: string | null): boolean {
  return failure !== null && failure.startsWith(START_UNCHECKED);
}

export type Detected = { ok: true; version: string; bin: string } | { ok: false; missing: string; fix: string };

// One answer of the reviewer. `usage` is the session's total so far.
// `failure` is one plain line when the agent could not answer (it exited,
// it timed out, it started with more than it was given).
// `calls`: every tool call of this answer, as the agent sent it; the run
// decides from them, by script, what was read and where.
// `models`: the model names the agent itself reported with the answer
// (Claude Code's modelUsage); absent when the driver cannot name one.
// `own`: where the agent saves its own output for this session, so a call on
// it is not taken for a read of the repository; left out when the driver
// knows of no such place.
// `boundary`: set when the driver itself saw the reviewer leave its
// boundary and killed the session (a tool it was not given, a read outside
// its review copy, the copy changed); `failure` then says so in BREACH's
// words.
// `brain`: set only on a model reviewer's turn (model-loop.ts), where the
// brain ran every tool itself: `trace` is its own log of this turn's tool
// calls, already checked, taken in place of `calls`; `attempts` are this
// turn's model attempts; `sent` says whether the turn's text reached the
// model in a request that was invoked.
export type Turn = {
  finalText: string;
  calls: ToolCall[];
  usage: ReviewerUsage;
  sessionId: string | null;
  failure: string | null;
  models?: string[];
  own?: OwnFiles | null;
  boundary?: true;
  brain?: { trace: ToolLogEntry[]; attempts: CallRecord[]; sent: boolean };
};

// An open reviewer. `send` asks for one answer in the same session: the
// brief first, then each correction round. A driver whose agent cannot keep a
// session open starts a new process per send and attaches what it needs.
export interface ReviewerSession {
  readonly pid: number | null;
  send(text: string): Promise<Turn>;
  // Ends the process and every child it started.
  close(): Promise<void>;
  // The same at once and synchronously, for a signal handler that exits
  // right after it: the whole process group is killed.
  kill?(): void;
  // Read after `close`: the breach line (BREACH's words) when the driver
  // saw the reviewer leave its boundary at any time, also after its last
  // answer, when no turn is left to carry it (agy can report a tool call
  // after its result). Null when it saw none. Left out by a driver that
  // reports every breach in a turn.
  breach?(): string | null;
}

export type StartOptions = { snapshotDir: string; deadline: number; bin: string; web: boolean; model?: string | null; effort?: string | null; secrets?: string[]; silenceTimeoutMs?: number };

export interface ReviewerDriver {
  readonly name: string;
  // True when the agent's event stream shows every tool call, so the run can
  // count reads and check each path from it (Claude Code). False when it
  // does not (Codex): the reported calls are a diagnostic list only, the
  // agent's own sandbox is the boundary, and coverage counts only what the
  // brief and the correction rounds put in front of the reviewer.
  readonly traced: boolean;
  // `repoRoot`: a program that resolves inside it, or inside the review
  // snapshots, is never run (findOnPath), so a repository cannot put its own
  // program in the reviewer's place.
  detect(repoRoot: string): Promise<Detected>;
  // Run once the snapshot exists and before `start`: a reason in one line
  // when the agent's boundary could not be shown for this run, so the
  // reviewer must not start (Codex's per-run sandbox probe). Null to go on.
  // `register` receives a synchronous cleanup while the check runs (and null
  // after), which the run's signal handler calls before it exits.
  check?(opts: { snapshotDir: string; bin: string; register: (cleanup: (() => void) | null) => void }): Promise<string | null>;
  // False when the copy of the snapshot this driver's reviewer works in
  // (made by `check`) changed since `check` hashed it. Left out when the
  // reviewer works in the snapshot itself, whose hash the run checks.
  copyUnchanged?(snapshotDir: string): boolean;
  // The models this login can use (Codex's `codex debug models`), so a
  // listed model the login does not have is passed over before the review
  // starts. Null when the list could not be read: the entry is then tried.
  // Left out (Claude Code has no such list): every entry is tried.
  models?(bin: string): Promise<{ models: string[]; top: string | null } | null>;
  // `deadline`: epoch milliseconds after which the process group is killed.
  // `web`: the agent gets its web tools (on unless reviewer_web: off).
  // `model` and `effort`: the model and reasoning effort to ask for; left
  // out or null, the agent's own default.
  // `secrets`: what the scanners found, removed from the agent's own error
  // text before it is cut.
  start(opts: StartOptions): ReviewerSession;
}

const NODE_SCRIPT = [".js", ".cjs", ".mjs"];

// The program a .cmd or .bat shim npm wrote wraps: a Node script or a .exe,
// as the path the shim names. Node refuses to start the shim itself without
// a shell (EINVAL), and through cmd.exe the arguments (the settings JSON,
// with its quotes and braces) would be parsed again, and the shim would look
// for `node` in the review copy before PATH. A shim that names neither is
// refused, in a line that says what to do.
function shimTarget(shim: string): string {
  // npm: `"%dp0%\node_modules\pkg\cli.js" %*`, or `"%~dp0\...\x.exe" %*`.
  const wrapped = [...readFileSync(shim, "utf8").matchAll(/"%~?dp0%?\\([^"%]+)"\s*%\*/g)].at(-1)?.[1];
  const target = wrapped === undefined ? null : join(dirname(shim), ...wrapped.split(/[\\/]/));
  if (target !== null && [...NODE_SCRIPT, ".exe", ".com"].includes(extname(target).toLowerCase())) return target;
  throw new Error(`${shim} is a .cmd file that names no program openqodex can start; install the reviewer's .exe or with npm, or review from WSL`);
}

// How to start `bin` with `args`. On Windows findOnPath gives, for a shim,
// the Node script it wraps, which runs with this Node; a shim given here is
// read for its program the same way.
export function launch(bin: string, args: string[], platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform !== "win32") return [bin, args];
  const program = /\.(cmd|bat)$/i.test(bin) ? shimTarget(bin) : bin;
  return NODE_SCRIPT.includes(extname(program).toLowerCase()) ? [process.execPath, [program, ...args]] : [program, args];
}

// Spawned without a shell, as the leader of a new process group, so the
// whole group can be killed at once. Windows has no process groups (the
// whole tree is stopped there by taskkill), and a detached child there gets
// a console window of its own, so it is not detached there.
export function spawnGroup(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }, platform: NodeJS.Platform = process.platform): ChildProcess {
  const [file, argv] = launch(cmd, args, platform);
  return spawn(file, argv, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], detached: platform !== "win32", windowsHide: true, shell: false });
}

// taskkill on `pid` and every process it started (/T), at once (/F), by its
// absolute path in the system folder: a bare name is looked for in the
// current folder first, which may be the repository.
export function windowsStop(pid: number, env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  const root = Object.entries(env).find(([k]) => k.toUpperCase() === "SYSTEMROOT")?.[1];
  return [win32.join(root !== undefined && win32.isAbsolute(root) ? root : "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(pid), "/T", "/F"]];
}

// Why taskkill did not stop the tree, or null when it did. Exit 128 is "no
// such process": the tree is gone already.
export function taskkillFailure(r: { status: number | null; error?: Error }): string | null {
  if (r.error !== undefined) return r.error.message.split("\n")[0] ?? "taskkill failed";
  return r.status === 0 || r.status === 128 ? null : `taskkill exited ${r.status ?? "on a signal"}`;
}

const TASKKILL_TIMEOUT_MS = 10_000;

// On Windows, the processes a reviewer started and left running after it
// exited are not stopped: taskkill finds a tree by its live parent, and
// Windows has no process group to name them by.
export function killGroup(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  if (child.pid === undefined) return;
  if (platform === "win32") {
    // Once it exited, Windows may give its id to another process, and
    // taskkill would stop that one.
    if (child.exitCode !== null || child.signalCode !== null) return;
    const [file, args] = windowsStop(child.pid);
    const failed = taskkillFailure(spawnSync(file, args, { stdio: "ignore", windowsHide: true, timeout: TASKKILL_TIMEOUT_MS }));
    if (failed !== null) {
      // The reviewer itself at least, so its run ends.
      child.kill("SIGKILL");
      process.stderr.write(`openqodex: taskkill could not stop the reviewer (process ${child.pid}): ${failed}; the reviewer alone was stopped, and programs it started may still run\n`);
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is gone already.
  }
}

const FOLD_CASE = process.platform === "darwin" || process.platform === "win32";
const MAX_HOPS = 40;

function real(path: string): string {
  const r = realpathSync.native(path);
  return FOLD_CASE ? r.toLowerCase() : r;
}

// `path` is `root` or below it, compared by whole path components: a
// sibling named `..tools` is below the root, not above it.
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

// What Windows starts by itself. PATHEXT may list more (.JS, .VBS), which
// need a program of their own.
const WINDOWS_STARTS = [".com", ".exe", ".bat", ".cmd"];

// The first executable `name` on PATH, from absolute entries only, as its
// real path. On Windows a program's name carries an extension: each one of
// PATHEXT that Windows starts is tried, in PATHEXT's order, and Node reports
// no execute bit there. An entry is skipped when the folder, the file, or any link on
// the way from one to the other resolves inside one of the `forbidden`
// folders (the repository, the review snapshots), so a repository cannot put
// its own program in the reviewer's place through a link or a folder name.
// For a Windows shim, what runs is the program it wraps: that program gets
// the same checks and is what is returned, and a shim whose program is gone
// or fails them is passed over.
export function findOnPath(name: string, forbidden: string[], path = process.env.PATH ?? "", platform: NodeJS.Platform = process.platform, pathext = process.env.PATHEXT ?? ""): string | null {
  const roots: string[] = [];
  for (const f of forbidden) {
    try {
      roots.push(real(f));
    } catch {
      roots.push(FOLD_CASE ? f.toLowerCase() : f);
    }
  }
  const owned = (p: string) => roots.some((r) => inside(r, p));
  const windows = platform === "win32";
  const p = windows ? win32 : posix;
  const exts = (pathext || ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.toLowerCase()).filter((e) => WINDOWS_STARTS.includes(e));
  const names = windows ? exts.map((e) => name + e) : [name];
  // `candidate` as its real path when it is a file that neither resolves
  // inside a forbidden folder nor reaches one through a link; else null.
  const vetted = (candidate: string): string | null => {
    let hop = candidate;
    if (!existsSync(hop)) return null;
    let safe = true;
    for (let n = 0; n < MAX_HOPS && safe; n++) {
      // Each hop's folder resolved, the name kept: the link itself is checked.
      if (owned(join(real(dirname(hop)), FOLD_CASE ? basename(hop).toLowerCase() : basename(hop)))) safe = false;
      if (!lstatSync(hop).isSymbolicLink()) break;
      hop = resolve(dirname(hop), readlinkSync(hop));
    }
    const bin = realpathSync.native(candidate);
    if (!safe || owned(real(bin))) return null;
    return statSync(bin).isFile() ? bin : null;
  };
  for (const dir of path.split(p.delimiter)) {
    if (dir === "" || !p.isAbsolute(dir)) continue;
    for (const file of names) {
      try {
        const bin = vetted(join(dir, file));
        if (bin === null) continue;
        if (!windows) {
          if ((statSync(bin).mode & 0o111) !== 0) return bin;
          continue;
        }
        if (!/\.(cmd|bat)$/i.test(bin)) return bin;
        // shimTarget throws for a shim that names no program it can start.
        const target = vetted(shimTarget(bin));
        if (target !== null) return target;
      } catch {
        // unreadable entry: try the next
      }
    }
  }
  return null;
}

// The reviewers `--reviewer` accepts, besides `auto`, and the agent running
// this command: both read from the reviewer table in @openqodex/core.
export { REVIEWER_NAMES, hostReviewer as hostAgent } from "@openqodex/core";
