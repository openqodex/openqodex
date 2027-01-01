// The one way a scanner process is started: execFile with an argument array
// (never a shell), a small allowlisted environment, a timeout and an output
// cap. It never rejects; the caller reads the result.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Variables a scanner may see from the developer's environment. Everything
// else (tokens, cloud credentials, tool settings) stays out of the process.
const PASSED_VARIABLES = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
]);

// The small environment every scanner process gets: PATH, HOME, TMPDIR, LANG,
// LC_*, proxy variables, plus `extra`. Never the whole process.env.
export function scannerEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (PASSED_VARIABLES.has(key) || key.startsWith("LC_")) env[key] = value;
  }
  return { ...env, ...extra };
}

// True when the run must make no network request (`--offline` sets it).
export function isOffline(): boolean {
  return process.env.OPENQODEX_OFFLINE === "1";
}

export type ExecResult = {
  stdout: string;
  stderr: string;
  // The numeric exit code, or null when the process was killed or never started.
  exitCode: number | null;
  // Set when the process could not start, timed out or overflowed its buffer.
  failure: "not_found" | "timeout" | "overflow" | "killed" | null;
  // The signal that ended a "killed" process, such as SIGSEGV for a crash or
  // SIGKILL from outside: the one clue to which it was.
  signal?: string;
};

type ExecError = Error & { code?: unknown; killed?: boolean; signal?: unknown };

// How long after the deadline execTool resolves on its own when the process
// (or a child it started that still holds its output open) has not closed.
const CLOSE_GRACE_MS = 2_000;

// execFile, never a shell. Never rejects: the caller reads the result. At the
// deadline, and when output passes the cap, the process gets SIGKILL, which
// it cannot catch; if its output still does not close soon after, the
// result is returned anyway.
export function execTool(
  file: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; maxBytes: number; env?: Record<string, string> },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let settled = false;
    let hardStop: NodeJS.Timeout | null = null;
    const settle = (result: ExecResult): void => {
      if (settled) return;
      settled = true;
      if (hardStop) clearTimeout(hardStop);
      resolve(result);
    };
    try {
      const child = execFile(
        file,
        args,
        {
          cwd: opts.cwd,
          timeout: opts.timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: opts.maxBytes,
          env: scannerEnv(opts.env),
          encoding: "utf8",
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const out = stdout ?? "";
          const errText = stderr ?? "";
          if (!err) {
            settle({ stdout: out, stderr: errText, exitCode: 0, failure: null });
            return;
          }
          const e = err as ExecError;
          if (typeof e.code === "number") {
            settle({ stdout: out, stderr: errText, exitCode: e.code, failure: null });
            return;
          }
          if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            settle({ stdout: out, stderr: errText, exitCode: null, failure: "overflow" });
            return;
          }
          // Node sets `killed` only when it ended the process itself, and the
          // buffer case is handled above, so this is the timeout.
          if (e.killed) {
            settle({ stdout: out, stderr: errText, exitCode: null, failure: "timeout" });
            return;
          }
          if (typeof e.signal === "string") {
            settle({ stdout: out, stderr: errText, exitCode: null, failure: "killed", signal: e.signal });
            return;
          }
          // ENOENT, EACCES and the like: the process never started.
          settle({ stdout: out, stderr: e.message, exitCode: null, failure: "not_found" });
        },
      );
      if (typeof child.pid === "number" && child.pid > 0) {
        try {
          os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          // Ignore EPERM/ESRCH if process already exited or OS restricts priority changes.
        }
      }
      hardStop = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle({ stdout: "", stderr: "", exitCode: null, failure: "timeout" });
      }, opts.timeoutMs + CLOSE_GRACE_MS);
    } catch (err) {
      // execFile throws synchronously on an argument it cannot pass (a NUL byte).
      const message = err instanceof Error ? err.message : String(err);
      settle({ stdout: "", stderr: message, exitCode: null, failure: "not_found" });
    }
  });
}

// One line for a run that left nothing to read, or null when it ran.
export function describeFailure(name: string, result: ExecResult, timeoutMs: number): string | null {
  switch (result.failure) {
    case "not_found":
      return `${name} could not start: ${result.stderr.trim()}`;
    case "timeout":
      return `${name} timed out after ${Math.round(timeoutMs / 1000)}s`;
    case "overflow":
      return `${name} printed more output than the limit allows`;
    case "killed": {
      // The signal and the end of stderr tell a crash from an outside kill.
      const tail = stderrTail(result);
      return `${name} was killed by ${result.signal ?? "a signal"}${tail ? `: ${tail}` : ""}`;
    }
    default:
      return null;
  }
}

// Thrown when one file in a chunk broke the run (for example its report passed
// the output limit, or the tool panicked on it), so `runInChunks` halves the
// chunk down to the files that failed and keeps the findings from the rest.
export class SplitChunkError extends Error {}

// Thrown when a process printed more than its limit, so its report was cut.
export class OutputLimitError extends SplitChunkError {}

// Throws when a run left nothing to read. Output past the limit gets an error
// of its own, which `runInChunks` answers with smaller groups.
export function throwIfFailed(name: string, result: ExecResult, timeoutMs: number): void {
  const failed = describeFailure(name, result, timeoutMs);
  if (failed) throw result.failure === "overflow" ? new OutputLimitError(failed) : new Error(failed);
}

// Trimmed stderr, uncut: process output is already bounded by maxBytes, and
// the runner hides checkout paths and redacts secrets before clipping once.
export function stderrTail(result: ExecResult): string {
  return result.stderr.trim();
}

// Replace the checkout root (and its real path when linked) with "<checkout>"
// before any length cut, so a long or spaced checkout path cannot survive as a
// partial fragment.
export function checkoutReason(reason: string, repoDir: string): string {
  const roots = new Set([path.resolve(repoDir)]);
  try {
    roots.add(fs.realpathSync(repoDir));
  } catch {
    // The scanner's failure still reports why this folder could not be read.
  }
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    reason = reason.replace(wholePath(root), "<checkout>");
  }
  return reason;
}

// `root` only where it is a whole path, so /work/repo-other stays when the
// root is /work/repo. A dot after the root ends a sentence unless a name
// follows it.
function wholePath(root: string): RegExp {
  const name = "[\\p{L}\\p{N}_@+~-]";
  return new RegExp(`(?<!${name}|\\.)${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!${name}|\\.${name})`, "gu");
}

// Timeout budget that grows with file count up to a cap, so whole-repository
// scans over thousands of files get proportional time.
export function scanBudgetMs(baseMs: number, files: number, perFileMs: number, maxMs: number): number {
  const raw = baseMs + Math.max(0, files) * perFileMs;
  return Math.min(maxMs, Math.max(baseMs, raw));
}

// Bytes of file arguments one scanner process may get: well under the limit
// on macOS and Linux, so a whole-repo review never fails with E2BIG.
export const ARG_BUDGET_BYTES = 100 * 1024;

// Splits a file list into chunks whose argument bytes stay within the budget
// (and whose file count stays within `maxFiles` when given), keeping the order.
// A single name over the budget gets a chunk of its own.
export function splitArgs(files: string[], budgetBytes: number, maxFiles?: number): string[][] {
  const fileCap = maxFiles !== undefined && Number.isFinite(maxFiles) ? Math.max(1, Math.floor(maxFiles)) : undefined;
  const chunks: string[][] = [];
  let current: string[] = [];
  let bytes = 0;
  for (const file of files) {
    const size = Buffer.byteLength(file, "utf8") + 1;
    if (current.length > 0 && (bytes + size > budgetBytes || (fileCap !== undefined && current.length >= fileCap))) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(file);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// Maximum single-file crash isolations before `runInChunks` stops splitting
// further multi-file chunks, so a broken tool that always exits with a
// SplitChunkError fails quickly instead of running ~2n processes up to the
// full timeout.
const MAX_SPLIT_CRASHES = 4;

// Runs `step` once per chunk of `files`, one after another, under the
// scanner's one timeout: each step gets the milliseconds still left. The
// findings of every chunk are merged in order; a failed step fails the run.
// `completed`, when given, retains completed chunks even when a later one fails.
// A chunk that fails with SplitChunkError (output past the limit, or a crash on
// one file) is halved and rerun, down to one file. A file that fails alone does
// not stop the files after it: the run scans them, then fails naming each
// failed file grouped by its own reason.
export async function runInChunks<T>(
  name: string,
  files: string[],
  timeoutMs: number,
  step: (chunk: string[], timeLeftMs: number) => Promise<T[]>,
  completed?: T[],
  options?: { maxFilesPerChunk?: number },
): Promise<T[]> {
  const deadline = Date.now() + timeoutMs;
  const out: T[] = completed ?? [];
  const chunks = splitArgs(files, ARG_BUDGET_BYTES, options?.maxFilesPerChunk);
  const failedByReason = new Map<string, string[]>();
  let sawOutputLimit = false;
  let crashFiles = 0;
  const named = (): string =>
    [...failedByReason.entries()].map(([reason, failedFiles]) => `${reason} for ${failedFiles.join(", ")}`).join("; ");
  for (let chunk = chunks.shift(); chunk; chunk = chunks.shift()) {
    try {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`${name} timed out after ${Math.round(timeoutMs / 1000)}s`);
      for (const item of await step(chunk, left)) out.push(item);
    } catch (err) {
      if (!(err instanceof SplitChunkError)) {
        if (failedByReason.size === 0) throw err;
        throw new Error(`${err instanceof Error ? err.message : String(err)}; ${named()}`);
      }
      const isOutputLimit = err instanceof OutputLimitError;
      if (chunk.length === 1) {
        if (isOutputLimit) sawOutputLimit = true;
        else crashFiles += 1;
        const list = failedByReason.get(err.message);
        if (list) list.push(chunk[0]!);
        else failedByReason.set(err.message, [chunk[0]!]);
      } else if (!isOutputLimit && crashFiles >= MAX_SPLIT_CRASHES) {
        const remaining = chunk.length + chunks.reduce((n, c) => n + c.length, 0);
        const prefix = failedByReason.has(err.message) ? "" : `${err.message}; `;
        throw new Error(`${prefix}${named()}; stopped isolating crashes after ${crashFiles} failed files (${remaining} remaining)`);
      } else {
        const half = Math.ceil(chunk.length / 2);
        chunks.unshift(chunk.slice(0, half), chunk.slice(half));
      }
    }
  }
  if (failedByReason.size > 0) throw sawOutputLimit ? new OutputLimitError(named()) : new SplitChunkError(named());
  return out;
}
