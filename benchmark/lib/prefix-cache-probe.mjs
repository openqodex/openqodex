#!/usr/bin/env node
// Prefix-cache and token-usage probe for a review run or benchmark run folder.
// Reports strictly in tokens and bytes (never currency).
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const IGNORED_DIRS = new Set([".git", "node_modules"]);
const ROLE_ORDER = ["finder", "verifier", "assembly", "other"];

function lcpBytesPair(aBuf, bBuf) {
  const limit = Math.min(aBuf.length, bBuf.length);
  let i = 0;
  while (i < limit && aBuf[i] === bBuf[i]) i++;
  // Back off any partial multi-byte UTF-8 sequence so the byte count aligns
  // on a complete character boundary.
  if (i > 0 && i < limit) {
    let start = i;
    while (start > 0 && (aBuf[start] & 0xc0) === 0x80) start--;
    const lead = aBuf[start];
    const expectedLen =
      (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (start + expectedLen > i) i = start;
  }
  return i;
}

export function commonPrefixBytes(strings) {
  const list = Array.isArray(strings) ? strings.filter((s) => typeof s === "string") : [];
  if (list.length === 0) {
    return { sharedPrefixBytes: 0, pairwiseAdjacentBytes: [], meanAdjacentBytes: 0 };
  }
  const buffers = list.map((s) => Buffer.from(s, "utf8"));
  if (buffers.length === 1) {
    return { sharedPrefixBytes: buffers[0].length, pairwiseAdjacentBytes: [], meanAdjacentBytes: buffers[0].length };
  }
  let shared = buffers[0].length;
  for (let i = 1; i < buffers.length; i++) {
    const pair = lcpBytesPair(buffers[0].subarray(0, shared), buffers[i]);
    shared = Math.min(shared, pair);
    if (shared === 0) break;
  }
  const pairwiseAdjacentBytes = [];
  for (let i = 0; i < buffers.length - 1; i++) {
    pairwiseAdjacentBytes.push(lcpBytesPair(buffers[i], buffers[i + 1]));
  }
  const meanAdjacentBytes = Math.round(
    pairwiseAdjacentBytes.reduce((n, v) => n + v, 0) / pairwiseAdjacentBytes.length,
  );
  return { sharedPrefixBytes: shared, pairwiseAdjacentBytes, meanAdjacentBytes };
}

function classifyCallRole(role) {
  if (typeof role !== "string") return "other";
  if (role.includes(":assembly")) return "assembly";
  if (role.startsWith("finder:")) return "finder";
  if (role.startsWith("verifier:")) return "verifier";
  return "other";
}

function classifyBriefRole(filename) {
  if (filename.includes("-assembly")) return "assembly";
  if (filename.startsWith("finder-")) return "finder";
  if (filename.startsWith("verifier-")) return "verifier";
  return "other";
}

function emptyTokenBucket() {
  return {
    calls: 0,
    inputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheHitPct: 0,
  };
}

function finalizeTokenBucket(bucket) {
  const totalTokens = bucket.inputTokens + bucket.outputTokens;
  const cacheHitPct =
    bucket.inputTokens > 0 ? Number(((bucket.cacheReadTokens / bucket.inputTokens) * 100).toFixed(1)) : 0;
  return { ...bucket, totalTokens, cacheHitPct };
}

function walkArtifacts(rootDir, found = { usageFiles: [], briefFiles: [] }) {
  const st = lstatSync(rootDir, { throwIfNoEntry: false });
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return found;
  for (const entry of readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) continue;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (entry.name === "briefs") {
        for (const bf of readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (bf.isFile() && !bf.isSymbolicLink() && bf.name.endsWith(".md")) {
            found.briefFiles.push(join(full, bf.name));
          }
        }
        continue;
      }
      walkArtifacts(full, found);
    } else if (entry.isFile() && entry.name === "usage.json") {
      found.usageFiles.push(full);
    }
  }
  return found;
}

export function analyzeRunPrefixCache(runDir) {
  const root = resolve(runDir);
  const { usageFiles, briefFiles } = walkArtifacts(root);

  const rawTokens = Object.fromEntries(ROLE_ORDER.map((r) => [r, emptyTokenBucket()]));
  const totalRaw = emptyTokenBucket();

  for (const file of usageFiles) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const calls = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.calls) ? parsed.calls : [];
    for (const call of calls) {
      if (!call || typeof call !== "object") continue;
      const role = classifyCallRole(call.reviewer ?? call.role);
      const bucket = rawTokens[role];
      const inputTokens = Number.isFinite(call.inputTokens) ? call.inputTokens : 0;
      const cacheWriteTokens = Number.isFinite(call.cacheWriteTokens) ? call.cacheWriteTokens : 0;
      const cacheReadTokens = Number.isFinite(call.cacheReadTokens) ? call.cacheReadTokens : 0;
      const outputTokens = Number.isFinite(call.outputTokens) ? call.outputTokens : 0;
      for (const target of [bucket, totalRaw]) {
        target.calls += 1;
        target.inputTokens += inputTokens;
        target.cacheWriteTokens += cacheWriteTokens;
        target.cacheReadTokens += cacheReadTokens;
        target.outputTokens += outputTokens;
      }
    }
  }

  const roles = Object.fromEntries(ROLE_ORDER.map((r) => [r, finalizeTokenBucket(rawTokens[r])]));
  const totals = finalizeTokenBucket(totalRaw);

  const briefGroups = Object.fromEntries(ROLE_ORDER.map((r) => [r, []]));
  for (const file of briefFiles) {
    const role = classifyBriefRole(basename(file));
    try {
      briefGroups[role].push(readFileSync(file, "utf8"));
    } catch {
      // Skip unreadable brief files.
    }
  }

  const briefs = {};
  for (const role of ROLE_ORDER) {
    const texts = briefGroups[role];
    const totalBytes = texts.reduce((n, s) => n + Buffer.byteLength(s, "utf8"), 0);
    const meanBytes = texts.length === 0 ? 0 : Math.round(totalBytes / texts.length);
    const prefix = commonPrefixBytes(texts);
    const sharedPrefixPct =
      meanBytes > 0 ? Number(((prefix.sharedPrefixBytes / meanBytes) * 100).toFixed(1)) : 0;
    briefs[role] = {
      count: texts.length,
      meanBytes,
      sharedPrefixBytes: prefix.sharedPrefixBytes,
      sharedPrefixPct,
      meanAdjacentPrefixBytes: prefix.meanAdjacentBytes,
    };
  }

  return {
    runDir: root,
    usageFiles: usageFiles.length,
    briefFiles: briefFiles.length,
    roles,
    totals,
    briefs,
  };
}

function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M (${n.toLocaleString("en-US")})`;
  return n.toLocaleString("en-US");
}

export function renderPrefixCacheReport(analysis) {
  const lines = [
    "# Prefix cache and token breakdown",
    "",
    `Usage files: ${analysis.usageFiles}, brief files: ${analysis.briefFiles}`,
    "",
    "## Tokens by role",
    "",
    "| Role | Calls | Input tokens | Cache write | Cache read | Output tokens | Total tokens | Cache hit % |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const role of ROLE_ORDER) {
    const r = analysis.roles[role];
    if (!r || r.calls === 0) continue;
    lines.push(
      `| ${role} | ${r.calls} | ${fmtTokens(r.inputTokens)} | ${fmtTokens(r.cacheWriteTokens)} | ${fmtTokens(r.cacheReadTokens)} | ${fmtTokens(r.outputTokens)} | ${fmtTokens(r.totalTokens)} | ${r.cacheHitPct.toFixed(1)}% |`,
    );
  }
  const t = analysis.totals;
  lines.push(
    `| total | ${t.calls} | ${fmtTokens(t.inputTokens)} | ${fmtTokens(t.cacheWriteTokens)} | ${fmtTokens(t.cacheReadTokens)} | ${fmtTokens(t.outputTokens)} | ${fmtTokens(t.totalTokens)} | ${t.cacheHitPct.toFixed(1)}% |`,
  );

  lines.push(
    "",
    "## Brief prefix sharing",
    "",
    "| Role | Briefs | Mean bytes | Shared prefix bytes | Shared prefix % | Mean adjacent prefix bytes |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const role of ROLE_ORDER) {
    const b = analysis.briefs[role];
    if (!b || b.count === 0) continue;
    lines.push(
      `| ${role} | ${b.count} | ${b.meanBytes.toLocaleString("en-US")} | ${b.sharedPrefixBytes.toLocaleString("en-US")} | ${b.sharedPrefixPct.toFixed(1)}% | ${b.meanAdjacentPrefixBytes.toLocaleString("en-US")} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const target = args.find((a) => !a.startsWith("-"));
  if (!target) {
    process.stderr.write("Usage: node benchmark/lib/prefix-cache-probe.mjs <run-dir> [--json]\n");
    process.exit(2);
  }
  const analysis = analyzeRunPrefixCache(target);
  process.stdout.write(asJson ? `${JSON.stringify(analysis, null, 2)}\n` : renderPrefixCacheReport(analysis));
}
