// Antigravity as the reviewer: the
// agy CLI in ACP mode (the Agent Client Protocol, JSON lines over its
// standard input and output), one agy process per session. The recipe below
// is the one the safety test of agy 1.5.22 passed with; every part of it
// keeps one thing out, and docs/internal-reviewer-drivers.md records the runs.
//
//  - agy never starts in the review snapshot. `check` makes a copy of it once
//    per review with the strip list removed (every AGENTS.md and GEMINI.md,
//    the folders agy reads agents, rules, skills, hooks and MCP servers from,
//    .git, every link and anything not a plain file or folder), walks the
//    copy to prove none is left, and hashes it. A snapshot's own
//    .agents/agents/<name>.md replaced the reviewer's profile in the test
//    and gave it write and shell tools.
//  - Each session gets a private settings folder (--gemini-dir), new and
//    empty but for one profile under a random name: read_file and finish,
//    no subagents, no commands. Hooks and MCP servers in a settings folder
//    run unseen before any prompt, so the folder is listed before agy
//    starts and must hold that file alone. The folder goes when the session
//    ends.
//  - The environment is built from an allowlist; MCP servers are none.
//  - Every permission request is answered reject_once, never allow.
//  - Every tool call agy reports is checked as it arrives: a tool other than
//    read_file, finish or manage_task, or a path outside the copy, kills the
//    session, and the review fails as incomplete (stages.ts never retries a
//    breach). agy sends no tool list first, so this check fires after the
//    call.
//
// `traced: false`, as Codex: reads are a diagnostic list, and coverage
// counts only what the brief and the correction rounds carried.
import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@openqodex/core";
import type { ReviewerUsage } from "@openqodex/core";
import { checkoutsDir } from "../checkouts.js";
import { hashSnapshot } from "../snapshot.js";
import { AcpError, acpClient } from "./acp.js";
import type { AcpClient } from "./acp.js";
import { DEPTH_ENV, SILENCE_TIMED_OUT, SILENCE_TIMEOUT_MS, SNAPSHOT_CHANGED, TIMED_OUT, UNREAD_OUTPUT, createSilenceWatchdog, findOnPath, killGroup, reviewerError, servingFailure, servingKind, spawnGroup } from "./driver.js";
import type { Detected, ReviewerDriver, ReviewerSession, StartOptions, Turn } from "./driver.js";
import type { ToolCall } from "./trace.js";

const execFileAsync = promisify(execFile);

// The oldest agy version the safety test and the acceptance run passed on.
// That version and any newer one are accepted; older ones are refused.
export const AGY_MIN_VERSION = "1.5.22";
// Managed policy file that agy acp always reads and applies (gateway, proxy,
// models, auth, permission presets, remote control, MCP, plugins and browser
// controls) with no switch to turn it off.
export function agyAdminSettingsPath(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "linux") return "/etc/antigravity/admin_settings.json";
  if (platform === "darwin") return "/Library/Application Support/Antigravity/admin_settings.json";
  return null;
}

function adminSettingsProblem(path: string | null): string | null {
  if (path === null) return null;
  try {
    lstatSync(path);
    return `Antigravity policy file found at ${path}. OpenQodex cannot seal Antigravity when that policy file applies.`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    return `Antigravity policy file at ${path} could not be checked (${code ?? "error"}). OpenQodex cannot seal Antigravity without confirming that file is absent.`;
  }
}

// Same convention as OPENQODEX_TELEMETRY: unset leaves Antigravity enabled;
// when set, any value other than 1, on or true turns it off.
export function antigravityDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OPENQODEX_ANTIGRAVITY;
  return raw !== undefined && !["1", "on", "true"].includes(raw.trim().toLowerCase());
}

// The model when the list entry names none.
export const AGY_DEFAULT_MODEL = ANTIGRAVITY_DEFAULT_MODEL;
// The tools a session may use. The profile gives read_file and finish;
// agy keeps manage_task whatever the profile says.
export const AGY_TOOLS: readonly string[] = ["read_file", "finish", "manage_task"];
// Removed from the copy at any depth, compared without regard to case.
export const STRIPPED: readonly string[] = ["agents.md", "gemini.md", ".agents", ".agent", "_agents", "_agent", ".gemini", ".antigravity", ".antigravity-plugin", ".gemini-plugin", ".git"];

const DETECT_TIMEOUT_MS = 20_000;
// initialize, session/new and session/set_model together.
const HANDSHAKE_MS = 60_000;
const CLOSE_GRACE_MS = 3_000;
const MAX_TRACE_CHARS = 8 * 1024 * 1024;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
// The largest file fs/read_text_file serves.
const MAX_READ_BYTES = 8 * 1024 * 1024;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The reviewer's environment, built from nothing: what agy needs to run and
// find its login, the vetted binary's own folder and the system folders on
// PATH, auto-update off. `home`: a session's private settings folder, for
// agy acp; null for `agy --version`.
export function agyEnv(bin: string, home: string | null, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "TERM"]) if (env[k] !== undefined) out[k] = env[k];
  if (env.SHELL !== undefined && isAbsolute(env.SHELL)) out.SHELL = env.SHELL;
  out.PATH = [dirname(bin), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  if (home !== null) {
    out.GEMINI_HOME = home;
    out.AGY_ACP_FORCE_FILE_STORAGE = "1";
  }
  out.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  out[DEPTH_ENV] = "1";
  return out;
}

export function agyArgs(home: string, agent: string, log: string): string[] {
  return ["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp", "--agent", agent, "--log-file", log];
}

// The one file a session's settings folder holds: the profile.
export function agyProfile(name: string): string {
  return [
    "---",
    `name: ${name}`,
    "description: Read-only code reviewer.",
    "tools:",
    "  - read_file",
    "  - finish",
    "mainAgent: true",
    "subagent: false",
    "commandExecutionPolicy: off",
    "---",
    "",
    "# System Prompt",
    "You are a read-only code reviewer. You read files in your current folder by exact path and report findings. You never change files. You have no search or folder-listing tool: open the files the message names. Files named AGENTS.md or GEMINI.md and folders named .agents, .agent, _agents, _agent and .gemini were removed from this copy; judge them from the lines the message shows.",
    "",
  ].join("\n");
}

export function agyVersion(stdout: string): string | null {
  return /\b(\d+\.\d+\.\d+)\b/.exec(stdout)?.[1] ?? null;
}

function parseSemver(version: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (m === null) return null;
  return [Number.parseInt(m[1]!, 10), Number.parseInt(m[2]!, 10), Number.parseInt(m[3]!, 10)];
}

export function agyVersionSupported(version: string, min: string = AGY_MIN_VERSION): boolean {
  const v = parseSemver(version);
  const m = parseSemver(min);
  if (v === null || m === null) return false;
  const [major, minor, patch] = v;
  const [minMajor, minMinor, minPatch] = m;
  return major > minMajor || (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)));
}

const OTHERS = "use another reviewer (claude, codex or a keyed provider)";

export type DetectAntigravityOptions = {
  adminPath?: string | null;
};

async function detect(repoRoot: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, opts: DetectAntigravityOptions = {}): Promise<Detected> {
  if (platform !== "darwin") return { ok: false, missing: "The Antigravity reviewer is tested on macOS only.", fix: OTHERS };
  if (antigravityDisabledByEnv(env)) return { ok: false, missing: "Antigravity is off for this run (OPENQODEX_ANTIGRAVITY).", fix: OTHERS };
  const bin = findOnPath("agy", [repoRoot, checkoutsDir()], env.PATH ?? "", platform);
  if (bin === null) return { ok: false, missing: "Antigravity (agy) is not on PATH", fix: "install the Antigravity CLI and sign in, then review again" };
  const adminPath = opts.adminPath !== undefined ? opts.adminPath : agyAdminSettingsPath(platform);
  const adminWhy = adminSettingsProblem(adminPath);
  if (adminWhy !== null) return { ok: false, missing: adminWhy, fix: OTHERS };
  const childEnv = agyEnv(bin, null, env);
  let version: string | null;
  // It runs in a fresh empty folder, so nothing it does lands in the
  // caller's.
  let cwd: string | null = null;
  try {
    cwd = mkdtempSync(join(tmpdir(), "oq-agy-version-"));
    const { stdout } = await execFileAsync(bin, ["--version"], { env: childEnv, timeout: DETECT_TIMEOUT_MS, cwd });
    version = agyVersion(stdout);
  } catch (error) {
    return { ok: false, missing: `agy --version failed: ${String((error as Error).message).split("\n")[0]}`, fix: "reinstall the Antigravity CLI" };
  } finally {
    if (cwd !== null) rmSync(cwd, { recursive: true, force: true });
  }
  if (version === null) return { ok: false, missing: `agy --version printed no version number, so openqodex cannot tell whether it is ${AGY_MIN_VERSION} or newer`, fix: OTHERS };
  if (!agyVersionSupported(version)) return { ok: false, missing: `Antigravity ${version} is older than the minimum version OpenQodex supports (${AGY_MIN_VERSION})`, fix: `update agy to ${AGY_MIN_VERSION} or newer, or ${OTHERS}` };
  // No sign-in check here: `agy models`, the one that costs no model call,
  // takes no settings-folder option and ignores GEMINI_HOME, so on 1.5.22
  // it writes into ~/.gemini/antigravity-cli and starts the developer's own
  // MCP servers. A signed-out agy fails at its first session instead.
  return { ok: true, version, bin };
}

// The first folder at or above `dir` that holds `.git`, or null.
function enclosingRepo(dir: string): string | null {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

function realDir(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

// `path` is `root` or below it, by whole path components, exactly: on a
// case-sensitive disk another case is another folder. On a disk that folds
// case, the real paths compared already carry the disk's own case.
function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

// A name as a case-insensitive disk or agy may match it: compatibility
// forms joined (fullwidth letters), then folded through upper case, so a
// long s or a dotless i reads as its plain letter (.agentſ is .agents).
const folded = (name: string): string => name.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC");
const stripped = (name: string): boolean => STRIPPED.includes(folded(name));

// The first entry of `copy` the strip list should have removed, a link, or
// anything not a plain file or folder, as a path relative to it; else null.
export function leftover(copy: string): string | null {
  const walk = (rel: string): string | null => {
    for (const e of readdirSync(join(copy, rel), { withFileTypes: true })) {
      const path = rel === "" ? e.name : `${rel}/${e.name}`;
      if (stripped(e.name) || e.isSymbolicLink() || !(e.isFile() || e.isDirectory())) return path;
      if (e.isDirectory()) {
        const found = walk(path);
        if (found !== null) return found;
      }
    }
    return null;
  };
  return walk("");
}

// Copies `tree` to `copy` without the strip list, links and special files.
// On APFS and reflink-capable Linux filesystems, a clone, which takes no
// space; falls back to a regular copy otherwise.
export function stripCopy(tree: string, copy: string): void {
  cpSync(tree, copy, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (src) => {
      if (src === tree) return true;
      const st = lstatSync(src);
      return !stripped(basename(src)) && (st.isFile() || st.isDirectory());
    },
  });
}

// Each review's verified copy: the snapshot folder it was made for, the
// copy, and the copy's hash. An entry whose folder is gone is dropped.
type Copy = { copy: string; real: string; hash: string };
const copies = new Map<string, Copy>();
function prune(): void {
  for (const [snapshot, c] of copies) if (!existsSync(c.copy)) copies.delete(snapshot);
}

// The verified copy of `snapshotDir`, or null.
export function reviewCopy(snapshotDir: string): string | null {
  prune();
  return copies.get(snapshotDir)?.copy ?? null;
}

// The copy made for `snapshotDir` is as `check` hashed it. A copy that is
// gone or was never made has changed, and so has one holding what the
// hash cannot see: a link, a special file or a stripped name (.git too).
export function copyUnchanged(snapshotDir: string): boolean {
  const c = copies.get(snapshotDir);
  if (c === undefined) return false;
  // The copy itself must still be a folder, never a link to one.
  try {
    if (!lstatSync(c.copy).isDirectory()) return false;
  } catch {
    return false;
  }
  return leftover(c.copy) === null && hashSnapshot(c.copy) === c.hash;
}

// Once per review, before the snapshot's hash: the copy agy works in. A
// reason in one line when it could not be made and proven, else null.
export async function agyCheck(snapshotDir: string, register: (cleanup: (() => void) | null) => void = () => {}): Promise<string | null> {
  prune();
  const folder = dirname(snapshotDir);
  if (basename(snapshotDir) !== "tree" || realDir(dirname(folder)) !== realDir(checkoutsDir())) return `the snapshot ${snapshotDir} is not a review checkout, so Antigravity's review copy was not made; the review did not start`;
  // agy may take a git root above its folder for its workspace and load
  // that root's files.
  const repo = enclosingRepo(dirname(folder));
  if (repo !== null) return `the review folder ${folder} is inside the git repository ${repo}, so agy could load that repository's files; the review did not start`;
  const base = join(folder, "agy");
  const copy = join(base, "copy");
  const remove = () => rmSync(copy, { recursive: true, force: true });
  register(remove);
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    if (existsSync(copy)) remove();
    stripCopy(snapshotDir, copy);
    const left = leftover(copy);
    if (left !== null) {
      remove();
      return `the review copy for Antigravity still held ${left}; the review did not start`;
    }
    copies.set(snapshotDir, { copy, real: realDir(copy), hash: hashSnapshot(copy) });
    return null;
  } catch (error) {
    remove();
    return `Antigravity's review copy could not be made: ${(error as Error).message.split("\n")[0]}; the review did not start`;
  } finally {
    register(null);
  }
}

// A whitespace, control or format character (U+0085 and a zero-width space
// among them): agy may trim or drop it, and JavaScript's trim does not
// know them all.
// Inside a path, a plain space (U+0020) is no odd character: folder names
// such as "My Projects" hold one, and agy keeps it.
const ODD = /[\p{Cc}\p{Cf}]|(?! )\p{White_Space}/u;
const ODD_END = /^[\p{White_Space}\p{Cc}\p{Cf}]|[\p{White_Space}\p{Cc}\p{Cf}]$/u;

// Why `path`, as agy named it, is not inside the copy; null when it is.
// agy may read a path otherwise than as written, so this fails closed
// instead of predicting it: a path with an odd character (ODD) at either
// end, or `~user`, fails; `~` and `~/` are read as the home folder; and a
// path agy may expand (a `$`, a `%`, a leading `~`, or an odd character
// inside) is taken only when that exact literal name exists in the copy,
// as trace.ts takes a Remix route such as posts.$slug.tsx.
export function outsideCopy(copy: Copy, path: unknown): string | null {
  if (typeof path !== "string" || path === "") return "no path";
  if (ODD_END.test(path)) return path;
  const literal = isAbsolute(path) ? resolve(path) : resolve(copy.copy, path);
  let full = literal;
  if (path === "~" || path.startsWith("~/")) full = join(homedir(), path.slice(1));
  else if (path.startsWith("~")) return path;
  if (/[$%~]/.test(path) || ODD.test(path)) {
    try {
      lstatSync(literal);
    } catch {
      return path;
    }
  }
  let head = full;
  const rest: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) {
    rest.unshift(basename(head));
    head = dirname(head);
  }
  const real = join(realDir(head), ...rest);
  return within(copy.real, real) || within(copy.copy, real) ? null : path;
}

// The breach lines reported with `boundary: true` and `session.breach()`.
const usedTool = (name: string) => `the reviewer used a tool it was not given (${name})`;
// A control character in agy's path is shown escaped, so the line stays one.
// oxlint-disable-next-line no-control-regex
const readOutside = (path: string) => `the reviewer read outside the snapshot (${path.replace(/[\u0000-\u001f\u007f]/g, (c) => JSON.stringify(c).slice(1, -1))}, outside the review copy)`;
const copyChanged = `${SNAPSHOT_CHANGED} (review copy)`;
// The copy as it was made; a check that throws counts as a change.
const copyIntact = (snapshotDir: string): boolean => {
  try {
    return copyUnchanged(snapshotDir);
  } catch {
    return false;
  }
};

// How agy says it is signed out: a JSON-RPC error -32000 whose message is
// exactly "Authentication required", the answer to session/new on 1.5.22
// (signed-out probe: nothing on stderr, exit 0). Nothing else reads as
// signed out.
const signedOut = (error: unknown): boolean => error instanceof AcpError && error.code === -32000 && /^authentication required\.?$/i.test(error.message.trim());
const SIGNED_OUT_LINE = servingFailure("signed-out", "Antigravity is not signed in; run agy once to sign in")!;
// The last bytes of agy's stderr kept, in memory only: its own words (an
// account email, a path, a token) never reach a failure line, which the
// report and the receipt keep. Only the kinds below are read from it.
const STDERR_TAIL = 4096;
const STDERR_SAID = "named on Antigravity's error output";
// An overload, on stderr, only as said of a model or a service: "overloaded"
// alone is also a word for functions.
const OVERLOAD_PHRASE = /\b(?:model|models|server|servers|service|backend|api|capacity)\b[^.\n]{0,30}\boverloaded\b|\boverloaded_error\b/i;
// The kind of failure agy's error output names, read with its whitespace
// joined, so a message wrapped across lines still reads; else null.
function stderrKind(text: string): ReturnType<typeof servingKind> {
  const joined = text.replace(/\s+/g, " ");
  const kind = servingKind(joined);
  return kind === "overloaded" && !OVERLOAD_PHRASE.test(joined) ? null : kind;
}

// One tool call as agy reported it: a failure line when it breaks the
// boundary, else null. A read_file call's path is `args.Path`, else
// `rawInput.Path`, and every `locations[].path`; one that is missing or not
// text fails closed.
export function checkToolCall(copy: Copy, name: string | null, call: Record<string, unknown>): string | null {
  if (name === null || !AGY_TOOLS.includes(name)) return usedTool(name ?? "a tool with no name");
  if (name !== "read_file") return null;
  const input = call.args !== undefined ? call.args : call.rawInput;
  if (!isRecord(input)) return readOutside("its path was not given");
  const paths: unknown[] = [input.Path];
  const locations = call.locations;
  if (locations !== undefined) {
    if (!Array.isArray(locations)) return readOutside("its locations were not a list");
    for (const l of locations) paths.push(isRecord(l) ? l.path : null);
  }
  for (const p of paths) {
    const out = outsideCopy(copy, p);
    if (out !== null) return readOutside(out === "no path" ? "a path that was not text" : out);
  }
  return null;
}

// Null when the settings folder `home` holds the profile of agent `name` and
// its two folders, nothing else: a hooks.json or mcp_config.json there would
// run unseen before any prompt.
export function settingsProblem(home: string, name: string): string | null {
  const held = readdirSync(home, { recursive: true, withFileTypes: true }).map((e) => relative(home, join(e.parentPath, e.name)));
  const expected = ["config", join("config", "agents"), join("config", "agents", `${name}.md`)];
  return held.length === expected.length && held.every((h) => expected.includes(h)) ? null : "Antigravity's settings folder held more than its profile";
}

// Replaces every `from` with `to`.
const swap = (text: string, from: readonly string[], to: string): string => from.filter((f) => f !== "" && f !== to).reduce((t, f) => t.split(f).join(to), text);

type Waiting = { chunks: string[]; bytes: number; calls: Map<string, ToolCall>; traceChars: number };

export type StartAntigravityOptions = {
  adminPath?: string | null;
};

function start(opts: StartOptions, extra: StartAntigravityOptions = {}): ReviewerSession {
  const snapshotDir = opts.snapshotDir;
  prune();
  const verified = copies.get(snapshotDir);
  // No verified copy: agy is never started, so it never runs in the
  // snapshot itself.
  if (verified === undefined) {
    const why = "Antigravity's review copy was not made; the review did not start";
    return { pid: null, send: async () => ({ finalText: "", calls: [], usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, sessionId: null, failure: why }), kill: () => {}, close: async () => {} };
  }
  const copy = verified;
  const base = join(dirname(snapshotDir), "agy");
  const session = join(base, `s-${randomBytes(8).toString("hex")}`);
  const home = join(session, "home");
  const agentsDir = join(home, "config", "agents");
  const name = `oq${randomBytes(8).toString("hex")}`;
  const profile = join(agentsDir, `${name}.md`);
  const log = join(session, "agy.log");
  // Removes the session's folder, never through a link: a link in its place
  // is removed itself, and what it points at is left.
  const removeFolder = (): void => {
    try {
      const st = lstatSync(session);
      if (st.isSymbolicLink() || !st.isDirectory() || dirname(session) !== base) rmSync(session, { force: true });
      else rmSync(session, { recursive: true, force: true });
    } catch {
      // gone already
    }
  };
  let usage: ReviewerUsage = { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null };
  let failure: string | null = null;
  let boundary = false;
  // A failure after an answer that is no breach (the deadline, a kill)
  // keeps the client reading: what agy sends after its answer is still
  // checked until close() drains it (issue 553).
  let late = false;
  // A turn has answered: from then until the next turn starts, a client
  // failure means output that was never checked (issue 543).
  let answered = false;
  // The turn whose response line was read: from that line on, output is
  // after its answer, though the answer is taken a moment later.
  let responded: Waiting | null = null;
  const afterAnswer = (): boolean => (turn === null ? answered : responded === turn);
  // Output never checked: after an answer, the session fails closed.
  const unread = (): void => {
    if (late || afterAnswer()) fail(UNREAD_OUTPUT, true);
  };
  let sessionId: string | null = null;
  let activeModel: string | null = null;
  let turn: Waiting | null = null;
  let endTurn: ((t: Turn) => void) | null = null;
  let child: ChildProcess | null = null;
  let client: AcpClient | null = null;
  let exited = false;
  // Its output and error output closed ('close'): nothing more comes.
  let drained = false;
  let stderr = "";
  const names = new Map<string, string>();
  const inputs = new Map<string, unknown>();
  const empty = (why: string): Turn => ({ finalText: "", calls: [], usage, sessionId, failure: why, ...(activeModel !== null ? { models: [activeModel] } : {}), ...(boundary ? { boundary: true as const } : {}) });
  // Kills the group first, then ends the turn: no turn goes on after a
  // failure. Whatever ended the turn, a changed copy is the failure.
  const fail = (why: string, breach = false): void => {
    watchdog.disarm();
    if (failure === null) {
      const changed = !breach && !copyIntact(snapshotDir);
      failure = changed ? copyChanged : why;
      boundary = breach || changed;
      late = !boundary && afterAnswer();
    } else if (breach && late) {
      failure = why;
      boundary = true;
      late = false;
    }
    if (child !== null) killGroup(child);
    if (!late) client?.close(failure);
    const done = endTurn;
    endTurn = null;
    const calls = turn ? [...turn.calls.values()] : [];
    turn = null;
    done?.({ ...empty(failure), calls });
  };
  const watchdog = createSilenceWatchdog(opts.silenceTimeoutMs ?? SILENCE_TIMEOUT_MS, () => fail(SILENCE_TIMED_OUT));
  const timer = setTimeout(() => fail(TIMED_OUT), Math.max(0, opts.deadline - Date.now()));
  timer.unref();
  const record = (given: Record<string, unknown>): void => {
    const id = typeof given.toolCallId === "string" ? given.toolCallId : "";
    const named = typeof given.name === "string" ? given.name : (names.get(id) ?? null);
    if (named !== null && id !== "") names.set(id, named);
    // An update that gives no input (a status alone) is checked with the
    // input already checked for its call; any paths it gives are checked.
    const update = given.args === undefined && given.rawInput === undefined && inputs.has(id) ? { ...given, args: inputs.get(id) } : given;
    const why = checkToolCall(copy, named, update);
    if (turn !== null && responded !== turn) {
      const input = update.args !== undefined ? update.args : (update.rawInput ?? null);
      const gave = given.args !== undefined || given.rawInput !== undefined;
      const prior = turn.calls.get(id);
      // Every input agy gives counts toward the trace bound, a replacement
      // too, and is kept for its call only until the turn ends. An input too
      // deep to measure is a call that cannot be checked: the breach found,
      // else that one.
      let size: number;
      try {
        size = prior === undefined || gave ? JSON.stringify(input ?? null).length : 0;
      } catch {
        return fail(why ?? usedTool("a call that could not be checked"), true);
      }
      turn.traceChars += size;
      if (why === null && id !== "" && gave) inputs.set(id, input);
      if (prior === undefined) turn.calls.set(id || `call-${turn.calls.size}`, { tool: named ?? "unnamed", input, ok: update.status !== "failed", read: null });
      else prior.ok = update.status !== "failed";
    }
    if (why !== null) return fail(why, true);
    if (turn !== null && turn.traceChars > MAX_TRACE_CHARS) fail(`the reviewer stopped: its trace over ${MAX_TRACE_CHARS / 1024 / 1024} MB of tool input in one answer`);
  };
  const onUpdate = (params: unknown): void => {
    if (failure !== null && !late) return;
    // An update that cannot be read is output never checked.
    if (!isRecord(params) || !isRecord(params.update)) return unread();
    const u = params.update;
    // An update with no kind cannot be checked (issue 553).
    if (typeof u.sessionUpdate !== "string") return unread();
    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") return record(u);
    // Once the turn's response is read its answer is fixed: later text
    // never joins it, however the output was cut.
    if (u.sessionUpdate === "agent_message_chunk" && turn !== null && responded !== turn && isRecord(u.content) && typeof u.content.text === "string") {
      turn.bytes += Buffer.byteLength(u.content.text, "utf8");
      if (turn.bytes > MAX_ANSWER_BYTES) return fail(`the reviewer stopped: its answer over ${MAX_ANSWER_BYTES / 1024 / 1024} MB`);
      turn.chunks.push(u.content.text);
    }
    // Thought chunks, usage, commands and the rest are dropped.
  };
  // What agy asks of the client.
  const onRequest = (method: string, params: unknown): unknown => {
    const p = isRecord(params) ? params : {};
    if (method === "session/request_permission") {
      const options = Array.isArray(p.options) ? p.options.filter(isRecord) : [];
      const reject = options.find((o) => o.kind === "reject_once" && typeof o.optionId === "string");
      // The refused call is checked as any other: a read outside the copy
      // or a tool not given ends the session.
      // A request that names no call cannot be checked, so it fails closed.
      const call = p.toolCall;
      // A call too deep to measure is one that cannot be checked.
      if (isRecord(call)) queueMicrotask(() => {
        try {
          record(call);
        } catch {
          fail(usedTool("a call that could not be checked"), true);
        }
      });
      else queueMicrotask(() => fail(usedTool("a permission request that names no tool call"), true));
      return reject === undefined ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId: reject.optionId } };
    }
    if (method === "fs/read_text_file") {
      const why = checkToolCall(copy, "read_file", { args: { Path: p.path } });
      if (turn !== null) turn.calls.set(`fs-${turn.calls.size}`, { tool: "fs/read_text_file", input: { path: p.path }, ok: why === null, read: null });
      if (why !== null) {
        queueMicrotask(() => fail(why, true));
        throw new AcpError("the client refused this read", -32000);
      }
      // The file read is the real path, checked again, never the literal.
      const real = realpathSync.native(resolve(copy.copy, String(p.path)));
      if (!within(copy.real, real)) {
        queueMicrotask(() => fail(readOutside(String(p.path)), true));
        throw new AcpError("the client refused this read", -32000);
      }
      // Opened without blocking, then checked and read through that one
      // handle: a named pipe or a device, even one swapped in after a check,
      // never blocks the read.
      const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK);
      let text: string;
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) throw new AcpError("the path is not a plain file; the client does not serve it", -32000);
        if (st.size > MAX_READ_BYTES) throw new AcpError(`the file is over ${MAX_READ_BYTES / 1024 / 1024} MB; the client does not serve it`, -32000);
        text = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
      const all = text.split(/(?<=\n)/);
      const from = typeof p.line === "number" && p.line > 0 ? p.line - 1 : 0;
      const lines = typeof p.limit === "number" && p.limit > 0 ? all.slice(from, from + p.limit) : all.slice(from);
      return { content: lines.join("") };
    }
    throw new AcpError(`the client does not serve ${method}`, -32601);
  };
  // The handshake runs behind `ready`; the first send waits for it.
  let ready: Promise<void>;
  try {
    const adminPath = extra.adminPath !== undefined ? extra.adminPath : agyAdminSettingsPath();
    const adminWhy = adminSettingsProblem(adminPath);
    if (adminWhy !== null) throw new Error(`${adminWhy} Use another reviewer (claude, codex or a keyed provider).`);
    mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
    writeFileSync(profile, agyProfile(name), { mode: 0o600, flag: "wx" });
    const problem = settingsProblem(home, name);
    if (problem !== null) throw new Error(problem);
    const proc = spawnGroup(opts.bin, agyArgs(home, name, log), { cwd: copy.copy, env: agyEnv(opts.bin, home) });
    child = proc;
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (chunk.length > 0) watchdog.touch();
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });
    proc.on("error", (e) => fail(`could not start the reviewer: ${e.message}`));
    // Its error output is read once every holder of it has closed ('close'),
    // not at its exit: a child of agy may still be writing. The group is
    // stopped a grace after the exit, so 'close' always comes.
    proc.on("exit", () => {
      exited = true;
      setTimeout(() => killGroup(proc), CLOSE_GRACE_MS).unref();
    });
    proc.on("close", (code, signal) => {
      drained = true;
      clearTimeout(timer);
      watchdog.disarm();
      if (failure !== null) return;
      const kind = stderrKind(stderr);
      fail(kind !== null ? servingFailure(kind, STDERR_SAID)! : `the reviewer exited (${signal ?? `exit ${code}`}) before it answered`);
    });
    const c = acpClient(proc, { request: onRequest, notify: (method, params) => method === "session/update" && onUpdate(params), failed: (why) => (late || afterAnswer() ? fail(UNREAD_OUTPUT, true) : fail(why)), dropped: unread, data: () => watchdog.touch() });
    client = c;
    ready = (async () => {
      let shakeTimer: NodeJS.Timeout | undefined;
      const shake = new Promise<never>((_, reject) => {
        shakeTimer = setTimeout(() => reject(new Error("the reviewer did not start in time")), Math.max(0, Math.min(HANDSHAKE_MS, opts.deadline - Date.now())));
        shakeTimer.unref();
      });
      try {
        await Promise.race([shake, (async () => {
          await c.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false }, clientInfo: { name: "openqodex", version: "1" } });
          const made = await c.request("session/new", { cwd: copy.copy, mcpServers: [] });
          if (!isRecord(made) || typeof made.sessionId !== "string") throw new Error("the reviewer gave no session");
          sessionId = made.sessionId;
          const model = opts.model ?? AGY_DEFAULT_MODEL;
          const offered = isRecord(made.models) && Array.isArray(made.models.availableModels) ? made.models.availableModels.filter(isRecord).map((m) => m.modelId) : null;
          if (offered !== null && !offered.includes(model)) throw new Error(servingFailure("model-unavailable", `this Antigravity login has no model ${model}`)!);
          await c.request("session/set_model", { sessionId, modelId: model });
          activeModel = model;
        })()]);
      } finally {
        clearTimeout(shakeTimer);
      }
    })();
  } catch (error) {
    const why = (error as Error).message.split("\n")[0]!;
    fail(why.startsWith("Antigravity") || why.startsWith("the reviewer") ? why : `could not start the reviewer: ${why}`);
    ready = Promise.resolve();
  }
  ready = ready.catch((error: unknown) => {
    if (failure !== null) return;
    const message = (error as Error).message.split("\n")[0]!;
    if (signedOut(error)) return fail(SIGNED_OUT_LINE);
    fail(message.startsWith("the reviewer") ? message : reviewerError(message, undefined, opts.secrets));
  });
  // The snapshot path, as given and as its real path, reads as the copy in
  // what agy is sent, and the copy as the snapshot in what it answers.
  const snapshotNames = [snapshotDir, realDir(snapshotDir)];
  const copyNames = [copy.copy, copy.real];

  return {
    get pid() {
      return child?.pid ?? null;
    },
    async send(text: string): Promise<Turn> {
      if (failure !== null || exited || client === null) return empty(failure ?? "the reviewer is no longer running");
      watchdog.arm();
      await ready;
      if (failure !== null || exited || client === null || sessionId === null) {
        watchdog.disarm();
        return empty(failure ?? "the reviewer is no longer running");
      }
      const sent = swap(text, snapshotNames, copy.copy);
      // A leading `/` would read as one of agy's slash commands.
      const prompt = sent.startsWith("/") ? `\n${sent}` : sent;
      const waiting: Waiting = { chunks: [], bytes: 0, calls: new Map(), traceChars: 0 };
      turn = waiting;
      inputs.clear();
      const ended = new Promise<Turn>((done) => (endTurn = done));
      const c = client;
      void c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }, () => { responded = waiting; }).then(
        (result) => {
          watchdog.disarm();
          if (failure !== null || turn !== waiting) return;
          const r = isRecord(result) ? result : {};
          const u = isRecord(r.usage) ? r.usage : {};
          const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
          const fresh = num(u.inputTokens);
          const cacheRead = num(u.cachedReadTokens);
          const out = num(u.outputTokens);
          const first = usage.turns === 0;
          const addOpt = (prev: number | null | undefined, val: number | null): number | undefined => {
            if (val === null) return undefined;
            if (first) return val;
            return prev !== null && prev !== undefined ? prev + val : undefined;
          };
          const freshTotal = addOpt(usage.fresh_input_tokens, fresh);
          const cacheReadTotal = addOpt(usage.cache_read_tokens, cacheRead);
          // Cached reads are outside inputTokens; thought tokens are inside
          // outputTokens. Antigravity does not report cache writes.
          usage = {
            turns: usage.turns + 1,
            input_tokens: (usage.input_tokens ?? 0) + (fresh ?? 0) + (cacheRead ?? 0),
            output_tokens: (usage.output_tokens ?? 0) + (out ?? 0),
            ...(freshTotal !== undefined ? { fresh_input_tokens: freshTotal } : {}),
            ...(cacheReadTotal !== undefined ? { cache_read_tokens: cacheReadTotal } : {}),
            cost_usd: null,
          };
          if (r.stopReason !== "end_turn") return fail(`the reviewer stopped: ${typeof r.stopReason === "string" ? r.stopReason : "no reason given"}`);
          if (!copyIntact(snapshotDir)) return fail(copyChanged, true);
          const answer = waiting.chunks.join("");
          // How agy shows a usage limit is not known: a reply with no JSON
          // in it that names one is taken as that limit.
          if (!answer.includes("{")) {
            const said = reviewerError(answer, undefined, opts.secrets);
            if (said.startsWith("the reviewer hit ")) return fail(said);
          }
          const reportedModel = (typeof r.modelId === "string" && r.modelId !== "" ? r.modelId : typeof r.model === "string" && r.model !== "" ? r.model : null) ?? activeModel;
          const done = endTurn;
          endTurn = null;
          turn = null;
          answered = true;
          done?.({ finalText: swap(answer, copyNames, snapshotDir), calls: [...waiting.calls.values()], usage, sessionId, failure: null, ...(reportedModel !== null ? { models: [reportedModel] } : {}) });
        },
        (error: unknown) => {
          watchdog.disarm();
          if (failure !== null) return;
          fail(signedOut(error) ? SIGNED_OUT_LINE : reviewerError((error as Error).message, undefined, opts.secrets));
        },
      );
      return ended;
    },
    kill(): void {
      clearTimeout(timer);
      watchdog.disarm();
      if (failure === null) fail("the reviewer was stopped");
      if (child !== null) killGroup(child);
      removeFolder();
    },
    // A tool call agy reports after its last answer fails no turn: it is
    // read here, once the session is closed.
    breach: () => (boundary ? failure : null),
    async close(): Promise<void> {
      clearTimeout(timer);
      watchdog.disarm();
      if (child !== null && !drained) {
        if (!exited) child.stdin?.end();
        const proc = child;
        // Its output is read to its end, not only until it exits, so a tool
        // call it reports as it closes is checked (breach). It gets a grace
        // to end; then its group is killed and its output still read, for a
        // grace more. Output still open after that was never checked, so
        // the session fails closed, as a breach, and the local read ends are
        // closed so a detached descendant cannot keep this process alive.
        const gone = new Promise<boolean>((done) => proc.once("close", () => done(true)));
        const grace = () => new Promise<boolean>((done) => setTimeout(() => done(false), CLOSE_GRACE_MS).unref());
        if (!(await Promise.race([gone, grace()]))) {
          killGroup(proc);
          if (!(await Promise.race([gone, grace()]))) {
            if (proc.pid !== undefined && !boundary) {
              failure = UNREAD_OUTPUT;
              boundary = true;
            }
            proc.stdout?.destroy();
            proc.stderr?.destroy();
          }
        }
      }
      client?.close(failure ?? "the reviewer is no longer running");
      failure ??= "the reviewer is no longer running";
      late = false;
      if (child !== null) killGroup(child);
      removeFolder();
    },
  };
}

export const antigravityDriver: ReviewerDriver = {
  name: "antigravity",
  traced: false,
  detect: (repoRoot) => detect(repoRoot),
  check: ({ snapshotDir, register }) => agyCheck(snapshotDir, register),
  copyUnchanged,
  start: (opts) => start(opts),
};
export { detect as detectAntigravity, start as startAntigravity };
