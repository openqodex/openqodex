#!/usr/bin/env node
// Read-only run diagnostics ($0 model spend): joins saved run artifacts
// (report.json, verdicts.json, reviewer.json, usage.json, sample.json) and
// optional Martian evaluation files (candidates.json, evaluation.json) into
// four tables:
//   1. Per-stage attrition funnel
//   2. Role-level cost and timing breakdown (model work separated from wall time)
//   3. Martian claim-splitting and FP breakdown
//   4. Paired per-PR diff when --against <baseline-run-dir> is given
//
// Usage:
//   node benchmark/diagnostics.mjs <run-dir> [--martian-eval <dir>]
//        [--against <baseline-run-dir>] [--baseline-martian-eval <dir>] [--json]
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { boardToolName } from "./lib/martian-board.mjs";
import { attemptOf, findingId, reviewPopulation, shownFindings } from "./lib/score.mjs";

const readJsonOr = (path, fallback = null, onError = null) => {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    onError?.(path, error);
    return fallback;
  }
};
const subdirs = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() : []);
const reviewerOf = (config) => String(config ?? "").replace(/-graph-(on|off)$/, "");

const fmtInt = (n) => (Number.isFinite(n) ? String(n) : "-");
const fmtMs = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : "-");
const fmtUsd = (usd) => (Number.isFinite(usd) ? `$${usd.toFixed(4)}` : "unknown");
const fmtRoleCost = (r) => {
  if (Number.isFinite(r.costUsd)) return fmtUsd(r.costUsd);
  if (Number.isFinite(r.costPartialUsd) && r.costUnknown > 0) return `>= ${fmtUsd(r.costPartialUsd)} (${r.costUnknown} unknown)`;
  if (r.costUnknown > 0) return `unknown (${r.costUnknown})`;
  return "unknown";
};
const fmtRatio = (r) => (Number.isFinite(r) ? r.toFixed(2) : "-");
const fmtSigned = (n) => (!Number.isFinite(n) ? "-" : n > 0 ? `+${n}` : String(n));

function renderTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? "").length)));
  const line = (cols) => cols.map((c, i) => String(c ?? "").padEnd(widths[i])).join(" | ");
  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  return [line(headers), sep, ...rows.map(line)].join("\n");
}

/** Classifies a staged reviewer role or usage call into finder, verifier, assembly, or other. */
export function roleBucket(role, purpose = null) {
  const r = typeof role === "string" ? role : "";
  if (/:assembly\d+(?::retry\d+)?$/.test(r) || r.startsWith("assembly")) return "assembly";
  if (r.startsWith("finder") || purpose === "find") return "finder";
  if (r.startsWith("verifier") || purpose === "verify") return "verifier";
  return "other";
}

function modelOfSample(manifest, job, row) {
  if (typeof row?.servedModel === "string" && row.servedModel !== "") return row.servedModel;
  if (Array.isArray(row?.servedModels) && row.servedModels.length === 1) return row.servedModels[0];
  if (typeof row?.model === "string" && row.model !== "") return row.model;
  const rev = reviewerOf(job.config);
  const m = manifest.reviewers?.[rev]?.model ?? manifest.reviewers?.[rev]?.requestedModel ?? null;
  return typeof m === "string" && m !== "" ? m : "unknown";
}

/** Reads a saved run folder without writing anything. */
export function loadRunDiagnostics(folder) {
  const dir = resolve(folder);
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) throw new Error(`${dir} has no manifest.json; it is not a benchmark run`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const unreadable = [];
  const noteUnreadable = (filePath) => unreadable.push(filePath);
  const attempts = [];
  for (const c of subdirs(join(dir, "samples"))) {
    for (const config of subdirs(join(dir, "samples", c))) {
      for (const n of subdirs(join(dir, "samples", c, config))) {
        const which = attemptOf(n);
        if (which === null) continue;
        const attemptDir = join(dir, "samples", c, config, n);
        const reportDir = join(attemptDir, "report");
        attempts.push({
          case: c,
          config,
          ...which,
          dir: attemptDir,
          row: readJsonOr(join(attemptDir, "sample.json"), null, noteUnreadable),
          report: readJsonOr(join(reportDir, "report.json"), null, noteUnreadable),
          verdicts: readJsonOr(join(reportDir, "verdicts.json"), null, noteUnreadable),
          reviewer: readJsonOr(join(reportDir, "reviewer.json"), null, noteUnreadable),
          usage: readJsonOr(join(reportDir, "usage.json"), null, noteUnreadable) ?? readJsonOr(join(attemptDir, "usage.json"), null, noteUnreadable),
          scan: readJsonOr(join(reportDir, "scan.json"), null, noteUnreadable),
        });
      }
    }
  }
  const pop = reviewPopulation(manifest, attempts);
  const jobs = pop.jobs.map((j) => {
    const first = j.first;
    const caseHash = manifest.caseHashes?.[j.case] ?? (j.caseId.includes("@") ? j.caseId.slice(j.caseId.lastIndexOf("@") + 1) : null);
    const report = j.health.ok ? (first?.report ?? null) : null;
    const shown = report ? shownFindings(report) : [];
    const findings = shown.map((f, index) => ({
      findingId: findingId(j.caseId, f),
      caseId: j.caseId,
      case: j.case,
      config: j.config,
      repeat: j.repeat,
      index,
      tier: f.tier ?? "finding",
      origin: f.origin ?? "unknown",
      severity: f.severity ?? "unknown",
      title: f.title ?? "",
    }));
    let tool = null;
    try { tool = boardToolName(j.config, j.repeat); } catch { tool = `${j.config}-r${j.repeat}`; }
    return {
      ...j,
      tool,
      caseHash,
      model: modelOfSample(manifest, j, first?.row ?? null),
      findings,
    };
  });
  return { dir, runId: manifest.runId ?? basename(dir), manifest, jobs, problems: pop.problems, unreadable };
}

/** Table 1: per-stage attrition funnel grouped by configuration. */
export function computeFunnel(run) {
  const configs = [...new Set(run.jobs.map((j) => j.config))].sort();
  const empty = (config) => ({
    config,
    planned: 0,
    healthy: 0,
    complete: 0,
    scannerCandidates: 0,
    finderCandidates: 0,
    preVerifyFolded: 0,
    sentToVerifier: 0,
    verifierConfirmed: 0,
    verifierRefuted: 0,
    verifierDuplicate: 0,
    verifierUnresolved: 0,
    verifierUnverified: 0,
    shownFindings: 0,
    shownObservations: 0,
    shownPossible: 0,
    lowConfidence: 0,
    shownTotal: 0,
  });
  const byConfig = Object.fromEntries(configs.map((c) => [c, empty(c)]));
  for (const job of run.jobs) {
    const row = byConfig[job.config];
    row.planned++;
    if (!job.health.ok || job.first === null) continue;
    row.healthy++;
    const report = job.first.report;
    if (report?.completion?.status === "complete") row.complete++;
    const verdicts = Array.isArray(job.first.verdicts) ? job.first.verdicts : null;
    if (verdicts !== null) {
      for (const v of verdicts) {
        if (v.kind === "scanner") row.scannerCandidates++;
        else if (v.kind === "finder") row.finderCandidates++;
        if (v.by === null && v.verdict === null && v.folded_into !== null) {
          row.preVerifyFolded++;
          continue;
        }
        row.sentToVerifier++;
        if (v.verdict === "confirmed") row.verifierConfirmed++;
        else if (v.verdict === "refuted") row.verifierRefuted++;
        else if (v.verdict === "duplicate") row.verifierDuplicate++;
        else if (v.verdict === "unresolved") row.verifierUnresolved++;
        else row.verifierUnverified++;
      }
    } else if (Array.isArray(job.first.scan?.candidates)) {
      row.scannerCandidates += job.first.scan.candidates.length;
    }
    for (const f of job.findings) {
      row.shownTotal++;
      if (f.tier === "finding") row.shownFindings++;
      else if (f.tier === "observation") row.shownObservations++;
      else if (f.tier === "possible") row.shownPossible++;
    }
    row.lowConfidence += Array.isArray(report?.low_confidence) ? report.low_confidence.length : 0;
  }
  const rows = configs.map((c) => byConfig[c]);
  const total = empty("TOTAL");
  for (const r of rows) {
    for (const k of Object.keys(total)) if (k !== "config") total[k] += r[k];
  }
  return { rows, total };
}

/** Table 2: role-level cost and timing breakdown, separating model work from wall time. */
export function computeRoleCosts(run) {
  const buckets = ["finder", "verifier", "assembly", "other"];
  const init = (role) => ({
    role,
    sessions: 0,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costKnown: false,
    costUnknown: 0,
    modelWorkMs: 0,
  });
  const byRole = Object.fromEntries(buckets.map((r) => [r, init(r)]));
  const prep = {
    samples: 0,
    wallMs: 0,
    changeMs: 0,
    scanMs: 0,
    graphMs: 0,
    briefMs: 0,
    reviewerWallMs: 0,
    finalizeMs: 0,
    totalModelWorkMs: 0,
  };
  for (const job of run.jobs) {
    if (!job.health.ok || job.first === null) continue;
    prep.samples++;
    const report = job.first.report;
    const row = job.first.row;
    const timings = report?.timings ?? row?.timings ?? null;
    const wall = Number.isFinite(row?.wallMs) ? row.wallMs : (Number.isFinite(timings?.total_ms) ? timings.total_ms : 0);
    prep.wallMs += wall;
    if (Number.isFinite(timings?.change_ms)) prep.changeMs += timings.change_ms;
    if (Number.isFinite(timings?.scan_ms)) prep.scanMs += timings.scan_ms;
    if (Number.isFinite(timings?.graph_ms)) prep.graphMs += timings.graph_ms;
    if (Number.isFinite(timings?.brief_ms)) prep.briefMs += timings.brief_ms;
    const revWall = Number.isFinite(timings?.reviewer_ms) ? timings.reviewer_ms : (Number.isFinite(row?.reviewerMs) ? row.reviewerMs : 0);
    prep.reviewerWallMs += revWall;
    if (Number.isFinite(timings?.finalize_ms)) prep.finalizeMs += timings.finalize_ms;

    const sessions = Array.isArray(job.first.reviewer?.sessions)
      ? job.first.reviewer.sessions
      : Array.isArray(report?.completion?.reviewer?.sessions)
        ? report.completion.reviewer.sessions
        : Array.isArray(report?.completion?.sessions)
          ? report.completion.sessions
          : [];
    for (const s of sessions) {
      const b = byRole[roleBucket(s?.role)];
      b.sessions++;
    }

    const calls = Array.isArray(job.first.usage?.calls) ? job.first.usage.calls : null;
    if (calls !== null && calls.length > 0) {
      for (const c of calls) {
        const b = byRole[roleBucket(c?.reviewer, c?.purpose)];
        b.calls++;
        if (Number.isFinite(c?.inputTokens)) b.inputTokens += c.inputTokens;
        if (Number.isFinite(c?.outputTokens)) b.outputTokens += c.outputTokens;
        if (Number.isFinite(c?.costUsd)) {
          b.costUsd += c.costUsd;
          b.costKnown = true;
        } else if (c?.outcome !== "refused") {
          b.costUnknown++;
        }
        if (Number.isFinite(c?.durationMs)) {
          b.modelWorkMs += c.durationMs;
          prep.totalModelWorkMs += c.durationMs;
        }
      }
    } else if (sessions.length > 0) {
      for (const s of sessions) {
        const b = byRole[roleBucket(s?.role)];
        const u = s?.usage;
        if (Number.isFinite(u?.input_tokens)) b.inputTokens += u.input_tokens;
        if (Number.isFinite(u?.output_tokens)) b.outputTokens += u.output_tokens;
        if (Number.isFinite(u?.cost_usd)) {
          b.costUsd += u.cost_usd;
          b.costKnown = true;
        } else {
          b.costUnknown++;
        }
      }
    }
  }
  const roles = buckets
    .map((r) => byRole[r])
    .filter((b) => rHasData(b) || b.role !== "other")
    .map((b) => ({
      role: b.role,
      sessions: b.sessions,
      calls: b.calls,
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      costUsd: b.costKnown && b.costUnknown === 0 ? b.costUsd : null,
      costPartialUsd: b.costKnown && b.costUnknown > 0 ? b.costUsd : null,
      costUnknown: b.costUnknown,
      modelWorkMs: b.modelWorkMs,
    }));
  const parallelism = prep.reviewerWallMs > 0 && prep.totalModelWorkMs > 0 ? prep.totalModelWorkMs / prep.reviewerWallMs : null;
  return { roles, timings: { ...prep, parallelism } };
}

const rHasData = (b) => b.sessions > 0 || b.calls > 0 || b.inputTokens > 0 || b.outputTokens > 0 || b.costKnown || b.modelWorkMs > 0;

/** Reads Martian evaluation files from `evalDir` (explicit or `<run>/outside/martian`). */
export function loadMartianEval(evalDir) {
  const dir = resolve(evalDir);
  if (!existsSync(dir)) return null;
  const benchmarkData = readJsonOr(join(dir, "benchmark_data.json"), null);
  const evaluations = {};
  for (const name of subdirs(dir)) {
    if (name === "work") continue;
    const ev = readJsonOr(join(dir, name, "evaluation.json"));
    if (ev && typeof ev === "object" && Array.isArray(ev.candidates) && Array.isArray(ev.matches)) {
      evaluations[ev.toolName ?? name] = ev;
    }
  }
  // Optional raw candidates.json written by Martian's step2_extract_comments.
  let rawCandidates = readJsonOr(join(dir, "candidates.json"), null);
  if (rawCandidates === null && existsSync(join(dir, "work", "results"))) {
    for (const modelName of subdirs(join(dir, "work", "results"))) {
      const candidatePath = join(dir, "work", "results", modelName, "candidates.json");
      if (existsSync(candidatePath)) {
        rawCandidates = readJsonOr(candidatePath, null);
        break;
      }
    }
  }
  if (Object.keys(evaluations).length === 0 && rawCandidates === null) return null;
  return { dir, benchmarkData, evaluations, rawCandidates };
}

/** Table 3: Martian claim-splitting and FP breakdown joined with run findings. */
export function computeMartianBreakdown(run, martianEval) {
  if (!martianEval) return null;
  const findingByToolAndId = new Map();
  const findingsCountByTool = new Map();
  for (const job of run.jobs) {
    findingsCountByTool.set(job.tool, (findingsCountByTool.get(job.tool) ?? 0) + job.findings.length);
    for (const f of job.findings) {
      findingByToolAndId.set(`${job.tool}\0${f.findingId}`, f);
    }
  }
  const tools = [];
  const topSplitting = [];
  const fpByTier = {};
  const fpByOrigin = {};
  const fpBySeverity = {};
  const bump = (map, key) => { const k = key || "unknown"; map[k] = (map[k] ?? 0) + 1; };

  for (const toolName of Object.keys(martianEval.evaluations).sort()) {
    const ev = martianEval.evaluations[toolName];
    const findingsSentFromData = martianEval.benchmarkData
      ? Object.values(martianEval.benchmarkData).flatMap((e) => e.reviews ?? []).filter((r) => r.tool === toolName).reduce((n, r) => n + (r.review_comments?.length ?? 0), 0)
      : null;
    const findingsSent = findingsCountByTool.has(toolName) ? findingsCountByTool.get(toolName) : (findingsSentFromData ?? 0);
    const extracted = ev.candidates.length;
    const rawCount = martianEval.rawCandidates
      ? Object.values(martianEval.rawCandidates).reduce((n, byTool) => n + (Array.isArray(byTool?.[toolName]) ? byTool[toolName].length : 0), 0)
      : null;
    const dedupKeys = new Set();
    let ungrouped = 0;
    for (const c of ev.candidates) {
      if (c.dedupGroup !== null && c.dedupGroup !== undefined) dedupKeys.add(`${c.prUrl ?? ""}\0${c.dedupGroup}`);
      else ungrouped++;
    }
    const deduped = dedupKeys.size + ungrouped;
    const matchedGolden = new Set(ev.matches.filter((m) => m.verdict === "match").map((m) => m.goldenId)).size;
    const officialFpCandidates = ev.candidates.filter((c) => c.officialFp === true);
    const officialFpDistinct = new Set(officialFpCandidates.map((c) => JSON.stringify([c.prUrl ?? "", c.extractedText ?? ""]))).size;
    const splitRatio = findingsSent > 0 ? extracted / findingsSent : null;

    const bySourceFinding = new Map();
    for (const c of ev.candidates) {
      for (const fid of c.sourceFindingIds ?? []) {
        const entry = bySourceFinding.get(fid) ?? { findingId: fid, count: 0, fp: 0 };
        entry.count++;
        if (c.officialFp) entry.fp++;
        bySourceFinding.set(fid, entry);
      }
      if (c.officialFp) {
        const srcId = c.sourceFindingIds?.[0];
        const src = srcId ? findingByToolAndId.get(`${toolName}\0${srcId}`) : null;
        bump(fpByTier, src?.tier ?? "unknown");
        bump(fpByOrigin, src?.origin ?? "unknown");
        bump(fpBySeverity, src?.severity ?? "unknown");
      }
    }
    for (const entry of bySourceFinding.values()) {
      if (entry.count > 1) {
        const src = findingByToolAndId.get(`${toolName}\0${entry.findingId}`);
        topSplitting.push({
          tool: toolName,
          findingId: entry.findingId,
          caseId: src?.caseId ?? "unknown",
          tier: src?.tier ?? "unknown",
          origin: src?.origin ?? "unknown",
          severity: src?.severity ?? "unknown",
          candidates: entry.count,
          officialFp: entry.fp,
          title: src?.title ?? "(finding not in run)",
        });
      }
    }

    tools.push({
      tool: toolName,
      findingsSent,
      extractedCandidates: extracted,
      rawCandidatesJson: rawCount,
      deduped,
      matchedGolden,
      officialFp: officialFpDistinct,
      officialFpCandidates: officialFpCandidates.length,
      splitRatio,
      core: ev.totals?.core ?? null,
    });
  }
  topSplitting.sort((a, b) => b.candidates - a.candidates || b.officialFp - a.officialFp || a.caseId.localeCompare(b.caseId) || a.findingId.localeCompare(b.findingId));
  return { tools, topSplitting: topSplitting.slice(0, 10), fpBreakdown: { byTier: fpByTier, byOrigin: fpByOrigin, bySeverity: fpBySeverity } };
}

function martianPerCaseByTool(martianEval) {
  const out = new Map();
  if (!martianEval) return out;
  const caseIdByUrl = new Map();
  for (const [url, entry] of Object.entries(martianEval.benchmarkData ?? {})) {
    if (entry?.openqodex?.caseId) caseIdByUrl.set(url, entry.openqodex.caseId);
  }
  for (const [toolName, ev] of Object.entries(martianEval.evaluations)) {
    const byCase = new Map();
    const ensure = (caseId) => {
      let row = byCase.get(caseId);
      if (!row) { row = { matchedGolden: new Set(), fpKeys: new Set() }; byCase.set(caseId, row); }
      return row;
    };
    for (const m of ev.matches ?? []) {
      if (m.verdict !== "match" || typeof m.goldenId !== "string") continue;
      const hashAt = m.goldenId.lastIndexOf("#");
      const caseId = hashAt > 0 ? m.goldenId.slice(0, hashAt) : m.goldenId;
      ensure(caseId).matchedGolden.add(m.goldenId);
    }
    for (const c of ev.candidates ?? []) {
      if (!c.officialFp) continue;
      const caseId = caseIdByUrl.get(c.prUrl) ?? (typeof c.candidateId === "string" && c.candidateId.includes("#") ? caseIdByUrl.get(c.candidateId.slice(0, c.candidateId.lastIndexOf("#"))) : null);
      if (caseId) ensure(caseId).fpKeys.add(JSON.stringify([c.prUrl ?? "", c.extractedText ?? ""]));
    }
    out.set(toolName, byCase);
  }
  return out;
}

/** Table 4: paired per-PR diff matching case hash, model, config, and repeat. */
export function computePairedDiff(candidate, baseline, { candidateMartian = null, baselineMartian = null } = {}) {
  const keyOf = (j) => `${j.case}\0${j.config}\0${j.repeat}`;
  const candMap = new Map(candidate.jobs.map((j) => [keyOf(j), j]));
  const baseMap = new Map(baseline.jobs.map((j) => [keyOf(j), j]));
  const candEval = martianPerCaseByTool(candidateMartian);
  const baseEval = martianPerCaseByTool(baselineMartian);
  const bothMartian = candEval.size > 0 && baseEval.size > 0;
  const allKeys = [...new Set([...candMap.keys(), ...baseMap.keys()])].sort();

  const pairs = [];
  const missing = [];
  let totalGained = 0;
  let totalLost = 0;
  let totalFpDelta = 0;
  let totalFindingsDelta = 0;

  for (const key of allKeys) {
    const c = candMap.get(key) ?? null;
    const b = baseMap.get(key) ?? null;
    if (!b) {
      missing.push({ case: c.case, caseId: c.caseId, config: c.config, repeat: c.repeat, reason: "only-in-candidate" });
      continue;
    }
    if (!c) {
      missing.push({ case: b.case, caseId: b.caseId, config: b.config, repeat: b.repeat, reason: "only-in-baseline" });
      continue;
    }
    if (c.caseHash !== b.caseHash || c.caseId !== b.caseId) {
      missing.push({ case: c.case, caseId: c.caseId, config: c.config, repeat: c.repeat, reason: `case-hash-mismatch (${b.caseHash?.slice(0, 8) ?? "?"} vs ${c.caseHash?.slice(0, 8) ?? "?"})` });
      continue;
    }
    if (c.model !== b.model) {
      missing.push({ case: c.case, caseId: c.caseId, config: c.config, repeat: c.repeat, reason: `model-mismatch (${b.model} vs ${c.model})` });
      continue;
    }
    const findingsDelta = c.findings.length - b.findings.length;
    totalFindingsDelta += findingsDelta;
    let gainedGolden = [];
    let lostGolden = [];
    let fpDelta = null;
    if (bothMartian && candEval.has(c.tool) && baseEval.has(b.tool)) {
      const cm = candEval.get(c.tool).get(c.caseId) ?? { matchedGolden: new Set(), fpKeys: new Set() };
      const bm = baseEval.get(b.tool).get(b.caseId) ?? { matchedGolden: new Set(), fpKeys: new Set() };
      gainedGolden = [...cm.matchedGolden].filter((id) => !bm.matchedGolden.has(id)).sort();
      lostGolden = [...bm.matchedGolden].filter((id) => !cm.matchedGolden.has(id)).sort();
      fpDelta = cm.fpKeys.size - bm.fpKeys.size;
      totalGained += gainedGolden.length;
      totalLost += lostGolden.length;
      totalFpDelta += fpDelta;
    }
    pairs.push({
      case: c.case,
      caseId: c.caseId,
      config: c.config,
      repeat: c.repeat,
      model: c.model,
      baselineFindings: b.findings.length,
      candidateFindings: c.findings.length,
      findingsDelta,
      gainedGolden,
      lostGolden,
      fpDelta,
    });
  }
  return {
    candidateRunId: candidate.runId,
    baselineRunId: baseline.runId,
    hasMartian: bothMartian,
    pairs,
    missing,
    totals: {
      paired: pairs.length,
      missing: missing.length,
      findingsDelta: totalFindingsDelta,
      gainedGolden: totalGained,
      lostGolden: totalLost,
      fpDelta: bothMartian ? totalFpDelta : null,
    },
  };
}

/** Formats all four diagnostic tables as plain text. */
export function renderDiagnostics({ run, funnel, roleCosts, martian, paired }) {
  const sections = [];
  sections.push(`Run: ${run.runId} (suite ${run.manifest.suite ?? "planted"}, split ${run.manifest.split ?? "dev"}, ${run.jobs.length} planned reviews)`);

  // 1. Per-stage attrition funnel
  const funnelRows = [...funnel.rows, ...(funnel.rows.length > 1 ? [funnel.total] : [])].map((r) => [
    r.config, r.planned, r.healthy, r.complete, r.scannerCandidates, r.finderCandidates,
    r.preVerifyFolded, r.sentToVerifier, r.verifierConfirmed, r.verifierRefuted,
    r.verifierDuplicate, r.verifierUnresolved, r.verifierUnverified,
    r.shownFindings, r.shownObservations, r.shownPossible, r.lowConfidence,
  ]);
  sections.push([
    "1. Per-stage attrition funnel",
    renderTable(
      ["Config", "Planned", "Healthy", "Complete", "Scanner", "Finder", "Folded", "ToVerif", "Confirmed", "Refuted", "Dup", "Unresolved", "Unverif", "Findings", "Obs", "Possible", "LowConf"],
      funnelRows,
    ),
  ].join("\n"));

  // 2. Role-level cost and timing breakdown
  const roleRows = roleCosts.roles.map((r) => [
    r.role,
    fmtInt(r.sessions),
    fmtInt(r.calls),
    fmtInt(r.inputTokens),
    fmtInt(r.outputTokens),
    fmtRoleCost(r),
    fmtMs(r.modelWorkMs),
  ]);
  const t = roleCosts.timings;
  const mean = (v) => (t.samples > 0 ? v / t.samples : NaN);
  const timingSummary = [
    `Prep timings (total / mean across ${t.samples} healthy reviews): scan ${fmtMs(t.scanMs)} / ${fmtMs(mean(t.scanMs))}, graph ${fmtMs(t.graphMs)} / ${fmtMs(mean(t.graphMs))}, brief ${fmtMs(t.briefMs)} / ${fmtMs(mean(t.briefMs))}, finalize ${fmtMs(t.finalizeMs)} / ${fmtMs(mean(t.finalizeMs))}.`,
    `Wall time vs model work: wall ${fmtMs(t.wallMs)} (mean ${fmtMs(mean(t.wallMs))}), reviewer wall ${fmtMs(t.reviewerWallMs)} (mean ${fmtMs(mean(t.reviewerWallMs))}), cumulative model work ${fmtMs(t.totalModelWorkMs)}${t.parallelism !== null ? ` (${t.parallelism.toFixed(2)}x parallelism)` : ""}.`,
  ].join("\n");
  sections.push([
    "2. Role-level cost and timing breakdown",
    renderTable(["Role", "Sessions", "Calls", "InputTok", "OutputTok", "CostUsd", "ModelWork"], roleRows),
    timingSummary,
  ].join("\n"));

  // 3. Martian claim-splitting and FP breakdown
  if (martian) {
    const toolRows = martian.tools.map((row) => [
      row.tool,
      row.findingsSent,
      row.extractedCandidates,
      row.deduped,
      row.matchedGolden,
      row.officialFp,
      fmtRatio(row.splitRatio),
      row.core ? row.core.f1.toFixed(3) : "-",
    ]);
    const lines = [
      "3. Martian claim-splitting and FP breakdown",
      renderTable(["Tool", "FindingsSent", "Extracted", "Deduped", "MatchedGolden", "OfficialFP", "SplitRatio", "CoreF1"], toolRows),
    ];
    if (martian.topSplitting.length > 0) {
      lines.push(
        "Top splitting findings:",
        renderTable(
          ["Case", "Tier", "Origin", "Severity", "Candidates", "OfficialFP", "Title"],
          martian.topSplitting.map((s) => [s.caseId, s.tier, s.origin, s.severity, s.candidates, s.officialFp, s.title.slice(0, 60)]),
        ),
      );
    }
    const fmtMap = (m) => Object.entries(m).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(", ") || "none";
    lines.push(
      `Official FP breakdown by tier: ${fmtMap(martian.fpBreakdown.byTier)}`,
      `Official FP breakdown by origin: ${fmtMap(martian.fpBreakdown.byOrigin)}`,
      `Official FP breakdown by severity: ${fmtMap(martian.fpBreakdown.bySeverity)}`,
    );
    sections.push(lines.join("\n"));
  } else {
    sections.push("3. Martian claim-splitting and FP breakdown\nNo Martian evaluation directory found (pass --martian-eval <dir> to include it).");
  }

  // 4. Paired per-PR diff
  if (paired) {
    const pairRows = paired.pairs.map((p) => [
      p.caseId,
      p.config,
      p.repeat,
      p.model,
      fmtSigned(p.findingsDelta),
      paired.hasMartian ? (p.gainedGolden.join(",") || "-") : "-",
      paired.hasMartian ? (p.lostGolden.join(",") || "-") : "-",
      paired.hasMartian ? fmtSigned(p.fpDelta) : "-",
    ]);
    const lines = [
      `4. Paired per-PR diff (${paired.candidateRunId} against ${paired.baselineRunId})`,
      renderTable(["Case", "Config", "Rep", "Model", "FindingsDelta", "GainedGolden", "LostGolden", "FPDelta"], pairRows),
      `Paired: ${paired.totals.paired}, missing pairs: ${paired.totals.missing}, findings delta: ${fmtSigned(paired.totals.findingsDelta)}${paired.hasMartian ? `, gained golden: +${paired.totals.gainedGolden}, lost golden: -${paired.totals.lostGolden}, FP delta: ${fmtSigned(paired.totals.fpDelta)}` : ""}.`,
    ];
    if (paired.missing.length > 0) {
      lines.push(
        "Missing or mismatched pairs:",
        ...paired.missing.map((m) => `  ${m.caseId} (${m.config} #${m.repeat}): ${m.reason}`),
      );
    }
    sections.push(lines.join("\n"));
  }

  return `${sections.join("\n\n")}\n`;
}

export function main(argv = process.argv.slice(2)) {
  let runDir = null;
  let martianEvalDir = null;
  let againstDir = null;
  let baselineMartianEvalDir = null;
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--martian-eval" && argv[i + 1]) martianEvalDir = argv[++i];
    else if (a === "--against" && argv[i + 1]) againstDir = argv[++i];
    else if (a === "--baseline-martian-eval" && argv[i + 1]) baselineMartianEvalDir = argv[++i];
    else if (a === "--json") asJson = true;
    else if (runDir === null && !a.startsWith("--")) runDir = a;
    else throw new Error(`unknown or incomplete option ${a}`);
  }
  if (runDir === null) throw new Error("usage: node benchmark/diagnostics.mjs <run-dir> [--martian-eval <dir>] [--against <baseline-run-dir>] [--baseline-martian-eval <dir>] [--json]");
  const run = loadRunDiagnostics(runDir);
  const funnel = computeFunnel(run);
  const roleCosts = computeRoleCosts(run);
  const candidateMartian = loadMartianEval(martianEvalDir ?? join(run.dir, "outside", "martian"));
  const martian = computeMartianBreakdown(run, candidateMartian);
  let paired = null;
  if (againstDir !== null) {
    const baseline = loadRunDiagnostics(againstDir);
    const baselineMartian = loadMartianEval(baselineMartianEvalDir ?? join(baseline.dir, "outside", "martian"));
    paired = computePairedDiff(run, baseline, { candidateMartian, baselineMartian });
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ runId: run.runId, funnel, roleCosts, martian, paired }, null, 2)}\n`);
  } else {
    process.stdout.write(renderDiagnostics({ run, funnel, roleCosts, martian, paired }));
  }
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
