// Runs the scanner ensemble against the developer's working tree and turns
// what survives into review candidates.
//
// Order of work: the selector (select.ts) decides which builtin scanners
// the change calls for, from the files, the project each file is in and the
// config; the tool is resolved only for those, scanners run in a bounded
// pool (sized by cores and memory unless overridden), then one pipeline:
// paths rebased to repo-relative, the
// changed-line filter, the fixture filter, `disabled_rules`, one fixed
// order, cross-scanner dedup, a severity sort, candidate ids. Custom
// scanners join after the builtins through the same pipeline. Every raw
// finding leaves one entry in the scan's trail: the stage that dropped it,
// or the candidate it became (trailOf).
//
// Nothing a scanner does can reject this function: a missing tool, a
// failed install, a timeout, bad JSON or a thrown error all become a status
// and a one-line reason in that scanner's summary. Static analysis is
// additive context, never a gate on its own.

import fs from "node:fs";
import path from "node:path";
import {
  fingerprintSecrets,
  isOwnCandidate,
  mapScannerSeverity,
  matchesGlob,
  REDACTED,
  redactSecrets,
  scannerConcurrency,
  SETTINGS_RULE,
  SUPPRESSION_RULE,
} from "@openqodex/core";
import type {
  AdapterResult,
  BuiltinScanner,
  Candidate,
  Config,
  DiffCoverage,
  ResolveTool,
  ScanResult,
  ScannerRunSummary,
  ScannerSelection,
  ScannerSource,
  ScannerStages,
  StaticFinding,
  TrailEntry,
  TrailStage,
} from "@openqodex/core";
import { checkoutReason } from "./exec.js";
import { sameProblemClass } from "./same-problem.js";
import { ADAPTERS, IN_PROCESS, SETTINGS_FILES, matchesSettingsFile } from "./adapters/index.js";
import { repoFacts, type RepoFacts } from "./detect.js";
import { DISABLED_REASON, NOTHING_TO_CHECK, selectScanners, type ScannerChoice } from "./select.js";
import type { SettingsFile } from "./adapters/index.js";
import type { SettingsReader } from "./shared-settings.js";
import { readRepoFile, repoFileOrReason, scannerInputs } from "./adapters/read.js";
import type { Adapter } from "./adapters/index.js";
import { dropFixtureFindings, overlapsCoverage } from "./filter.js";
import { laptopScratch, scratchAt, type Scratch } from "./scratch.js";
import { isMinifiedFile, SEMGREP_MAX_TARGET_BYTES } from "./adapters/semgrep.js";
import {
  baseAdvisoryKey,
  consolidateOsvFindings,
  copyDependencyFact,
  copyUnanchoredFlag,
  getBaseAdvisoryMap,
  getDependencyFact,
  isUnanchoredFinding,
  severityRank,
  type BaseAdvisoryMap,
} from "./adapters/osv-scanner.js";
import { findMarkers, SUPPRESSION_MARKERS } from "./suppression.js";

// A custom scanner prepared by the custom module. `skipped` is set when the
// entry must not run (untrusted, changed since approval); the runner then
// records that summary and never calls `run`. `wants`: whether the change
// holds a file it checks. `paths`, when given: those files, the changed
// files its `paths` globs match; the runner then asks it instead of `wants`
// and records them in the scan's selection. `scratch`: where the run may
// write (scratch.ts); the laptop's places when left out.
export type CustomAdapter = {
  source: ScannerSource;
  skipped: ScannerRunSummary | null;
  wants(changedPaths: string[]): boolean;
  paths?(changedPaths: string[]): string[];
  run(args: { repoDir: string; changedPaths: string[]; scratch?: Scratch }): Promise<AdapterResult & { version: string | null }>;
};

export type RunScannersResult = {
  scan: ScanResult;
  // Raw matched secrets, in memory only, for redacting the brief. Never persist.
  secrets: string[];
  // The rules scanners that ran checked, token to files: what lets a review
  // pattern (lens) the rule covers stand down.
  checked: Map<string, Set<string>>;
};

// One scanner's run before the shared pipeline.
// `summary.reason` is the raw text here; it is redacted and cut to one line
// only once every scanner's secrets are known.
type Outcome = {
  summary: ScannerRunSummary;
  findings: StaticFinding[];
  secrets: string[];
  checked?: { token: string; files: string[] }[];
  baseAdvisories?: BaseAdvisoryMap;
};

export async function runScanners(args: {
  repoDir: string;
  changedPaths: string[];
  // A supplied snapshot list, or discovery deferred until a tree adapter runs.
  // Absent for callers that scan only the change.
  inventory?: string[] | (() => Promise<string[]>);
  // The changed lines. Absent for a whole-repo review: then every finding
  // in a file of `changedPaths` is kept, whatever its line.
  coverage?: DiffCoverage;
  // The base's copy of a file (null when the base has none): tells whether a
  // change altered what a scanner reads from a shared file such as
  // pyproject.toml, and distinguishes a whole-added lockfile from a modified
  // one. Without it, an unanchored lockfile advisory is not counted.
  baseText?: (path: string) => Promise<string | null>;
  config: Config;
  resolveTool: ResolveTool;
  custom?: CustomAdapter[];
  only?: ScannerSource[];
  skip?: ScannerSource[];
  onProgress?: (line: string) => void;
  // Where the run writes (scratch.ts). Left out, the laptop's places: caches
  // under the OpenQodex home, temporary folders in the system temp folder.
  // Given, for a server run: every folder the run makes or fills is under
  // this one, and every scanner process gets its HOME and TMPDIR there. The
  // caller removes it when the run is done.
  scratchRoot?: string;
  // Maximum scanners to run at once. Left out, sized from host cores and
  // memory (scannerConcurrency).
  concurrency?: number;
  // Optional review deadline (ms since epoch) to cap scaled scanner timeouts.
  deadlineAt?: number;
}): Promise<RunScannersResult> {
  const selected = (source: ScannerSource): boolean =>
    (!args.only || args.only.includes(source)) && !(args.skip ?? []).includes(source);
  const scratch = args.scratchRoot === undefined ? laptopScratch() : scratchAt(args.scratchRoot);

  // Read once for the whole run: every scanner and the suppression check ask
  // the same questions about the same files.
  const facts = repoFacts(args.repoDir);
  // The changed files a built-in scanner may be handed: no link, nothing
  // outside the repository (adapters/read.ts, isScannerInput). The settings
  // and suppression checks below still read every changed path, through
  // their own checks.
  // A refused file a scanner would have checked is named in its reason.
  const { inputs, refused } = scannerInputs(args.repoDir, args.changedPaths);
  const treeAdapters = ADAPTERS.filter((a) => a.tree && selected(a.source) && !args.config.disabledScanners.includes(a.source) && !a.skip?.());
  let treeInputs: ReturnType<typeof scannerInputs> | undefined;
  let inventoryError: string | null = null;
  if (args.inventory !== undefined && treeAdapters.length > 0) {
    try {
      const inventory = typeof args.inventory === "function" ? await args.inventory() : args.inventory;
      const paths = [...new Set(treeAdapters.flatMap((a) => a.files(inventory, facts)))];
      if (paths.length > 0) treeInputs = scannerInputs(args.repoDir, paths);
    } catch (err) {
      inventoryError = `Repository lockfiles: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  const chosen = selectScanners({ repoDir: args.repoDir, paths: inputs, inventory: treeInputs?.inputs, config: args.config, facts });
  const choices = new Map(chosen.map((c) => [c.scanner, c]));
  const selection: ScannerSelection[] = [
    ...chosen.map(({ scanner, wanted, paths, projects, skip }) => ({ scanner, wanted, paths, projects, skip })),
    ...(args.custom ?? []).map((c) => customSelection(c, args.changedPaths)),
  ];
  const builtins: (() => Promise<Outcome>)[] = ADAPTERS.filter((a) => selected(a.source)).map((adapter) => () =>
    guard(adapter.source, async () => {
      const treeError = treeAdapters.includes(adapter) ? inventoryError : null;
      const choice = choices.get(adapter.source)!;
      if (treeError && choice.paths.length === 0) return skippedOutcome(adapter.source, "failed", treeError, Date.now());
      const outcome = await runBuiltin(adapter, choice, facts, { ...args, changedPaths: inputs, scratch, inventoryError: treeError });
      const heldBack = new Map([...refused, ...(adapter.tree ? treeInputs?.refused ?? [] : [])]);
      const held = heldBack.size === 0 || outcome.summary.status === "disabled" ? [] : adapter.files([...heldBack.keys()], facts);
      if (held.length === 0) return outcome;
      const named = held.map((p) => `${p}: ${heldBack.get(p)}`).join("; ");
      return { ...outcome, summary: { ...outcome.summary, reason: outcome.summary.reason ? `${named}; ${outcome.summary.reason}` : named } };
    }),
  );
  const customs: (() => Promise<Outcome>)[] = (args.custom ?? [])
    .filter((c) => selected(c.source))
    .map((custom) => () => guard(custom.source, () => runCustom(custom, { ...args, scratch })));
  const limit = normalizeConcurrency(args.concurrency ?? scannerConcurrency());
  const outcomes = await runPool([...builtins, ...customs], limit);

  const secrets = outcomes.flatMap((o) => o.secrets);

  // Adapters do not agree on what a finding's path is relative to, and the
  // changed-line filter matches coverage keys by exact string, so every
  // path is rebased onto the repo root first.
  const inScope = new Set(args.changedPaths);
  const coverage = args.coverage;
  const raw = outcomes.flatMap((o) => toRunDirRelative(o.findings, args.repoDir));
  // An unanchored lockfile advisory (emitted at line 1) stays counted only when
  // the base has no copy of the file (the change added the lockfile whole).
  // For a modified lockfile, changed line 1 must not promote it to a candidate.
  const addedUnanchored = new Set<string>();
  if (coverage && args.baseText) {
    const paths = new Set<string>();
    for (const f of raw) {
      if (isUnanchoredFinding(f) && inScope.has(f.filePath) && overlapsCoverage(f, coverage)) paths.add(f.filePath);
    }
    await Promise.all(
      [...paths].map(async (filePath) => {
        if ((await args.baseText!(filePath).catch(() => "")) === null) addedUnanchored.add(filePath);
      }),
    );
  }
  // The stage that dropped each finding one did: the trail's record of it.
  const dropped = new Map<StaticFinding, TrailStage>();
  const lineStage = (f: StaticFinding): TrailStage | null => {
    if (coverage) {
      if (isUnanchoredFinding(f) && inScope.has(f.filePath) && !addedUnanchored.has(f.filePath)) return "changed-lines";
      if (overlapsCoverage(f, coverage)) return null;
    } else if (inScope.has(f.filePath)) {
      return null;
    }
    return inScope.has(f.filePath) ? "changed-lines" : "outside-change";
  };
  const informational = new Set<StaticFinding>();
  const treePaths = new Map(ADAPTERS.filter((a) => a.tree).map((a) => [a.source,
    new Set((choices.get(a.source)?.paths ?? []).map((p) => path.normalize(p))),
  ]));
  let merged = raw.filter((f) => {
    const stage = lineStage(f);
    if (stage !== null && args.inventory !== undefined && treePaths.get(f.source as BuiltinScanner)?.has(f.filePath)) {
      informational.add(f);
      return true;
    }
    if (stage !== null) dropped.set(f, stage);
    return stage === null;
  });
  const baseAdvisories = outcomes.find((o) => o.baseAdvisories !== undefined)?.baseAdvisories;
  const baseMatched = new Set<StaticFinding>();
  if (baseAdvisories && baseAdvisories.size > 0) {
    // Collect head versions per (filePath, packageName, advisoryId) across all
    // raw lockfile findings carrying dependency facts, so an untouched
    // pre-existing vulnerable version still counts in Vh when deciding whether
    // another vulnerable copy was added rather than bumped in place.
    const headVersions = new Map<string, Map<string, Set<string>>>();
    for (const f of raw) {
      const fact = getDependencyFact(f);
      if (!fact) continue;
      let byKey = headVersions.get(f.filePath);
      if (!byKey) {
        byKey = new Map();
        headVersions.set(f.filePath, byKey);
      }
      for (const id of [f.ruleId, ...(fact.aliases ?? [])]) {
        if (!id) continue;
        const key = baseAdvisoryKey(fact.name, id);
        let versions = byKey.get(key);
        if (!versions) {
          versions = new Set();
          byKey.set(key, versions);
        }
        versions.add(fact.version);
      }
    }
    for (const f of merged) {
      if (informational.has(f)) continue;
      const fact = getDependencyFact(f);
      if (!fact) continue;
      const baseByKey = baseAdvisories.get(f.filePath);
      if (!baseByKey) continue;
      const ids = [f.ruleId, ...(fact.aliases ?? [])];
      const baseVersions = new Set<string>();
      let maxBaseRank = -1;
      for (const id of ids) {
        if (!id) continue;
        const entry = baseByKey.get(baseAdvisoryKey(fact.name, id));
        if (!entry) continue;
        for (const v of entry.versions) baseVersions.add(v);
        if (entry.maxSeverityRank > maxBaseRank) maxBaseRank = entry.maxSeverityRank;
      }
      // Base severity ranks come from osv-scanner's CVSS scale, whereas
      // cargo-deny rates every vulnerability "high" regardless of CVSS score.
      // Only compare severity ranks for findings on the same scale.
      const worsened = f.source === "osv-scanner" && severityRank(f.severity) > maxBaseRank;
      if (baseVersions.size === 0 || worsened) continue;
      if (baseVersions.has(fact.version)) {
        informational.add(f);
        baseMatched.add(f);
        continue;
      }
      const headByKey = headVersions.get(f.filePath);
      const vh = new Set<string>();
      if (headByKey) {
        for (const id of ids) {
          if (!id) continue;
          const versions = headByKey.get(baseAdvisoryKey(fact.name, id));
          if (!versions) continue;
          for (const v of versions) vh.add(v);
        }
      }
      let added = 0;
      for (const v of vh) if (!baseVersions.has(v)) added++;
      let removed = 0;
      for (const v of baseVersions) if (!vh.has(v)) removed++;
      if (added <= removed) {
        informational.add(f);
        baseMatched.add(f);
      }
    }
  }
  let own: StaticFinding[] = [];
  if (coverage) {
    // A changed settings file and an added suppression comment silence their
    // scanner in every later run, so --only and --skip, which pick scanners
    // for this run, keep them. scanners.disable, the repository's choice that
    // the scanner never runs here, leaves them out with it.
    const wanted = (s: BuiltinScanner) => !args.config.disabledScanners.includes(s);
    // concat, not push(...): a spread of many thousands of candidates as
    // arguments overflows the call stack.
    own = (
      await settingsFindings({
        repoDir: args.repoDir,
        changedPaths: args.changedPaths,
        coverage,
        baseText: args.baseText,
        wanted,
      })
    ).concat(await suppressionFindings({ repoDir: args.repoDir, changedPaths: args.changedPaths, coverage, wanted, facts }));
    merged = merged.concat(own);
  }

  // Fixture, mock and snapshot files hold throwaway data shaped like the
  // real thing; hits there are noise unless the developer asks for them.
  // A changed settings file is never dropped: one in a fixture folder can
  // govern code outside it (a root ruff.toml can `extend` it), so it can hide
  // findings the report shows. A suppression comment goes through the filter
  // like a hit: it only silences findings in its own file, and the filter
  // hides those findings too.
  let postFixture = merged;
  let fixturesDropped = 0;
  if (!args.config.includeFixtures) {
    const settings = new Set(merged.filter((f) => f.ruleId === SETTINGS_RULE && isOwnCandidate(f)));
    const fixtures = dropFixtureFindings(merged.filter((f) => !settings.has(f)));
    postFixture = [...fixtures.kept, ...settings];
    const survived = new Set(postFixture);
    for (const f of merged) {
      if (survived.has(f)) continue;
      dropped.set(f, "fixture");
      if (!informational.has(f)) fixturesDropped++;
    }
  }

  const postRules =
    args.config.disabledRules.length === 0
      ? postFixture
      : postFixture.filter((f) => {
          const off = args.config.disabledRules.some((glob) => matchesGlob(`${f.source}:${f.ruleId}`, glob));
          if (off) dropped.set(f, "disabled-rule");
          return !off;
        });

  // One fixed order, whatever order the scanners printed in (checkov on
  // Linux prints its framework reports as they finish, issue #89): by
  // scanner in ensemble order (builtins, then custom scanners as configured),
  // then file, line start, line end, rule id and message. The dedup then sees
  // the same input every run, and the stable severity sort after it gives
  // the candidates, and so their ids, the order severity, scanner, file,
  // line start, line end, rule id, message.
  const ensemble = [...ADAPTERS.map((a) => a.source), ...(args.custom ?? []).map((c) => c.source)];
  const order = placeOrder(ensemble);
  const ordered = postRules.filter((f) => !informational.has(f)).sort(order);
  const outsideFindings = postRules.filter((f) => informational.has(f)).sort(order);
  const mergedInto = new Map<StaticFinding, string[]>();
  const absorbed = new Map<StaticFinding, StaticFinding>();
  const originalOf = new Map<StaticFinding, StaticFinding>();
  const deduped = consolidateOsvFindings(
    dedupByRuleClass(ordered, mergedInto, absorbed),
    mergedInto,
    absorbed,
    originalOf,
  );
  deduped.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));

  const ids = new Map<StaticFinding, string>();
  const candidates: Candidate[] = deduped.map((f, i) => {
    const id = `c${i + 1}`;
    ids.set(f, id);
    const orig = originalOf.get(f);
    if (orig) ids.set(orig, id);
    return {
      ...f,
      message: redactCut(f.message, secrets),
      id,
      token: `${f.source}:${f.ruleId}`,
      reviewSeverity: mapScannerSeverity(f.severity),
      ...(mergedInto.has(f) ? { alsoReportedBy: mergedInto.get(f) } : {}),
    };
  });
  const outside: Candidate[] = outsideFindings.map((f, i) => {
    const id = `o${i + 1}`;
    ids.set(f, id);
    dropped.set(f, "shown");
    return {
      ...f,
      message: redactCut(f.message, secrets),
      id,
      token: `${f.source}:${f.ruleId}`,
      reviewSeverity: mapScannerSeverity(f.severity),
      ...(baseMatched.has(f) ? { outsideReason: "base_advisory" as const } : {}),
    };
  });
  const { trail, omitted, stages } = trailOf(raw.concat(own), { dropped, absorbed, ids, order, secrets });

  const kept = new Map<ScannerSource, number>();
  for (const c of candidates) kept.set(c.source, (kept.get(c.source) ?? 0) + 1);
  const scanners = outcomes.map((o) => ({
    ...o.summary,
    keptCount: kept.get(o.summary.scanner) ?? 0,
    reason: o.summary.reason === null ? null : clipReason(redactCut(checkoutReason(o.summary.reason, args.repoDir), secrets), o.summary.scanner === "golangci"),
    stages: stages.get(o.summary.scanner) ?? { changedLines: 0, fixtures: 0, rules: 0, merged: 0 },
  }));
  args.onProgress?.(stageLine(scanners, candidates.length));

  const checked = new Map<string, Set<string>>();
  for (const o of outcomes) {
    if (o.summary.status !== "ran") continue;
    for (const c of o.checked ?? []) checked.set(c.token, new Set([...(checked.get(c.token) ?? []), ...c.files]));
  }

  return {
    scan: {
      candidates,
      ...(outside.length > 0 ? { outside } : {}),
      scanners,
      fixturesDropped,
      secretFingerprints: fingerprintSecrets(secrets),
      projects: projectsOf(args.changedPaths, facts),
      // A matched secret can sit in a changed file's name.
      selection: selection.map((c) => {
        const clean = (text: string) => redactSecrets(text, secrets);
        return { ...c, paths: c.paths.map(clean), projects: c.projects.map(clean), skip: c.skip === null ? null : clean(c.skip) };
      }),
      trail,
      trailOmitted: omitted,
    },
    secrets,
    checked,
  };
}

// The most entries a scan's trail holds. A whole-repository run of a large
// repository can raise many thousands of findings; past this the trail
// counts them instead.
const TRAIL_MAX = 5000;

// Kept and merged first: past TRAIL_MAX the trail loses the findings
// farthest from the change, never a candidate or what dedup folded into one.
const TRAIL_ORDER: readonly TrailStage[] = ["kept", "shown", "merged", "disabled-rule", "fixture", "changed-lines", "outside-change"];

// One trail entry per finding, a scanner's or OpenQodex's own: the stage
// that dropped it, the candidate it became (`id`), or the candidate dedup
// folded it into (`into`). And per scanner, how many each stage dropped,
// over every finding, written or not. Never the message: it can quote a
// secret. A matched secret can sit in a file's name too, and a finding a
// filter dropped has no candidate whose path a later pass redacts, so the
// token and the file are redacted here.
function trailOf(
  findings: StaticFinding[],
  at: {
    dropped: Map<StaticFinding, TrailStage>;
    absorbed: Map<StaticFinding, StaticFinding>;
    ids: Map<StaticFinding, string>;
    order: (a: StaticFinding, b: StaticFinding) => number;
    secrets: string[];
  },
): { trail: TrailEntry[]; omitted: number; stages: Map<ScannerSource, ScannerStages> } {
  const stages = new Map<ScannerSource, ScannerStages>();
  const COUNTED: Partial<Record<TrailStage, keyof ScannerStages>> = {
    "outside-change": "changedLines",
    "changed-lines": "changedLines",
    fixture: "fixtures",
    "disabled-rule": "rules",
    merged: "merged",
    shown: "shown",
  };
  const staged = findings.map((f) => {
    const stage: TrailStage = at.dropped.get(f) ?? (at.absorbed.has(f) ? "merged" : "kept");
    const field = COUNTED[stage];
    if (field !== undefined) {
      const counts = stages.get(f.source) ?? { changedLines: 0, fixtures: 0, rules: 0, merged: 0 };
      counts[field] = (counts[field] ?? 0) + 1;
      stages.set(f.source, counts);
    }
    return { f, stage };
  });
  staged.sort((a, b) => TRAIL_ORDER.indexOf(a.stage) - TRAIL_ORDER.indexOf(b.stage) || at.order(a.f, b.f));
  const trail = staged.slice(0, TRAIL_MAX).map(({ f, stage }): TrailEntry => {
    const entry: TrailEntry = {
      token: redactSecrets(`${f.source}:${f.ruleId}`, at.secrets),
      file: redactSecrets(f.filePath, at.secrets),
      lineStart: f.lineStart,
      lineEnd: f.lineEnd,
      severity: f.severity,
      stage,
    };
    if (stage === "kept" || stage === "shown") entry.id = at.ids.get(f);
    if (stage === "merged") entry.into = at.ids.get(at.absorbed.get(f)!);
    return entry;
  });
  return { trail, omitted: staged.length - trail.length, stages };
}

// A custom scanner as the selector would list it: the changed files its
// globs match (none listed for an adapter with no `paths`), and why it does
// not run when it does not. The adapter's code runs here outside the
// scanner's guard, so a throw is recorded, never raised; its run, under the
// guard, records the error.
function customSelection(custom: CustomAdapter, changedPaths: string[]): ScannerSelection {
  const scanner = custom.source;
  try {
    const paths = custom.paths?.(changedPaths) ?? [];
    if (custom.skipped) return { scanner, wanted: false, paths, projects: [], skip: custom.skipped.reason ?? custom.skipped.status };
    const wanted = custom.paths ? paths.length > 0 : custom.wants(changedPaths);
    return { scanner, wanted, paths, projects: [], skip: wanted ? null : NOTHING_TO_CHECK };
  } catch {
    return { scanner, wanted: false, paths: [], projects: [], skip: "failed" };
  }
}

// The projects the changed files belong to, with their frameworks, for the
// scan record. A file in no project adds nothing.
function projectsOf(paths: string[], facts: RepoFacts): { root: string; frameworks: string[] }[] {
  const seen = new Map<string, string[]>();
  for (const p of paths) {
    const project = facts.project(p);
    if (project && !seen.has(project.root)) seen.set(project.root, project.frameworks);
  }
  return [...seen].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([root, frameworks]) => ({ root, frameworks }));
}

const SETTINGS_MAX_BYTES = 1024 * 1024;

// The file as the head has it: null when the change deleted it, undefined
// when it cannot be read (a link, too large, not a regular file).
async function headSettingsText(repoDir: string, filePath: string): Promise<string | null | undefined> {
  try {
    return await readRepoFile(repoDir, filePath, SETTINGS_MAX_BYTES);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

// True when what the scanner reads from this shared file (ruff or SQLFluff
// in pyproject.toml, SQLFluff in setup.cfg, tox.ini or pep8.ini) differs
// between the base and the head, by meaning (shared-settings.ts). It errs
// towards yes: a side that cannot be read, is over the size cap or does not
// parse counts as a change, and with no base to compare against the file
// counts when the head holds the scanner's settings at all.
async function touchesShared(args: SettingsArgs, filePath: string, reader: SettingsReader): Promise<boolean> {
  const read = (text: string | null): string | null => {
    if (text === null) return "";
    if (Buffer.byteLength(text, "utf8") > SETTINGS_MAX_BYTES) return null;
    return reader(text);
  };
  const head = await headSettingsText(args.repoDir, filePath);
  if (head === undefined) return true;
  const after = read(head);
  if (after === null) return true;
  if (args.baseText === undefined) return after !== "";
  const base = await args.baseText(filePath).catch(() => undefined);
  if (base === undefined) return true;
  const before = read(base);
  return before === null || before !== after;
}

type SettingsArgs = {
  repoDir: string;
  changedPaths: string[];
  coverage: DiffCoverage;
  // The file as the base has it, null when the base has none.
  baseText?: (path: string) => Promise<string | null>;
  wanted: (s: BuiltinScanner) => boolean;
};

// One candidate per changed file that a scanner really reads as its settings
// or ignore list, from that scanner, on the file's first changed line, with
// rule `settings-file`. Raised whether or not the scanner ran. A review's
// reviewer clears it or raises it; a scan counts it as minor.
async function settingsFindings(args: SettingsArgs): Promise<StaticFinding[]> {
  const out: StaticFinding[] = [];
  for (const [source, files] of Object.entries(SETTINGS_FILES) as [BuiltinScanner, readonly SettingsFile[]][]) {
    if (!args.wanted(source)) continue;
    for (const filePath of args.changedPaths) {
      const entry = files.find((f) => matchesSettingsFile(filePath, f));
      if (entry === undefined) continue;
      if (entry.reader && !(await touchesShared(args, filePath, entry.reader))) continue;
      const line = args.coverage.get(filePath)?.min() ?? 1;
      out.push({
        source,
        ruleId: SETTINGS_RULE,
        filePath,
        lineStart: line,
        lineEnd: line,
        severity: "high",
        message: `This change edits a scanner settings file; findings of ${source} may be hidden by it`,
        reference: null,
      });
    }
  }
  return out;
}

// The largest file read for suppression comments. The scanners with markers
// set no size limit of their own except semgrep, so this is only a memory
// guard, far above any hand-written source file. The readers are linear.
const SUPPRESSION_MAX_BYTES = 64 * 1024 * 1024;

// One candidate per suppression comment on a line the change added, such as
// `# nosec`, from the scanner it silences, with rule SUPPRESSION_RULE. Only
// in a file that scanner checks, and whether or not it ran: the
// scanner obeys the comment, so its own output never shows what it hides.
// The message names the marker and the scanner, never the line, which can
// hold a secret no scanner reported.
async function suppressionFindings(args: {
  repoDir: string;
  changedPaths: string[];
  coverage: DiffCoverage;
  wanted: (s: BuiltinScanner) => boolean;
  facts: RepoFacts;
}): Promise<StaticFinding[]> {
  const out: StaticFinding[] = [];
  let realRepo: string | null;
  try {
    realRepo = fs.realpathSync(args.repoDir);
  } catch {
    realRepo = null;
  }
  for (const filePath of args.changedPaths) {
    const added = args.coverage.get(filePath);
    if (added === undefined || added.size === 0) continue;
    let scanners = ADAPTERS.filter(
      (a) => SUPPRESSION_MARKERS[a.source] !== undefined && args.wanted(a.source) && a.files([filePath], args.facts).length > 0,
    ).map((a) => a.source);
    if (scanners.length === 0) continue;
    let text: string;
    let size: number;
    try {
      const checked = await repoFileOrReason(args.repoDir, filePath, SUPPRESSION_MAX_BYTES);
      if ("reason" in checked) continue;
      size = checked.size;
      text = await readRepoFile(args.repoDir, filePath, SUPPRESSION_MAX_BYTES);
    } catch {
      // Gone, not a regular file in the repo, or over the size cap.
      continue;
    }
    // semgrep skips files over its size limit and minified bundles, as the
    // adapter runs it. Both checks inspect raw bytes on disk, not decoded text.
    if (size > SEMGREP_MAX_TARGET_BYTES || (realRepo !== null && (await isMinifiedFile(realRepo, args.repoDir, filePath)))) scanners = scanners.filter((s) => s !== "semgrep");
    for (const hit of findMarkers(text, scanners)) {
      if (!added.has(hit.line)) continue;
      out.push({
        source: hit.scanner,
        ruleId: SUPPRESSION_RULE,
        filePath,
        lineStart: hit.line,
        lineEnd: hit.line,
        severity: "medium",
        message: `This change adds ${hit.name}, which stops ${hit.scanner} reporting what it covers; check that it hides no real problem`,
        reference: null,
      });
    }
  }
  return out;
}

// One builtin scanner, as the selector chose it for this change.
async function runBuiltin(
  adapter: Adapter,
  choice: ScannerChoice,
  facts: RepoFacts,
  args: {
    repoDir: string;
    changedPaths: string[];
    coverage?: DiffCoverage;
    baseText?: (path: string) => Promise<string | null>;
    config: Config;
    resolveTool: ResolveTool;
    scratch: Scratch;
    inventoryError: string | null;
    deadlineAt?: number;
  },
): Promise<Outcome> {
  const started = Date.now();
  const source = adapter.source;
  if (choice.skip === DISABLED_REASON) return skippedOutcome(source, "disabled", DISABLED_REASON, started);
  if (choice.paths.length === 0) return skippedOutcome(source, "no_matching_files", null, started);
  if (!choice.wanted) return skippedOutcome(source, "disabled", choice.skip, started);

  let tool = null;
  let resolveMs = 0;
  if (!IN_PROCESS.has(source)) {
    const asked = Date.now();
    // A server run's runtime probes keep their state in its scratch root.
    const resolution = await args.resolveTool(source, args.scratch.laptop ? undefined : { probeHome: args.scratch.cache("runtime-probe") });
    resolveMs = Date.now() - asked;
    if (!resolution.ok) return skippedOutcome(source, resolution.status, resolution.reason, started, { resolveMs, files: 0 });
    // The tool's own environment on the laptop; on a scratch root, the
    // scratch's variables on top and a Go or Cargo tool's caches moved into
    // it (scratch.ts).
    tool = args.scratch.laptop ? resolution.tool : { ...resolution.tool, env: args.scratch.toolEnv(resolution.tool.env) };
  }

  const ranFrom = Date.now();
  const result = await adapter.run({
    repoDir: args.repoDir,
    changedPaths: args.changedPaths,
    ...(adapter.tree ? { treePaths: choice.paths.filter((p) => !args.changedPaths.includes(p)) } : {}),
    tool,
    coverage: args.coverage,
    baseText: args.baseText,
    facts,
    scratch: args.scratch,
    ...(args.deadlineAt !== undefined ? { timeoutMs: Math.max(1, args.deadlineAt - Date.now()) } : {}),
  });
  if (args.inventoryError) {
    if (result.error) result.error = `${result.error}; ${args.inventoryError}`;
    else result.note = [result.note, args.inventoryError].filter(Boolean).join("; ");
  }
  return ranOutcome(source, result, tool?.version ?? null, ranFrom, { resolveMs, files: choice.paths.length }, adapter.tree);
}

async function runCustom(
  custom: CustomAdapter,
  args: { repoDir: string; changedPaths: string[]; scratch: Scratch },
): Promise<Outcome> {
  const started = Date.now();
  if (custom.skipped) return { summary: { ...custom.skipped, ...NOT_RUN }, findings: [], secrets: [] };
  const paths = custom.paths?.(args.changedPaths);
  if (paths ? paths.length === 0 : !custom.wants(args.changedPaths)) {
    return skippedOutcome(custom.source, "no_matching_files", null, started);
  }
  const result = await custom.run({ repoDir: args.repoDir, changedPaths: args.changedPaths, scratch: args.scratch });
  // Its binary was fetched and checked when it was approved: nothing to
  // resolve. Without a file list, it was handed every changed file.
  return ranOutcome(custom.source, result, result.version, started, { resolveMs: 0, files: (paths ?? args.changedPaths).length });
}

// A scanner whose run threw is recorded as failed; the throw never escapes.
async function guard(source: ScannerSource, run: () => Promise<Outcome>): Promise<Outcome> {
  const started = Date.now();
  try {
    return await run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return skippedOutcome(source, "failed", message, started);
  }
}

function normalizeConcurrency(value: number): number {
  if (!Number.isFinite(value)) return scannerConcurrency();
  return Math.max(1, Math.floor(value));
}

// Runs lazy async tasks with at most `limit` in flight at once, preserving the
// exact input order in the returned array.
async function runPool<T>(tasks: readonly (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results = Array.from<T>({ length: tasks.length });
  let next = 0;
  const workerCount = Math.min(Math.max(1, Math.floor(limit)), tasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = next++;
        if (index >= tasks.length) break;
        results[index] = await tasks[index]!();
      }
    }),
  );
  return results;
}

// The time a scanner's tool took to resolve and how many changed files it
// was handed.
type Cost = { resolveMs: number; files: number };
const NOT_RUN: Cost = { resolveMs: 0, files: 0 };

function skippedOutcome(
  scanner: ScannerSource,
  status: ScannerRunSummary["status"],
  reason: string | null,
  started: number,
  cost: Cost = NOT_RUN,
): Outcome {
  return {
    summary: { scanner, status, version: null, rawCount: 0, keptCount: 0, durationMs: Date.now() - started, ...cost, reason },
    findings: [],
    secrets: [],
  };
}

// A scanner that ran. An error with no findings is a failure; an error next
// to findings (one Go module of several timed out, one .sql file unreadable)
// keeps the findings and the note, unless the adapter marks the error
// failed (a Go module that could not type-check), which keeps both. A note (a folder held back) is the reason
// of a scanner that ran. An adapter that chose not to run is disabled, with
// its reason. The rule packs it consumed (semgrep) go on its summary.
function ranOutcome(
  scanner: ScannerSource,
  result: AdapterResult,
  version: string | null,
  started: number,
  cost: Cost,
  errorIsFailure = false,
): Outcome {
  if (result.skipped) return skippedOutcome(scanner, "disabled", result.skipped, started, cost);
  const failed = result.error !== null && (result.findings.length === 0 || errorIsFailure || result.failed === true);
  const baseAdvisories = getBaseAdvisoryMap(result);
  return {
    summary: {
      scanner,
      status: failed ? "failed" : "ran",
      version,
      rawCount: result.findings.length,
      keptCount: 0,
      durationMs: Date.now() - started,
      ...cost,
      reason: result.error ?? result.note ?? null,
      ...(result.rules ? { rules: result.rules } : {}),
    },
    findings: result.findings,
    secrets: result.secrets ?? [],
    checked: failed ? [] : result.checked,
    ...(baseAdvisories ? { baseAdvisories } : {}),
  };
}

// Clip a single-line reason to 300 characters AFTER checkout paths have been
// hidden and secrets redacted. Keeps both the start (tool name and exit code)
// and the end (the actual cause) unless startOnly is requested (golangci-lint).
function clipReason(text: string, startOnly = false): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= 300) return flat;
  if (startOnly) return flat.slice(0, 300);
  const headLen = 80;
  const sep = " ... ";
  const tailLen = 300 - headLen - sep.length;
  return `${flat.slice(0, headLen)}${sep}${flat.slice(-tailLen)}`;
}

// The scanner stage in one line: how many scanners ran, how many had
// nothing to check, the other states by name, and the candidates the review
// checks. Counts only: a reason can quote tool output.
export function stageLine(scanners: ScannerRunSummary[], candidates: number): string {
  const count = (status: ScannerRunSummary["status"]) => scanners.filter((s) => s.status === status).length;
  const parts = [`${count("ran")} ran`, `${count("no_matching_files")} had nothing to check`];
  for (const status of ["not_installed", "installing", "failed", "disabled", "untrusted"] as const) {
    const n = count(status);
    if (n > 0) parts.push(`${n} ${status.replace(/_/g, " ")}`);
  }
  parts.push(`${candidates} ${candidates === 1 ? "candidate" : "candidates"} to check`);
  return `Scanners: ${parts.join(", ")}`;
}

// The shortest piece of a secret treated as a leak at the edge of cut text.
const MIN_PIECE = 6;

// Redacts every whole secret, then the pieces a cut can leave: text that
// ends (before a trailing "...") with the start of a secret, or begins with
// the end of one. Messages and reasons are cut to a length before they reach
// the runner, and a cut through a secret defeats whole-string redaction.
export function redactCut(text: string, secrets: string[]): string {
  let out = redactSecrets(text, secrets);
  const ellipsis = out.endsWith("...") ? "..." : "";
  let body = out.slice(0, out.length - ellipsis.length);
  for (const secret of secrets) {
    for (let k = Math.min(secret.length - 1, body.length); k >= MIN_PIECE; k--) {
      if (body.endsWith(secret.slice(0, k))) {
        body = body.slice(0, body.length - k) + REDACTED;
        break;
      }
    }
    for (let k = Math.min(secret.length - 1, body.length); k >= MIN_PIECE; k--) {
      if (body.startsWith(secret.slice(secret.length - k))) {
        body = REDACTED + body.slice(k);
        break;
      }
    }
  }
  out = body + ellipsis;
  return out;
}

/**
 * Rewrite each finding's path to be relative to `runDir`, the directory the
 * scanners were actually started in (the repo root).
 *
 * Everything downstream speaks that one frame: the coverage keys and the
 * changed-path list are built in it, and filterToChangedLines matches a
 * finding's path against those keys by EXACT STRING. A path in any other
 * shape is not "slightly off", it is silently dropped.
 *
 * Absolute paths are why this exists. A scanner that resolves a project root
 * reports absolute filenames whatever arguments it was handed (ruff does),
 * and it reports them resolved through symlinks. That second part matters
 * because on macOS /var/folders/... is a symlink to /private/var/folders/...,
 * so a raw prefix comparison against runDir misses. Hence the realpath
 * fallback, computed once and only if some path is absolute.
 *
 * A path that is absolute and outside runDir under both spellings is left
 * alone: there is no honest way to guess where it belongs, and the coverage
 * filter drops it.
 *
 * Exported for unit tests.
 */
export function toRunDirRelative(
  findings: StaticFinding[],
  runDir: string,
): StaticFinding[] {
  let realRunDir: string | null = null;
  const realRunDirOnce = (): string => {
    if (realRunDir === null) {
      try {
        realRunDir = fs.realpathSync(runDir);
      } catch {
        realRunDir = runDir;
      }
    }
    return realRunDir;
  };
  return findings.map((f) => {
    const filePath = rebaseFindingPath(f.filePath, runDir, realRunDirOnce);
    const message = redactRunDirFromMessage(f.message, runDir, realRunDirOnce);
    if (filePath === f.filePath && message === f.message) return f;
    const rebased = { ...f, filePath, message };
    copyUnanchoredFlag(f, rebased);
    copyDependencyFact(f, rebased);
    return rebased;
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A scanner can quote an absolute path inside its message text, not only in
// filePath (rubocop's Lint/DuplicateMethods names both definitions by the
// path it was given). Both the given run dir and its resolved symlink are
// stripped longest first and only at a left path boundary (start, whitespace,
// quote, `(`, `=`, `:`, `[`, `<`, `{`, `,`, `;`, or `file://`), so a shorter
// symlinked root cannot cut the middle out of its own realpath (such as
// /private/tmp/work -> /privateapp) or out of another path with a shared
// suffix. On Windows, match either separator and case-insensitively; POSIX
// keeps literal `/` and case sensitivity.
// Exported for unit tests.
export function redactRunDirFromMessage(
  message: string,
  runDir: string,
  realRunDirOnce: () => string,
  paths: Pick<typeof path, "isAbsolute" | "sep"> = path,
): string {
  if (!message) return message;
  const roots = [...new Set([runDir, realRunDirOnce()])]
    .filter((root) => root && paths.isAbsolute(root))
    .sort((a, b) => b.length - a.length);
  const windows = paths.sep === "\\";
  const leftBoundary = windows
    ? "(?:^|[\\s'\"`(=:[<{,;])(?:file:///?)?"
    : "(?:^|[\\s'\"`(=:[<{,;])(?:file://)?";
  let out = message;
  for (const root of roots) {
    const rootPattern = windows
      ? `${root.replace(/[\\/]+$/, "").split(/[\\/]/).map(escapeRegExp).join("[\\\\/]")}[\\\\/]`
      : escapeRegExp(root.endsWith("/") ? root : `${root}/`);
    const pattern = new RegExp(`(${leftBoundary})${rootPattern}`, windows ? "gi" : "g");
    out = out.replace(pattern, "$1");
  }
  return out;
}

function rebaseFindingPath(
  filePath: string,
  runDir: string,
  realRunDirOnce: () => string,
): string {
  if (!filePath) return filePath;
  if (!path.isAbsolute(filePath)) {
    // "./src/a.py" and "src/a.py" name one file to a linter and are two
    // different keys to a Map.
    const normalized = path.normalize(filePath);
    return normalized.startsWith("..") ? filePath : normalized;
  }
  return (
    relativeUnder(runDir, filePath) ??
    relativeUnder(realRunDirOnce(), filePath) ??
    filePath
  );
}

// path.relative, but null rather than a traversal when the target is not
// inside dir.
function relativeUnder(dir: string, absolutePath: string): string | null {
  const rel = path.relative(dir, absolutePath);
  if (!rel || path.isAbsolute(rel)) return null;
  if (rel === ".." || rel.startsWith(`..${path.sep}`)) return null;
  return rel;
}

// Code unit order, the same on every machine (localeCompare is not).
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Scanner (by its place in `ensemble`; one not there after them, by name),
// file, line start, line end, rule id, message.
function placeOrder(ensemble: ScannerSource[]): (a: StaticFinding, b: StaticFinding) => number {
  const place = new Map(ensemble.map((s, i) => [s, i]));
  const rank = (s: ScannerSource) => place.get(s) ?? ensemble.length;
  return (a, b) =>
    rank(a.source) - rank(b.source) ||
    byText(a.source, b.source) ||
    byText(a.filePath, b.filePath) ||
    a.lineStart - b.lineStart ||
    a.lineEnd - b.lineEnd ||
    byText(a.ruleId, b.ruleId) ||
    byText(a.message, b.message);
}

// Coarse category used for cross-scanner dedup. Different rule IDs for
// the same vulnerability class should collapse on the same span; rules
// that don't fit a known class get a class string unique to themselves
// (so they only ever dedup with their own duplicates, never with
// adjacent-but-distinct rules).
//
// gitleaks always classes as "secret": it's a secret scanner, every
// hit is structurally the same class. semgrep classification is
// pattern-based on the rule id; coverage focuses on the categories
// where semgrep overlaps gitleaks (secret) or where multiple semgrep
// rules commonly co-fire on one line (injection, auth).
//
// A candidate OpenQodex raises about the change itself (a changed settings
// file, an added suppression comment) is not a scanner hit: it has a class
// of its own, so a scanner's finding on the same line never swallows it.
//
// Rules of different scanners that name one problem share the class of
// their group in same-problem.ts. The word classes apply only to the
// scanners they were written for (WORD_CLASSED) and to custom scanners: a
// scanner added later merges through same-problem.ts or not at all, since a
// word in its rule id ("env-var-secret", "excessive-permissions") does not
// say it names the problem a secret or access rule of another scanner names.
export function ruleClassFor(f: StaticFinding): string {
  if (isOwnCandidate(f)) return `${f.source}:${f.ruleId}`;
  const same = sameProblemClass(f);
  if (same !== null) return same;
  if (!WORD_CLASSED.has(f.source) && !f.source.startsWith("custom:")) return `${f.source}:${f.ruleId}`;
  if (f.source === "gitleaks") return "secret";
  const id = f.ruleId.toLowerCase();
  if (/secret|credential|api[-_]?key|access[-_]?key|password|token/.test(id)) {
    return "secret";
  }
  if (
    /sql[-_]?injection|command[-_]?injection|xss|path[-_]?traversal|tainted|untrusted[-_]?input/.test(
      id,
    )
  ) {
    return "injection";
  }
  if (/\bauth(?!or)|permission|access[-_]?control|rbac/.test(id)) {
    return "auth";
  }
  // Fall-through: only dedups with itself, never merges with other
  // rule ids. The full rule id is the per-finding fingerprint.
  return `${f.source}:${f.ruleId}`;
}

const WORD_CLASSED: ReadonlySet<string> = new Set<BuiltinScanner>([
  "semgrep",
  "gitleaks",
  "sqllint",
  "osv-scanner",
  "actionlint",
  "hadolint",
  "shellcheck",
  "ruff",
  "brakeman",
  "rubocop",
  "bandit",
  "oxlint",
  "golangci",
]);

// Group by (file, lineStart, lineEnd, ruleClass). The class merge is only
// across scanners: semgrep and gitleaks reporting the same secret on one
// line is one problem, so the scanner with the highest-severity hit keeps
// its findings in the group and the others' are dropped (ties go to the
// first occurrence: semgrep precedes gitleaks in the input order, and its
// rule message is the more descriptive). Two different rules from one
// scanner on one span are two problems and both stay; only an exact repeat
// (same scanner, same rule) collapses, to its highest-severity hit (ties go
// to the first occurrence, which the fixed input order makes the first
// message), so a repeat never lowers a candidate's severity. Findings on
// different lines never merge, even where their spans overlap.
//
// `merged`, when given, receives for each finding kept the tokens
// ("<source>:<ruleId>") of the other scanners' findings merged into it, in
// input order, so the report can say who else reported it. `absorbed`, when
// given, receives for each finding dropped the one it was folded into: the
// winner for another scanner's finding, the hit kept for a repeat.
// Exported for unit tests.
export function dedupByRuleClass(
  findings: StaticFinding[],
  merged?: Map<StaticFinding, string[]>,
  absorbed?: Map<StaticFinding, StaticFinding>,
): StaticFinding[] {
  const groups = new Map<string, StaticFinding[]>();
  for (const f of findings) {
    const key = `${f.filePath}::${f.lineStart}::${f.lineEnd}::${ruleClassFor(f)}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(f);
    else groups.set(key, [f]);
  }
  const emitted = new Set<StaticFinding>();
  for (const bucket of groups.values()) {
    const winner = [...bucket].sort(
      (a, b) => severityRank(b.severity) - severityRank(a.severity),
    )[0];
    // The winner's scanner keeps one hit per rule: its highest severity.
    const kept = new Map<string, StaticFinding>();
    const others: string[] = [];
    for (const f of bucket) {
      if (f.source !== winner.source) {
        const token = `${f.source}:${f.ruleId}`;
        if (!others.includes(token)) others.push(token);
        continue;
      }
      const held = kept.get(f.ruleId);
      if (!held || severityRank(f.severity) > severityRank(held.severity)) kept.set(f.ruleId, f);
    }
    for (const f of kept.values()) emitted.add(f);
    if (merged && others.length > 0) merged.set(winner, others);
    for (const f of bucket) {
      if (emitted.has(f)) continue;
      const into = f.source === winner.source ? kept.get(f.ruleId)! : winner;
      if (into.fixedIn === undefined && f.fixedIn !== undefined) into.fixedIn = f.fixedIn;
      absorbed?.set(f, into);
    }
  }
  // Walk the input once so survivors keep their input order.
  return findings.filter((f) => emitted.has(f));
}
