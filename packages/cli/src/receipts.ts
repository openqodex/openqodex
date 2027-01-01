// The record the push hooks trust: one gate receipt per reviewed change, in
// the developer's own OpenQodex home, never in the repository. A branch can
// carry files under .openqodex/ (a force-added latest.json and report for
// its own commits); it cannot write here. Only `review` (at the end of a run
// of the developer's own change) and `review --finalize` (a legacy record)
// write it; the hooks only read it.
//
//   <home>/receipts/<repo id>/<change id>.json   one per reviewed change
//   <home>/receipts/<repo id>/latest.json        the newest, for its base
//   <home>/runs/<repo id>/<run id>.json          one per `review --agent` run
//   <home>/last-review/<repo id>/last-review.json  the run `openqodex findings` reads
//
// A run record binds a legacy run (`review --agent`, then `review
// --finalize`) to this machine: the change id, the config and instructions
// hashes, and the sha256 of each run file `review --agent` wrote. Finalize
// writes a receipt only for a run whose files, change, config and
// instructions still match it, so a branch that carries a run folder of its
// own gets no receipt.
//
// The repo id is the sha256 of the repository's real root path. Folders are
// made 0700, files 0600, each written through the home guard
// (guarded-fs.ts): a temporary file renamed into place, in a folder that
// lies, by identity, under OpenQodex's home, with no link anywhere on the
// way. Each is read through the same guard: a record folder or file that is
// a link, one too large, or not a receipt reads as no record.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { GateReceipt, Report } from "@openqodex/core";
import { closeWider, isRepoState, readFileBounded, readRepoFile } from "@openqodex/core";
import type { StagedCheckpointData } from "@openqodex/review";
import { homeGuard, type Guard } from "./agents/guarded-fs.js";

const MAX_BYTES = 64 * 1024;
const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
const MAX_REPORT_BYTES = 32 * 1024 * 1024;
const KEEP_MS = 30 * 24 * 3600_000;
const ID = /^([0-9a-f]{64}|latest)$/;
const HEX_KEY = /^[0-9a-f]{64}$/;
const RUN_ID = /^\d{8}-\d{6}-[0-9a-f]{12}(?:-\d+)?$/;

export type RunRecord = {
  version: 1;
  change_id: string;
  config_hash: string;
  instructions_hash: string | null;
  manifest_sha256: string;
  scan_sha256: string;
  candidates_sha256: string;
  run_sha256: string;
  // display.json, the code report.html shows; absent in records written
  // before it existed. Finalize shows the code only when it still matches.
  display_sha256?: string;
  written_at: string;
};

function repoId(repoRoot: string): string {
  let real = repoRoot;
  try {
    real = realpathSync(repoRoot);
  } catch {
    // compared as given
  }
  return createHash("sha256").update(real).digest("hex");
}

function receiptsDir(home: string): string {
  return join(home, "receipts");
}

export function homeReceiptPath(home: string, repoRoot: string, changeId: string): string {
  return join(receiptsDir(home), repoId(repoRoot), `${changeId}.json`);
}

// Each named file written 0600 into <home>/<kind>/<repo id>/. A link
// anywhere on the way, the file itself included, is refused, and so is a
// path that leads outside OpenQodex's home.
function writeRecord(home: string, kind: string, repoRoot: string, names: string[], value: unknown): void {
  const guard = homeGuard(home, true);
  const dir = join(home, kind, repoId(repoRoot));
  const text = `${JSON.stringify(value, null, 2)}\n`;
  for (const name of names) guard.write(join(dir, name), text, { mode: 0o600, folderMode: 0o700, wider: closeWider(guard, home) });
}

// The parsed file, or null when it is not a regular file within the cap.
// Read through the strict home guard that writes it (guarded-fs.ts): the
// folder it lies in must be, by identity, under OpenQodex's home with no
// link on the way, so a record folder that is a link (into a repository, or
// to another folder of the home) is no record; and the file is read through
// a handle opened without following a link and checked to be the file
// walked to.
function readRecord(home: string, path: string): unknown {
  try {
    const buf = homeGuard(home, true).read(path, MAX_BYTES);
    return buf === null ? null : (JSON.parse(buf.toString("utf8")) as unknown);
  } catch {
    return null;
  }
}

export function writeHomeReceipt(home: string, repoRoot: string, receipt: GateReceipt): void {
  if (!ID.test(receipt.change_id)) throw new Error("a receipt needs a full change id");
  let toWrite = receipt;
  if (toWrite.reviewed_entries !== undefined && Buffer.byteLength(`${JSON.stringify(toWrite, null, 2)}\n`, "utf8") > MAX_BYTES) {
    const { reviewed_entries: _omitted, ...trimmed } = toWrite;
    toWrite = trimmed;
  }
  writeRecord(home, "receipts", repoRoot, [`${toWrite.change_id}.json`, "latest.json"], toWrite);
}

// The last review of a repository run on this machine, of any kind (the
// developer's change, a branch or pull request, the whole repository, a
// two-step review): its run folder, absolute (`dir`, to read, and `shown`,
// redacted, to print), its change id, and the sha256 of the report.json it
// wrote. `openqodex findings` prints that report.json only while its text
// still has that hash: the record vouches for the content, not only the
// folder, which a branch can carry files into. It never reads the newest
// folder under .openqodex/reviews/, which a branch can plant with any name.
//
//   <home>/last-review/<repo id>/last-review.json
export type LastReview = {
  version: 2;
  dir: string;
  shown: string;
  change_id: string;
  report_sha256: string;
  written_at: string;
  policy_hash?: string;
  tool_version?: string;
  verdict?: "passed" | "blocked" | "incomplete";
  base?: string | null;
  scope?: string;
  intent_hash?: string | null;
};

const LAST_REVIEW_KIND = "last-review";
const LAST_REVIEW = "last-review.json";
const CHECKPOINT_KIND = "checkpoints";
// The record folders pruning keeps to 30 days.
const PRUNED = ["receipts", "runs", LAST_REVIEW_KIND, CHECKPOINT_KIND];

export function writeHomeLastReview(
  home: string,
  repoRoot: string,
  run: {
    dir: string;
    shown: string;
    changeId: string;
    reportSha256: string;
    policyHash?: string;
    toolVersion?: string;
    verdict?: "passed" | "blocked" | "incomplete";
    base?: string | null;
    scope?: string;
    intentHash?: string | null;
  },
): void {
  const record: LastReview = {
    version: 2,
    dir: run.dir,
    shown: run.shown,
    change_id: run.changeId,
    report_sha256: run.reportSha256,
    written_at: new Date().toISOString(),
    ...(run.policyHash !== undefined ? { policy_hash: run.policyHash } : {}),
    ...(run.toolVersion !== undefined ? { tool_version: run.toolVersion } : {}),
    ...(run.verdict !== undefined ? { verdict: run.verdict } : {}),
    ...(run.base !== undefined ? { base: run.base } : {}),
    ...(run.scope !== undefined ? { scope: run.scope } : {}),
    ...(run.intentHash !== undefined ? { intent_hash: run.intentHash } : {}),
  };
  writeRecord(home, LAST_REVIEW_KIND, repoRoot, [LAST_REVIEW], record);
}

// The record, or null when there is none. One in another shape (a record of
// an earlier version, with no report hash) reads as `unverified`.
export function readHomeLastReview(home: string, repoRoot: string): LastReview | "unverified" | null {
  const value = readRecord(home, join(home, LAST_REVIEW_KIND, repoId(repoRoot), LAST_REVIEW)) as Partial<LastReview> | null;
  if (value === null) return null;
  const ok =
    value.version === 2 &&
    typeof value.dir === "string" &&
    typeof value.shown === "string" &&
    typeof value.change_id === "string" &&
    typeof value.report_sha256 === "string" &&
    HEX_KEY.test(value.report_sha256) &&
    (value.policy_hash === undefined || typeof value.policy_hash === "string") &&
    (value.tool_version === undefined || typeof value.tool_version === "string") &&
    (value.verdict === undefined || value.verdict === "passed" || value.verdict === "blocked" || value.verdict === "incomplete") &&
    (value.base === undefined || value.base === null || typeof value.base === "string") &&
    (value.scope === undefined || typeof value.scope === "string") &&
    (value.intent_hash === undefined || value.intent_hash === null || typeof value.intent_hash === "string");
  return ok ? (value as LastReview) : "unverified";
}

// Reads the last review's report.json only when the home record is verified,
// the file is read without symlink traversal within the byte cap, its sha256
// matches the recorded hash, and its parsed shape matches a review report.
export function readVerifiedLastReport(home: string, repoRoot: string): { last: LastReview; report: Report } | null {
  const last = readHomeLastReview(home, repoRoot);
  if (last === null || last === "unverified") return null;
  const path = join(last.dir, "report.json");
  let text: string | null = null;
  try {
    text = isRepoState(repoRoot, path) !== null
      ? readRepoFile(repoRoot, path, MAX_REPORT_BYTES)
      : readFileBounded(path, MAX_REPORT_BYTES, "", path, true);
  } catch {
    return null;
  }
  if (text === null) return null;
  if (createHash("sha256").update(text, "utf8").digest("hex") !== last.report_sha256) return null;
  try {
    const report = JSON.parse(text) as Report;
    if (
      report === null ||
      typeof report !== "object" ||
      report.kind !== "review" ||
      report.change_id !== last.change_id ||
      !Array.isArray(report.findings) ||
      (report.observations !== undefined && !Array.isArray(report.observations)) ||
      (report.possible !== undefined && !Array.isArray(report.possible)) ||
      (report.pre_existing !== undefined && !Array.isArray(report.pre_existing))
    ) {
      return null;
    }
    return { last, report };
  } catch {
    return null;
  }
}

export function homeCheckpointPath(home: string, repoRoot: string, key: string): string {
  return join(home, CHECKPOINT_KIND, repoId(repoRoot), `${key}.json`);
}

function isValidCheckpointReviewer(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.driver === "string" &&
    (r.version === undefined || r.version === null || typeof r.version === "string") &&
    (r.model === undefined || r.model === null || typeof r.model === "string") &&
    (r.effort === undefined || r.effort === null || typeof r.effort === "string")
  );
}

export function readHomeCheckpoint(home: string, repoRoot: string, key: string): StagedCheckpointData | null {
  if (!HEX_KEY.test(key)) return null;
  try {
    const buf = homeGuard(home, true).read(homeCheckpointPath(home, repoRoot, key), MAX_CHECKPOINT_BYTES);
    if (buf === null) return null;
    const value = JSON.parse(buf.toString("utf8")) as Partial<StagedCheckpointData> | null;
    if (
      value === null ||
      typeof value !== "object" ||
      value.version !== 2 ||
      (value.changeId !== undefined && typeof value.changeId !== "string") ||
      (value.reviewer !== undefined && !isValidCheckpointReviewer(value.reviewer)) ||
      !Array.isArray(value.finders) ||
      !Array.isArray(value.verifiers)
    ) {
      return null;
    }
    return value as StagedCheckpointData;
  } catch {
    return null;
  }
}

export function writeHomeCheckpoint(home: string, repoRoot: string, key: string, data: StagedCheckpointData): boolean {
  if (!HEX_KEY.test(key)) throw new Error("a checkpoint needs a 64-hex key");
  const text = `${JSON.stringify(data)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_CHECKPOINT_BYTES) return false;
  try {
    const guard = homeGuard(home, true);
    guard.write(homeCheckpointPath(home, repoRoot, key), text, {
      mode: 0o600,
      folderMode: 0o700,
      wider: closeWider(guard, home),
    });
    return true;
  } catch {
    return false;
  }
}

export function deleteHomeCheckpoint(home: string, repoRoot: string, key: string): void {
  if (!HEX_KEY.test(key)) return;
  try {
    homeGuard(home, true).remove(homeCheckpointPath(home, repoRoot, key));
  } catch {
    // Missing or unreadable checkpoint is ignored on cleanup.
  }
}

export function homeRunPath(home: string, repoRoot: string, runId: string): string {
  return join(home, "runs", repoId(repoRoot), `${runId}.json`);
}

export function writeHomeRun(home: string, repoRoot: string, runId: string, run: RunRecord): void {
  if (!RUN_ID.test(runId) || !ID.test(run.change_id)) throw new Error("a run record needs a run name and a full change id");
  writeRecord(home, "runs", repoRoot, [`${runId}.json`], run);
}

// The run record of `runId`, or null.
export function readHomeRun(home: string, repoRoot: string, runId: string): RunRecord | null {
  if (!RUN_ID.test(runId)) return null;
  const value = readRecord(home, homeRunPath(home, repoRoot, runId)) as Partial<RunRecord> | null;
  const text = ["change_id", "config_hash", "manifest_sha256", "scan_sha256", "candidates_sha256", "run_sha256"] as const;
  const ok = value !== null && value.version === 1 && text.every((k) => typeof value[k] === "string") && (value.instructions_hash === null || typeof value.instructions_hash === "string");
  return ok ? (value as RunRecord) : null;
}

const SEVERITIES = new Set(["critical", "major", "minor", "nitpick", "info"]);

function isReviewedEntry(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.path === "string" &&
    typeof e.mode === "string" &&
    (e.blob === null || typeof e.blob === "string") &&
    (e.untracked === undefined || typeof e.untracked === "boolean") &&
    (e.excluded === undefined || typeof e.excluded === "boolean") &&
    (e.max_severity === undefined || e.max_severity === null || (typeof e.max_severity === "string" && SEVERITIES.has(e.max_severity)))
  );
}

function isSwitchedReviewer(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.to === "string" &&
    Array.isArray(s.from) &&
    s.from.every((e) => typeof e === "object" && e !== null && !Array.isArray(e) && (typeof (e as Record<string, unknown>).tool === "string" || typeof (e as Record<string, unknown>).provider === "string")) &&
    Array.isArray(s.reasons) &&
    s.reasons.every((r) => typeof r === "string")
  );
}

// The receipt of `changeId` ("latest" for the newest), or null.
export function readHomeReceipt(home: string, repoRoot: string, changeId: string): GateReceipt | null {
  if (!ID.test(changeId)) return null;
  const value = readRecord(home, homeReceiptPath(home, repoRoot, changeId)) as Partial<GateReceipt> | null;
  const ok =
    value !== null &&
    value.version === 1 &&
    typeof value.change_id === "string" &&
    (changeId === "latest" || value.change_id === changeId) &&
    (value.kind === "complete" || value.kind === "incomplete" || value.kind === "legacy") &&
    typeof value.report === "string" &&
    (value.html === undefined || typeof value.html === "string") &&
    (value.mode === undefined || value.mode === "one-step" || value.mode === "staged") &&
    (value.policy_hash === undefined || typeof value.policy_hash === "string") &&
    (value.tool_version === undefined || typeof value.tool_version === "string") &&
    (value.reviewed_entries === undefined || (Array.isArray(value.reviewed_entries) && value.reviewed_entries.every(isReviewedEntry))) &&
    (value.switched === undefined || isSwitchedReviewer(value.switched)) &&
    typeof value.base?.sha === "string" &&
    typeof value.base?.ref === "string";
  return ok ? (value as GateReceipt) : null;
}

// The newest `limit` receipts of this repository, newest first by the time
// each file was written. `latest.json` is left out, since it repeats one of
// them. A folder that is a link, or a file that is not a receipt, reads as
// none.
export function readHomeReceipts(home: string, repoRoot: string, limit: number): GateReceipt[] {
  const dir = join(receiptsDir(home), repoId(repoRoot));
  const named: { id: string; mtime: number }[] = [];
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return [];
    for (const name of readdirSync(dir)) {
      const id = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
      if (id === "latest" || !ID.test(id)) continue;
      try {
        named.push({ id, mtime: lstatSync(join(dir, name)).mtimeMs });
      } catch {
        // removed meanwhile
      }
    }
  } catch {
    return [];
  }
  named.sort((a, b) => b.mtime - a.mtime);
  const out: GateReceipt[] = [];
  for (const { id } of named.slice(0, limit)) {
    const receipt = readHomeReceipt(home, repoRoot, id);
    if (receipt !== null) out.push(receipt);
  }
  return out;
}

// Removes receipts and run records not written for 30 days, and repo
// folders left empty. Run by init, the foreground update and every review,
// never by a hook. Each removal goes through the guard (guarded-fs.ts): it
// never follows a link and removes only under OpenQodex's home, by identity.
export function pruneHomeReceipts(home: string, now = Date.now(), guard: Guard = homeGuard(home)): void {
  for (const kind of PRUNED) pruneFolder(join(home, kind), now, guard);
}

// Removes records older than 30 days for one repository only, and its folder
// when left empty. Neither the kind folder nor the repository folder may be
// a symbolic link.
export function pruneRepoHomeReceipts(home: string, repoRoot: string, now = Date.now(), guard: Guard = homeGuard(home)): void {
  const id = repoId(repoRoot);
  for (const kind of PRUNED) {
    const root = join(home, kind);
    const dir = join(root, id);
    try {
      const rootSt = lstatSync(root, { throwIfNoEntry: false });
      if (!rootSt?.isDirectory() || rootSt.isSymbolicLink()) continue;
      const dirSt = lstatSync(dir, { throwIfNoEntry: false });
      if (!dirSt?.isDirectory() || dirSt.isSymbolicLink()) continue;
      pruneRepoDir(dir, now, guard);
    } catch {
      // a folder that cannot be read, or a removal refused, is left alone
    }
  }
}

// The repo folders of receipts and run records, as pruning sees them; a
// folder or root that is a link is not one.
function repoFolders(root: string): string[] {
  try {
    if (!lstatSync(root).isDirectory()) return [];
    return readdirSync(root)
      .map((repo) => join(root, repo))
      .filter((dir) => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true);
  } catch {
    return [];
  }
}

// The receipts and run records pruneHomeReceipts would remove now.
export function staleReceipts(home: string, now = Date.now()): string[] {
  return PRUNED
    .flatMap((kind) => repoFolders(join(home, kind)))
    .flatMap((dir) => {
      try {
        return readdirSync(dir)
          .map((name) => join(dir, name))
          .filter((path) => now - lstatSync(path).mtimeMs > KEEP_MS);
      } catch {
        return [];
      }
    });
}

function pruneRepoDir(dir: string, now: number, guard: Guard): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (now - st.mtimeMs > KEEP_MS) guard.remove(path);
  }
  if (readdirSync(dir).length === 0) guard.removeEmptyFolder(dir);
}

function pruneFolder(root: string, now: number, guard: Guard): void {
  for (const dir of repoFolders(root)) {
    try {
      pruneRepoDir(dir, now, guard);
    } catch {
      // a folder that cannot be read, or a removal refused, is left alone
    }
  }
}
