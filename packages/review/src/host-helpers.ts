// Host helpers for server-side callers of `reviewChange`:
//   deepenForReview  checks commit ancestry locally first and deepens only a
//                    shallow clone, never called by `reviewChange` itself.
//   finderShare      wraps a host Budget so finder calls stop at a share of
//                    the cap while verifier and other calls run to the cap.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { SERVER_GIT_ENV, safeGitConfig, safeGitEnv } from "@openqodex/core";
import { decideIncremental } from "./incremental.js";
import type { IncrementalReasonKind } from "./incremental.js";
import type { AuthorizeRequest, Budget } from "./reviewer.js";

const execFileAsync = promisify(execFile);

async function isShallowRepository(cwd: string, configArgs: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("git", [...configArgs, "rev-parse", "--is-shallow-repository"], {
      cwd,
      env,
      timeout: 5_000,
    });
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

const DEFAULT_REMOTE = "origin";
const DEFAULT_STEP = 200;
const DEFAULT_TRIES = 1;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_FINDER_SHARE = 0.85;
const MAX_STDERR_BYTES = 16 * 1024;
const KILL_GRACE_MS = 2_000;

export type DeepenForReviewOptions = {
  clonePath: string;
  headSha: string;
  mergeBaseSha: string;
  headRef?: string;
  remote?: string;
  step?: number;
  tries?: number;
  timeoutMs?: number;
  env?: Record<string, string>;
};

export type DeepenForReviewResult =
  | { ok: true; fetched: boolean; attempts: number }
  | { ok: false; fetched: boolean; attempts: number; reasonKind: IncrementalReasonKind; reason: string };

export type FinderShareOptions = {
  cap: number;
  share?: number;
  spent: (call: AuthorizeRequest) => number;
};

function assertGitArg(name: string, value: string): void {
  if (typeof value !== "string" || value.length === 0 || value.startsWith("-") || /[\0\r\n]/.test(value)) {
    throw new RangeError(`deepenForReview: ${name} must be a non-empty git argument without a leading dash or control characters`);
  }
}

type FetchOutcome = { ok: true } | { ok: false; timedOut: boolean; reason: string };

function runBoundedFetch(cwd: string, argv: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<FetchOutcome> {
  return new Promise((resolve) => {
    const child = spawn("git", argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (outcome: FetchOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== null) clearTimeout(killTimer);
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();

    // Drain stdout so git never stalls on a full pipe.
    child.stdout?.resume();
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const take = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderrChunks.push(take);
      stderrBytes += take.length;
    });

    child.on("error", (error) => {
      finish({ ok: false, timedOut: false, reason: `could not run git fetch: ${error.message}` });
    });

    child.on("close", (code, signal) => {
      if (timedOut) {
        finish({ ok: false, timedOut: true, reason: `git fetch timed out after ${timeoutMs} ms` });
        return;
      }
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const lines = stderr
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const detail = lines.find((line) => /^(?:fatal|error):/i.test(line)) ?? lines.at(-1) ?? (signal ? `signal ${signal}` : `exit ${code ?? 1}`);
      finish({ ok: false, timedOut: false, reason: `git fetch failed: ${detail}` });
    });
  });
}

// Checks the ancestry proof locally first with zero network access. Only when
// `decideIncremental` reports `shallow_history` (or `missing_commit` inside a
// shallow clone where the base commit sits past the shallow boundary) does it
// run up to `tries` bounded `git fetch --deepen=<step> --no-tags` calls against
// `remote` (and `headRef` when given, so fork or pull request refs are deepened
// too). Never fetches on diverged history, non-shallow missing commits, or
// partial-clone missing objects. Never called by `reviewChange`.
export async function deepenForReview(options: DeepenForReviewOptions): Promise<DeepenForReviewResult> {
  const {
    clonePath,
    headSha,
    mergeBaseSha,
    headRef,
    remote = DEFAULT_REMOTE,
    step = DEFAULT_STEP,
    tries = DEFAULT_TRIES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env,
  } = options;

  assertGitArg("remote", remote);
  if (headRef !== undefined) assertGitArg("headRef", headRef);
  if (!Number.isInteger(step) || step <= 0) {
    throw new RangeError(`deepenForReview: step must be a positive integer, got ${step}`);
  }
  if (!Number.isInteger(tries) || tries < 0) {
    throw new RangeError(`deepenForReview: tries must be a non-negative integer, got ${tries}`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`deepenForReview: timeoutMs must be a positive finite number, got ${timeoutMs}`);
  }

  let decision = await decideIncremental({ clonePath, mergeBaseSha, headSha });
  if (decision.ok) return { ok: true, fetched: false, attempts: 0 };

  const fetchEnv: NodeJS.ProcessEnv = {
    ...safeGitEnv(),
    ...SERVER_GIT_ENV,
    ...env,
    GIT_TERMINAL_PROMPT: "0",
  };
  const configArgs = decision.reasonKind === "shallow_history" || decision.reasonKind === "missing_commit" ? await safeGitConfig(clonePath) : null;
  const shallowEligible = async (kind: IncrementalReasonKind | undefined): Promise<boolean> => {
    if (kind === "shallow_history") return true;
    if (kind === "missing_commit" && configArgs !== null) return isShallowRepository(clonePath, configArgs, fetchEnv);
    return false;
  };

  if (!(await shallowEligible(decision.reasonKind))) {
    return { ok: false, fetched: false, attempts: 0, reasonKind: decision.reasonKind ?? "other", reason: decision.reason };
  }
  if (tries === 0 || configArgs === null) {
    return { ok: false, fetched: false, attempts: 0, reasonKind: decision.reasonKind ?? "shallow_history", reason: decision.reason };
  }

  const fetchArgs = [
    ...configArgs,
    "fetch",
    `--deepen=${step}`,
    "--no-tags",
    "--end-of-options",
    remote,
    ...(headRef !== undefined ? [headRef] : []),
  ];

  const deadline = Date.now() + timeoutMs;
  let attempts = 0;
  for (let attempt = 1; attempt <= tries; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: false, fetched: attempts > 0, attempts, reasonKind: "other", reason: `git fetch timed out after ${timeoutMs} ms` };
    }
    attempts = attempt;
    const outcome = await runBoundedFetch(clonePath, fetchArgs, fetchEnv, remaining);
    if (!outcome.ok) {
      return { ok: false, fetched: true, attempts, reasonKind: "other", reason: outcome.reason };
    }
    decision = await decideIncremental({ clonePath, mergeBaseSha, headSha });
    if (decision.ok) return { ok: true, fetched: true, attempts };
    if (!(await shallowEligible(decision.reasonKind))) {
      return { ok: false, fetched: true, attempts, reasonKind: decision.reasonKind ?? "other", reason: decision.reason };
    }
  }

  return { ok: false, fetched: true, attempts, reasonKind: decision.reasonKind ?? "shallow_history", reason: decision.reason };
}

// Wraps a host `Budget` so finder calls (`finder:*`) are refused once
// `spent(call) >= share * cap`, while verifier and other calls pass through to
// `budget.authorize(call)`. Never prices a call itself.
export function finderShare(budget: Budget, options: FinderShareOptions): Budget {
  const { cap, share = DEFAULT_FINDER_SHARE, spent } = options;
  if (!Number.isFinite(cap) || cap < 0) {
    throw new RangeError(`finderShare: cap must be a finite number >= 0, got ${cap}`);
  }
  if (!Number.isFinite(share) || share <= 0 || share > 1) {
    throw new RangeError(`finderShare: share must be a finite number in (0, 1], got ${share}`);
  }
  const limit = share * cap;
  return {
    deadlineMs: budget.deadlineMs,
    async authorize(call: AuthorizeRequest): Promise<boolean> {
      if (call.reviewer.startsWith("finder:")) {
        const current = spent(call);
        if (!Number.isFinite(current) || current >= limit) return false;
      }
      return budget.authorize(call);
    },
  };
}
