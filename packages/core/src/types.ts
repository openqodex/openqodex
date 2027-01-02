import type { FileKind } from "./file-kinds.js";
import type { LineSet } from "./line-set.js";
import type { ReviewerEntry } from "./reviewers.js";
import { entryLabel } from "./reviewers.js";
// Shared contracts for every OpenQodex package. Code against these types;
// a change here is agreed first, never made inside a feature branch.

// ---------- scanners ----------

export type BuiltinScanner =
  | "semgrep"
  | "gitleaks"
  | "sqllint"
  | "osv-scanner"
  | "actionlint"
  | "hadolint"
  | "shellcheck"
  | "ruff"
  | "brakeman"
  | "rubocop"
  | "bandit"
  | "oxlint"
  | "golangci"
  | "zizmor"
  | "trivy"
  | "squawk"
  | "kube-linter"
  | "tflint"
  | "kubeconform"
  | "cargo-deny"
  | "checkov"
  | "sqlfluff";

// A custom scanner from .openqodex.yaml is "custom:<name>".
export type ScannerSource = BuiltinScanner | `custom:${string}`;

// The scale scanners speak. Never shown to the developer as a threshold.
export type ScannerSeverity = "critical" | "high" | "medium" | "low" | "info";

// The one scale the developer sees, shared with the hosted product.
export type Severity = "critical" | "major" | "minor" | "nitpick" | "info";

export type Category = "bug" | "security" | "performance" | "maintainability" | "style";

// What an adapter returns, before ids are assigned.
export type StaticFinding = {
  source: ScannerSource;
  ruleId: string;
  filePath: string; // repo-relative, forward slashes
  lineStart: number;
  lineEnd: number;
  severity: ScannerSeverity;
  message: string; // secrets already redacted by the adapter
  reference: string | null;
  fixedIn?: string[];
};

// A scanner finding that survived the changed-line filter, the fixture
// filter and dedup. `id` is "c1", "c2", ... in report order and is stable
// for one scan. `token` is "<source>:<ruleId>", the citation an agent uses.
export type Candidate = StaticFinding & {
  id: string;
  token: string;
  reviewSeverity: Severity;
  // The tokens of other scanners' findings that named the same problem on
  // the same lines and were merged into this one; absent when none were.
  alsoReportedBy?: string[];
  // Set on informational `scan.outside` entries demoted because the advisory
  // was already present in the base lockfile, so reports state the right note.
  outsideReason?: "base_advisory";
};

export type ScannerStatus =
  | "ran"
  | "no_matching_files"
  | "not_installed"
  | "installing"
  | "failed"
  | "disabled"
  | "untrusted";

export type ScannerRunSummary = {
  scanner: ScannerSource;
  status: ScannerStatus;
  version: string | null;
  rawCount: number;
  keptCount: number;
  durationMs: number;
  // One plain line for every status except "ran" and "no_matching_files".
  reason: string | null;
  // semgrep only: each registry rule pack the scan consumed, by the sha256
  // of its rules in a normal form (rulePackHash in the scanners package) and
  // the size of the bytes semgrep read. Absent when the packs could not be
  // told apart, and in a scan an older version saved.
  rules?: RulePack[];
  // The wall time of finding, checking or installing the scanner's tool
  // before it ran; 0 when no tool was looked up. Absent in a scan an older
  // version saved, as are `files` and `stages`.
  resolveMs?: number;
  // How many changed files the scanner was handed; 0 when it did not run.
  files?: number;
  // How many of this scanner's entries in the scan's trail each stage
  // dropped. Its own candidates about the change count here as they do in
  // keptCount.
  stages?: ScannerStages;
};

export type RulePack = { pack: string; sha256: string; bytes: number };

// `changedLines`: the changed-line filter (a file outside the change, or no
// changed line in the span); `fixtures`: the fixture filter; `rules`:
// review.disabled_rules; `merged`: dedup, into another candidate;
// `shown`: tree advisories shown for information, never candidates.
export type ScannerStages = { changedLines: number; fixtures: number; rules: number; merged: number; shown?: number };

// What the selector chose for one scanner on this change: whether it runs,
// the changed files that call for it, the project folders that decide how
// it runs, and why it does not run when it does not. A custom scanner's
// paths are the changed files its `paths` globs match.
export type ScannerSelection = { scanner: ScannerSource; wanted: boolean; paths: string[]; projects: string[]; skip: string | null };

// Where a scanner finding left the pipeline: "outside-change" (its file is
// not in the change), "changed-lines" (its file is, but no line of its span
// changed), "fixture", "disabled-rule", "merged" (dedup folded it into the
// candidate `into`), "shown" (outside advisory `id`), or "kept"
// (it is the candidate `id`).
export type TrailStage = "outside-change" | "changed-lines" | "fixture" | "disabled-rule" | "merged" | "kept" | "shown";

// One raw finding of one scanner, or one of OpenQodex's own candidates
// about the change, and what became of it. Never the message, which can
// quote a secret.
export type TrailEntry = {
  token: string;
  file: string;
  lineStart: number;
  lineEnd: number;
  severity: ScannerSeverity;
  stage: TrailStage;
  id?: string;
  into?: string;
};

// A secret a scanner matched, kept only as its length and sha256 so later
// steps can redact it from text without the secret ever being stored.
export type SecretFingerprint = { length: number; sha256: string };

export type ScanResult = {
  candidates: Candidate[];
  // Tree advisories and pre-existing base-lockfile advisories shown for
  // information, never review candidates.
  outside?: Candidate[];
  scanners: ScannerRunSummary[];
  fixturesDropped: number;
  secretFingerprints: SecretFingerprint[];
  // The projects the changed files belong to (the nearest folder holding a
  // manifest, "" for the repo root) and the frameworks read from their
  // dependency lists. Absent in a scan an older version saved.
  projects?: { root: string; frameworks: string[] }[];
  // What the selector chose for every built-in scanner, then for every
  // custom one, whether or not --only or --skip left it out of this run.
  // Absent in a scan an older version saved, as are `trail` and
  // `trailOmitted`.
  selection?: ScannerSelection[];
  // One entry per raw finding of every scanner that ran and per candidate
  // OpenQodex raised about the change, kept entries first, then merged,
  // disabled-rule, fixture, changed-lines and outside-change; within a
  // stage in the order the pipeline sorts findings (scanner, file, lines,
  // rule). At most 5,000 entries; `trailOmitted` counts the rest, which the
  // scanners' `stages` still count.
  trail?: TrailEntry[];
  trailOmitted?: number;
};

// What one adapter run returns to the runner. `secrets` are the raw matched
// strings, held in memory only, never written or printed.
export type AdapterResult = {
  findings: StaticFinding[];
  error: string | null;
  // Set when the error is a failure even beside findings, such as a Go
  // module that could not type-check while another module gave findings.
  // Without it, an error next to findings leaves the scanner ran.
  failed?: boolean;
  secrets?: string[];
  // Set when the adapter chose not to run (for example dependency lookups
  // while offline). The runner records status "disabled" with this reason.
  skipped?: string | null;
  // What the run left out that is not a failure, such as a folder held back
  // from a scanner that would download from it. The scanner still ran; the
  // runner keeps this as its reason.
  note?: string | null;
  // Rules this run checked, as "<source>:<ruleId>" tokens, with the files it
  // checked them on. A review pattern (lens) one of them covers stands down
  // for those files.
  checked?: { token: string; files: string[] }[];
  // The rule packs the run consumed, kept on the scanner's summary.
  rules?: RulePack[];
};

// One row of `openqodex doctor`.
export type ToolStatus = {
  scanner: BuiltinScanner;
  state: "ready" | "will_install" | "needs_runtime" | "installing" | "unsupported";
  version: string;
  detail: string | null;
};

// ---------- toolchain ----------

export type ResolvedTool = {
  path: string; // absolute path of the executable
  version: string;
  env: Record<string, string>; // extra variables this tool needs (GEM_HOME, PATH additions)
};

export type ToolResolution =
  | { ok: true; tool: ResolvedTool }
  | { ok: false; status: "not_installed" | "installing" | "failed"; reason: string };

// The runner calls this only for a scanner whose file gate matched the change.
// A run with a scratch root names `probeHome` there: where the runtime
// probes keep what Go and rustup write for themselves.
export type ResolveTool = (scanner: BuiltinScanner, call?: { probeHome?: string }) => Promise<ToolResolution>;

// ---------- change ----------

// Path to the set of new-side line numbers the developer added or changed.
export type DiffCoverage = Map<string, LineSet>;

// A place where the change only removed lines: `lines` lines were deleted
// after new-side line `after` (0: at the top of the file), starting at old-side
// line `oldStart` when known from the diff. Its `anchors`, the new file's lines
// on either side of it that exist (line 1 for an emptied or deleted file),
// count as changed when a finding is cited, so a change that only deletes a
// check can carry a finding.
export type DeletionPoint = { after: number; lines: number; anchors: number[]; oldStart?: number };

export type ChangeScope = {
  base?: string; // explicit ref
  uncommitted?: boolean; // diff against HEAD only
  // Review only committed changes against the base (base..HEAD), ignoring
  // uncommitted working-tree edits and untracked files (--committed).
  committed?: boolean;
  // Leave untracked files out of the change for one run (--tracked-only).
  trackedOnly?: boolean;
  // Compare the tree to `base` itself, never its merge base with HEAD: the
  // pre-push hook's remote tip, so a force push to an ancestor shows the
  // code it removes.
  exact?: boolean;
};

export type ChangedFile = {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  oldPath: string | null;
  binary: boolean;
};

// One canonical path entry from git's raw diff output, used by push receipts
// to match committed pushes even when untracked or excluded files sat in the
// work tree during the review.
export type ChangeEntry = {
  path: string;
  mode: string;
  blob: string | null;
  untracked?: boolean;
  excluded?: boolean;
};

// Exactly one representation of a file's retained patch. Read through diffText.
export type DiffEntry = { path: string } & ({ text: string; file?: never } | { text?: never; file: string });

export type Change = {
  repoRoot: string;
  baseRef: string; // what the base was resolved from, for display
  baseSha: string;
  id: string; // sha256 hex of baseSha + "\n" + `git diff --cached --raw -z --no-abbrev <base>`; covers binary files and every patch size
  shortId: string;
  files: ChangedFile[]; // everything in the change, exclusions already applied
  changedPaths: string[]; // files that still exist (not deleted), what scanners receive
  coverage: DiffCoverage; // from the zero-context diff
  deletionPoints: Map<string, DeletionPoint[]>; // from the retained diff, per file with pure deletions (and deleted files)
  diff: string; // the in-memory portion of the three-lines-of-context diff
  // The same diff split per file, in the same order; absent where a caller built a Change by hand.
  diffs?: DiffEntry[];
  // Canonical path entries (path, mode, blob) from git's raw diff, including
  // untracked/excluded flags; absent where a caller built a Change by hand.
  entries?: ChangeEntry[];
  notReviewed: string[]; // empty for changes; whole-repo scope keeps its listing rule
  // Hand-built changes may name text files whose changed lines are not
  // known: a review counts one as read only when the reviewer read all of it.
  // Absent where a caller built a Change by hand.
  uncovered?: string[];
  // New untracked files included in this change (absent when none or for tree diffs).
  untrackedPaths?: string[];
  // Tracked files in this change that match .gitignore rules (absent when none or for tree diffs).
  trackedIgnoredPaths?: string[];
  stats: { files: number; additions: number; deletions: number };
};

// ---------- config ----------

export type JsonMap = {
  items: string; // dotted path to the array; "." means the root
  file: string;
  line: string;
  end_line: string | null;
  rule: string;
  severity: string | null;
  message: string;
  reference: string | null;
  severity_map: Record<string, ScannerSeverity>;
};

export type CustomInstall =
  | { kind: "github-release"; asset: string | null; binary: string | null; sha256: string | null }
  | { kind: "path" }
  | { kind: "npm"; spec: string }
  | { kind: "uv"; spec: string };

export type CustomScanner = {
  name: string; // default: the repo name from `source`
  source: string; // the GitHub link
  run: string; // the command line, split into arguments, never run through a shell
  version: string | null; // null: the latest release at trust time
  format: "sarif" | "json-map";
  map: JsonMap | null;
  paths: string[] | null; // null: every changed file
  target: "changed" | "repo";
  timeoutSeconds: number;
  install: CustomInstall;
};

export type Config = {
  blockOnSeverity: Severity | null; // null: warn only
  severityThreshold: Severity; // findings below this stay out of the report, unless at or above blockOnSeverity; default "minor", as in the hosted product
  exclude: string[];
  disabledRules: string[];
  defaultBase: string | null; // the branch or ref the default scope diffs against when there is no upstream; null: the remote's default branch
  includeFixtures: boolean;
  instructionsFiles?: string[]; // repo-relative convention paths or globs chosen by the owners; default []
  // The staged review (units per changed file, two finders per unit, a
  // fresh verifier) when the tool starts its own reviewer; false runs one
  // pass as before. Always one pass for --agent and --all.
  stages: boolean;
  // review.deep: opt-in selective second finder pass on code units during
  // staged review; absent when omitted or false so default hashes stay unchanged.
  deep?: true;
  // review.reviewers: the reviewers to try, top to bottom; absent when the
  // file lists none (the agent running the command first, then Claude Code,
  // then Codex). Part of the config hash, so a run briefed under another
  // list is not finalized or trusted as this one.
  reviewers?: ReviewerEntry[];
  // review.side_by_side: two or three reviewers that each review the whole
  // change at the same time; absent when the file lists none, so a config
  // without it hashes as before. `reviewers` is then the pool of stand-ins.
  sideBySide?: ReviewerEntry[];
  // review.reviewer_web: false when the file sets off; absent means on.
  reviewerWeb?: boolean;
  // review.pr_comment: false when the file sets off; absent means on.
  prComment?: boolean;
  disabledScanners: BuiltinScanner[];
  custom: CustomScanner[];
  // the code graph in the brief; enabled by default. maxFiles caps new parses per build.
  graph: { enabled: boolean; budgetMs: number; maxFiles: number; maxFileBytes: number; maxCacheMb: number; maxHeapMb: number };
};

export type LoadedConfig = {
  config: Config;
  path: string | null; // null: no config file, defaults in use
  warnings: string[];
};

// ---------- code graph, as the report and the brief see it ----------
// Serializable. The graph package builds it; the brief and the report show it.
// Ids reference `symbols`. Counts describe what was observed, never what was
// not seen: a count that cannot be known is null, never zero. "ok" means the
// extraction finished, not that every call resolved; `unknown` says what the
// graph could not see.

export type ImpactKind = "file" | "function" | "method" | "class" | "module" | "type";

export type ImpactSymbol = {
  id: string; // file, lexical owner, name and declaration position; unique in the graph
  file: string;
  name: string;
  kind: ImpactKind;
  startLine: number;
  endLine: number;
  snapshot: "base" | "current"; // "base" for a symbol that the change removed
  // On a removed symbol the change moved: its definition now. Set when
  // exactly one file of the change gained a definition of the same kind,
  // owner and name (or git saw the file renamed), or one definition with
  // the same body under another name (`renamed`), and no call site still
  // reaches the old place.
  movedTo?: { id: string; file: string; line: number; renamed?: boolean };
};

// "certain": an import, a definition in the same scope or a known receiver
// type proves the call, and every step it rests on is proved. "likely": a
// stated convention picked the one target; `note` says which. "possible":
// the call may reach this definition and nothing proves it does: a call
// through an interface or a base type to one of its implementations, or a
// function used as a value that a callee, an alias, a table or a returned
// value may call.
export type ImpactTier = "certain" | "likely" | "possible";

export type ImpactSite = {
  file: string;
  line: number;
  column: number;
  tier: ImpactTier;
  // What proved it: same-scope, import, ts-paths, workspace-package,
  // py-root, go-module, receiver-constructor, receiver-annotation,
  // receiver-result, receiver-field, receiver-self, autoload or
  // fastapi-depends (a FastAPI dependency a route runs); for a
  // possible site, dispatch-implements, dispatch-override, method-set,
  // invocation-summary, value-alias, value-table, returned-value or by-shape.
  evidence: string;
  // The import line that proved a binding through a module.
  via: { file: string; line: number; spec: string | null } | null;
  note: string | null; // why it is not certain, in one sentence
  rule: string;
};

// The relations of the code graph. A caller list walks calls, inherits,
// implements, dispatches_to (a call through an interface or a base type to
// an implementation) and may_invoke (a function value a callee, an alias, a
// table or a returned value may call). The other uses of a symbol are
// overrides, uses_value and uses_type.
export type ImpactEdgeKind = "calls" | "inherits" | "implements" | "dispatches_to" | "may_invoke" | "overrides" | "uses_value" | "uses_type" | "imports";

export type ImpactEdge = {
  from: string; // symbol id
  to: string; // symbol id
  kind: ImpactEdgeKind;
  sites: ImpactSite[]; // every site, never only the first
};

// A caller reached in one or two hops, with the actual edges walked.
export type ImpactPath = {
  seed: string; // the touched symbol id
  edges: [ImpactEdge] | [ImpactEdge, ImpactEdge];
};

// One thing the graph could not see near the change.
export type ImpactUnknown = {
  file: string | null;
  line: number | null;
  name: string | null; // the function or member name called, when there is one
  cause: string; // no-receiver-type, ambiguous, miss, dynamic, file-not-parsed, budget, memory, ...
  scope: "file" | "project" | "workspace";
  note: string | null;
  candidates: string[] | null;
};

// A cut the walk or the build made. `omitted` is null when it cannot be
// counted (a stop at a budget cannot count what lies past it).
export type ImpactCut = { by: string; at: string | null; omitted: number | null; exact: boolean; unit: string; note: string };

// A public name a changed file exported in the base version and no longer
// exports (`removed`), or exports bound to another definition now
// (`retargeted`), with the consumers that reached it in the base version.
export type ImpactExportChange = {
  file: string;
  name: string;
  change: "removed" | "retargeted";
  line: number | null; // where the base version exported it
  before: { id: string; file: string; line: number } | null;
  after: { id: string; file: string; line: number } | null;
  // Each consumer the base version bound through this name, and what the
  // same site binds to now: nothing, another definition, or the same one;
  // "unknown" when the consumer's own file changed, so the site has no
  // twin to compare. The summary keeps the first 200 in file and line
  // order; the review's packet lists every one.
  consumers: { file: string; line: number; column: number; from: string; now: "broken" | "retargeted" | "unchanged" | "unknown" }[];
  consumersTotal: number; // every consumer, never cut
};

export type ImpactSummary = {
  version: 2;
  status: "ok" | "partial" | "off" | "skipped" | "failed";
  reasons: string[]; // one plain line each when status is not "ok"
  risk: "none" | "low" | "medium" | "high" | null; // null when the graph did not run
  build: {
    durationMs: number;
    cacheHits: number;
    parses: number;
    eligibleFiles: number;
    parsedFiles: number; // files in the graph
    omittedFiles: number; // over the size cap, past the budget, the parse cap or the memory bound
    unresolvedSites: number | null; // call sites in the repository no rule could bind; null when not counted
    externalSites: number | null; // calls into declared dependencies and the standard library
    mode: "fresh" | "retained" | null;
    generation: string | null; // the build id in .openqodex/graph/, null when not saved
  };
  symbols: ImpactSymbol[];
  touched: string[]; // symbol ids whose span overlaps a changed line
  removed: string[]; // symbol ids present in the base version of a changed file and gone now; a moved one has `movedTo`
  callers: ImpactPath[]; // every step certain or likely
  // Callers that may reach the touched code and are not proved to, one or
  // two hops: a path with a possible step (dispatches_to, may_invoke) is
  // here, never in `callers`. Absent before the graph knew dispatch.
  possible?: ImpactPath[];
  // Uses of the touched and removed symbols that are not calls, one hop:
  // used as a value, named as a type, implemented or overridden. Absent
  // before the graph knew them.
  references?: { seed: string; edge: ImpactEdge }[];
  callees: ImpactPath[];
  importers: ImpactEdge[]; // files that import a changed file
  hubs: { symbol: string; callers: number; sites: number; files: number }[];
  exports: ImpactExportChange[];
  // What the graph could not see. `floor` is true when any listed caller
  // count may be short: a call of the same name was not bound, a file of
  // the project was not read, the symbol or its module is used as a value,
  // code built at run time or a module loaded by a computed path may reach
  // it, a call through a value could reach it, or a walk was cut. Per
  // seed, with its reasons.
  unknown: {
    floor: boolean;
    // Limits that hold for many symbols alike, each said once. Absent when none.
    general?: string[];
    seeds: {
      seed: string;
      floor: boolean;
      reasons: string[];
      general?: number[];
      unread?: { files: string[]; total: number };
    }[];
    causes: Record<string, number | null>; // counts of unbound sites near the change, by cause
    near: ImpactUnknown[]; // in the changed files and their callers' files, at most 40
    nearTotal: number;
    notRead: { file: string; reason: string }[]; // eligible files left out, at most 40
    notReadTotal: number;
  };
  cuts: ImpactCut[];
  truncated: { walk: boolean; inline: boolean; omittedSites: number | null };
  // The folder the reviewer opens for everything the brief leaves out,
  // relative to the root it reads (the review snapshot); null when none was written.
  packet: string | null;
  // What the framework plugins say about the change: the routes that reach
  // it, the templates it renders, the migrations of a changed model, the
  // tests that reference, call or may request it. Absent when the framework
  // stage did not run.
  frameworks?: ImpactFrameworks;
};

// A route registration listed for a change: because it reaches touched code
// (`reach`), because it is declared on a changed line (`declared`), or
// because its handler is gone (`status` other than "bound").
export type ImpactFrameworkRoute = {
  plugin: string;
  app: string | null;
  registration: string;
  methods: string[];
  pattern: string | null; // null when computed
  partial?: string | null; // when pattern is null: the known parts, each computed part shown as "{computed}"
  name: string | null;
  site: { file: string; line: number };
  handler: string; // as written at the registration
  status: "bound" | "missing" | "dynamic" | "external" | "ambiguous" | "unresolved";
  mounted: boolean; // false when no application root includes its route table
  reach: { seed: string; seedName: string; hops: number; tier: ImpactTier; note: string | null } | null;
  declared: boolean;
};

// A static association between a test and the touched code. Never coverage.
export type ImpactFrameworkTest = {
  test: string;
  testName: string;
  target: string;
  targetName: string;
  category: string; // direct-call, route-request, route-name, subject, component-render, type-or-value-reference
  through: string | null; // the route the test requests or names, as "GET blog/<int:pk>/"
  tier: ImpactTier;
  note: string | null;
  site: { file: string; line: number };
};

export type ImpactFrameworks = {
  // `stoppedBy`: which bound stopped a plugin whose status is "stopped".
  plugins: { id: string; status: string; reason: string | null; apps: number; stoppedBy?: "budget" | "memory" }[];
  routes: ImpactFrameworkRoute[];
  routesTotal: number;
  renders: { from: string; fromName: string; template: string; file: string | null; tier: ImpactTier; note: string | null; site: { file: string; line: number } }[];
  renderedBy: { template: string; by: string; byName: string; site: { file: string; line: number } }[];
  models: { model: string; name: string; migrations: { file: string; line: number; operation: string }[] }[];
  migrations: { file: string; operations: string[]; models: string[] }[];
  tests: ImpactFrameworkTest[];
  testsTotal: number;
  roles: { target: string; name: string; role: string; detail: string | null }[];
  unknown: { file: string | null; line: number | null; cause: string; note: string }[];
  unknownTotal: number;
  // Uncut, for the review packet: the changed files the section read, and
  // the id of every route it lists before the summary's cut.
  changedFiles?: string[];
  routeIds?: string[];
};

// ---------- review ----------

export type SelectedLens = {
  name: string;
  description: string;
  confidenceFloor: number;
  body: string;
};

// What the host agent writes. Field names match the hosted finding.
export type AgentFinding = {
  severity: Severity;
  category: Category;
  confidence: number; // 0 to 1
  file_path: string;
  line_number: number;
  line_end?: number;
  title: string;
  description: string;
  suggested_change: string | null; // the schema reads a missing value as null
  source: string | null; // null, a candidate token, or "lens:<name>"; missing reads as null
  candidate?: string | null; // the candidate id this finding raises, when it raises one
};

export type AgentSubmission = {
  version: 1;
  change_id: string;
  summary: string;
  findings: AgentFinding[];
  dropped?: { candidate: string; reason: string }[];
  // Who reviewed: a separate subagent, or the agent that wrote the code.
  reviewer?: "subagent" | "same-agent";
};

// Submission version 2, what the reviewer process `review` starts returns.
// Every scanner candidate gets exactly one disposition: raised by a finding
// that names it, or dropped with a reason and the line that shows why. The
// prose is in three fields the report prints under fixed labels. Any other
// key (a `reviewer` claim included) is ignored: the tool records who reviewed.
export type FindingV2 = {
  severity: Severity;
  category: Category;
  confidence: number;
  file_path: string;
  line_number: number;
  line_end?: number;
  title: string;
  problem: string; // what is wrong, one or two sentences
  consequence: string; // why it matters
  fix: string;
  suggested_change?: string | null;
  source: string | null;
  candidate?: string | null;
  rule?: RuleCitation | null;
};

// A written rule of a supplied instruction file that a finding says the
// change breaks: the file's path, the heading or rule id it sits under
// (null when the file has none), and the rule's exact words. Finalize drops
// a finding whose quote or heading is not in that file, and sets `source`
// to where the file was read from (a commit, or "work tree").
export type RuleCitation = { file: string; heading: string | null; quote: string; source?: string };

export type DroppedV2 = { candidate: string; reason: string; file_path: string; line_number: number };

export type SubmissionV2 = {
  version: 2;
  change_id: string;
  summary: string;
  findings: FindingV2[];
  dropped: DroppedV2[];
};

// What the tool records about the reviewer process it started. Nothing in it
// comes from the model.
export type ReviewerUsage = {
  turns: number;
  input_tokens: number | null;
  output_tokens: number | null;
  fresh_input_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  cost_usd: number | null;
};

// An entry of a project's reviewer list that did not review: `skipped`, it
// could not start on this machine; `failed`, its model could not serve (a
// limit, a model it does not have) and the review started again on the next
// entry. `reason` is one line. A keyed provider's entry has `provider` in
// place of `tool`.
export type PassedReviewer = { tool?: string; provider?: string; model?: string; effort?: string; outcome: "skipped" | "failed"; reason: string };

// The entries passed over, as the report lines print them.
export function passedLines(passed: readonly PassedReviewer[] | undefined): string[] {
  return (passed ?? []).map((p) => `${entryLabel(p)} ${p.outcome}: ${p.reason}`);
}

// Recorded when a cloud session switched from the project's unavailable
// reviewer list to the agent already signed in. Built by code, never the model.
export type SwitchedReviewer = {
  from: ReviewerEntry[];
  to: string;
  reasons: string[];
};

export type ReviewerRecord = {
  driver: string;
  version: string;
  // The model and reasoning effort the reviewer was asked for, when the
  // project's list or the command line set them; absent, its own default.
  model?: string;
  effort?: string;
  // The entries of the project's list tried before this one, in order.
  passed?: PassedReviewer[];
  // Set when a cloud session switched from the project's list to this reviewer.
  switched?: SwitchedReviewer;
  pid: number | null;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  rounds: number; // answers asked for: the first plus the correction rounds; in a staged review the total over every session
  usage: ReviewerUsage; // in a staged review the total over every session
  // A staged review only: one entry per reviewer session the tool started.
  sessions?: ReviewerSessionRecord[];
};

// One reviewer session of a staged review, as the tool measured it. `role`
// is the ReviewerRole the session's call ids carry (`finder:<unit>:<pass>`
// or `verifier:<n>`); `unit` names the find unit for a finder; `examined`
// the distinct hunk or part ids the finder's answer listed, without path
// or range labels; `failure` one plain
// line when the session did not complete, else null. A correction of the
// assembled report runs in a session of its own, `verifier:<n>:assembly<k>`:
// every answer of it is a correction, and the reports count it so.
export type ReviewerSessionRecord = {
  role: string;
  unit?: string;
  rounds: number;
  usage: ReviewerUsage;
  failure: string | null;
  examined?: string[];
};

// ---------- the staged review: units, finders and the verifier ----------

// A changed hunk with the id the tool gave it (`h1`, `h2`, ...). `start` and
// `end` are lines of the new file; a deletion's are its anchors.
export type DeletionRef = { id: string; oldStart: number; oldEnd: number };
export type HunkRef = {
  id: string; path: string; start: number; end: number;
  deletion: boolean | DeletionRef;
  point?: number;
  part?: { n: number; of: number; whole: string };
  old?: [number, number] | null;
  // Byte fragments always name one line. lineBytes excludes its final LF.
  fragment?: { of?: string; from: number; to: number };
  lineBytes?: number;
  fromByte?: number;
  removedIn?: number | number[];
  rows?: number;
  bytes?: number;
  note?: string;
  // True for trivial deletion-only hunks exempt from examination and coverage
  // requirements (blank-only deletions or deletion-only generated lockfiles).
  exempt?: boolean;
};

// A find unit: one changed file, or a group of small files whose diffs stay
// under the unit size bound, or one slice of a large file. Every hunk of the
// change belongs to exactly one unit. `kind`: what all its files are, absent
// on a digest unit. A source unit also has a `risk`, from the code graph's
// facts alone, and names the changed tests of its files (`relatedTests`),
// which another unit holds.
export type ReviewUnit = {
  id: string; files: string[]; hunks: HunkRef[]; diffBytes: number;
  kind?: FileKind;
  risk?: "high" | "normal";
  relatedTests?: string[];
  digest?: { id: string; kind: "json" | "store"; text: string; processed: string[]; omitted: { path: string; lines: [number, number]; why: string }[] };
};

// The finder pass run on each unit ("all"), plus the optional targeted second
// pass ("deep"). The older "local" and "contracts" names stay valid so saved
// reports and readers still parse them.
export type FindPass = "all" | "local" | "contracts" | "deep";

// The Pass 1 candidates handed to the optional Pass 2 ("deep") brief, so it
// does not repeat them.
export type FindPrior = {
  candidates: readonly { file_path: string; line_number: number; title: string; claim: string }[];
};

// One line of code a finder or the verifier cites as proof. `quote` is the
// line's text; the tool checks it against the snapshot file within two lines
// of `line_number`, or, with `removed: true`, against the removed lines of
// that file's diff.
export type EvidenceCitation = { file_path: string; line_number: number; quote: string; removed?: true };

// A finder's candidate. `claim` says what is wrong in one or two sentences;
// `confidence` is 0.5 or higher (the verifier decides what is kept).
export type FindCandidate = {
  severity: Severity;
  category: Category;
  confidence: number;
  file_path: string;
  line_number: number;
  line_end?: number;
  title: string;
  claim: string;
  evidence: EvidenceCitation[];
  lens?: string | null;
};

// A finder's answer: what it examined (every hunk id of its unit, once), one
// sentence on what its unit's change does (`summary`, for the report's), and
// its candidates. It gives no account of the changes it found harmless: a
// verifier judges every doubt, so a finder has nothing to rule out.
export type FindAnswer = {
  version: "find-3";
  change_id: string;
  unit: string;
  examined: string[];
  summary?: string;
  candidates: FindCandidate[];
};

// A candidate as the verifier sees it: a finder's (`k1`, ...) with its
// claim, evidence and the passes that raised it, or a scanner's (`c1`, ...).
export type VerifyCandidate =
  | { id: string; kind: "finder"; candidate: FindCandidate; foundBy: string[] }
  | { id: string; kind: "scanner"; candidate: Candidate };

// What happens when the developer ignores a confirmed defect: something breaks
// (`wrong_result`), a rule the repository wrote down is broken
// (`written_rule`), a passing check proves less than it says (`weak_check`),
// only a person who reads the code is misled (`reader_only`), or nothing.
export type VerifyEffect = "wrong_result" | "written_rule" | "weak_check" | "reader_only" | "none";

// The verifier's verdict on one candidate. `confirmed` carries the final
// finding text and anchor; `refuted` the reason with the line that shows
// why; `unresolved` (finder candidates only) when the code does not settle
// it. `tier` says whether a confirmed item is a finding or an observation.
// `duplicate_of` names another id in the batch that is the same problem.
export type VerifyVerdict = {
  id: string;
  verdict: "confirmed" | "refuted" | "unresolved";
  reason: string;
  duplicate_of?: string | null;
  severity: Severity;
  // The kind of the problem as the verifier judges it from the code.
  category: Category;
  confidence: number;
  file_path: string;
  line_number: number;
  line_end?: number;
  title: string;
  problem: string;
  consequence: string;
  fix: string;
  suggested_change?: string | null;
  tier: "finding" | "observation";
  // For a confirmed finder candidate. A record from before verify-2 has none,
  // and reads as `wrong_result`.
  effect?: VerifyEffect;
  rule?: RuleCitation | null;
  // For a confirmed finder candidate: the lines its evidence cites in other
  // files that the verdict rests on. Only these stay on the finding.
  relied_on?: { file_path: string; line_number: number }[] | null;
  // Whether this change caused the defect: it brought it in or exposed it, the
  // old code had it already, or comparing the two cannot settle it. Left out,
  // it reads as `this_change`.
  cause?: "this_change" | "already_there" | "cannot_tell";
  // The line that shows the cause: "base" is the old code, at its old number.
  cause_evidence?: { file_path: string; line_number: number; side: "base" | "head"; quote: string };
  // For a refuted candidate: the step of its failure that does not happen.
  disproved_step?: "trigger" | "path" | "wrong_result";
  // Set on a refutation that rests on the one implementation or caller the
  // verifier opened, which says nothing about the others.
  only_implementation?: boolean;
  // For a duplicate in another file or far from the candidate it names: the
  // one edit that repairs both.
  same_fix?: string;
};

export type VerifyAnswer = { version: "verify-2"; change_id: string; verdicts: VerifyVerdict[] };

// The completion record: script-owned and versioned, separate from the
// verdict. "complete" only when the reviewer was a process the tool started,
// the snapshot it read is the one the scanners and the diff used and did not
// change, every candidate has a disposition and every changed range was
// given to the reviewer. Anything less is "incomplete", with each missing
// condition in `missing`.
export type CompletionRecord = {
  version: 1;
  contract: "openqodex-review-2";
  status: "complete" | "incomplete";
  // Set when the reviewer crossed its boundary (snapshot or copy changed,
  // served outside read or unallowed tool, or a driver-flagged breach).
  boundary?: true;
  missing: string[];
  // Outside paths and tools not given whose calls were refused.
  refused: string[];
  reviewer: ReviewerRecord | null;
  // The change id, the git tree the change and the snapshot were made from
  // (null for a target, whose head commit is in the change), and a hash of
  // every snapshot file before and after the reviewer ran.
  snapshot: { change_id: string; tree: string | null; before: string; after: string | null };
  candidates: { total: number; disposed: number };
  coverage: {
    hunks: number;
    covered: number;
    // Count of trivial deletion ranges exempt from coverage requirements; absent when 0.
    exempt?: number;
    unread: (Pick<HunkRef, "path" | "start" | "end" | "deletion"> & Partial<Omit<HunkRef, "path" | "start" | "end" | "deletion">>)[];
    // A deletion's credited old lines are in `old`. `fragment` names bytes of
    // one line only, and `lineBytes` is that line's length.
    given?: { path: string; start: number; end: number; deletion?: string; by: "brief" | "page" | "digest" | "read"; old?: [number, number]; lineBytes?: number; fragment?: { of?: string; from: number; to: number }; part?: HunkRef["part"] }[];
    // One entry per original obligation, before delivery splits it into pieces.
    // by names the first source that contributed to its complete coverage.
    inventory?: { path: string; start: number; end: number; deletion?: string; by?: "brief" | "page" | "digest" | "read" }[];
    // Includes files with no line obligations, such as binaries and pure renames.
    files?: ChangedFile[];
    files_read: string[];
    files_not_read: string[];
  };
  outside_reads: string[];
  // Whether the reviewer's event stream shows every tool call (Claude Code).
  // When false (Codex), files_read and outside_reads are not measured, and
  // coverage counts only the changed ranges put in front of the reviewer.
  trace_complete: boolean;
};

// One tool call a model reviewer asked for, as the brain handled it. `path`
// is relative to the snapshot when `inside`; `range` is the first and last
// line the result carried (after the size bound). `inside` is null for a
// call to a tool the brain did not define. `in_scope` is null while the
// review has no scopes. `served`: the brain put a result (a refusal
// included) in the transcript; `delivered`: a request that carried it was
// sent to the model. `reason`: why the call was refused or its result cut,
// else null.
export type ModelToolEntry = {
  tool: string;
  path: string | null;
  range: [number, number] | null;
  inside: boolean | null;
  in_scope: boolean | null;
  ok: boolean;
  served: boolean;
  delivered: boolean;
  reason: string | null;
};

// What the transport reported for one model response: the model asked for,
// the one that answered when the provider named it, the tokens (null when
// not reported) and the cost when the host knows it.
export type ModelCallUsage = {
  model: string;
  servedModel?: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number | null;
};

// One model attempt: one call of the transport, or one the budget refused
// before it was made. `usage` is null when no response came back.
export type ModelAttempt = {
  callId: string;
  purpose: string;
  attempt: number;
  authorized: boolean;
  outcome: "ok" | "failed" | "refused";
  usage: ModelCallUsage | null;
  durationMs: number;
  // A keyed provider's retry: the first request of the call this one
  // repeats, and why a failed request failed.
  retryOf?: string;
  failureKind?: string;
  // Set for optional fail-open passes (:deep and verifier:reconcile), whose
  // budget refusal never voids a complete review.
  optional?: true;
};

// The completion record of a review by a model reviewer: the brain built
// every request and served every tool call itself, so its proof is the
// brain's own log, never the reviewer's word. "complete" under the same
// conditions as the agent record, with coverage counted from what the
// requests that were sent carried. `second`: the second reviewer's own
// record, when one ran.
export type ModelCompletionRecord = {
  contract: "openqodex-model-review-1";
  status: "complete" | "incomplete";
  // Set when the reviewer or second reviewer crossed its boundary (snapshot
  // changed, served outside/unscoped/undefined tool call, or a flagged breach).
  boundary?: true;
  missing: string[];
  // Outside paths and tools not given whose calls were refused.
  refused: string[];
  // `provider` and `host`: a keyed provider reviewed, reached at that host
  // (the command); left out for the library's model reviewer.
  reviewer: { kind: "model"; model: string; provider?: string; host?: string; keyless?: true; servedModels: string[]; calls: number };
  // A keyed review: the list's entries passed over or failed before it.
  passed?: PassedReviewer[];
  snapshot: { change_id: string; tree: string | null; before: string; after: string | null };
  candidates: { total: number; disposed: number };
  coverage: CompletionRecord["coverage"];
  tool_log: ModelToolEntry[];
  attempts: ModelAttempt[];
  second?: ModelCompletionRecord;
  // With a second reviewer: each candidate one reviewer raised and the
  // other dropped, and the second reviewer's failures that leave the review
  // complete (a budget refusal is in `missing` instead).
  disagreements?: Disagreement[];
  notes?: string[];
  // A staged review only: one entry per reviewer session the brain ran.
  sessions?: ReviewerSessionRecord[];
  trace_complete: true;
};

// A scanner candidate two reviewers disposed of differently: one raised it
// in a finding, the other dropped it. `raisedBy` and `droppedBy` name the
// reviewers (the model's or the driver's name); `reason` is the drop's.
export type Disagreement = { candidate: string; token: string; raisedBy: string; droppedBy: string; reason: string | null };

// How one seat of a side by side review ended. "complete": it finished a
// complete review. "incomplete": its answer passed every check, but it did
// not cover every changed line or candidate. "timed_out": the deadline
// stopped it. "failed": it gave no answer that passed the checks.
// "unavailable": no reviewer could start for it. "boundary": it read outside
// the snapshot, used a tool it was not given, or the snapshot changed.
export type SeatStatus = "complete" | "incomplete" | "timed_out" | "failed" | "unavailable" | "boundary";

// One seat of a side by side review, as report.json, the receipt and the
// reports list it. `name`: the reviewer that served the seat (a stand-in
// when one took over). `lead`: the seat whose record is report.completion:
// the first complete seat; when a seat left its boundary, that seat; when
// none is complete, the first that started. `merged`: its findings joined
// the report. `findings`: merged findings it raised; `alone`: of those, the
// ones no other seat raised. `passed`: entries this seat tried first, each
// with why it did not serve. `completion`: left out for the lead.
export type SeatRecord = {
  name: string;
  // The reviewer as a person reads it: "claude, model opus".
  label: string;
  kind: "agent" | "keyed";
  lead: boolean;
  status: SeatStatus;
  reason?: string;
  merged: boolean;
  findings: number;
  alone: number;
  summary: string | null;
  duration_ms: number;
  usage: { calls: number; input_tokens: number | null; output_tokens: number | null; cost_usd: number | null };
  passed?: PassedReviewer[];
  // A keyed provider only: each address the change was sent to.
  sent_to?: string[];
  // The addresses in sent_to no request reached with a key.
  keyless?: string[];
  completion?: AnyCompletionRecord;
};

// Either record: an agent review's or a model review's.
export type AnyCompletionRecord = CompletionRecord | ModelCompletionRecord;

export type ReportFinding = {
  origin: "agent" | "scanner";
  severity: Severity;
  category: Category;
  confidence: number | null; // null for a scanner finding
  // Effective confidence floor for an under-floor outside-change entry.
  floor?: number;
  file_path: string;
  line_number: number;
  line_end: number;
  title: string;
  description: string;
  suggested_change: string | null;
  source: string | null;
  candidate: string | null;
  notes: string[]; // what finalize flagged, in plain words
  // Submission version 2 only: the three prose fields the standard report prints.
  problem?: string;
  consequence?: string;
  fix?: string;
  // The reviewers that raised it, in their order: a model review with a
  // second reviewer, and a side by side review (each seat's name).
  found_by?: string[];
  // A staged review only: the lines in other files the finding's evidence
  // rests on (a caller, a guard, a validator), as the finder cited them and
  // the checks found them in the snapshot. Absent when all of it is in the
  // finding's own file.
  evidence?: { file_path: string; line_number: number }[];
  // A finding that breaks a written rule of a supplied instruction file.
  rule?: RuleCitation;
};

// Where a finding came from for counting: "scanner" when a scanner raised it
// or when the reviewer confirmed a scanner candidate, else "agent".
export function findingSource(f: Pick<ReportFinding, "origin" | "candidate">): "agent" | "scanner" {
  return f.origin === "scanner" || (typeof f.candidate === "string" && f.candidate.trim().length > 0) ? "scanner" : "agent";
}

// Whether an observation originated from a static scanner (extending
// findingSource to also catch non-lens scanner sources).
export function isScannerOrigin(f: Pick<ReportFinding, "origin" | "candidate" | "source">): boolean {
  return findingSource(f) === "scanner" || (f.source !== null && !f.source.startsWith("lens:"));
}

// "incomplete": a review `review` ran whose completion record is incomplete.
// It has no findings, judges nothing and is never finalized.
export type Verdict = "passed" | "blocked" | "incomplete";

export type Report = {
  version: 1;
  kind: "scan" | "review";
  change_id: string;
  base: { ref: string; sha: string };
  generated_at: string; // ISO 8601
  verdict: Verdict;
  block_on_severity: Severity | null;
  summary: string | null;
  // Findings on lines the developer changed. Only these and `not_reviewed`
  // count toward the verdict.
  findings: ReportFinding[];
  // Issues with a question open, shown separately and never counted toward the
  // verdict: confirmed ones below the effective floor, at confidence 0.5 or
  // higher. A staged review adds the ones its verifier could not settle, and
  // those it could not tell the cause of.
  possible: ReportFinding[];
  // How many findings on changed lines were left out of `findings` because
  // they sit below review.severity_threshold (and below block_on_severity).
  below_threshold: number;
  // Findings whose file is not in the change or whose line range touches no
  // changed line. Shown, never counted toward the verdict.
  outside_change: ReportFinding[];
  // review only: agent findings dropped for low confidence, with the floor
  low_confidence: { title: string; file_path: string; confidence: number; floor: number;
    // staged review: why the candidate was not counted
    reason?: string;
  }[];
  // review only: candidates the agent neither raised nor dropped. They count
  // toward the verdict at their reviewSeverity.
  not_reviewed: Candidate[];
  // review only: candidates the agent dropped, with its reason and, from
  // submission version 2 on, the line it cited. `dropped_by`: side by side
  // only, every seat that dropped it; the reason is the first one's.
  dropped: { candidate: Candidate; reason: string; cited?: { file_path: string; line_number: number }; dropped_by?: string[] }[];
  scanners: ScannerRunSummary[];
  // The code graph's view of the change. Always present: status "off",
  // "skipped" or "failed" says why there is nothing in it.
  impact: ImpactSummary | null;
  not_reviewed_paths: string[]; // Change.notReviewed, empty for a change review
  stats: { files: number; additions: number; deletions: number };
  // A review run by `review` itself: its completion record (a model
  // reviewer's has its own contract). Absent in a scan and in a review from
  // the two-step protocol (a legacy review).
  completion?: AnyCompletionRecord;
  // A legacy review only: the line naming the coding agent as the
  // reviewer (SAME_AGENT_REVIEW). Every renderer prints it.
  reviewed_by?: string;
  // Set when a cloud session switched from the project's unavailable reviewer
  // list to the agent already signed in. Every renderer prints the flag from
  // this field directly.
  switched?: SwitchedReviewer;
  // A model review only: the candidates a second reviewer that completed
  // dropped, as `dropped` holds the primary's; and what the review could
  // not hold or a second reviewer's failure, one plain line each.
  second_dropped?: { candidate: Candidate; reason: string; cited?: { file_path: string; line_number: number } }[];
  notes?: string[];
  // Side by side only: each candidate one seat raised and another dropped,
  // one entry per seat that dropped it.
  disagreements?: Disagreement[];
  // Side by side only: every seat asked for, in config order.
  seats?: SeatRecord[];
  // Single review only when at least one keyed provider was sent the change:
  // each address the change was sent to (side by side keeps these per seat).
  sent_to?: string[];
  // The addresses in sent_to no request reached with a key.
  keyless?: string[];
  // A staged review, or a one-step review the command-line tool ran:
  // confirmed items tiered as observations (style, naming, wording, clarity,
  // conventions, test coverage, and anything else that is not a defect), at
  // the same confidence floors as findings. Shown after the findings, ranked
  // by severity then confidence, never counted toward the verdict.
  // `observations_omitted`: how many were cut by the cap of 12.
  observations?: ReportFinding[];
  observations_omitted?: number;
  // A staged review only, and absent when there are none: confirmed problems
  // on lines this change touches that the old code already had. Never counted
  // toward the verdict.
  pre_existing?: ReportFinding[];
  // How long each phase of the run took. Absent in a review from the
  // two-step protocol and in a report written before the field existed.
  timings?: RunTimings;
  // A change review's mode and what set it (a library one-step or staged
  // call records source "flag"). Absent in a whole-repository review, a review
  // from the two-step protocol, a review through the library without
  // `options.mode`, and a report written before the field existed.
  review_mode?: ReviewModeRecord;
};

// The two ways a change is reviewed: one reviewer session reads the whole
// change and answers once (`one-step`), or the change is cut into units
// that finders read and verifiers check (`staged`).
export type ReviewModeName = "one-step" | "staged";

// report.json `review_mode`. `source`: review.stages in the config, the
// --stages flag, or the rule `--stages auto` applies; `reason`: what that
// rule measured against its limits, null for the other two. A staged review
// with nothing to cut into units still runs as one pass, and stays `staged`.
export type ReviewModeRecord = {
  mode: ReviewModeName;
  source: "config" | "flag" | "auto";
  reason: AutoModeReason | null;
};

// `--stages auto` picks one-step when every measure is within its limit:
// the changed lines (added plus deleted, after review.paths.exclude), the
// diff text the one-step brief carries, and the scanner candidates the
// review must answer.
export type AutoModeReason = {
  lines: number;
  lines_limit: number;
  diff_fits: boolean;
  diff_bytes_limit: number;
  candidates: number;
  candidates_limit: number;
};

// How long each phase of a run took, in milliseconds on the run's clock.
// The phases run one after another, and each moment of the run counts in
// the phase it was spent in, so they add up to about total_ms: only the
// command's own start and end, such as reading the config, count in no
// phase. total_ms is read from the clock, from the start of the run to the
// moment the report was made; it is never a sum.
//   change_ms    working out the change and making its snapshot
//   scan_ms      the scanner stage, from its start to its last scanner's end
//   graph_ms     the code graph and the files it writes for the reviewer
//   brief_ms     the rest of what the reviewer is given: the snapshot's
//                redaction and hash, the owners' instructions, the brief
//                and the manifest
//   reviewer_ms  choosing the reviewer, its boundary check and its run, the
//                correction rounds and the check of each answer included,
//                and a second reviewer's run
//   finalize_ms  the completion record, the report and what report.html shows
// A scan has change_ms, scan_ms and total_ms only. change_ms and scan_ms
// are 0 for a phase the run did not reach; another phase it did not reach
// is absent.
export type RunTimings = {
  change_ms: number;
  scan_ms: number;
  graph_ms?: number;
  brief_ms?: number;
  reviewer_ms?: number;
  finalize_ms?: number;
  total_ms: number;
};

// A piece of context a host gives a review with the change (reviewChange):
// a lesson from earlier reviews, a comment on the change, a summary, a note,
// or a finding from an earlier review. The brief quotes it as data, under one
// heading per kind, framed as the owners' instructions are: it never grants a
// tool and never changes a rule. `source`: where it came from, as the host
// names it. `scopes`: the folders it is about; an item whose folders hold no
// file of the change is left out of the brief, and the result says so.
export type ContextKind = "lesson" | "comment" | "summary" | "note" | "prior_finding" | "intent";
export type ContextItem = { kind: ContextKind; text: string; source: string; scopes?: string[] };

// A convention quoted in the brief, chosen explicitly in the repository config.
export type InstructionFile = { path: string; text: string; source?: string };
export type InstructionProvenance = { path: string; source: string; sha256: string | null; bytes: number | null; omitted: string | null; transformed?: string };

// manifest.json in the report folder, written by `review --agent`, read by
// `review --finalize` so a review is bound to the change, the config and the
// scan it was briefed on.
export type RunManifest = {
  version: 1 | 2 | 3; // 2: the submission must name its reviewer; 3: runtime_version is set
  change_id: string;
  config_hash: string; // sha256 of the canonical JSON of the effective Config
  created_at: string;
  lenses: { name: string; confidenceFloor: number }[];
  // sha256 of the owners' raw instructions and each admitted convention
  // path and raw text, in order; null for none. Older runs hash only the owners' file.
  instructions_hash?: string | null;
  // Chosen convention files, their raw hashes, sources and omissions.
  instruction_files?: InstructionProvenance[];
  // The openqodex version that wrote the brief; finalize runs on that
  // version. Absent in manifests before version 3.
  runtime_version?: string;
  // Set for a review of a branch or a pull request (`review <target>`):
  // what was reviewed and where its files were read. Absent otherwise.
  target?: RunTarget;
  // The run folder's name, which `review --finalize --run` takes.
  run_id?: string;
  // The context items a host gave the review, in the order given: each one's
  // kind, source and the sha256 of the item, and `omitted`, why the brief
  // left it out (null when the brief carries it). Absent when none was given.
  context?: { kind: ContextKind; source: string; sha256: string; omitted: string | null }[];
};

// Where the base of a target review came from, in the order they are tried.
// "the host": the merge base a host gave reviewChange, proved in its clone.
export type BaseSource = "--base" | "the pull request" | "review.default_base" | "the remote's default branch" | "the host";

export type RunTarget = {
  spec: string; // as the developer wrote it: a branch, #<n> or a pull request URL
  base_ref: string;
  base_source: BaseSource;
  base_sha: string;
  merge_base: string; // the change is merge_base to head_sha
  head_sha: string;
  repo_root: string; // the developer's repository: the run folder, the settings, the approvals
  checkout: string | null; // the temporary checkout the files are read from; null: read in place
};

// Why the push gate made its decision, from a fixed list so callers and
// usage data never parse English sentences.
export type PushReason =
  | "reviewed"
  | "not_reviewed"
  | "earlier_version"
  | "incomplete"
  | "other_settings"
  | "blocked_findings"
  | "cannot_tell"
  | "skipped";

// What the push hooks decide before a `git push`. They never allow: allowing
// would skip the developer's own permission prompt for the push.
export type PushDecision = {
  decision: "abstain" | "deny";
  reason: PushReason;
  message: string | null; // shown to the agent or the developer when set
};

// .openqodex/latest.json
export type Latest = {
  dir: string; // repo-relative report folder
  change_id: string;
  kind: "scan" | "review";
  finalized: boolean; // true only after a submission was accepted
  verdict: Verdict | null;
  // Written by `review` itself; absent in a receipt of the two-step protocol.
  // An incomplete run is never finalized.
  completion?: "complete" | "incomplete";
};

// ---------- errors ----------

// Thrown for anything that is the tool's or the input's fault: bad flag,
// invalid config, not a git repository, stale or invalid submission.
// The CLI prints `message` and exits 2.
export class OpenQodexError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "OpenQodexError";
  }
}
