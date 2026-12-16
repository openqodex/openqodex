#!/usr/bin/env node
// Offline loader, summary, and deterministic replay runner for saved verifier
// briefs and verdicts from a review run or benchmark run folder.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERIFIER_BRIEF_RE = /^verifier-[A-Za-z0-9._-]+\.md$/;
const IGNORED_DIRS = new Set([".git", "node_modules"]);

function walkRunDirs(rootDir, out = []) {
  const st = lstatSync(rootDir, { throwIfNoEntry: false });
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return out;
  const briefsDir = join(rootDir, "briefs");
  const briefsSt = lstatSync(briefsDir, { throwIfNoEntry: false });
  if (briefsSt?.isDirectory() && !briefsSt.isSymbolicLink()) {
    out.push(rootDir);
  }
  for (const entry of readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name === "briefs" || IGNORED_DIRS.has(entry.name)) continue;
    walkRunDirs(join(rootDir, entry.name), out);
  }
  return out;
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function parseBriefStats(text) {
  const candidatesIdx = text.indexOf("\n## Candidates to verify");
  const fileSection = candidatesIdx === -1 ? text : text.slice(0, candidatesIdx);
  const candidatesSection = candidatesIdx === -1 ? "" : text.slice(candidatesIdx);

  // Shown hunks appear as ### h<n> ... headings before the candidates section.
  const shownHunks = (fileSection.match(/^### h\d+\b/gm) ?? []).length;

  // Omitted hunks appear as "other changed ranges ..., not shown: a-b, c-d, and N more; read with your tools"
  // or multi-part headings "... (part N, lines X to Y, not shown; read with your tools)".
  let omittedHunks = 0;
  for (const line of fileSection.split("\n")) {
    const compact = /^other changed ranges [^:]+, not shown: (.+); read with your tools$/.exec(line.trim());
    if (compact) {
      let body = compact[1];
      const more = /, and (\d+) more$/.exec(body);
      if (more) {
        omittedHunks += Number(more[1]);
        body = body.slice(0, more.index);
      }
      const listed = body
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      omittedHunks += listed.length;
      continue;
    }
    if (/\(part \d+, lines \d+ to \d+, not shown; read with your tools\)$/.test(line.trim())) {
      omittedHunks += 1;
    }
  }

  const candidateIds = [];
  for (const match of candidatesSection.matchAll(/^### ([A-Za-z0-9:_-]+) \((?:finder|scanner)\)$/gm)) {
    candidateIds.push(match[1]);
  }

  return { shownHunks, omittedHunks, candidateIds };
}

function roleMatchesStem(role, stem) {
  return typeof role === "string" && role.replace(/:/g, "-") === stem;
}

export function loadSavedVerifyBatches(runDir) {
  const root = resolve(runDir);
  const dirs = walkRunDirs(root);
  const batches = [];
  for (const dir of dirs) {
    const briefsDir = join(dir, "briefs");
    const verdictsRaw = readJsonIfExists(join(dir, "verdicts.json"));
    const verdictsList = Array.isArray(verdictsRaw) ? verdictsRaw : [];
    const relDir = relative(root, dir) || ".";
    const files = readdirSync(briefsDir)
      .filter((name) => VERIFIER_BRIEF_RE.test(name))
      .sort((a, b) => a.localeCompare(b));
    for (const file of files) {
      const briefPath = join(briefsDir, file);
      const st = lstatSync(briefPath, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;
      const briefText = readFileSync(briefPath, "utf8");
      const stem = basename(file, ".md");
      const matchedVerdicts = verdictsList.filter((v) => roleMatchesStem(v?.by, stem));
      const role = matchedVerdicts[0]?.by ?? stem.replace(/-/g, ":");
      const stats = parseBriefStats(briefText);
      const candidateCount = stats.candidateIds.length > 0 ? stats.candidateIds.length : matchedVerdicts.length;
      const batchId = relDir === "." ? stem : `${relDir}/${stem}`;
      batches.push({
        id: batchId,
        runDir: relDir,
        role,
        file,
        briefPath,
        briefText,
        briefBytes: Buffer.byteLength(briefText, "utf8"),
        shownHunks: stats.shownHunks,
        omittedHunks: stats.omittedHunks,
        candidateIds: stats.candidateIds.length > 0 ? stats.candidateIds : matchedVerdicts.map((v) => v.id),
        candidateCount,
        verdicts: matchedVerdicts,
      });
    }
  }
  return batches;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarizeVerifyBatches(batches) {
  const list = Array.isArray(batches) ? batches : [];
  const bytes = list.map((b) => Number(b.briefBytes) || 0).sort((a, b) => a - b);
  const totalBriefBytes = bytes.reduce((n, v) => n + v, 0);
  const meanBriefBytes = list.length === 0 ? 0 : Math.round(totalBriefBytes / list.length);
  const p95BriefBytes = percentile(bytes, 95);
  const totalShownHunks = list.reduce((n, b) => n + (Number(b.shownHunks) || 0), 0);
  const totalOmittedHunks = list.reduce((n, b) => n + (Number(b.omittedHunks) || 0), 0);
  const totalCandidates = list.reduce((n, b) => n + (Number(b.candidateCount) || 0), 0);
  const occupancyDistribution = {};
  for (const b of list) {
    const key = String(Number(b.candidateCount) || 0);
    occupancyDistribution[key] = (occupancyDistribution[key] ?? 0) + 1;
  }
  return {
    batchCount: list.length,
    totalBriefBytes,
    meanBriefBytes,
    p95BriefBytes,
    totalShownHunks,
    totalOmittedHunks,
    totalCandidates,
    occupancyDistribution,
  };
}

export async function replayVerifyBatches(batches, runBatch) {
  const list = Array.isArray(batches) ? batches : [];
  let totalCompared = 0;
  let same = 0;
  let flippedToConfirmed = 0;
  let flippedToRefuted = 0;
  let flippedToUnresolved = 0;
  const errors = [];
  const diffs = [];

  for (const batch of list) {
    let response;
    try {
      response = await runBatch(batch);
    } catch (error) {
      errors.push({
        batchId: batch.id,
        role: batch.role,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const replayedList = Array.isArray(response)
      ? response
      : Array.isArray(response?.verdicts)
        ? response.verdicts
        : null;
    if (replayedList === null) {
      errors.push({
        batchId: batch.id,
        role: batch.role,
        message: "replay runner returned no verdicts array",
      });
      continue;
    }
    const byId = new Map();
    for (const item of replayedList) {
      if (item && typeof item.id === "string" && typeof item.verdict === "string") {
        byId.set(item.id, item.verdict);
      }
    }
    for (const saved of batch.verdicts ?? []) {
      if (!saved || typeof saved.id !== "string" || typeof saved.verdict !== "string") continue;
      const after = byId.get(saved.id);
      if (after === undefined) {
        errors.push({
          batchId: batch.id,
          role: batch.role,
          message: `missing replayed verdict for candidate ${saved.id}`,
        });
        continue;
      }
      totalCompared += 1;
      if (after === saved.verdict) {
        same += 1;
        continue;
      }
      diffs.push({
        batchId: batch.id,
        role: batch.role,
        candidateId: saved.id,
        before: saved.verdict,
        after,
      });
      if (after === "confirmed") flippedToConfirmed += 1;
      else if (after === "refuted") flippedToRefuted += 1;
      else if (after === "unresolved") flippedToUnresolved += 1;
    }
  }

  return {
    totalCompared,
    same,
    flippedToConfirmed,
    flippedToRefuted,
    flippedToUnresolved,
    errors,
    diffs,
  };
}

function renderSummaryText(summary) {
  const dist = Object.entries(summary.occupancyDistribution)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([k, v]) => `${k} candidates: ${v} batches`)
    .join(", ");
  return [
    `Verifier batches: ${summary.batchCount}`,
    `Total brief bytes: ${summary.totalBriefBytes.toLocaleString("en-US")}`,
    `Mean brief bytes: ${summary.meanBriefBytes.toLocaleString("en-US")}`,
    `P95 brief bytes: ${summary.p95BriefBytes.toLocaleString("en-US")}`,
    `Shown hunks: ${summary.totalShownHunks}, omitted hunks: ${summary.totalOmittedHunks}`,
    `Total candidates: ${summary.totalCandidates}`,
    `Batch occupancy: ${dist || "none"}`,
  ].join("\n");
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const target = args.find((a) => !a.startsWith("-"));
  if (!target) {
    process.stderr.write("Usage: node benchmark/lib/verify-replay.mjs <run-dir> [--json]\n");
    process.exit(2);
  }
  const batches = loadSavedVerifyBatches(target);
  const summary = summarizeVerifyBatches(batches);
  process.stdout.write(asJson ? `${JSON.stringify(summary, null, 2)}\n` : `${renderSummaryText(summary)}\n`);
}
