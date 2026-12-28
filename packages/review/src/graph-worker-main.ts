// Worker thread body for server-profile prep: builds the code graph, computes
// impact, writes graph packet files into the snapshot, builds the neighbourhood
// packet, and answers find_callers queries over MessagePort without ever
// returning the full Graph object to the host heap.
import { parentPort } from "node:worker_threads";
import type { ImpactSummary } from "@openqodex/core";
import { API_VERSION, PacketCollision, PacketLeak, buildGraph, detectImpact, emptyImpact, isManifest, langOf, query, writePacket } from "@openqodex/graph";
import type { Graph, ListedFile } from "@openqodex/graph";
import { snapshotInventory } from "./materialize.js";
import { buildNeighbourhood } from "./neighbourhood.js";
import type { Neighbourhood } from "./neighbourhood.js";
import { deserializeChange } from "./prep-thread.js";
import type { HostToWorker, ServerPrepRequest, WorkerToHost } from "./prep-thread.js";
import { redactStored } from "./redact.js";
import { clearLineIndexes } from "./snapshot.js";

const firstLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "unknown error";

const isGraph = (g: Graph | ImpactSummary): g is Graph => "nodes" in g;

export function runGraphWorker(): void {
  const port = parentPort;
  if (port === null) throw new Error("graph-worker must run inside a worker thread");

  const post = (msg: WorkerToHost): void => {
    port.postMessage(msg);
  };

  let nextReadId = 1;
  const pendingReads = new Map<number, { resolve: (buf: Buffer | null) => void; reject: (err: Error) => void }>();
  let heldGraph: Graph | null = null;

  const readBaseRpc = (path: string, maxBytes: number): Promise<Buffer | null> =>
    new Promise((resolve, reject) => {
      const id = nextReadId++;
      pendingReads.set(id, { resolve, reject });
      post({ type: "read-base", id, path, maxBytes });
    });

  const handlePrep = async (payload: ServerPrepRequest): Promise<void> => {
    const change = deserializeChange(payload.change);
    const relevant = (path: string | null) => path !== null && (langOf(path) !== null || isManifest(path));

    let built: Graph | ImpactSummary;
    if (payload.noGraph) {
      built = emptyImpact("off", "--no-graph was given");
    } else if (!payload.graphConfig.enabled) {
      built = emptyImpact("off", "graph.enabled is false in the config");
    } else if (!change.files.some((f) => relevant(f.path) || relevant(f.oldPath))) {
      built = emptyImpact("skipped", "no changed file is TypeScript, JavaScript, Python, Go, Ruby or Java code or a manifest");
    } else {
      let inventory: ListedFile[] | undefined;
      if (payload.snapshotFiles !== undefined) {
        if (!payload.redacted && payload.snapshotFiles.every((f) => f.blob.length === 40)) {
          inventory = payload.snapshotFiles.map((f) => ({ path: f.path, blob: f.blob }));
        } else {
          inventory = snapshotInventory({ tree: payload.snapshotDir, files: [...payload.snapshotFiles] });
        }
      } else if (payload.inventory !== undefined) {
        inventory = [...payload.inventory];
      }
      try {
        built = await buildGraph({
          repoRoot: payload.snapshotDir,
          store: null,
          capture: null,
          files: change.changedPaths,
          budgetMs: payload.graphConfig.budgetMs,
          maxFiles: payload.graphConfig.maxFiles,
          maxFileBytes: payload.graphConfig.maxFileBytes,
          maxHeapMb: payload.graphConfig.maxHeapMb,
          onProgress: (line) => post({ type: "progress", line }),
          base: { sha: change.baseSha, files: change.files, coverage: change.coverage, read: readBaseRpc },
          ...(inventory !== undefined ? { inventory } : {}),
        });
      } catch (error) {
        const reason = firstLine(error);
        post({ type: "warn", line: `openqodex: the code graph could not be built: ${reason}` });
        built = emptyImpact("failed", reason);
      }
    }

    let graph: Graph | null = null;
    let impact: ImpactSummary;
    if (isGraph(built)) {
      graph = built;
      impact = redactStored(detectImpact(graph, change), payload.secrets);
      try {
        const packet = await writePacket({
          root: payload.snapshotDir,
          repoRoot: payload.repoRoot,
          graph,
          impact,
          baseSha: change.baseSha,
          secrets: payload.secrets,
          readBase: readBaseRpc,
        });
        impact = { ...impact, packet: packet.dir };
      } catch (error) {
        if (error instanceof PacketCollision) {
          post({ type: "fatal", kind: "packet-collision", message: error.message });
          port.close();
          return;
        }
        if (error instanceof PacketLeak) {
          post({ type: "fatal", kind: "packet-leak", message: error.message });
          port.close();
          return;
        }
        post({ type: "fatal", kind: "error", message: error instanceof Error ? error.message : String(error) });
        port.close();
        return;
      }
    } else {
      impact = built;
    }

    let neighbourhood: Neighbourhood = { symbols: [], packetPath: null, partial: null, durationMs: 0 };
    try {
      neighbourhood = buildNeighbourhood({ change, snapshotDir: payload.snapshotDir, impact, secrets: payload.secrets });
    } catch (error) {
      neighbourhood.partial = firstLine(error);
      neighbourhood.cause = "error";
    } finally {
      clearLineIndexes(payload.snapshotDir);
    }

    heldGraph = graph;
    post({ type: "prep-done", impact, neighbourhood, hasGraph: heldGraph !== null });
    if (heldGraph === null) port.close();
  };

  port.on("message", (msg: HostToWorker) => {
    if (msg.type === "read-base-reply") {
      const pending = pendingReads.get(msg.id);
      if (!pending) return;
      pendingReads.delete(msg.id);
      if (msg.error !== undefined) pending.reject(new Error(msg.error));
      else pending.resolve(msg.data === null ? null : Buffer.from(msg.data));
      return;
    }
    if (msg.type === "prep") {
      void handlePrep(msg.payload).catch((error) => {
        post({ type: "fatal", kind: "error", message: error instanceof Error ? error.message : String(error) });
        port.close();
      });
      return;
    }
    if (msg.type === "query-callers") {
      if (heldGraph === null) {
        post({ type: "query-callers-reply", id: msg.id, answer: null });
        return;
      }
      const answer = query(
        { graph: heldGraph, generation: heldGraph.status.generation, treeSha: null, builtAt: null, laterEditsKnown: false },
        { apiVersion: API_VERSION, kind: "callers", target: { name: msg.symbol, file: msg.file }, depth: 1, limit: msg.limit },
      );
      post({ type: "query-callers-reply", id: msg.id, answer });
      return;
    }
    if (msg.type === "close") {
      heldGraph = null;
      port.close();
    }
  });

  post({ type: "ready" });
}
