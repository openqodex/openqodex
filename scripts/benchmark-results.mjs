// Publishes accepted benchmark numbers from the committed index only: the
// full results page, the README benchmark block (Martian and Validation
// Bench) and the planted-bug chart (one SVG per GitHub theme). --check
// writes nothing and names the first differing line in each file.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acceptedProblems, entryProblems, groupKeys, listEntries } from "../benchmark/lib/index.mjs";
import { SUITES } from "../benchmark/lib/suites.mjs";
import { boardConfigOf } from "../benchmark/lib/martian-board.mjs";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const START = "<!-- benchmark-results:start -->";
const END = "<!-- benchmark-results:end -->";
const HEX64 = /^[0-9a-f]{64}$/;
const BOARD_LEAK = /\/Users\/|\/home\/|pr_url|case_name|docs\/benchmark|claude-reports|recovery-neon|scoreboard|calcom|discourse|grafana|keycloak|sentry/i;
const percent = (n) => typeof n === "number" ? `${(n * 100).toFixed(1)}%` : "not measured";
// Decimal half-up rounding to tenths (0.1%), matching openqodex.com's board table.
function roundHalfUpTenths(value) {
  const sign = value < 0 ? -1 : 1;
  const [intPart, fracPart] = Math.abs(value).toFixed(10).split(".");
  const tenths = Number(intPart) * 10 + Number(fracPart[0]);
  return sign * (Number(fracPart[1]) >= 5 ? tenths + 1 : tenths);
}
function pct100(value) {
  const tenths = roundHalfUpTenths(value);
  const sign = tenths < 0 ? "-" : "";
  const abs = Math.abs(tenths);
  return `${sign}${Math.floor(abs / 10)}.${abs % 10}%`;
}
const ratio = (r, interval = false) => {
  if (!r || r.of === 0) return "not measured";
  const value = `${r.hit}/${r.of} (${percent(r.hit / r.of)})`;
  return interval ? `${value}${Array.isArray(r.ci) ? ` [${r.ci.map(percent).join(", ")}]` : " [interval not available]"}` : value;
};
const cell = (value) => String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
const table = (head, rows, align = null) => [
  head,
  align ?? head.map(() => "---"),
  ...rows,
].map((row, idx) => idx === 1 && align ? `|${row.join("|")}|` : `| ${row.map(cell).join(" | ")} |`).join("\n");
const reviewer = (g) => ({ none: "Scanner only", claude: "Claude Code", codex: "Codex" }[g.reviewer] ?? (g.reviewer.startsWith("model") ? "Library" : g.reviewer));
const cost = (s) => typeof s.costUsdMean === "number" ? `$${s.costUsdMean.toFixed(4)}` : "not measured";
const runLink = (e) => `[${e.runId}](${e.asset.url})`;
const suiteName = (suite) => ({ planted: "Planted bugs", aacr: "AACR-Bench" }[suite] ?? suite);
// The group key can name a model reviewer's model unknown (issue #206); the entry's one reviewer names it.
const modelName = (e, g) => {
  if (g.model === "none") return "no model";
  const named = Object.values(e.reviewers ?? {}).map((r) => r.model).filter(Boolean);
  return g.model === "unknown" && named.length === 1 ? named[0] : g.model;
};
const MODEL_DISPLAY = {
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-opus-5-6": "Claude Opus 5.6",
};
const displayModel = (id) => MODEL_DISPLAY[id] ?? id;
// Findings exist, and every one still waits for a person's ruling: issue recall is unknown, not zero.
const unruled = (s) => s.issueRecall.all.hit === 0 && s.precision.upper.of > 0 && s.precision.lower.hit === 0 && s.precision.upper.hit === s.precision.upper.of;
const board = (e, g) => e.outside?.aacr?.byConfig?.[g.config]?.mean;
const boardCells = (numbers) => [numbers?.semantic?.precision, numbers?.semantic?.recall, numbers?.semantic?.f1, numbers?.semantic?.noiseRate, numbers?.line?.precision, numbers?.line?.recall].map(percent);
const boardHead = ["Semantic precision", "Semantic recall", "Semantic F1", "Noise rate", "Line precision", "Line recall"];
const recall = (s, interval = false) => (unruled(s) ? "not yet ruled" : ratio(s.issueRecall.all, interval));
// A number whose reviewer was tuned on the very cases it scored says so beside it.
const tuned = (e, text) => (e.tunedOn === true ? `${text} (tuned on these cases)` : text);
// The scoring rules a run was scored under; an entry from before the rules had versions is legacy.
const rulesLabel = (e) => `scoring rules ${e.rulesVersion ?? "legacy"}`;
const groupLabel = (e, g) => [g.config, `${e.split} split`, ...(e.subset ? [`${e.subset} subset`] : []), `${e.mode} mode`, `${e.path} path`, rulesLabel(e), ...(e.splitHash ? [`split hash ${e.splitHash.slice(0, 12)}`] : []), ...(e.purpose ? [`${e.purpose} purpose`] : []), ...(e.effort ? [`effort ${e.effort}`] : [])].join(", ");
// Only when two full-page rows would share the exact same reviewer, display model and group label
// (for example, an unknown group-key model colliding with a named one, issue #310), distinguish them by group key model.
function groupCells(rows) {
  const seen = (r) => [reviewer(r.g), modelName(r.e, r.g), groupLabel(r.e, r.g)].join("\n");
  const count = new Map();
  for (const r of rows) count.set(seen(r), (count.get(seen(r)) ?? 0) + 1);
  return new Map(rows.map((r) => [r, count.get(seen(r)) > 1 && r.g.model !== modelName(r.e, r.g)
    ? `${groupLabel(r.e, r.g)}, group model ${r.g.model}`
    : groupLabel(r.e, r.g)]));
}
// A Greptile or Martian row's repeat range: the mean, never the best repeat, with the lowest and highest.
const repeatRange = (e, g) => e.outside?.[SUITES[e.suite]?.board]?.range?.[boardConfigOf(g.config)];
export function rangeLine(e, g) {
  const r = repeatRange(e, g);
  if (!r) return null;
  const text = r.metric === "caught"
    ? `caught ${r.mean.toFixed(1)} of ${r.of} cases on average (${percent(r.mean / r.of)}), from ${r.min} to ${r.max}`
    : `F1 ${percent(r.mean)} on average, from ${percent(r.min)} to ${percent(r.max)}`;
  return `${runLink(e)}, ${g.config}: ${tuned(e, text)} across ${r.repeats} repeats. The range is the lowest and highest repeat, not a confidence interval.`;
}
const precisionRange = (s) => (s.precision.lower.of === 0 ? "not measured" : `${ratio(s.precision.lower)} to ${ratio(s.precision.upper)}`);

// The openqodex version a run reviewed with, and the day it ran.
const cliVersion = (e) => e.build?.cliVersion ?? "not recorded";
const runDate = (e) => e.date ?? "not recorded";

const GENERAL_AGENTS = new Set(["Claude Code", "Codex", "Gemini 4 Neon"]);

// Every entry and the accepted row of each group, after the index checks.
function acceptedRows(index) {
  const entries = listEntries(join(index, "runs")).map(({ entry }) => entry);
  const byId = new Map(entries.map((e) => [e.runId, e]));
  const pointer = JSON.parse(readFileSync(join(index, "accepted.json"), "utf8"));
  const problems = [...entries.flatMap(entryProblems), ...acceptedProblems(pointer, byId)];
  if (problems.length) throw new Error(problems.join("\n"));
  const rows = Object.entries(pointer.groups).sort(([a], [b]) => a.localeCompare(b)).map(([key, accepted]) => {
    const e = byId.get(accepted.runId);
    const g = groupKeys(e).find((g) => g.key === key);
    return { e, g, s: e.scores[g.config], accepted };
  });
  return { entries, rows };
}

// The run the planted-bug chart shows: among the accepted planted-bug
// reviews by Claude Code on the whole dev split, with the graph on and not tuned
// on these cases, the highest scoring rules version; on a tie, the latest accepted.
export function headlineRow(rows) {
  const candidates = rows.filter(({ e, g }) => e.suite === "planted" && e.mode === "review" && g.reviewer === "claude" &&
    e.split === "dev" && !e.subset && e.tunedOn !== true && g.config.endsWith("-graph-on"));
  candidates.sort((a, b) => (b.e.rulesVersion ?? -1) - (a.e.rulesVersion ?? -1) || b.accepted.acceptedAt.localeCompare(a.accepted.acceptedAt));
  if (candidates.length === 0) throw new Error("no accepted planted-bug review by Claude Code for the README chart");
  return candidates[0];
}

// The chart's four measures, each a share for its bar (a range for precision) and its text.
const share = (r) => (r && r.of > 0 ? r.hit / r.of : 0);
function chartBars({ s }) {
  return [
    { label: "Issue recall", from: 0, to: unruled(s) ? 0 : share(s.issueRecall.all), text: recall(s) },
    { label: "Location recall", from: 0, to: share(s.location?.recall), text: ratio(s.location?.recall) },
    { label: "Precision", from: share(s.precision.lower), to: share(s.precision.upper), text: precisionRange(s) },
    { label: "Clean rate", from: 0, to: share(s.controls), text: ratio(s.controls) },
  ];
}
const xml = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
// One skin per GitHub theme. The page shows the one that matches the reader's.
const SKINS = {
  light: { surface: "#ffffff", border: "#d0d7de", text: "#1f2328", muted: "#59636e", track: "#eaeef2", bar: "#0969da", range: "#9cc5f5" },
  dark: { surface: "#0d1117", border: "#3d444d", text: "#f0f6fc", muted: "#9198a1", track: "#262c36", bar: "#4493f8", range: "#1d4b8a" },
};
export function chartTitle(row) {
  const { e, g } = row;
  return `${suiteName(e.suite)}: ${reviewer(g)} review with ${modelName(e, g)}`;
}
export function chartSubtitle(row) {
  const { e } = row;
  return `openqodex ${cliVersion(e)}, run on ${runDate(e)}, ${rulesLabel(e)}, ${e.repeat} repeats of each case`;
}
export function chartAlt(row) {
  return `${chartTitle(row)}. ${chartBars(row).map((b) => `${b.label} ${b.text}`).join(", ")}.`;
}
export function renderChart(index, skin) {
  const c = SKINS[skin];
  if (!c) throw new Error(`unknown chart skin ${skin}`);
  const row = headlineRow(acceptedRows(index).rows);
  const [width, left, barX, barW, valueX, top, step] = [960, 32, 210, 400, 630, 112, 44];
  const bars = chartBars(row);
  const height = top + bars.length * step + 44;
  const font = `font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"`;
  const body = bars.map((b, i) => {
    const y = top + i * step;
    const x0 = barX + barW * b.from;
    const solid = b.from > 0 ? `<rect x="${barX}" y="${y - 7}" width="${(barW * b.from).toFixed(1)}" height="14" rx="4" fill="${c.bar}"/>` : "";
    const span = b.to > b.from ? `<rect x="${x0.toFixed(1)}" y="${y - 7}" width="${(barW * (b.to - b.from)).toFixed(1)}" height="14" rx="4" fill="${b.from > 0 ? c.range : c.bar}"/>` : "";
    return [
      `<text x="${left}" y="${y + 5}" font-size="15" fill="${c.text}">${xml(b.label)}</text>`,
      `<rect x="${barX}" y="${y - 7}" width="${barW}" height="14" rx="4" fill="${c.track}"/>`,
      span, solid,
      `<text x="${valueX}" y="${y + 5}" font-size="15" fill="${c.text}">${xml(b.text)}</text>`,
    ].filter(Boolean).join("\n  ");
  });
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title" ${font}>`,
    `  <title id="title">${xml(chartAlt(row))}</title>`,
    `  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${c.surface}" stroke="${c.border}"/>`,
    `  <text x="${left}" y="44" font-size="20" font-weight="600" fill="${c.text}">${xml(chartTitle(row))}</text>`,
    `  <text x="${left}" y="72" font-size="14" fill="${c.muted}">${xml(chartSubtitle(row))}</text>`,
    ...body.map((b) => `  ${b}`),
    `  <text x="${left}" y="${height - 22}" font-size="13" fill="${c.muted}">Precision: the bar is full colour up to the lower bound and pale up to the upper bound.</text>`,
    "</svg>",
    "",
  ].join("\n");
}

function readBoardJson(path, label) {
  if (!existsSync(path)) throw new Error(`${label} is missing (${path})`);
  const raw = readFileSync(path, "utf8");
  const leak = BOARD_LEAK.exec(raw);
  if (leak) throw new Error(`${label} leaks private path or PR identity (${leak[0]})`);
  return JSON.parse(raw);
}

function isPct(n) {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100;
}

function shortDisplayVersion(version, source) {
  const match = /^\d+\.\d+\.\d+/.exec(String(version ?? "").trim());
  if (!match) throw new Error(`${source} version (${version}) must start with major.minor.patch`);
  return match[0];
}

function martianDisplayName(row) {
  if (row.ours) return `${row.name} ${shortDisplayVersion(row.version, "martian-board.json")}`;
  return row.version ? `${row.name} ${row.version}` : row.name;
}

// Verify that a Martian slice's summary metrics match its per-repeat integer counts.
function verifyMartianSliceRuns(slice, totalKnown, totalBySev, repeats, label) {
  if (!Array.isArray(slice.runs) || slice.runs.length !== repeats) {
    throw new Error(`martian-board.json ${label}.runs must hold ${repeats} repeat records`);
  }
  const recalls = [];
  const precisions = [];
  const f1s = [];
  const highs = [];
  for (const [i, run] of slice.runs.entries()) {
    if (!Number.isInteger(run.matched) || !Number.isInteger(run.notMatched) || !Number.isInteger(run.missed) || run.matched < 0 || run.notMatched < 0 || run.missed < 0) {
      throw new Error(`martian-board.json ${label}.runs[${i}] has invalid counts`);
    }
    if (run.matched + run.missed !== totalKnown) {
      throw new Error(`martian-board.json ${label}.runs[${i}] matched + missed (${run.matched + run.missed}) != ${totalKnown}`);
    }
    const sevSum = ["critical", "high", "medium", "low"].reduce((acc, k) => {
      const v = run.severity?.[k];
      if (!Number.isInteger(v) || v < 0 || v > totalBySev[k]) {
        throw new Error(`martian-board.json ${label}.runs[${i}].severity.${k} is invalid`);
      }
      return acc + v;
    }, 0);
    if (sevSum !== run.matched) {
      throw new Error(`martian-board.json ${label}.runs[${i}] severity counts add up to ${sevSum}, not matched ${run.matched}`);
    }
    const rec = (run.matched / totalKnown) * 100;
    const prec = run.matched + run.notMatched === 0 ? 0 : (run.matched / (run.matched + run.notMatched)) * 100;
    const f1 = rec + prec === 0 ? 0 : (2 * rec * prec) / (rec + prec);
    recalls.push(rec);
    precisions.push(prec);
    f1s.push(f1);
    highs.push((run.severity.high / totalBySev.high) * 100);
  }
  const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const checkMetric = (name, metric, values) => {
    if (Math.abs(metric.value - mean(values)) > 0.01) {
      throw new Error(`martian-board.json ${label}.${name}.value (${metric.value}) disagrees with repeat counts (${mean(values).toFixed(4)})`);
    }
    if (Math.abs(metric.lowest - Math.min(...values)) > 0.01 || Math.abs(metric.highest - Math.max(...values)) > 0.01) {
      throw new Error(`martian-board.json ${label}.${name} range disagrees with repeat counts`);
    }
  };
  checkMetric("caught", slice.caught, recalls);
  checkMetric("highSeverity", slice.highSeverity, highs);
  checkMetric("precision", slice.precision, precisions);
  checkMetric("f1", slice.f1, f1s);
}

function listAnd(items) {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function renderMartianSection(index, accepted) {
  const data = readBoardJson(join(index, "martian-board.json"), "benchmark/index/martian-board.json");
  if (data.schema !== 1 || !Array.isArray(data.rows) || data.rows.length < 2) {
    throw new Error("martian-board.json must have schema 1 and at least two rows");
  }
  const oursRows = data.rows.filter((r) => r.ours === true);
  if (oursRows.length !== 1) throw new Error("martian-board.json must contain exactly one ours: true row");
  const ours = oursRows[0];
  const prov = data.provenance;
  const runInfo = prov?.openqodexRun;
  if (!runInfo?.runId) throw new Error("martian-board.json provenance.openqodexRun.runId is missing");
  if (ours.version !== runInfo.version || ours.runDate !== runInfo.date || ours.repeats !== runInfo.repeats) {
    throw new Error("martian-board.json OpenQodex row disagrees with provenance.openqodexRun");
  }

  const totalBySevAll = Object.fromEntries((data.severity ?? []).map((s) => [s.id, s.knownBugs]));
  const totalBySevNever = Object.fromEntries((data.severity ?? []).map((s) => [s.id, s.knownBugsNeverSeen]));
  const highCount = totalBySevAll.high;
  if (!Number.isInteger(highCount)) throw new Error("martian-board.json is missing severity high knownBugs count");

  // Always verify that our Martian slice summaries follow from the pinned per-repeat counts.
  verifyMartianSliceRuns(ours.all, prov.profile.knownBugs, totalBySevAll, runInfo.repeats, "ours.all");
  verifyMartianSliceRuns(ours.neverSeen, data.split.knownBugsNeverSeen, totalBySevNever, runInfo.repeats, "ours.neverSeen");

  let reviewerModel;
  let recordLinkLabel;
  let recordLinkUrl;
  if (runInfo.selfRun === true) {
    // Self-run mode: keep historical acceptance gates intact in accepted.json while validating
    // pinned 64-hex aggregate self-run evidence hash formats and review completion counts here.
    const ev = runInfo.evidence;
    if (!ev || !HEX64.test(ev.manifestSha256 ?? "") || !HEX64.test(ev.evaluationsSha256 ?? "") || !HEX64.test(ev.scoresSha256 ?? "")) {
      throw new Error("martian-board.json selfRun must pin 64-hex sha256 evidence hashes (manifestSha256, evaluationsSha256, scoresSha256)");
    }
    if (!runInfo.model || !runInfo.reviewer || !runInfo.reviewerVersion || !runInfo.effort) {
      throw new Error("martian-board.json selfRun must record model, effort, reviewer and reviewerVersion");
    }
    if (!Number.isInteger(runInfo.attemptedReviews) || runInfo.attemptedReviews !== runInfo.reviewed * runInfo.repeats) {
      throw new Error("martian-board.json selfRun attemptedReviews must equal reviewed * repeats");
    }
    if (!Number.isInteger(runInfo.incompleteReviews) || runInfo.incompleteReviews < 0 || runInfo.incompleteReviews > runInfo.attemptedReviews) {
      throw new Error("martian-board.json selfRun incompleteReviews is invalid");
    }
    reviewerModel = runInfo.model;
    recordLinkLabel = "Aggregate data file";
    recordLinkUrl = "https://github.com/openqodex/openqodex/blob/main/benchmark/index/martian-board.json";
  } else {
    // Accepted-index mode: cross-check our Martian row against benchmark/index/accepted.json.
    const acceptedMatch = accepted.find(({ e, g }) => e.runId === runInfo.runId && g.reviewer !== "control");
    if (!acceptedMatch) throw new Error(`martian-board.json cites ${runInfo.runId}, which is not an accepted non-control run in benchmark/index/accepted.json`);
    const entry = acceptedMatch.e;
    if (entry.build?.cliVersion !== runInfo.version) {
      throw new Error(`martian-board.json version ${runInfo.version} disagrees with accepted run ${entry.runId} (${entry.build?.cliVersion})`);
    }
    if (entry.date !== runInfo.date) {
      throw new Error(`martian-board.json date ${runInfo.date} disagrees with accepted run ${entry.runId} (${entry.date})`);
    }
    if (entry.repeat !== runInfo.repeats) {
      throw new Error(`martian-board.json repeats ${runInfo.repeats} disagrees with accepted run ${entry.runId} (${entry.repeat})`);
    }
    if (entry.outside?.martian?.board?.commit !== prov.benchmark?.commit) {
      throw new Error(`martian-board.json commit ${prov.benchmark?.commit} disagrees with accepted run ${entry.runId} (${entry.outside?.martian?.board?.commit})`);
    }
    const entryF1 = entry.outside?.martian?.range?.[boardConfigOf(acceptedMatch.g.config)]?.mean;
    if (typeof entryF1 !== "number" || Math.abs(entryF1 * 100 - ours.all.f1.value) > 0.05) {
      throw new Error(`martian-board.json OpenQodex F1 ${ours.all.f1.value} disagrees with accepted run ${entry.runId} (${typeof entryF1 === "number" ? (entryF1 * 100).toFixed(2) : "missing"})`);
    }
    const repeats = Object.values(entry.outside?.martian?.perTool ?? {}).filter((t) => t.config === acceptedMatch.g.config && t.official?.core);
    if (repeats.length !== runInfo.repeats) {
      throw new Error(`martian-board.json repeats ${runInfo.repeats} disagrees with accepted run ${entry.runId} perTool count (${repeats.length})`);
    }
    const recalls = repeats.map((t) => t.official.core.recall * 100);
    const precisions = repeats.map((t) => t.official.core.precision * 100);
    const meanRecall = recalls.reduce((a, b) => a + b, 0) / recalls.length;
    const minRecall = Math.min(...recalls);
    const maxRecall = Math.max(...recalls);
    const meanPrecision = precisions.reduce((a, b) => a + b, 0) / precisions.length;
    if (Math.abs(meanRecall - ours.all.caught.value) > 0.05) {
      throw new Error(`martian-board.json OpenQodex bugs caught ${ours.all.caught.value} disagrees with accepted run ${entry.runId} (${meanRecall.toFixed(2)})`);
    }
    if (Math.abs(minRecall - ours.all.caught.lowest) > 0.05 || Math.abs(maxRecall - ours.all.caught.highest) > 0.05) {
      throw new Error(`martian-board.json OpenQodex bugs caught range ${ours.all.caught.lowest}-${ours.all.caught.highest} disagrees with accepted run ${entry.runId} (${minRecall.toFixed(2)}-${maxRecall.toFixed(2)})`);
    }
    if (Math.abs(meanPrecision - ours.all.precision.value) > 0.05) {
      throw new Error(`martian-board.json OpenQodex precision ${ours.all.precision.value} disagrees with accepted run ${entry.runId} (${meanPrecision.toFixed(2)})`);
    }
    reviewerModel = displayModel(modelName(entry, acceptedMatch.g));
    if (runInfo.model && runInfo.model !== reviewerModel) {
      throw new Error(`martian-board.json model ${runInfo.model} disagrees with accepted run ${entry.runId} (${reviewerModel})`);
    }
    recordLinkLabel = "The record of our run";
    recordLinkUrl = `https://github.com/openqodex/openqodex/blob/main/benchmark/index/runs/${runInfo.runId}.json`;
  }

  for (const r of data.rows) {
    if (!isPct(r.all?.caught?.value) || !isPct(r.all?.highSeverity?.value) || !isPct(r.all?.precision?.value) || !isPct(r.all?.f1?.value)) {
      throw new Error(`martian-board.json row ${r.id} has an invalid score`);
    }
  }
  const codeRabbit = data.rows.find((r) => r.id === "coderabbit");
  const greptile = data.rows.find((r) => r.id === "greptile");
  if (!codeRabbit || !greptile) throw new Error("martian-board.json must include CodeRabbit and Greptile rows");
  const highTop = data.rows.every((r) => r === ours || (ours.all.highSeverity.lowest ?? ours.all.highSeverity.value) > (r.all.highSeverity.highest ?? r.all.highSeverity.value));
  if (!highTop) throw new Error("martian-board.json: OpenQodex is no longer highest on high-severity bugs; update the lead");
  if (!((ours.all.caught.lowest ?? ours.all.caught.value) > (codeRabbit.all.caught.highest ?? codeRabbit.all.caught.value) && (ours.all.caught.lowest ?? ours.all.caught.value) > (greptile.all.caught.highest ?? greptile.all.caught.value))) {
    throw new Error("martian-board.json: OpenQodex no longer beats CodeRabbit and Greptile on bugs caught; update the lead");
  }

  // Sort by bugs caught (highest first); equal displayed figures share a place across all listed tools (matching openqodex.com).
  const sorted = [...data.rows].sort((a, b) => b.all.caught.value - a.all.caught.value || a.name.localeCompare(b.name));
  const caughtTenths = sorted.map((r) => roundHalfUpTenths(r.all.caught.value));
  const tableRows = sorted.map((r, i) => {
    const score = caughtTenths[i];
    const place = 1 + caughtTenths.filter((o) => o > score).length;
    const caught = pct100(r.all.caught.value);
    const high = pct100(r.all.highSeverity.value);
    const prec = pct100(r.all.precision.value);
    const f1 = pct100(r.all.f1.value);
    if (r.ours) {
      return [
        `**${place}**`,
        `**${martianDisplayName(r)}**`,
        `**${caught}**`,
        `**${high}**`,
        `**${prec}**`,
        `**${f1}**`,
        `**${r.runDate}**`,
      ];
    }
    return [String(place), martianDisplayName(r), caught, high, prec, f1, r.runDate];
  });

  const greptileName = martianDisplayName(greptile);
  const repeatHits = listAnd(ours.all.runs.map((r) => String(r.matched)));
  const skippedCount = prov.pullRequests - runInfo.reviewed;
  const runBullet = runInfo.selfRun === true
    ? `- Our row is published npm ${ours.name} ${ours.version} with ${runInfo.reviewer} ${runInfo.reviewerVersion} and ${reviewerModel} at ${runInfo.effort} effort, run on ${ours.runDate}. It is the mean of ${ours.repeats} runs (${repeatHits} of ${prov.profile.knownBugs} known bugs), which caught ${pct100(ours.all.caught.lowest)} to ${pct100(ours.all.caught.highest)}. OpenQodex reviewed ${runInfo.reviewed} of the ${prov.pullRequests} pull requests per repeat (${skippedCount === 1 ? "one incompatible pull request counts" : `${skippedCount} incompatible pull requests count`} as empty on all ${prov.pullRequests}, and ${runInfo.incompleteReviews} of the ${runInfo.attemptedReviews} reviews were incomplete).`
    : `- Our row is ${ours.name} ${ours.version} with ${reviewerModel}, run on ${ours.runDate}. It is the mean of ${ours.repeats} runs, which caught ${pct100(ours.all.caught.lowest)} to ${pct100(ours.all.caught.highest)} of the known bugs. Later versions are not measured here.`;
  const readBeforeThisRun = data.split.readAfterRunDate && data.split.readAfterRunDate < ours.runDate;
  const splitBullet = readBeforeThisRun
    ? `- Before this run, we had seen ${data.split.seenBefore} of the ${prov.pullRequests} pull requests while tuning and read judge notes on ${data.split.readAfterRun} more on ${data.split.readAfterRunDate}. On the ${data.split.neverSeen} whose known bugs we never opened, OpenQodex caught ${pct100(ours.neverSeen.caught.value)}, CodeRabbit ${pct100(codeRabbit.neverSeen.caught.value)} and ${greptileName} ${pct100(greptile.neverSeen.caught.value)}.`
    : `- We had already seen ${data.split.seenBefore} of the ${prov.pullRequests} pull requests while tuning. On the ${data.split.neverSeen} whose known bugs we never opened, OpenQodex caught ${pct100(ours.neverSeen.caught.value)}, CodeRabbit ${pct100(codeRabbit.neverSeen.caught.value)} and ${greptileName} ${pct100(greptile.neverSeen.caught.value)}. We read judge notes on the other ${data.split.readAfterRun} after the run.`;

  return [
    `### [${prov.benchmark.maker}](${prov.benchmark.repository})`,
    "",
    `On ${prov.benchmark.maker}, OpenQodex caught ${pct100(ours.all.highSeverity.value)} of the high-severity bugs, the highest of the ${data.rows.length} tools listed. It also caught more known bugs than CodeRabbit and Greptile.`,
    "",
    "Sorted here by bugs caught. Equal figures share a place. These places reflect this table's sort, not an official Martian ranking.",
    "",
    table(
      ["#", "Tool", "Bugs caught", "High severity", "Precision", "F1", "Run date"],
      tableRows,
      ["---:", "---", "---:", "---:", "---:", "---:", "---"],
    ),
    "",
    `- Bugs caught is the share of the ${prov.profile.knownBugs} known bugs a tool found. High severity is the same for the ${highCount} bugs marked High. Precision is the share of a tool's issues that match a known bug. F1 blends bugs caught and precision.`,
    `- We ran our own row. The other rows are the benchmark's published runs. One judge model, ${prov.judge.name}, scored them all.`,
    runBullet,
    splitBullet,
    "- The benchmark also lists general coding agents. This table compares code review tools.",
    "",
    `[How it was measured](https://openqodex.com/benchmark) · [${recordLinkLabel}](${recordLinkUrl}) · [Our own planted-bug results](https://openqodex.com/docs/benchmark-results)`,
  ];
}

function renderValidationBenchSection(index) {
  const data = readBoardJson(join(index, "validation-bench-board.json"), "benchmark/index/validation-bench-board.json");
  if (data.schema !== 1 || !Array.isArray(data.publishedRows) || data.publishedRows.length === 0) {
    throw new Error("validation-bench-board.json must have schema 1 and at least one published row");
  }
  const prov = data.provenance;
  const pubProv = prov?.published;
  const selfProv = prov?.selfRun;
  const self = data.selfRun;
  if (!pubProv || !selfProv || !self || self.ours !== true) {
    throw new Error("validation-bench-board.json must include published provenance, selfRun provenance and an ours: true selfRun row");
  }
  if (!Array.isArray(pubProv.judges) || pubProv.judges.length === 0 || !Array.isArray(selfProv.judges) || selfProv.judges.length === 0) {
    throw new Error("validation-bench-board.json must name the judge models for published rows and our self-run");
  }
  if (!Number.isInteger(self.foundSerious) || !Number.isInteger(self.totalSerious) || self.totalSerious <= 0 || self.foundSerious < 0 || self.foundSerious > self.totalSerious) {
    throw new Error("validation-bench-board.json selfRun serious-bug counts are invalid");
  }
  if (!Number.isInteger(self.matchedComments) || !Number.isInteger(self.judgedTruePositives) || !Number.isInteger(self.shownComments) || self.shownComments <= 0 || self.matchedComments < 0 || self.judgedTruePositives < 0 || self.matchedComments + self.judgedTruePositives > self.shownComments) {
    throw new Error("validation-bench-board.json selfRun precision counts are invalid");
  }
  if (self.pullRequests !== selfProv.pullRequests || self.runs !== selfProv.runs || self.version !== selfProv.version || self.date !== selfProv.date) {
    throw new Error("validation-bench-board.json selfRun row disagrees with provenance.selfRun");
  }
  if (selfProv.commit && self.commit !== selfProv.commit) {
    throw new Error("validation-bench-board.json selfRun commit disagrees with provenance.selfRun");
  }
  for (const r of data.publishedRows) {
    if (GENERAL_AGENTS.has(r.name)) {
      throw new Error(`validation-bench-board.json lists general coding agent ${r.name}; keep the table to code review tools`);
    }
    if (!isPct(r.f1) || !isPct(r.recall) || !isPct(r.precision)) {
      throw new Error(`validation-bench-board.json row ${r.name} (${r.detail}) has an invalid score`);
    }
    if (r.pullRequests !== pubProv.pullRequests || r.runs !== pubProv.runs) {
      throw new Error(`validation-bench-board.json row ${r.name} (${r.detail}) does not match published ${pubProv.pullRequests} PRs x ${pubProv.runs} runs`);
    }
  }

  const selfDisplayVersion = shortDisplayVersion(self.version, "validation-bench-board.json");

  // Exact fractions throughout; never compute F1 from rounded intermediate values.
  const selfRecallFrac = self.foundSerious / self.totalSerious;
  const selfPrecisionFrac = (self.matchedComments + self.judgedTruePositives) / self.shownComments;
  const selfF1Frac = selfRecallFrac + selfPrecisionFrac === 0
    ? 0
    : (2 * selfRecallFrac * selfPrecisionFrac) / (selfRecallFrac + selfPrecisionFrac);
  const selfRecall = selfRecallFrac * 100;
  const selfPrecision = selfPrecisionFrac * 100;
  const selfF1 = selfF1Frac * 100;

  // Place our unranked bold self-run by F1 alongside published rows, without assigning it a place
  // or shifting published places 1..N (matching openqodex.com's unrankedOurs: true).
  const allEntries = [
    ...data.publishedRows.map((r) => ({
      ours: false,
      name: r.name,
      detail: r.detail,
      f1: r.f1,
      recall: r.recall,
      precision: r.precision,
      pullRequests: r.pullRequests,
      runs: r.runs,
      date: r.endDate ? `${r.startDate} to ${r.endDate}` : r.startDate,
    })),
    {
      ours: true,
      name: self.name,
      version: self.version,
      detail: "",
      f1: selfF1,
      recall: selfRecall,
      precision: selfPrecision,
      pullRequests: self.pullRequests,
      runs: self.runs,
      date: self.date,
    },
  ].sort((a, b) => b.f1 - a.f1 || a.name.localeCompare(b.name) || (a.detail ?? "").localeCompare(b.detail ?? ""));

  const publishedTenths = allEntries.filter((r) => !r.ours).map((r) => roundHalfUpTenths(r.f1));
  const tableRows = allEntries.map((r) => {
    const f1 = pct100(r.f1);
    const rec = pct100(r.recall);
    const prec = pct100(r.precision);
    if (r.ours) {
      return [
        "*Self-run*",
        `**${r.name} ${selfDisplayVersion}**`,
        `**${f1}**`,
        `**${rec}**`,
        `**${prec}**`,
        `**${r.pullRequests}**`,
        `**${r.runs}**`,
        `**${r.date}**`,
      ];
    }
    const score = roundHalfUpTenths(r.f1);
    const rank = 1 + publishedTenths.filter((o) => o > score).length;
    const label = r.detail ? `${r.name} (${r.detail})` : r.name;
    return [String(rank), label, f1, rec, prec, String(r.pullRequests), String(r.runs), r.date];
  });

  const buildDesc = selfProv.publishedRelease === false
    ? `on the ${self.version} (${selfProv.commit ? `commit ${selfProv.commit}, ` : ""}not the published release), `
    : "";

  return [
    `### [${prov.benchmark.name}](${prov.benchmark.repository})`,
    "",
    `${prov.benchmark.name} is ${prov.benchmark.maker}'s public benchmark of code review tools.`,
    "",
    `Published rows are ranked 1 to ${data.publishedRows.length} on ${pubProv.pullRequests} PRs across ${pubProv.runs} runs. OpenQodex is our own unranked self-run on ${self.pullRequests} PRs (${self.runs} run), with different judges.`,
    "",
    table(
      ["#", "Tool", "F1", "Serious bugs caught", "Precision", "PRs", "Runs", "Run date"],
      tableRows,
      ["---:", "---", "---:", "---:", "---:", "---:", "---:", "---"],
    ),
    "",
    "- Serious bugs are the ones the benchmark marks P0 or P1. Precision is the share of a tool's comments that match a known bug or that two judge models both confirm. F1 blends the two.",
    `- We ran our own row ${buildDesc}on ${self.pullRequests} PRs (${self.runs} run), with ${selfProv.reviewerModel} at ${selfProv.reviewerEffort} effort, judged by ${selfProv.judges.join(" and ")}. The benchmark keeps ${selfProv.reviewerModel} results in a separate table because that model may have seen these PRs in training. The other rows are the benchmark's published results on its ${pubProv.pullRequests} PRs (${pubProv.runs} runs each), judged by ${pubProv.judges.join(" and ")}. The benchmark lists general coding agents too.`,
  ];
}

export function renderResults(index) {
  const { entries, rows: allRows } = acceptedRows(index);
  // Plain agent control baselines stay in benchmark/index for internal checks and stay off public docs pages.
  const rows = allRows.filter(({ g }) => g.reviewer !== "control");
  const page = ["# Benchmark results", "", "Generated by `node scripts/benchmark-results.mjs` from `benchmark/index`. Do not edit this page by hand.", "", "## How to read this", "",
    "- A group is one configuration on one set of cases under one version of the scoring rules. Each row is the run a person accepted for its group.",
    "- Library is the Node library's reviewChange function. It reviews with the model in the row, as a server would.",
    "- Planted bugs are small changes with bugs put in on purpose. The suite also has clean changes with no bug.",
    "- AACR-Bench is an outside benchmark of real pull requests. Its known issues are the review comments that the dataset marks as accepted.",
    "- Issue recall is the share of known issues that the reviews found. Each count adds up every repeat of the run.",
    "- The brackets give the 95% interval for issue recall. The true recall is likely inside that range.",
    "- On AACR-Bench, a finding counts toward issue recall only after a person rules it the same issue as a reference comment.",
    "- Not yet ruled means every finding of the run still waits for a person's ruling. Its issue recall is unknown until then.",
    "- Location recall is the share of known issues with a finding within one line, whatever the finding says.",
    "- Precision is the share of reported findings that are correct. An unresolved finding is one the case does not list and no person has ruled on.",
    "- The precision lower bound counts every unresolved finding as wrong. The upper bound counts every unresolved finding as correct.",
    "- Clean rate is the share of reviews of clean changes that report no finding.",
    "- Cost and time are the mean per review. Not measured means the run did not record that number.",
    "- An A/A twin runs the same build on the same cases a second time. Its noise is the difference in issues found between the two runs.",
    "- A gap between two rows that is smaller than the A/A noise can be chance.",
    "- Board numbers come from AACR-Bench's own evaluator. Line numbers match a finding to a reference comment by file and lines.",
    "- Semantic numbers also need the evaluator's judge to agree that the two say the same thing. F1 combines precision and recall in one number.",
    "- Noise rate is the share of findings that match no reference comment. Board numbers never decide whether a run is accepted.",
    "- A subset, such as dev-smoke, covers only the cases it names. Compare two rows only when they ran the same cases.",
    "- This page shows every accepted OpenQodex run except control runs, which are Claude Code without OpenQodex and stay in `benchmark/index`. The README shows the Martian and Validation Bench tables instead.", ""];
  const groupsByRow = groupCells(rows);
  const suites = [...new Set(rows.map(({ e }) => e.suite))].sort();
  for (const suite of suites) {
    const selected = rows.filter(({ e }) => e.suite === suite);
    page.push(`## ${suiteName(suite)}`, "",
      table(["Reviewer", "Model", "Group", "Repeats", "Issue recall", "Location recall", "Precision lower bound", "Precision upper bound", "Clean rate", "Cost per review", "Time per review", "openqodex", "Run date", "Run", "Accepted date"], selected.map((r) => {
        const { e, g, s, accepted } = r;
        return [
          reviewer(g), modelName(e, g), groupsByRow.get(r),
          e.repeat, tuned(e, recall(s, true)), ratio(s.location?.recall), ratio(s.precision.lower), ratio(s.precision.upper), ratio(s.controls), cost(s),
          typeof s.wallMsMean === "number" ? `${(s.wallMsMean / 1000).toFixed(1)} s` : "not measured", cliVersion(e), runDate(e), runLink(e), accepted.acceptedAt.slice(0, 10),
        ];
      })), "");
    for (const { e, g, s } of selected) {
      // Published A/A twins use the parent's run id with the -aa suffix.
      const twins = entries.filter((t) => t.runId === `${e.runId}-aa` && t.build.bundleHash === e.build.bundleHash && t.caseSetHash === e.caseSetHash && t.rulesHash === e.rulesHash && t.repeat === e.repeat && groupKeys(t).some((k) => k.key === g.key));
      for (const twin of twins) {
        const other = twin.scores[g.config].issueRecall.all;
        if (other.of !== s.issueRecall.all.of) throw new Error(`A/A twin ${twin.runId} has a different issue population`);
        const noise = Math.abs(other.hit - s.issueRecall.all.hit);
        page.push(`A/A noise for ${g.config}: ${runLink(e)} found ${s.issueRecall.all.hit} issues, and its twin ${runLink(twin)} found ${other.hit}. ` +
          `The difference is ${noise} issues across ${e.repeat} repeats, or ${(noise / e.repeat).toFixed(2)} per repeat.`, "");
      }
    }
    const ranged = selected.map(({ e, g }) => rangeLine(e, g)).filter(Boolean);
    if (ranged.length > 0) page.push("### Board scores", "", ...ranged.flatMap((line) => [line, ""]));
    if (suite === "aacr") {
      page.push("### Board scores", "");
      for (const { e, g } of selected) {
        const numbers = board(e, g);
        page.push(`${runLink(e)}, ${g.config}${numbers ? ":" : ": not yet board-scored."}`, "");
        if (numbers) page.push(table(boardHead, [boardCells(numbers)]), "");
      }
    }
  }
  page.push("[Benchmark methods](benchmark.md)", "");

  const headline = [
    START,
    "## Benchmark",
    "",
    "We ran OpenQodex on Martian, Validation Bench and ReviewBench.",
    "",
    ...renderMartianSection(index, rows),
    "",
    ...renderValidationBenchSection(index),
    END,
  ].join("\n");
  return { page: page.join("\n"), headline };
}

export function generateResults({ root = repo, check = false } = {}) {
  const index = join(root, "benchmark/index");
  const { page, headline } = renderResults(index);
  const readmePath = join(root, "README.md");
  const readme = readFileSync(readmePath, "utf8");
  const start = readme.indexOf(START);
  const end = readme.indexOf(END);
  if (start < 0 || end < start || readme.indexOf(START, start + START.length) !== -1 || readme.indexOf(END, end + END.length) !== -1) throw new Error("README.md needs one ordered pair of benchmark-results markers");
  const expectedReadme = readme.slice(0, start) + headline + readme.slice(end + END.length);
  let differs = false;
  const charts = ["light", "dark"].map((skin) => [`.github/assets/benchmark-${skin}.svg`, renderChart(index, skin)]);
  for (const [name, expected] of [["docs/benchmark-results.md", page], ["README.md", expectedReadme], ...charts]) {
    const path = join(root, name);
    if (!check) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, expected);
    } else {
      const actual = existsSync(path) ? readFileSync(path, "utf8") : "";
      if (actual === expected) continue;
      const a = actual.split("\n");
      const b = expected.split("\n");
      let line = 0;
      while (a[line] === b[line] && line < Math.max(a.length, b.length)) line++;
      console.error(`${name}:${line + 1}: differs from benchmark/index; expected ${JSON.stringify(b[line] ?? "<end of file>")}, found ${JSON.stringify(a[line] ?? "<end of file>")}`);
      differs = true;
    }
  }
  return differs ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let root = repo;
    let check = false;
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--check") check = true;
      else if (args[i] === "--root" && args[i + 1]) root = resolve(args[++i]);
      else throw new Error(`unknown or incomplete argument ${args[i]}`);
    }
    process.exitCode = generateResults({ root, check });
  } catch (error) {
    console.error(`benchmark-results: ${error.message}`);
    process.exitCode = 1;
  }
}
