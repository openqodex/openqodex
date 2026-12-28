// The results index: one committed file per published run under
// benchmark/index/runs/<run-id>.json. The run folder itself stays on the
// machine that ran (benchmark/results/ is gitignored) and leaves only as one
// asset, <run-id>.tar.gz, on the benchmark-data pre-release; the entry names
// that asset by its sha256 and by a hash of its file list, so a fetched copy
// can be proved to be the published one.
//
// Failure list, written before the code:
// 1. An entry names an asset that is not the published one: the entry holds
//    the asset's sha256, size, file count and list hash, and fetch-run.mjs
//    refuses a download that differs in any of them.
// 2. Two machines hash one folder differently: the list hash is over sorted
//    "path\0sha256\n" lines with forward slashes, never over a tarball's
//    bytes, file times or modes.
// 3. A legacy run (made before the frozen cases and score format v3) is
//    read as a measured, accepted result: legacy entries carry
//    `legacy: true`, no intervals, `accepted: false`, the specs and the
//    scorer commit that wrote their score, and the validator refuses any
//    other combination.
// 4. A hand-edited entry drifts from its shape: entryProblems() lists every
//    missing or malformed field, and writeEntry() and fetch-run.mjs refuse
//    an entry that has any.
// 5. A held-out (test split) run made outside a release is indexed as a
//    sound entry, or its per-case detail reaches the index: a test-split
//    entry must name its release and holds aggregates only (perCase null).
// 6. Entries scored under different rules are read as comparable: every
//    entry of a format 3 score carries the rules version and the rules hash
//    it was scored with (lib/score.mjs rulesDifferences compares them).
// 7. The trend pairs two runs on numbers the index does not hold, so it
//    needs the asset to raise its alarm: a format 3 entry carries each
//    issue-level ratio's interval, the per-case sums the paired bootstrap
//    draws (critical and major recall and the clean control included), each
//    bug's result per repeat for the hard rules, and the interval block
//    naming each case's cluster. A held-out entry holds none of the per-case
//    or per-bug detail.
// 8. The accepted pointer names numbers that are later edited, and the
//    trend compares against something nobody accepted: the pointer records
//    each accepted entry's score hash, over every number the trend reads.
// 9. A run stopped by its budget, or one that lacked a scanner its cases
//    need, is marked accepted and becomes a baseline: an accepted entry must
//    have ended finished with scannersComplete true.
// 10. A replay changes a saved run, uses checks unlike the product's or
//     counts one bug twice across repeats: replays use checkSubmission and
//     mergeFindings from the built product, refuse output into run folders
//     and count each planted bug once in the union. A union without both
//     repeats reports insufficient repeats.
// 11. Two runs of one suite and configuration that differ only in their
//    subset (dev-smoke, dev-laptop) share one trend group and one accepted
//    pointer, so each overwrites the other's baseline: an entry carries the
//    subset its run named, and the group key ends with it. A run with no
//    subset (or --subset all) has no subset field and keeps the key it had.
// 12. An accepted entry's board numbers (outside) are edited and the
//    results page shows them: the pointer records their hash (boardHash),
//    and acceptedProblems refuses an entry whose board numbers differ.
// 13. A number tuned on its cases is read as a score: an entry carries the
//    purpose its run named (tune, score, diagnostic), the group key ends
//    with it, and `tunedOn: true` marks an older entry whose reviewer was
//    tuned on the cases it scored, so every generator labels the number.
// 14. A release run of the published npm package is refused for lacking a
//    local build commit, or accepted with a missing integrity, missing
//    harness, dirty harness, file: tarball or mixed local/package shape: a
//    package build names its published npm package, sha512 integrity, clean
//    harness commit and harnessDirty flag, carries no local commit or dirty
//    flag, and binds those fields into scoreHash and accepted.json.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { benchRoot } from "./cases.mjs";
import { ISSUE_METRICS } from "./interval.mjs";
import { NPM_PACKAGE_LABEL, PACKAGE_NAME, SHA512_SRI, VERSION, npmPackageLabel } from "./package.mjs";
import { canonical, caseSetHash } from "./score.mjs";
import { outsideProblems } from "./outside-boards.mjs";
import { PURPOSES } from "./suites.mjs";

export const INDEX_VERSION = 1;
export const indexRoot = join(benchRoot, "index");
export const runsRoot = join(indexRoot, "runs");
export const resultsRoot = join(benchRoot, "results");
// The two loops' ledgers: append-only JSON lines, one per event
// (PLAN-benchmark 4.8): ledger/scanner.jsonl and ledger/reviewer.jsonl.
export const ledgerPath = (loop) => join(indexRoot, "ledger", `${loop}.jsonl`);
// One line per touch of a held-out case (PLAN-benchmark 4.6): { at, suite,
// caseCount, purpose, runId, release, by }.
export const heldOutAccessPath = (index = indexRoot) => join(index, "heldout-access.jsonl");
// Where published runs live: one pre-release of the public repository,
// never marked latest. A second container is used when this one is full.
export const REPOSITORY = "openqodex/openqodex";
export const RELEASE = "benchmark-data";

export const assetUrl = (runId, release = RELEASE) => `https://github.com/${REPOSITORY}/releases/download/${release}/${runId}.tar.gz`;

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Every file under a folder, as sorted paths with forward slashes.
export function fileList(folder) {
  const out = [];
  const walk = (rel) => {
    for (const e of readdirSync(rel === "" ? folder : join(folder, rel), { withFileTypes: true })) {
      const path = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) out.push(path);
      else throw new Error(`${join(folder, path)} is neither a file nor a folder; a run holds only files`);
    }
  };
  walk("");
  return out.sort(byBytes);
}

export const byBytes = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The hash of a file list: sha256 over sorted "path\0sha256\n" lines.
export function listHash(entries) {
  const lines = entries.map((e) => `${e.path}\0${e.sha256}\n`).sort(byBytes);
  return sha256(lines.join(""));
}

// Hashes every file of a folder, or the paths given.
export function hashFolder(folder, paths = fileList(folder)) {
  const entries = paths.map((path) => ({ path, sha256: sha256(readFileSync(join(folder, path))) }));
  return { files: entries.length, listHash: listHash(entries), entries };
}

// The reviewed-run identity excludes board numbers. Published evidence has
// its own evidenceHash and is included in the asset's file list.
export function reviewedBytes(folder, path) {
  const bytes = readFileSync(join(folder, path));
  if (path !== "score.json") return bytes;
  const score = JSON.parse(bytes.toString("utf8"));
  if (score.outside === undefined) return bytes;
  delete score.outside;
  return Buffer.from(`${JSON.stringify(score, null, 2)}\n`);
}

export function hashReviewedFolder(folder) {
  const entries = fileList(folder).filter((path) => !path.startsWith("outside/")).map((path) => ({ path, sha256: sha256(reviewedBytes(folder, path)) }));
  return { files: entries.length, listHash: listHash(entries), entries };
}

// Each function below reads or writes benchmark/index/runs unless the
// caller (a test, or trend.mjs --index) names another runs folder.
export const entryPath = (runId, runs = runsRoot) => join(runs, `${runId}.json`);

export function readEntry(runId, runs = runsRoot) {
  const path = entryPath(runId, runs);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

export function listEntries(runs = runsRoot) {
  if (!existsSync(runs)) return [];
  return readdirSync(runs)
    .filter((f) => f.endsWith(".json"))
    .sort(byBytes)
    .map((f) => ({ file: f, entry: JSON.parse(readFileSync(join(runs, f), "utf8")) }));
}

const entryText = (entry) => `${JSON.stringify(entry, null, 2)}\n`;

// Why writing this entry would break a comparison record beside the runs
// folder (comparisons/<release>.json): a record pins each attached entry by
// the sha256 of its file, so any other bytes stop it validating, signed or
// not. One line per record; empty when none pins the run to other bytes.
export function pinProblems(entry, runs = runsRoot) {
  const folder = join(dirname(runs), "comparisons");
  if (!existsSync(folder)) return [];
  const out = [];
  for (const file of readdirSync(folder).filter((f) => f.endsWith(".json")).sort(byBytes)) {
    let record;
    try {
      record = JSON.parse(readFileSync(join(folder, file), "utf8"));
    } catch (error) {
      out.push(`the comparison record ${join(folder, file)} is not JSON (${error.message}), so what it pins cannot be read`);
      continue;
    }
    const { runs: pins = [], acceptance } = record;
    const pin = pins.find((r) => r.runId === entry.runId);
    if (!pin || pin.sha256 === sha256(entryText(entry))) continue;
    const signed = acceptance?.person ? `signed by ${acceptance.person} on ${acceptance.date}` : "not signed yet";
    out.push(`the comparison record ${join(folder, file)} (${signed}) pins ${entry.runId}'s entry as it stands, and this would change the entry. Accept a run and refresh its boards before you attach it. To change it now, take the run out of the record's runs, change the entry, commit it, attach the run again and have the record signed`);
  }
  return out;
}

export function writeEntry(entry, runs = runsRoot) {
  const problems = entryProblems(entry);
  if (problems.length > 0) throw new Error(`the index entry for ${entry.runId} is not sound:\n${problems.join("\n")}`);
  const pinned = pinProblems(entry, runs);
  if (pinned.length > 0) throw new Error(`refused: ${pinned.join("\n")}`);
  mkdirSync(runs, { recursive: true });
  writeFileSync(entryPath(entry.runId, runs), entryText(entry));
  return entryPath(entry.runId, runs);
}

// The headline numbers of one configuration, from a format 2 score.json
// byConfig entry (a legacy run). It has no intervals, so `ci` is null.
export function headline(c) {
  const ratio = (r) => ({ hit: r.hit, of: r.of, ci: null });
  return {
    samples: c.samples,
    complete: c.complete,
    incomplete: c.incomplete,
    failed: c.failed,
    recall: ratio(c.recall),
    precision: ratio(c.precision),
    controls: { hit: c.controls.hit, of: c.controls.of },
    falseFindings: c.falseFindings,
    wallMsMean: c.wallMs.mean,
    costUsdMean: c.costUsd.mean,
    costUsdTotal: c.costUsd.total,
  };
}

// The headline numbers of one configuration, from a format 3 score: the
// population, the issue-level metrics with their bounds and intervals, and
// cost and time. The location and planted-rule blocks come along as
// labelled diagnostics.
export function headlineV3(c) {
  const r = (x) => ({ hit: x.hit, of: x.of, ci: x.ci ?? null });
  return {
    population: c.population,
    issueRecall: { all: r(c.issueRecall.all), criticalMajor: r(c.issueRecall.criticalMajor) },
    precision: { lower: r(c.precision.lower), upper: r(c.precision.upper) },
    uniqueIssuePrecision: { lower: r(c.uniqueIssuePrecision.lower), upper: r(c.uniqueIssuePrecision.upper) },
    redundancy: { hit: c.redundancy.hit, of: c.redundancy.of },
    f1: c.f1,
    controls: { hit: c.controls.hit, of: c.controls.of },
    cleanFindingsPerCase: c.cleanFindingsPerCase,
    location: { precision: c.location.precision, recall: c.location.recall, knownNoise: c.location.knownNoise },
    plantedLegacy: c.plantedLegacy ? { precision: c.plantedLegacy.precision, testGaps: c.plantedLegacy.testGaps } : null,
    // Rules version 4 and later: severity agreement and who found each found issue. The matrix stays in score.json.
    ...(c.severity ? { severity: { exact: r(c.severity.exact), withinOne: r(c.severity.withinOne), oneOff: r(c.severity.oneOff), off: r(c.severity.off), over: c.severity.over, under: c.severity.under, unknown: c.severity.unknown } } : {}),
    ...(c.finder ? { finder: { match: r(c.finder.match), byExpected: c.finder.byExpected, byFinder: c.finder.byFinder, scannerExpectedReviewerFound: c.finder.scannerExpectedReviewerFound, unjudged: c.finder.unjudged, droppedCandidates: c.finder.droppedCandidates } } : {}),
    wallMsMean: c.wallMs.mean,
    costUsdMean: c.costUsd.mean,
    costUsdTotal: c.costUsd.total,
  };
}

// A run's last word on how it ended: the last resume's end when it was
// resumed, else the first invocation's.
export function endedOf(manifest, resumes = []) {
  const last = [...resumes].reverse().find((r) => r.event === "ended");
  const e = last ?? manifest.ended ?? {};
  return { how: e.how ?? null, why: e.why ?? null };
}

export const isPackageBuild = (b) => Boolean(b && typeof b.package === "string");

// Resolves `{ harness, harnessDirty }` for a published npm package run:
// from `manifest.build` when present (refusing a malformed harness without
// falling through to the access log, and checking agreement if the log also
// has release-run harness lines), or from `accessLog` (`heldout-access.jsonl`)
// for runs written before `run.mjs` recorded `build.harness`.
export function resolvePackageHarness({ runId, manifest, accessLog = heldOutAccessPath() }) {
  const b = manifest?.build ?? {};
  const p = manifest?.package ?? {};
  const expectedLabel = typeof p.name === "string" && typeof p.version === "string" ? npmPackageLabel(p.name, p.version) : null;
  const expectedSuite = manifest?.suite ?? "planted";
  const tagged = [];
  if (accessLog && existsSync(accessLog)) {
    for (const raw of readFileSync(accessLog, "utf8").split("\n")) {
      if (!raw.trim()) continue;
      let line;
      try {
        line = JSON.parse(raw);
      } catch {
        continue;
      }
      if (line?.runId === runId && line?.purpose === "release-run" && "harness" in line) tagged.push(line);
    }
  }
  const matching = tagged.filter(
    (line) =>
      line.suite === expectedSuite
      && line.release === manifest?.release
      && expectedLabel !== null
      && line.build === expectedLabel
      && typeof p.integrity === "string"
      && line.integrity === p.integrity
      && HEX40.test(line.harness ?? ""),
  );
  const logHarnesses = new Set(matching.map((line) => line.harness));
  if (logHarnesses.size > 1) {
    throw new Error(`refused: ${runId} names ${logHarnesses.size} conflicting harness commits in ${accessLog}: ${[...logHarnesses].sort().join(", ")}`);
  }
  if (matching.length > 0 && matching.length < tagged.length) {
    throw new Error(`refused: ${runId} has conflicting release-run harness lines in ${accessLog}`);
  }
  const logHarness = logHarnesses.size === 1 ? [...logHarnesses][0] : null;
  if ("harness" in b || "harnessDirty" in b) {
    if (!HEX40.test(b.harness ?? "")) {
      throw new Error(`refused: ${runId}'s manifest has a malformed build.harness (${JSON.stringify(b.harness)})`);
    }
    if (typeof b.harnessDirty !== "boolean") {
      throw new Error(`refused: ${runId}'s manifest has a malformed build.harnessDirty (${JSON.stringify(b.harnessDirty)})`);
    }
    if (logHarness !== null && logHarness !== b.harness) {
      throw new Error(`refused: ${runId}'s manifest names harness ${b.harness}, which differs from ${logHarness} in ${accessLog}`);
    }
    if (tagged.length > 0 && logHarness === null) {
      throw new Error(`refused: ${runId}'s manifest disagrees with its release-run harness line in ${accessLog}`);
    }
    return { harness: b.harness, harnessDirty: b.harnessDirty };
  }
  if (logHarness === null) return { harness: null, harnessDirty: null };
  return { harness: logHarness, harnessDirty: false };
}

// The entry for a run, from its manifest and the score file it is cited by:
// a format 3 score for a new run, the stored format 2 score for a legacy
// one. `legacy` is that run's recipe (benchmark/legacy/recipes.json), or
// null. A test-split entry gets no per-case detail.
export function buildEntry({ runId, manifest, resumes, score, asset, privateListHash, legacy = null, harness = undefined }) {
  const b = manifest.build ?? {};
  const pkg = manifest.package ?? null;
  const hasBuildPackage = typeof b.package === "string";
  const mixedLocal = !hasBuildPackage && pkg !== null && typeof pkg.spec === "string" && pkg.spec !== "local" && (b.commit != null || b.dirty != null);
  let build;
  if (hasBuildPackage) {
    const validNpm = pkg !== null && pkg.spec === b.package && pkg.spec === `npm:${pkg.version}` && pkg.name === PACKAGE_NAME && typeof pkg.version === "string" && VERSION.test(pkg.version);
    const label = validNpm ? npmPackageLabel(pkg.name, pkg.version) : b.package;
    const integrity = validNpm && pkg.registryIntegrity === pkg.integrity && typeof pkg.integrity === "string" ? pkg.integrity : null;
    const harnessCommit = harness === undefined ? (b.harness ?? null) : (harness?.harness ?? null);
    const harnessDirty = harness === undefined ? (b.harnessDirty ?? null) : (harness?.harnessDirty ?? null);
    build = {
      package: label,
      integrity,
      harness: harnessCommit,
      harnessDirty,
      short: b.short ?? null,
      cliVersion: b.cliVersion ?? null,
      bundleHash: b.bundleHash ?? b.bundleSha256 ?? null,
      ...(b.commit !== null && b.commit !== undefined ? { commit: b.commit } : {}),
      ...(b.dirty !== null && b.dirty !== undefined ? { dirty: b.dirty } : {}),
    };
  } else if (mixedLocal) {
    build = { package: pkg.spec, commit: b.commit ?? null, short: b.short ?? null, cliVersion: b.cliVersion ?? null, dirty: b.dirty ?? null, bundleHash: b.bundleHash ?? b.bundleSha256 ?? null };
  } else {
    build = { commit: b.commit ?? null, short: b.short ?? null, cliVersion: b.cliVersion ?? null, dirty: b.dirty ?? null, bundleHash: b.bundleHash ?? b.bundleSha256 ?? null };
  }
  const v3 = score.version === 3;
  const split = manifest.split ?? "dev";
  const reviewers = {};
  for (const [name, r] of Object.entries(manifest.reviewers ?? (manifest.reviewer ? { [manifest.reviewer.name]: manifest.reviewer } : {}))) reviewers[name] = { version: r.version ?? null, model: r.model ?? null };
  const scores = {};
  for (const [config, c] of Object.entries(score.byConfig ?? {})) scores[config] = v3 ? headlineV3(c) : headline(c);
  // Format 3 keys cases by id with { hit, of } ratios; format 2 by name with [hit, of] pairs.
  let perCase = v3 ? score.perCase : {};
  if (!v3) {
    for (const [name, byConfig] of Object.entries(score.byCase ?? {})) {
      for (const [config, c] of Object.entries(byConfig)) {
        perCase[config] ??= {};
        perCase[config][name] = { recall: [c.recall.hit, c.recall.of], precision: [c.precision.hit, c.precision.of] };
      }
    }
  }
  if (split === "test") perCase = null;
  const caseIds = v3 ? score.caseIds : manifest.caseHashes ? Object.keys(manifest.caseHashes).sort(byBytes).map((name) => `planted/${name}@${manifest.caseHashes[name].slice(0, 8)}`) : null;
  const entry = {
    version: INDEX_VERSION,
    runId,
    date: String(manifest.started_at ?? "").slice(0, 10),
    // When the run started, so the trend can order two runs of one day, and whether it was a draft.
    ...(v3 ? { startedAt: manifest.started_at ?? null, draft: manifest.draft === true } : {}),
    suite: manifest.suite ?? "planted",
    split,
    splitHash: manifest.splitHash ?? null,
    // Only when the run named one, so an entry without a subset is the one it was (failure 11).
    ...(manifest.subset && manifest.subset !== "all" ? { subset: manifest.subset } : {}),
    // Only when the run named one: tune, score or diagnostic (failure 13).
    ...(manifest.purpose ? { purpose: manifest.purpose } : {}),
    mode: manifest.mode ?? "review",
    path: manifest.path ?? "laptop",
    build,
    reviewers,
    configs: manifest.configs ?? Object.keys(scores),
    repeat: manifest.repeat ?? null,
    web: manifest.web ?? manifest.review?.web ?? null,
    // Only when the OpenQodex reviewer got the case's title and body
    // (--intent on), so an entry without it keeps its group and hash.
    ...(manifest.review?.intent === "on" ? { intent: "on" } : {}),
    // Only when the run named a review mode (--stages) or effort (--reviewer-effort), likewise.
    ...(manifest.review?.stages ? { stages: manifest.review.stages } : {}),
    ...(manifest.review?.effort ? { effort: manifest.review.effort } : {}),
    caseSetHash: v3 ? score.caseSetHash : (manifest.caseSetHash ?? null),
    caseIds,
    rulesVersion: v3 ? score.rules.version : (manifest.rulesVersion ?? null),
    // The rules a format 3 score was computed with, and the rulings it read.
    ...(v3 ? { rulesHash: score.rules.hash, decisionsHash: score.decisionsHash ?? null } : {}),
    scannersComplete: manifest.scannersComplete ?? null,
    external: manifest.external ?? null,
    ended: endedOf(manifest, resumes),
    release: manifest.release ?? null,
    scores,
    ...(score.outside !== undefined ? { outside: score.outside } : {}),
    perCase,
    // Each bug's result per repeat, and how the intervals were drawn: what the trend reads.
    ...(v3 ? { perBug: split === "test" ? null : score.perBug, intervals: score.intervals ?? null } : {}),
    asset,
    accepted: false,
    acceptedAt: null,
    acceptedBy: null,
    legacy: legacy !== null,
    privateListHash,
  };
  if (legacy !== null) {
    const head = legacy.scores.find((s) => s.file === legacy.headline);
    entry.scoreFile = head.file;
    entry.specsFrom = specsLabel(head.specs, runId);
    entry.scorer = { commit: head.scorer.commit, sha256: head.scorer.sha256 };
    entry.scoreFiles = legacy.scores.map((s) => ({ file: s.file, scores: s.scores, specsFrom: specsLabel(s.specs, s.scores), scorer: { commit: s.scorer.commit, sha256: s.scorer.sha256 } }));
    entry.originals = { commit: legacy.originals.commit, path: legacy.originals.path };
    entry.notes = legacy.notes;
  }
  return entry;
}

// Where a score's specs came from, as one label: "cases" (the run's own),
// "cases-v2" (another folder in the run) or "<run-id>/cases".
export const specsLabel = (specs, scoredRun) => (specs.run === scoredRun ? specs.folder : `${specs.run}/${specs.folder}`);

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const isInt = (n, min = 0) => Number.isInteger(n) && n >= min;
const isRatio = (r) => r && isInt(r.hit) && isInt(r.of) && r.hit <= r.of;
const isCi = (ci) => ci === null || (Array.isArray(ci) && ci.length === 2 && ci.every((n) => typeof n === "number" && n >= 0 && n <= 1) && ci[0] <= ci[1]);
// A field an accessor reaches, or undefined when the path is not there.
const reach = (f, x) => {
  try {
    return f(x);
  } catch {
    return undefined;
  }
};

// A format 3 headline (headlineV3): the population adds up, every ratio is
// hits over checks, and each pair of bounds is over the same findings. From
// rules version 4 it gives severity agreement and the finder too.
function headlineProblems(s, at, rulesVersion) {
  const p = [];
  const need = (cond, what) => {
    if (!cond) p.push(`${at}: ${what}`);
  };
  const pop = s?.population ?? {};
  need(["planned", "complete", "incomplete", "failed", "unstarted", "retries"].every((k) => isInt(pop[k])) && pop.complete + pop.incomplete + pop.failed + pop.unstarted === pop.planned, "population must count every planned review as complete, incomplete, failed or never started, and the retries");
  need(isRatio(s?.issueRecall?.all) && isRatio(s?.issueRecall?.criticalMajor), "issueRecall must give all and critical plus major as hits over checks");
  for (const name of ["precision", "uniqueIssuePrecision"]) {
    const b = s?.[name];
    need(isRatio(b?.lower) && isRatio(b?.upper) && b.lower.of === b.upper.of && b.lower.hit <= b.upper.hit, `${name} must be a lower and an upper bound over the same findings`);
  }
  need(isRatio(s?.redundancy) && isRatio(s?.controls), "redundancy and controls must be hits over checks");
  if (rulesVersion >= 4) {
    const sev = s?.severity;
    need(["exact", "withinOne", "oneOff", "off"].every((k) => isRatio(sev?.[k]) && sev[k].of === sev.exact.of) && isInt(sev?.over) && isInt(sev?.under) && isInt(sev?.unknown), "severity must give exact, within one, one off and off as hits over the same found issues, with the over-rated, under-rated and unknown counts");
    const f = s?.finder;
    need(isRatio(f?.match) && f.byExpected && typeof f.byExpected === "object" && Object.values(f.byExpected).every(isRatio) && isInt(f?.byFinder?.scanner) && isInt(f?.byFinder?.reviewer) && isInt(f?.scannerExpectedReviewerFound) && isInt(f?.unjudged), "finder must give the match and each expected finder as hits over checks, the scanner and reviewer finds, the scanner-expected finds the reviewer made alone, and the unjudged ones");
  }
  return p;
}

// Every problem with an entry, one line each; empty when it is sound.
export function entryProblems(e) {
  const p = [];
  const need = (cond, what) => {
    if (!cond) p.push(`${e?.runId ?? "entry"}: ${what}`);
  };
  need(e && typeof e === "object", "the entry is not an object");
  if (!e || typeof e !== "object") return p;
  need(e.version === INDEX_VERSION, `version must be ${INDEX_VERSION}`);
  need(typeof e.runId === "string" && /^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+$/.test(e.runId), "runId must be <date>-<name>");
  need(typeof e.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && e.runId?.startsWith(e.date), "date must be the run's start date, which the run id begins with");
  need(typeof e.suite === "string" && e.suite !== "", "suite is missing");
  need(e.split === "dev" || e.split === "test", "split must be dev or test");
  need(e.splitHash === null || HEX64.test(e.splitHash ?? ""), "splitHash must be a sha256 or null");
  need(e.subset === undefined || (typeof e.subset === "string" && e.subset !== "" && e.subset !== "all"), "subset must name the split file's subset the run used, or be absent");
  need(e.purpose === undefined || PURPOSES.includes(e.purpose), `purpose must be ${PURPOSES.join(", ")}, or absent`);
  need(e.seenDiagnostic !== true && e.publishable !== false && e.diagnostic === undefined, "a diagnostic artifact is never indexed");
  need(e.tunedOn === undefined || e.tunedOn === true, "tunedOn must be true, or absent: the reviewer was tuned on these cases");
  need(e.mode === "review" || e.mode === "scan", "mode must be review or scan");
  need(e.path === "laptop" || e.path === "server", "path must be laptop or server");
  const b = e.build;
  if (!b || typeof b !== "object") {
    need(false, "build is missing");
  } else if (b.package !== undefined) {
    need(b.commit === undefined && b.dirty === undefined, "a package build must not mix local build fields (commit, dirty) with package");
    const match = typeof b.package === "string" ? NPM_PACKAGE_LABEL.exec(b.package) : null;
    need(match !== null, `package build must name a published npm package ("npm ${PACKAGE_NAME}@<version>"), not ${JSON.stringify(b.package)}`);
    need(SHA512_SRI.test(b.integrity ?? ""), "a package build must give its full sha512 integrity");
    need(HEX40.test(b.harness ?? ""), "a package build must name the full 40-character harness commit");
    need(typeof b.harnessDirty === "boolean", "a package build must record harnessDirty as true or false");
    if (match) {
      const version = match[1];
      need(b.short === `v${version}`, `a package build's short name must be v${version}, not ${JSON.stringify(b.short)}`);
      need(b.cliVersion === null || b.cliVersion === version, `a package build's cliVersion must be ${version} (or null), not ${JSON.stringify(b.cliVersion)}`);
      need(e.release === version, `a package build entry's release must match its package version ${version}, not ${JSON.stringify(e.release)}`);
    }
    need(e.split === "test", "a package build entry must be a held-out (test split) release run");
  } else {
    need(b.integrity === undefined && b.harness === undefined && b.harnessDirty === undefined, "a local build must not mix package build fields (integrity, harness, harnessDirty) with commit");
    need(HEX40.test(b.commit ?? "") && typeof b.short === "string" && b.commit.startsWith(b.short) && typeof b.dirty === "boolean", "build must name the full commit, its short form and whether the tree was dirty");
  }
  need(e.reviewers && typeof e.reviewers === "object" && Object.values(e.reviewers).every((r) => r && "version" in r && "model" in r), "reviewers must give each reviewer's version and model");
  need(Array.isArray(e.configs) && e.configs.length > 0 && e.configs.every((c) => typeof c === "string"), "configs must list the run's configurations");
  need(isInt(e.repeat, 1), "repeat must be a whole number of at least 1");
  need(e.intent === undefined || e.intent === "on", "intent must be \"on\" or left out (off)");
  need(e.stages === undefined || ["one-step", "staged", "auto"].includes(e.stages), "stages must be one-step, staged, auto or left out");
  need(e.effort === undefined || ["low", "medium", "high", "xhigh", "max"].includes(e.effort), "effort must be low, medium, high, xhigh, max or left out");
  need(e.caseIds === null || (Array.isArray(e.caseIds) && e.caseIds.every((id) => /^[a-z]+\/[^@]+@[0-9a-f]{8}$/.test(id))), "caseIds must be <suite>/<name>@<hash8> ids, or null when the run did not record its case hashes");
  need(e.ended && "how" in e.ended && "why" in e.ended, "ended must say how the run ended");
  need(e.scores && typeof e.scores === "object" && Object.keys(e.scores).length > 0, "scores must hold each configuration's headline numbers");
  for (const [config, s] of Object.entries(e.scores ?? {})) {
    need(e.configs?.includes(config), `scores names ${config}, which configs does not list`);
    if (e.legacy) {
      need(isRatio(s.recall) && isRatio(s.precision) && isRatio(s.controls), `scores.${config}: recall, precision and controls must be hits over checks`);
      need(isInt(s.samples) && isInt(s.complete) && isInt(s.incomplete) && isInt(s.failed) && s.complete + s.incomplete + s.failed === s.samples, `scores.${config}: complete, incomplete and failed must add up to samples`);
    } else headlineProblems(s, `scores.${config}`, e.rulesVersion).forEach((what) => need(false, what));
  }
  need(e.release === null || (typeof e.release === "string" && e.release !== ""), "release must be a version or null");
  if (e.outside !== undefined) outsideProblems(e.outside).forEach((what) => need(false, what));
  if (e.split === "test") {
    need(typeof e.release === "string" && e.release !== "", "a held-out (test split) entry must name the release it was run for; no held-out case runs outside a release");
    need(e.perCase === null, "a held-out (test split) entry holds aggregates only: perCase must be null, and the per-case detail stays in the asset");
  } else need(e.perCase && typeof e.perCase === "object", "perCase is missing");
  const a = e.asset ?? {};
  need(typeof a.url === "string" && a.url.endsWith(`/${e.runId}.tar.gz`) && HEX64.test(a.sha256 ?? "") && isInt(a.bytes, 1) && isInt(a.files, 1) && HEX64.test(a.listHash ?? ""), "asset must give the url of <run-id>.tar.gz, its sha256, bytes, file count and list hash");
  need(HEX64.test(e.privateListHash ?? ""), "privateListHash must be the list hash of the full local folder");
  need(typeof e.accepted === "boolean", "accepted must be true or false");
  need(e.accepted || (e.acceptedAt === null && e.acceptedBy === null), "an entry that is not accepted has no acceptedAt or acceptedBy");
  need(!e.accepted || (typeof e.acceptedAt === "string" && typeof e.acceptedBy === "string" && e.acceptedBy !== ""), "an accepted entry names when it was accepted and the person who accepted it");
  // A baseline is a full run: one its budget, a halt or a person stopped is listed, never accepted (failure 9).
  need(!e.accepted || e.ended?.how === "finished", `an accepted entry must have finished; this one ended "${e.ended?.how ?? "unknown"}"`);
  need(!e.accepted || e.scannersComplete === true, "an accepted entry must record every scanner its cases need as installed (scannersComplete true)");
  need(typeof e.legacy === "boolean", "legacy must be true or false");
  if (e.legacy === false) {
    // A run scored with format 3: its rules, its rulings and its case set. A
    // scanner-only run is scored under the scan rules (lib/scan-score.mjs),
    // versioned from 1.
    need(isInt(e.rulesVersion, e.mode === "scan" ? 1 : 3), "rulesVersion must be the rules version of the format 3 score the entry cites");
    need(HEX64.test(e.rulesHash ?? ""), "rulesHash must be the sha256 of that score's rules block");
    need(e.decisionsHash === null || HEX64.test(e.decisionsHash ?? ""), "decisionsHash must be the sha256 of the adjudication file the score read, or null");
    need(Array.isArray(e.caseIds) && e.caseIds.length > 0, "caseIds must list the run's cases");
    need(Array.isArray(e.caseIds) && e.caseSetHash === caseSetHash(e.caseIds), "caseSetHash must be the hash of caseIds");
    for (const [config, cases] of Object.entries(e.perCase ?? {})) {
      for (const [id, c] of Object.entries(cases ?? {})) {
        need(e.caseIds?.includes(id) && isRatio(c?.issueRecall) && isRatio(c?.criticalMajor) && isRatio(c?.precision?.lower) && isRatio(c?.precision?.upper) && isRatio(c?.controls), `perCase.${config}.${id}: must be one of caseIds, with issueRecall, criticalMajor, the precision bounds and controls as hits over checks`);
      }
    }
    // What the trend reads: when the run started, the intervals, and each bug's results.
    need(typeof e.startedAt === "string" && e.startedAt.startsWith(e.date ?? "?"), "startedAt must be the time the run started, on its date");
    need(typeof e.draft === "boolean", "draft must be true or false");
    for (const [config, s] of Object.entries(e.scores ?? {})) {
      for (const m of ISSUE_METRICS) need(isCi(reach(m.headline, s)?.ci), `scores.${config}: ${m.name}.ci must be [lower, upper] within 0 and 1, or null`);
    }
    const iv = e.intervals;
    need(iv && (iv.cluster === "case" ? iv.groups === null : iv.cluster === "repoGroup" && (e.caseIds ?? []).every((id) => typeof iv.groups?.[id] === "string")) && isInt(iv.resamples, 1) && typeof iv.level === "number" && isInt(iv.minClusters, 1), "intervals must name the cluster (case, or repoGroup with every case's group), the resamples, the level and the fewest clusters for an interval");
    if (e.split === "test") need(e.perBug === null, "a held-out (test split) entry holds aggregates only: perBug must be null");
    else need(e.perBug && typeof e.perBug === "object" && Object.values(e.perBug).every((cases) => Object.entries(cases ?? {}).every(([id, bugs]) => e.caseIds?.includes(id) && Object.values(bugs ?? {}).every((b) => Array.isArray(b?.found) && b.found.every((f) => typeof f === "boolean")))), "perBug must give, per configuration and case, each bug's result in every repeat");
  }
  if (e.legacy) {
    need(e.accepted === false, "a legacy run is never accepted");
    need(Object.values(e.scores ?? {}).every((s) => s.recall?.ci === null && s.precision?.ci === null), "a legacy run has no intervals");
    need(typeof e.scoreFile === "string" && typeof e.specsFrom === "string", "a legacy run names its score file and the specs it read");
    need(e.scorer && HEX40.test(e.scorer.commit ?? "") && HEX64.test(e.scorer.sha256 ?? ""), "a legacy run names the commit of the scorer that wrote its score and that scorer's list hash");
    need(Array.isArray(e.scoreFiles) && e.scoreFiles.some((s) => s.file === e.scoreFile) && e.scoreFiles.every((s) => typeof s.file === "string" && typeof s.scores === "string" && typeof s.specsFrom === "string" && HEX40.test(s.scorer?.commit ?? "") && HEX64.test(s.scorer?.sha256 ?? "")), "scoreFiles must name, for every stored score, the run it scores, its specs and its scorer");
    need(e.originals && HEX40.test(e.originals.commit ?? "") && e.originals.path === `benchmark/results/${e.runId}`, "a legacy run names the commit that held its original folder");
    need(Array.isArray(e.notes), "notes must list what the run did not record");
  }
  return p;
}

// ---------------------------------------------------------------------------
// Groups and the accepted pointer.
//
// benchmark/index/accepted.json:
//   { version: 1, commit, runId, scoreHash, [boardHash,] acceptedAt, acceptedBy,
//     groups: { <group key>: { runId, commit, scoreHash, [boardHash,] acceptedAt, acceptedBy } } }
// boardHash is there when the entry carries board numbers (outside).
// Each group key names the run the trend compares that group's newer runs
// against. The top level names the run accepted last, of either mode. The
// reviewer loop's base is the commit of the review run accepted last, which
// loop/propose.mjs reads from the review groups of our own reviewers, so a
// scanner-only or a control accept never moves it.
export const ACCEPTED_VERSION = 1;
export const acceptedPath = (index = indexRoot) => join(index, "accepted.json");

// The reviewer a configuration ran: its id without the graph setting.
const reviewerOf = (config) => config.replace(/-graph-(on|off)$/, "");

// The group of each configuration of an entry: runs of one group are
// compared, runs of two groups never are. The key is
// suite|split|splitHash|mode|path|reviewer|model|config|rulesVersion, with
// "none" for a missing split hash and for the reviewer and model of a scan
// entry, and "legacy" for the rules of a run its own scorer scored. A run
// whose OpenQodex reviewer got the case's title and body ends its key with
// "intent-on", so it is never compared with a run that did not. A run made
// with --stages ends it with "stages-<mode>" in the same way, and a run made
// with --reviewer-effort ends it with "effort-<level>".
export function groupKeys(e) {
  return e.configs.map((config) => {
    const scan = e.mode === "scan";
    const reviewer = scan ? "none" : reviewerOf(config);
    const model = scan ? "none" : (e.reviewers?.[reviewer]?.model ?? "unknown");
    // A subset ends the key only when the run named one (failure 11).
    const key = [e.suite, e.split, e.splitHash ?? "none", e.mode, e.path, reviewer, model, config, e.rulesVersion ?? "legacy", ...(e.subset ? [e.subset] : []), ...(e.purpose ? [e.purpose] : []), ...(e.intent === "on" ? ["intent-on"] : []), ...(e.stages ? [`stages-${e.stages}`] : []), ...(e.effort ? [`effort-${e.effort}`] : [])].join("|");
    return { key, config, reviewer, model };
  });
}

// The hash the accepted pointer records for an entry: sha256 over the
// canonical JSON of the run, its build commit (or package build identity),
// its rules and rulings, its cases and every number the trend reads.
// Marking the entry accepted does not change it.
export function scoreHash(e) {
  const pick = (k) => e[k] ?? null;
  const base = { runId: pick("runId"), commit: e.build?.commit ?? null, rulesVersion: pick("rulesVersion"), rulesHash: pick("rulesHash"), decisionsHash: pick("decisionsHash"), caseSetHash: pick("caseSetHash"), caseIds: pick("caseIds"), scores: pick("scores"), perCase: pick("perCase"), perBug: pick("perBug"), intervals: pick("intervals"), ...(e.intent === "on" ? { intent: "on" } : {}), ...(e.stages ? { stages: e.stages } : {}), ...(e.effort ? { effort: e.effort } : {}) };
  if (isPackageBuild(e.build)) {
    return sha256(canonical({
      ...base,
      package: e.build.package,
      integrity: e.build.integrity ?? null,
      harness: e.build.harness ?? null,
      harnessDirty: e.build.harnessDirty ?? null,
      short: e.build.short ?? null,
      cliVersion: e.build.cliVersion ?? null,
      release: pick("release"),
    }));
  }
  return sha256(canonical(base));
}

// The hash the accepted pointer records for an entry's board numbers
// (outside), or null when it has none. Accept records it, and so does a
// board refresh of an accepted entry after it checks the numbers against
// the run's board output.
export function boardHash(e) {
  return e.outside === undefined ? null : sha256(canonical(e.outside));
}

// One accepted pointer record, in canonical key order for both local and
// package builds. Both trend.mjs --accept and publish-run.mjs recordBoard
// call this helper so a board refresh keeps every package field.
export function acceptedRecord(entry, { acceptedAt = entry.acceptedAt, acceptedBy = entry.acceptedBy, score = scoreHash(entry), board = boardHash(entry) } = {}) {
  const identity = isPackageBuild(entry.build)
    ? { package: entry.build.package, integrity: entry.build.integrity, harness: entry.build.harness }
    : { commit: entry.build.commit };
  return {
    runId: entry.runId,
    ...identity,
    scoreHash: score,
    ...(board === null ? {} : { boardHash: board }),
    acceptedAt,
    acceptedBy,
  };
}

// Structural check for a package-build pointer record in accepted.json:
// no local commit, plus every field acceptedProblems requires. Used by
// both acceptedProblems and loop/propose.mjs trustedBase.
export const isValidPackagePointer = (a) => Boolean(
  a
  && typeof a === "object"
  && a.commit === undefined
  && typeof a.runId === "string"
  && typeof a.package === "string"
  && NPM_PACKAGE_LABEL.test(a.package)
  && SHA512_SRI.test(a.integrity ?? "")
  && HEX40.test(a.harness ?? "")
  && HEX64.test(a.scoreHash ?? "")
  && typeof a.acceptedAt === "string"
  && typeof a.acceptedBy === "string"
  && a.acceptedBy !== "",
);

// Every problem with the accepted pointer against the index entries
// (`entries`: run id to entry), one line each; empty when it is sound.
export function acceptedProblems(pointer, entries) {
  if (!pointer || typeof pointer !== "object") return ["accepted.json: it is not an object"];
  const p = [];
  const need = (cond, what) => {
    if (!cond) p.push(`accepted.json: ${what}`);
  };
  need(pointer.version === ACCEPTED_VERSION, `version must be ${ACCEPTED_VERSION}`);
  const named = (a, at) => {
    const pkg = a?.package !== undefined || a?.integrity !== undefined || a?.harness !== undefined;
    if (pkg) {
      need(a?.commit === undefined, `${at} must not mix commit with package pointer fields`);
      need(isValidPackagePointer(a && typeof a === "object" && a.commit !== undefined ? { ...a, commit: undefined } : a), `${at} must give the run id, its published npm package, sha512 integrity, full harness commit, score hash, when it was accepted and by whom`);
    } else {
      need(typeof a?.runId === "string" && HEX40.test(a?.commit ?? "") && HEX64.test(a?.scoreHash ?? "") && typeof a?.acceptedAt === "string" && typeof a?.acceptedBy === "string" && a.acceptedBy !== "", `${at} must give the run id, its full commit, the score hash, when it was accepted and by whom`);
    }
    const e = entries.get(a?.runId);
    if (!e) {
      need(false, `${at} names ${a?.runId}, which the index does not hold`);
      return null;
    }
    need(e.accepted === true, `${at} names ${e.runId}, whose entry is not marked accepted`);
    if (isPackageBuild(e.build)) {
      need(pkg && a?.commit === undefined, `${at} names package build ${e.runId} without a package pointer`);
      need(e.build.package === a?.package, `${at} names package ${a?.package}, not ${e.runId}'s package ${e.build.package}`);
      need(e.build.integrity === a?.integrity, `${at} names integrity ${a?.integrity}, not ${e.runId}'s integrity`);
      need(e.build.harness === a?.harness, `${at} names harness ${a?.harness}, not ${e.runId}'s harness commit`);
    } else {
      need(!pkg, `${at} names local build ${e.runId} with package pointer fields`);
      need(e.build?.commit === a.commit, `${at} names the commit ${a.commit}, not ${e.runId}'s build commit`);
    }
    need(scoreHash(e) === a.scoreHash, `${at}: the entry ${e.runId} changed since it was accepted (its score hash is now ${scoreHash(e)}, the pointer holds ${a.scoreHash}); restore the entry from git, since a published entry's numbers never change`);
    need((a.boardHash ?? null) === boardHash(e), `${at}: the board numbers of ${e.runId} are not the ones recorded (their hash is ${boardHash(e) ?? "none"}, the pointer holds ${a.boardHash ?? "none"}); restore the entry from git, or refresh them with node benchmark/publish-run.mjs <run folder> --write-index`);
    return e;
  };
  named(pointer, "the last accepted run");
  const groups = pointer.groups && typeof pointer.groups === "object" ? pointer.groups : null;
  need(groups !== null, "groups must map each group key to its accepted run");
  for (const [key, a] of Object.entries(groups ?? {})) {
    const e = named(a, `group ${key}`);
    if (e) need(groupKeys(e).some((g) => g.key === key), `group ${key} names ${e.runId}, which holds no configuration of that group`);
  }
  need(Object.values(groups ?? {}).some((a) => a.runId === pointer.runId), "the last accepted run is the accepted run of no group");
  return p;
}
