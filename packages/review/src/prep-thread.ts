// Off-thread server prep: runs the code graph build, impact detection, graph
// packet writing and neighbourhood scan inside a worker_threads Worker so the
// host event loop never blocks and the full Graph object never enters the host
// heap. Only compact plain-data results cross back to the host; find_callers
// queries the worker over MessagePort until the review ends.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { LineSet, OpenQodexError, redactSecrets } from "@openqodex/core";
import type { Change, Config, ImpactSummary } from "@openqodex/core";
import { PacketCollision, PacketLeak, emptyImpact, showBlob, writePacket } from "@openqodex/graph";
import type { Answer, Graph, ListedFile } from "@openqodex/graph";
import type { MaterializedFile } from "./materialize.js";
import { buildNeighbourhood } from "./neighbourhood.js";
import type { Neighbourhood } from "./neighbourhood.js";
import { buildGraphRun } from "./pipeline.js";
import type { GraphHost, PipelineResult } from "./pipeline.js";

// Internal test hook key on ReviewChangeOptions (never part of public types).
export const INTERNAL_PREP_HOOK = Symbol.for("openqodex.internal.prep");

export type InternalPrepHook = {
  inline?: boolean;
  workerMaxOldGenerationSizeMb?: number;
  workerUrl?: URL;
};

// Plain structured-cloneable Change representation: LineSet loses its class
// prototype across postMessage, so coverage intervals travel as plain arrays.
export type SerializedChange = Omit<Change, "coverage"> & {
  coverageRanges: [string, [number, number][]][];
};

export function serializeChange(change: Change): SerializedChange {
  const { coverage, ...rest } = change;
  const coverageRanges: [string, [number, number][]][] = [];
  for (const [path, lines] of coverage.entries()) {
    coverageRanges.push([path, lines.ranges()]);
  }
  return { ...rest, coverageRanges };
}

export function deserializeChange(serialized: SerializedChange): Change {
  const { coverageRanges, ...rest } = serialized;
  const coverage = new Map<string, LineSet>();
  for (const [path, ranges] of coverageRanges) {
    const lines = new LineSet();
    for (const [a, b] of ranges) lines.addRange(a, b);
    coverage.set(path, lines);
  }
  return { ...rest, coverage };
}

export type ServerPrepRequest = {
  snapshotDir: string;
  repoRoot: string;
  noGraph: boolean;
  graphConfig: Config["graph"];
  change: SerializedChange;
  secrets: string[];
  snapshotFiles?: readonly MaterializedFile[];
  inventory?: readonly ListedFile[];
  redacted: boolean;
};

export type HostToWorker =
  | { type: "prep"; payload: ServerPrepRequest }
  | { type: "read-base-reply"; id: number; data: Uint8Array | null; error?: string }
  | { type: "query-callers"; id: number; symbol: string; file: string; limit: number }
  | { type: "close" };

export type WorkerToHost =
  | { type: "ready" }
  | { type: "progress"; line: string }
  | { type: "warn"; line: string }
  | { type: "read-base"; id: number; path: string; maxBytes: number }
  | { type: "prep-done"; impact: ImpactSummary; neighbourhood: Neighbourhood; hasGraph: boolean }
  | { type: "fatal"; kind: "packet-collision" | "packet-leak" | "error"; message: string }
  | { type: "query-callers-reply"; id: number; answer: Answer | null };

export type PrepOutcome = {
  impact: ImpactSummary;
  neighbourhood: Neighbourhood;
  notes: string[];
  queryCallers?: (symbol: string, file: string, limit: number) => Promise<Answer | null>;
  graph: Graph | null;
  close(): Promise<void>;
  kill(): void;
};

export type ServerPrepArgs = {
  p: PipelineResult;
  host: GraphHost;
  noGraph: boolean;
  snapshotDir: string;
  repoRoot: string;
  secrets: string[];
  deadlineAt: number;
  now: () => number;
  redacted: boolean;
  snapshotFiles?: readonly MaterializedFile[];
  workerUrl?: URL;
  hook?: InternalPrepHook;
};

export type ServerPrepRunner = (args: ServerPrepArgs) => Promise<PrepOutcome>;

const firstLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "unknown error";

function failedNeighbourhood(reason: string, secrets: string[]): Neighbourhood {
  return {
    symbols: [],
    packetPath: null,
    partial: redactSecrets(`Could not build code around the change: ${reason}`, secrets),
    cause: "error",
    droppedLinked: 0,
    droppedOther: 0,
    durationMs: 0,
  };
}

// Resolves dist/graph-worker.js. When an explicit URL is provided (by the built
// library entry or a test hook), only that exact location is checked so missing
// worker files degrade visibly. In a direct TypeScript source run inside the
// monorepo, falls back to the built CLI dist copy when present.
function resolveWorkerUrl(explicit?: URL): URL | null {
  if (explicit !== undefined) {
    try {
      return existsSync(fileURLToPath(explicit)) ? explicit : null;
    } catch {
      return null;
    }
  }
  const beside = new URL("./graph-worker.js", import.meta.url);
  try {
    if (existsSync(fileURLToPath(beside))) return beside;
  } catch {
    // Non-file URL: cannot spawn from disk.
  }
  if (import.meta.url.endsWith(".ts")) {
    const monorepo = new URL("../../cli/dist/graph-worker.js", import.meta.url);
    try {
      if (existsSync(fileURLToPath(monorepo))) return monorepo;
    } catch {
      // Ignore invalid URL.
    }
  }
  return null;
}

// Inline prep path, used for the inline control test and as the explicit
// fallback when dist/graph-worker.js is missing or cannot start.
export async function runServerPrepInline(args: ServerPrepArgs, fallbackNote: string | null): Promise<PrepOutcome> {
  const { p, host, noGraph, snapshotDir, repoRoot, secrets, now } = args;
  const run = await buildGraphRun(p, host, noGraph);
  let impact = run.impact;
  if (run.graph) {
    try {
      const packet = await writePacket({
        root: snapshotDir,
        repoRoot,
        graph: run.graph,
        impact,
        baseSha: p.change.baseSha,
        secrets,
        ...(host.readBase ? { readBase: host.readBase } : {}),
      });
      impact = { ...impact, packet: packet.dir };
    } catch (error) {
      if (error instanceof PacketCollision || error instanceof PacketLeak) throw new OpenQodexError(error.message);
      throw error;
    }
  }
  let neighbourhood: Neighbourhood = { symbols: [], packetPath: null, partial: null, durationMs: 0 };
  try {
    neighbourhood = buildNeighbourhood({ change: p.change, snapshotDir, impact, secrets, now });
  } catch (error) {
    neighbourhood.partial = firstLine(error);
    neighbourhood.cause = "error";
  }
  return {
    impact,
    neighbourhood,
    notes: fallbackNote !== null ? [fallbackNote] : [],
    graph: run.graph,
    close: async () => {},
    kill: () => {},
  };
}

export async function runServerPrepInWorker(args: ServerPrepArgs): Promise<PrepOutcome> {
  if (args.hook?.inline === true) {
    return runServerPrepInline(args, null);
  }
  const explicitUrl = args.hook?.workerUrl ?? args.workerUrl;
  const resolved = resolveWorkerUrl(explicitUrl);
  if (resolved === null) {
    return runServerPrepInline(args, "The code graph ran on the main thread because dist/graph-worker.js was not found.");
  }
  const maxOldGenMb = args.hook?.workerMaxOldGenerationSizeMb ?? (args.p.config.graph.maxHeapMb + 256);
  let worker: Worker;
  try {
    worker = new Worker(resolved, {
      resourceLimits: { maxOldGenerationSizeMb: Math.max(16, maxOldGenMb) },
    });
  } catch (error) {
    return runServerPrepInline(args, `The code graph ran on the main thread because the worker could not start: ${firstLine(error)}`);
  }

  let started = false;
  let prepSettled = false;
  let closed = false;
  let timedOut = false;
  let workerError: Error | null = null;
  let nextQueryId = 1;
  const pendingQueries = new Map<number, (answer: Answer | null) => void>();

  const clearPendingQueries = () => {
    for (const resolve of pendingQueries.values()) resolve(null);
    pendingQueries.clear();
  };

  const remainingMs = Math.max(1, args.deadlineAt - Date.now());
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    closed = true;
    clearPendingQueries();
    void worker.terminate();
  }, remainingMs);

  const stopTimer = () => {
    clearTimeout(deadlineTimer);
  };

  const closeWorker = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    stopTimer();
    clearPendingQueries();
    try {
      await worker.terminate();
    } catch {
      // Worker already exited.
    }
  };

  const killWorker = (): void => {
    if (closed) return;
    closed = true;
    stopTimer();
    clearPendingQueries();
    try {
      void worker.terminate();
    } catch {
      // Worker already exited.
    }
  };

  const post = (msg: HostToWorker): void => {
    if (closed) return;
    try {
      worker.postMessage(msg);
    } catch {
      // Worker terminated while reply was in flight.
    }
  };

  const payload: ServerPrepRequest = {
    snapshotDir: args.snapshotDir,
    repoRoot: args.repoRoot,
    noGraph: args.noGraph,
    graphConfig: args.p.config.graph,
    change: serializeChange(args.p.change),
    secrets: args.secrets,
    redacted: args.redacted,
    ...(args.snapshotFiles !== undefined
      ? { snapshotFiles: args.snapshotFiles }
      : args.host.inventory
        ? { inventory: args.host.inventory(args.snapshotDir) }
        : {}),
  };

  const prepResult = await new Promise<
    | { ok: true; outcome: PrepOutcome }
    | { ok: false; kind: "startup-failed"; reason: string }
    | { ok: false; kind: "fatal"; error: Error }
  >((resolve) => {
    const finish = (
      res:
        | { ok: true; outcome: PrepOutcome }
        | { ok: false; kind: "startup-failed"; reason: string }
        | { ok: false; kind: "fatal"; error: Error },
    ) => {
      if (prepSettled) return;
      prepSettled = true;
      resolve(res);
    };

    worker.on("message", (msg: WorkerToHost) => {
      if (msg.type === "ready") {
        started = true;
        post({ type: "prep", payload });
        return;
      }
      if (msg.type === "progress") {
        args.host.onProgress(msg.line);
        return;
      }
      if (msg.type === "warn") {
        args.host.warn(msg.line);
        return;
      }
      if (msg.type === "read-base") {
        const read = args.host.readBase
          ? args.host.readBase(msg.path, msg.maxBytes)
          : showBlob(args.repoRoot, args.p.change.baseSha, msg.path, msg.maxBytes);
        void read.then(
          (buf) => {
            const data = buf === null ? null : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            post({ type: "read-base-reply", id: msg.id, data });
          },
          (error) => {
            post({ type: "read-base-reply", id: msg.id, data: null, error: firstLine(error) });
          },
        );
        return;
      }
      if (msg.type === "query-callers-reply") {
        const cb = pendingQueries.get(msg.id);
        if (cb) {
          pendingQueries.delete(msg.id);
          cb(msg.answer);
        }
        return;
      }
      if (msg.type === "fatal") {
        void closeWorker();
        const error = msg.kind === "error" ? new Error(msg.message) : new OpenQodexError(msg.message);
        finish({ ok: false, kind: "fatal", error });
        return;
      }
      if (msg.type === "prep-done") {
        if (!msg.hasGraph) {
          void closeWorker();
          finish({
            ok: true,
            outcome: {
              impact: msg.impact,
              neighbourhood: msg.neighbourhood,
              notes: [],
              graph: null,
              close: async () => {},
              kill: () => {},
            },
          });
          return;
        }
        // Keep the worker available for find_callers queries without holding
        // the process alive if anything leaks.
        worker.unref();
        const queryCallers = (symbol: string, file: string, limit: number): Promise<Answer | null> => {
          if (closed) return Promise.resolve(null);
          return new Promise<Answer | null>((done) => {
            const id = nextQueryId++;
            pendingQueries.set(id, done);
            post({ type: "query-callers", id, symbol, file, limit });
          });
        };
        finish({
          ok: true,
          outcome: {
            impact: msg.impact,
            neighbourhood: msg.neighbourhood,
            notes: [],
            queryCallers,
            graph: null,
            close: closeWorker,
            kill: killWorker,
          },
        });
      }
    });

    worker.on("error", (error) => {
      workerError = error instanceof Error ? error : new Error(String(error));
      clearPendingQueries();
      if (!prepSettled) {
        stopTimer();
        closed = true;
        if (!started && !timedOut) {
          finish({ ok: false, kind: "startup-failed", reason: firstLine(workerError) });
          return;
        }
        const reason = timedOut ? "the code graph worker timed out at the review deadline" : firstLine(workerError);
        args.host.warn(`openqodex: the code graph could not be built: ${reason}`);
        finish({
          ok: true,
          outcome: {
            impact: emptyImpact("failed", reason),
            neighbourhood: failedNeighbourhood(reason, args.secrets),
            notes: [],
            graph: null,
            close: async () => {},
            kill: () => {},
          },
        });
      } else {
        closed = true;
        stopTimer();
      }
    });

    worker.on("exit", (code) => {
      closed = true;
      stopTimer();
      clearPendingQueries();
      if (!prepSettled) {
        if (!started && !timedOut) {
          const reason = workerError ? firstLine(workerError) : `worker exited during startup (code ${code})`;
          finish({ ok: false, kind: "startup-failed", reason });
          return;
        }
        const reason = timedOut
          ? "the code graph worker timed out at the review deadline"
          : workerError
            ? firstLine(workerError)
            : `the code graph worker exited unexpectedly (code ${code})`;
        args.host.warn(`openqodex: the code graph could not be built: ${reason}`);
        finish({
          ok: true,
          outcome: {
            impact: emptyImpact("failed", reason),
            neighbourhood: failedNeighbourhood(reason, args.secrets),
            notes: [],
            graph: null,
            close: async () => {},
            kill: () => {},
          },
        });
      }
    });
  });

  if (prepResult.ok) return prepResult.outcome;
  if (prepResult.kind === "fatal") throw prepResult.error;
  return runServerPrepInline(args, `The code graph ran on the main thread because the worker could not start: ${prepResult.reason}`);
}
