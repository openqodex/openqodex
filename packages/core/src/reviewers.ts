// The reviewers, one row each: the one place a reviewer's name, label and
// rules live. The config schema, the --reviewer flag, doctor, init and the
// report read them from this table, in its order. The programs that run
// each reviewer are the drivers, one per row, in
// packages/review/src/agents/registry.ts.
//
// The same checks serve the file and the --reviewer and --reviewer-effort
// flags, so a value is refused the same way wherever it was written.
//
//   claude  model: an alias (fable, opus, sonnet, haiku, best, default, with
//           a suffix such as sonnet[1m]) or a full model id, as Claude
//           Code's --model takes it; effort: low, medium, high, xhigh, max
//   codex   model: a Codex model id (gpt-5.5, o3), as -m takes it; effort:
//           low, medium, high, xhigh. `minimal` is left out: OpenAI refuses
//           web search at that effort.
//   cursor  not enabled (packages/review/src/agents/cursor.ts); no list may
//           name it.
//   antigravity  never started by auto, never proposed by init, never
//           reviews the whole repository. model: an Antigravity model id
//           such as gemini-4-neon-medium (the effort is part of the id);
//           no effort.
//
// No value may start with `-`, so none can read as a flag on the agent's
// command line.
//
// Outside the packages, these files still name reviewers by hand and are
// not built from this table: scripts/action-scan.sh (the GitHub Action, in
// bash), scripts/benchmark-results.mjs, scripts/gate-model.sh and the
// benchmark (benchmark/run.mjs, benchmark/lib/reviewers.mjs and others).
// The usage data allowlists in packages/cli/src/telemetry/events.ts are
// kept by hand on purpose: a privacy list never grows by accident.

export type ReviewerSpec = {
  // The word in the config file, the flag and saved reports.
  name: string;
  // What a person reads: "Claude Code".
  label: string;
  // Whether review.reviewers may name it.
  listed: boolean;
  // Whether `auto` may start it when the review runs from another agent.
  // False: only --reviewer or a list starts it, and auto still names why it
  // cannot start.
  auto: boolean;
  // The variable that says the review was started from inside this agent:
  // equal to `value` when given, else set and not empty.
  hostEnv: { name: string; value?: string } | null;
  // The variable this agent's cloud environment sets, when cloud auto-switch
  // is supported for it. Null everywhere else until tested live.
  cloudEnv?: { name: string; value: string } | null;
  // The efforts it takes; empty: none.
  efforts: readonly string[];
  // The models it takes; `hint` is the "such as" text of the error. Null:
  // it takes no model.
  model: { pattern: RegExp; hint: string } | null;
  // The entry init proposes. `firstModel`: prefer `model` when the login
  // lists it, else the first model the login lists, when this row's own model
  // rule accepts it; left unset when the login's list cannot be read. Without
  // `firstModel`, `model` is used directly. Null: init never proposes it.
  initEntry: { model?: string; effort?: string; firstModel?: true } | null;
  // Whether it runs only on a machine that turns it on with
  // `allow_reviewers: [<name>]` in ~/.openqodex/config.yaml.
  switched: boolean;
  // Whether it can review the whole repository (`review --all`), which
  // needs a tool to list and search files.
  wholeRepo: boolean;
};

// Default model for Antigravity when an entry names none.
export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon-medium";

export const REVIEWER_SPECS: readonly ReviewerSpec[] = [
  {
    name: "claude",
    label: "Claude Code",
    listed: true,
    auto: true,
    // Claude Code sets CLAUDECODE=1 for its commands.
    hostEnv: { name: "CLAUDECODE", value: "1" },
    cloudEnv: { name: "CLAUDE_CODE_REMOTE", value: "true" },
    efforts: ["low", "medium", "high", "xhigh", "max"],
    // An alias or a full id, also a Bedrock or Vertex one
    // (`us.anthropic.claude-sonnet-4-5-20250929-v1:0`, `claude-sonnet-4-5@20250929`),
    // with an optional bracketed suffix such as `[1m]`.
    model: { pattern: /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}(\[[A-Za-z0-9]{1,16}\])?$/, hint: "a Claude model such as opus, sonnet[1m] or claude-sonnet-5-5" },
    initEntry: { model: "opus", effort: "medium" },
    switched: false,
    wholeRepo: true,
  },
  {
    name: "codex",
    label: "Codex",
    listed: true,
    auto: true,
    // Codex sets CODEX_THREAD_ID (seen with codex-cli 0.160.0).
    hostEnv: { name: "CODEX_THREAD_ID" },
    cloudEnv: null,
    efforts: ["low", "medium", "high", "xhigh"],
    // Letters, digits and `.`, `-`, `_`, `:`, `/`, never starting with `-`.
    model: { pattern: /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/, hint: "a Codex model id such as gpt-5.5" },
    // Prefer gpt-6.3-astra when listed by the login, else the first listed
    // model; left out when the login's list cannot be read (Codex's own default).
    initEntry: { model: "gpt-6.3-astra", firstModel: true, effort: "medium" },
    switched: false,
    wholeRepo: true,
  },
  {
    name: "antigravity",
    label: "Antigravity",
    listed: true,
    auto: false,
    // agy sets ANTIGRAVITY_* variables for its commands, but a host rule
    // would start Antigravity inside Antigravity: none.
    hostEnv: null,
    cloudEnv: null,
    efforts: [],
    model: { pattern: /^[a-z0-9][a-z0-9.-]{0,63}$/, hint: "an Antigravity model id such as gemini-4-neon-medium" },
    initEntry: null,
    switched: false,
    wholeRepo: false,
  },
  {
    name: "cursor",
    label: "Cursor",
    listed: false,
    auto: false,
    // Cursor sets CURSOR_AGENT in its agent's shell (the marker the skills
    // CLI reads).
    hostEnv: { name: "CURSOR_AGENT" },
    cloudEnv: null,
    efforts: [],
    model: null,
    initEntry: null,
    switched: false,
    wholeRepo: true,
  },
];

// Every name, in the table's order: what `--reviewer` accepts besides `auto`.
export const REVIEWER_NAMES: readonly string[] = REVIEWER_SPECS.map((s) => s.name);

// The names a list may name.
export const LISTED_REVIEWERS = REVIEWER_SPECS.filter((s) => s.listed).map((s) => s.name) as [string, ...string[]];
export type ListedReviewer = string;

// One entry of the list: a login tool, its `model` and `effort` left out for
// the tool's own default; or a keyed provider and its model. A provider's
// address and key are never in an entry: the developer's machine holds them
// (providers.ts).
export type ReviewerEntry = { tool: string; model?: string; effort?: string; provider?: never } | { provider: string; model: string; tool?: never; effort?: never };

// The tool or the provider an entry names.
export function entryName(entry: { tool?: string; provider?: string }): string {
  return entry.tool ?? entry.provider ?? "";
}

// The efforts of each name a list may name.
export const REVIEWER_EFFORTS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(REVIEWER_SPECS.filter((s) => s.listed).map((s) => [s.name, s.efforts]));

// The first release that reads review.reviewers. `init` writes it as
// min_version, so an older openqodex stops and names it instead of
// ignoring the list. Until that release is cut it holds the next minor
// version; scripts/sync-version.mjs writes the version changesets chose in
// place of a value marked `release: next`.
export const REVIEWERS_SINCE = "0.24.0";

// A value safe to print on one line: a line break or other control
// character is escaped, and a value that is not a string, number or boolean
// is named by its kind, never converted.
export function shownValue(value: unknown): string {
  // oxlint-disable-next-line no-control-regex
  if (typeof value === "string") return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  return Array.isArray(value) ? "a list" : typeof value === "object" ? "a mapping" : typeof value;
}

// The row of `name`, if any. Every function below takes the table last, so
// a test can pass its own; no command passes one.
export function reviewerSpec(name: string, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): ReviewerSpec | undefined {
  return specs.find((s) => s.name === name);
}

// The name as a developer knows it: its label, or the name itself when no
// row has it.
export function reviewerLabel(name: string, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string {
  return reviewerSpec(name, specs)?.label ?? name;
}

// Null when `value` is a model `tool` can be given, else why not.
export function reviewerModelProblem(tool: string, value: unknown, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string | null {
  const spec = reviewerSpec(tool, specs);
  if (spec === undefined) return "no reviewer of that name";
  if (!spec.listed || spec.model === null) return `${tool} takes no model`;
  return typeof value === "string" && spec.model.pattern.test(value) ? null : `must be ${spec.model.hint}, not ${shownValue(value)}`;
}

// Null when `value` is a reasoning effort `tool` can be given, else why not.
export function reviewerEffortProblem(tool: string, value: unknown, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string | null {
  const spec = reviewerSpec(tool, specs);
  if (spec === undefined) return "no reviewer of that name";
  if (!spec.listed || spec.efforts.length === 0) return `${tool} takes no effort`;
  return typeof value === "string" && spec.efforts.includes(value) ? null : `must be one of ${spec.efforts.join(", ")} for ${tool}, not ${shownValue(value)}`;
}

// The agent running this command, when its environment says so: the first
// row whose variable matches. `review` tries this agent first, and `init`
// takes it as consent to its defaults when there is no terminal.
export function hostReviewer(env: NodeJS.ProcessEnv = process.env, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string | null {
  for (const s of specs) {
    if (s.hostEnv === null) continue;
    const v = env[s.hostEnv.name];
    if (s.hostEnv.value !== undefined ? v === s.hostEnv.value : v !== undefined && v !== "") return s.name;
  }
  return null;
}

// The host agent's name when it is also running in its cloud environment,
// else null. Used for cloud auto-switch when a project's reviewer list has no
// available entry.
export function cloudHost(env: NodeJS.ProcessEnv = process.env, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string | null {
  const host = hostReviewer(env, specs);
  if (host === null) return null;
  const spec = reviewerSpec(host, specs);
  if (spec?.cloudEnv == null) return null;
  return env[spec.cloudEnv.name] === spec.cloudEnv.value ? host : null;
}

// The report and stderr line naming a cloud switch from the project's
// assigned reviewer list to the signed-in host agent. Built by code from the
// record, never by the model.
export function switchedLine(
  switched: { from: readonly ReviewerEntry[]; to: string; reasons: readonly string[] },
  state: "complete" | "incomplete" | "starting" | "ready" = "complete",
  specs: readonly ReviewerSpec[] = REVIEWER_SPECS,
): string {
  const rawLabels = switched.from.map((e) => (e.tool !== undefined ? reviewerLabel(e.tool, specs) : e.provider));
  const withModel = switched.from.map((e, i) => {
    const base = rawLabels[i]!;
    return rawLabels.filter((l) => l === base).length > 1 && e.model !== undefined ? `${base} (${e.model})` : base;
  });
  const labels = switched.from.map((e, i) => {
    const cur = withModel[i]!;
    if (withModel.filter((l) => l === cur).length <= 1 || e.effort === undefined) return cur;
    const base = rawLabels[i]!;
    const detail = [e.model, `effort ${e.effort}`].filter((x): x is string => x !== undefined).join(", ");
    return `${base} (${detail})`;
  });
  const assigned = labels.length <= 1 ? (labels[0] ?? "Another reviewer") : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  const plural = labels.length > 1;
  const why = switched.reasons.filter((r) => r.trim() !== "").join("; ");
  const reason = why !== "" ? ` Reason: ${why.replace(/\.$/, "")}.` : "";
  const toLabel = reviewerLabel(switched.to, specs);
  const prefix = `${assigned} ${plural ? "were" : "was"} assigned to review this project, but ${plural ? "they are" : "it is"} unavailable here.`;
  if (state === "incomplete") return `${prefix} ${toLabel} was started instead, and its review is incomplete.${reason}`;
  if (state === "starting") return `${prefix} ${toLabel} is reviewing the change instead.${reason}`;
  if (state === "ready") return `${prefix} ${toLabel} will review the change instead.${reason}`;
  return `${prefix} ${toLabel} reviewed the change instead.${reason}`;
}

// The labels of the names the auto order tries, after the agent the
// review runs from, in their order.
export function autoLabels(specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string[] {
  return specs.filter((s) => s.auto).map((s) => s.label);
}

// The order a review with no list tries, as a person reads it.
export function autoOrderText(specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string {
  return ["the agent you run the review from", ...autoLabels(specs).map((l) => `then ${l}`)].join(", ");
}

// The labels of the names a list may name, in the table's order.
export function listedLabels(specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string[] {
  return specs.filter((s) => s.listed).map((s) => s.label);
}

// The labels of the reviewers init proposes, in the table's order: the
// ones a review needs one of installed.
export function proposedLabels(specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string[] {
  return specs.filter((s) => s.initEntry !== null).map((s) => s.label);
}

// Words as a sentence lists them: "a", "a or b", "a, b or c".
export function orList(words: readonly string[]): string {
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;
}

// One entry as a person reads it: `claude, model opus, effort high`, or
// `deepseek, model deepseek-chat`.
export function entryLabel(entry: { tool?: string; provider?: string; model?: string; effort?: string }): string {
  return [entryName(entry), ...(entry.model !== undefined ? [`model ${entry.model}`] : []), ...(entry.effort !== undefined ? [`effort ${entry.effort}`] : [])].join(", ");
}

// A seat's short name in a side by side review, as `found_by` and the
// receipt name it: `claude`, `claude:opus`, `deepseek:deepseek-chat`. Two
// entries of one name and model also show their effort, so every name in a
// set is distinct: `claude:opus:high`. A name that still matches another
// (a model that holds a colon, such as opus:high) takes its seat's number:
// `claude:opus:high#3`.
export function seatNames(entries: readonly { tool?: string; provider?: string; model?: string; effort?: string }[]): string[] {
  const short = entries.map((e) => [entryName(e), ...(e.model !== undefined ? [e.model] : [])].join(":"));
  const names = entries.map((e, i) => (short.filter((s) => s === short[i]).length > 1 ? `${short[i]}:${e.effort ?? "default"}` : short[i]!));
  return names.map((n, i) => (names.filter((m) => m === n).length > 1 ? `${n}#${i + 1}` : n));
}

// The runtime default reasoning effort for `tool` when no explicit effort is
// given, or undefined when the tool takes no reasoning effort.
export function defaultReviewerEffort(tool: string, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string | undefined {
  const spec = reviewerSpec(tool, specs);
  if (spec === undefined || spec.efforts.length === 0) return undefined;
  return spec.initEntry?.effort;
}

// Entries in a repo config that explicitly pin high effort (either `effort: high`
// on a tool that takes effort, or `gemini-4-neon-high` on Antigravity).
export function pinnedHighEffortEntries(entries: readonly ReviewerEntry[] | undefined): ReviewerEntry[] {
  if (entries === undefined) return [];
  return entries.filter((e) => e.tool !== undefined && (e.effort === "high" || (e.tool === "antigravity" && e.model === "gemini-4-neon-high")));
}

// One quiet informational line when an existing repo config explicitly pins
// high effort, or null when none does.
export function highEffortNote(entries: readonly ReviewerEntry[] | undefined, file?: string | null): string | null {
  const pinned = pinnedHighEffortEntries(entries);
  if (pinned.length === 0) return null;
  const where = file ?? ".openqodex/config.yaml";
  const hasEffort = pinned.some((e) => e.effort === "high");
  const hasAntigravity = pinned.some((e) => e.tool === "antigravity" && e.model === "gemini-4-neon-high");
  const switchLine =
    hasEffort && hasAntigravity
      ? `Set effort: medium or model: ${ANTIGRAVITY_DEFAULT_MODEL} in ${where} to switch.`
      : hasAntigravity
        ? `Change model: gemini-4-neon-high to model: ${ANTIGRAVITY_DEFAULT_MODEL} in ${where} to switch.`
        : `Change effort: high to effort: medium in ${where} to switch.`;
  return `Note: ${where} explicitly pins high effort (${pinned.map((e) => entryLabel(e)).join("; ")}). Reviews are faster at medium effort. OpenQodex left it unchanged. ${switchLine}`;
}
