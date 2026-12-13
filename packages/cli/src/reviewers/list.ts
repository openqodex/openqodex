// The project's reviewer list (review.reviewers in .openqodex/config.yaml)
// as the commands use it: the one-run override from the command line, the
// list `init` writes when the file has none, and whether each entry can
// start on this machine (doctor, init).
import { relative, resolve } from "node:path";
import { ANTIGRAVITY_DEFAULT_MODEL, CONFIG_FILE, CONFIG_MAX_BYTES, Guard, OpenQodexError, PROVIDER_MODEL, REVIEWERS_SINCE, REVIEWER_SPECS, entryLabel, hostReviewer, loadConfig, nearestName, notSetUpLine, orList, parseConfig, providerNameProblem, providerPreset, readRepoFile, reviewerEffortProblem, reviewerModelProblem, reviewerSpec, shownValue } from "@openqodex/core";
import type { ReviewerEntry, ReviewerSpec } from "@openqodex/core";
import { entryCanStart, keyedTakeoverProblem, readinessCache } from "@openqodex/review";
import type { ReviewerDriver } from "@openqodex/review";
import { isAlias, isMap, isSeq, parseDocument } from "yaml";
import type { Document, Pair } from "yaml";
import { asMapping } from "../user-config.js";
import { machineProviders, resolveProvider } from "../providers.js";
import { CI_MARKERS } from "../telemetry/config.js";

// What reviews this run. `--reviewer <tool>:<model>`, or a tool with
// --reviewer-effort, replaces the project's list for this run with that
// one entry, and nothing falls back from it. `--reviewer auto` and a tool
// named alone keep their old meaning: the first reviewer that can start, as
// `auto` orders them, with its own default model. With no flag, the
// project's list, else `auto`. The model is cut at the first `:` only, so
// a Bedrock id (`...-v1:0`) stays whole. `specs`: the reviewer table; tests
// pass their own.
//
// A name that is no reviewer is a keyed provider, which needs a model
// (`--reviewer deepseek:deepseek-chat`) and takes no effort; whether this
// machine set it up is checked when the review starts. `providers`: the
// names this machine defines, so a misspelled tool is named as one.
export function reviewerChoice(flag: string | undefined, effort: string | undefined, listed: readonly ReviewerEntry[] | undefined, specs: readonly ReviewerSpec[] = REVIEWER_SPECS, providers?: readonly string[]): string | ReviewerEntry[] {
  if (flag === undefined || flag === "auto") {
    if (effort !== undefined) throw new OpenQodexError(`--reviewer-effort goes with --reviewer <tool> or --reviewer <tool>:<model>, which says whose effort it is${flag === "auto" ? ", not auto" : ""}`);
    return flag ?? (listed !== undefined && listed.length > 0 ? [...listed] : "auto");
  }
  const at = flag.indexOf(":");
  const tool = at < 0 ? flag : flag.slice(0, at);
  const model = at < 0 ? undefined : flag.slice(at + 1);
  const names = specs.map((s) => s.name);
  const unknown = `--reviewer must be auto, one of ${names.join(", ")}, or <tool>:<model> such as claude:opus, not ${flag}`;
  if (!names.includes(tool) && providerNameProblem(tool) === null) {
    const preset = providerPreset(tool) !== undefined;
    const definedHere = providers === undefined || providers.includes(tool);
    if (model === undefined && (preset || providers?.includes(tool) === true)) throw new OpenQodexError(`--reviewer ${flag} needs a model, such as ${tool}:<model>.`);
    if (model !== undefined) {
      if (!definedHere) {
        const near = nearestName(tool, names);
        if (near !== null) throw new OpenQodexError(`--reviewer ${flag}: ${tool} is no reviewer, and no provider of that name is set up on this machine (did you mean ${near}?)`);
        throw new OpenQodexError(preset ? `--reviewer ${flag}: ${notSetUpLine(tool)}` : `${unknown}. No provider of that name is set up on this machine.`);
      }
      if (effort !== undefined) throw new OpenQodexError("--reviewer-effort goes with a login tool. A provider takes no effort.");
      if (!PROVIDER_MODEL.test(model)) throw new OpenQodexError(`--reviewer ${flag}: the model must be a model name of letters, digits and . _ : / @ -, not ${shownValue(model)}`);
      return [{ provider: tool, model }];
    }
  }
  if (!names.includes(tool)) throw new OpenQodexError(unknown);
  if (model === undefined && effort === undefined) return tool;
  const modelBad = model === undefined ? null : reviewerModelProblem(tool, model, specs);
  if (modelBad !== null) throw new OpenQodexError(`--reviewer ${flag}: the model ${modelBad}`);
  const effortBad = effort === undefined ? null : reviewerEffortProblem(tool, effort, specs);
  if (effortBad !== null) throw new OpenQodexError(`--reviewer-effort ${effortBad}`);
  return [{ tool, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) }];
}

// Who reviews this run side by side, and who stands in. `--reviewer a,b`
// or `a,b,c` names two or three reviewers for this run, each written as
// --reviewer takes one; nothing stands in for them. One --reviewer name
// turns the project's review.side_by_side off for the run. With no flag the
// project's set reviews, and its review.reviewers stand in for a seat that
// cannot. `seats` is null when one reviewer reviews; `choice` is then what
// reviewerChoice gives.
export function sideBySideChoice(flag: string | undefined, effort: string | undefined, set: readonly ReviewerEntry[] | undefined, listed: readonly ReviewerEntry[] | undefined, specs: readonly ReviewerSpec[] = REVIEWER_SPECS, providers?: readonly string[]): { seats: ReviewerEntry[] | null; choice: string | ReviewerEntry[] } {
  if (flag === undefined || !flag.includes(",")) {
    const seats = flag === undefined && set !== undefined && set.length > 1 ? [...set] : null;
    return { seats, choice: reviewerChoice(flag, effort, listed, specs, providers) };
  }
  if (effort !== undefined) throw new OpenQodexError("--reviewer-effort goes with one reviewer. Write the effort in the config for a set.");
  const parts = flag.split(",").map((p) => p.trim());
  if (parts.length > 3) throw new OpenQodexError("--reviewer takes at most 3 reviewers side by side.");
  const seats: ReviewerEntry[] = [];
  const seen = new Map<string, string>();
  for (const part of parts) {
    const names = specs.map((s) => s.name);
    if (part === "auto") throw new OpenQodexError(`--reviewer must be one of ${names.join(", ")}, or <tool>:<model> such as claude:opus, for each reviewer of a set, not auto`);
    // A known provider this machine has not set up takes its seat: the
    // seat says why when the review starts, and the others still review.
    const preset = providerPreset(part.split(":")[0]!) !== undefined;
    const one = reviewerChoice(part, undefined, undefined, specs, preset ? undefined : providers);
    const entry = typeof one === "string" ? { tool: one } : one[0]!;
    const key = JSON.stringify(entry);
    if (seen.has(key)) throw new OpenQodexError(`--reviewer lists ${part} twice.`);
    seen.set(key, part);
    seats.push(entry);
  }
  return { seats, choice: "auto" };
}

// The rows init may propose: a list may name them, and each has an init
// entry.
const proposable = (specs: readonly ReviewerSpec[]): ReviewerSpec[] => specs.filter((s) => s.listed && s.initEntry !== null);

// The reviewers init may propose, as a sentence denies them all: "neither
// Claude Code nor Codex".
export function noneCanStart(specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string {
  const labels = proposable(specs).map((s) => s.label);
  return labels.length === 2 ? `neither ${labels[0]} nor ${labels[1]}` : `none of ${orList(labels)}`;
}

// Resolves the default model for a reviewer spec from its login's catalog:
// when `initEntry.firstModel` is set, prefers `initEntry.model` when listed
// by the login and accepted by the row's model rule, else the login's first
// listed model (`catalog.top`) when accepted, else undefined (leaving the
// tool's own default). Without `firstModel`, returns `initEntry.model`.
export function resolveInitModel(spec: ReviewerSpec, catalog: { models: string[]; top: string | null } | null, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string | undefined {
  const init = spec.initEntry;
  if (init === null) return undefined;
  if (!init.firstModel) return init.model;
  if (catalog === null) return undefined;
  if (init.model !== undefined && catalog.models.includes(init.model) && reviewerModelProblem(spec.name, init.model, specs) === null) return init.model;
  if (catalog.top !== null && reviewerModelProblem(spec.name, catalog.top, specs) === null) return catalog.top;
  return undefined;
}

// The list `init` writes when the project has none: the agent running init
// first, then each other one a list may name, when it can start here. Each
// entry is its row's initEntry: Claude Code reviews with opus at medium
// effort; Codex prefers gpt-6.3-astra when listed by the login, else the
// first model its login lists (left out when that list cannot be read, or
// its row's model rule refuses it) at medium effort. Nothing when no such
// agent runs init nor can start: the project then reviews with `auto`.
export async function defaultReviewerList(drivers: readonly ReviewerDriver[], repoRoot: string, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): Promise<{ entries: ReviewerEntry[]; ready: boolean[] }> {
  const host = hostReviewer(process.env, specs);
  const order = proposable(specs).sort((a, b) => Number(b.name === host) - Number(a.name === host));
  const entries: ReviewerEntry[] = [];
  const ready: boolean[] = [];
  for (const spec of order) {
    const tool = spec.name;
    const init = spec.initEntry!;
    const driver = drivers.find((d) => d.name === tool);
    if (driver === undefined) continue;
    const d = await driver.detect(repoRoot);
    if (!d.ok && tool !== host) continue;
    const catalog = init.firstModel && d.ok && driver.models ? await driver.models(d.bin).catch(() => null) : null;
    const model = resolveInitModel(spec, catalog, specs);
    entries.push({ tool, ...(model !== undefined ? { model } : {}), ...(init.effort !== undefined ? { effort: init.effort } : {}) });
    ready.push(d.ok);
  }
  return { entries, ready };
}

// True when a CI environment variable is set to a truthy value.
export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return CI_MARKERS.some((m) => {
    const v = env[m];
    return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
  });
}

// Resolves the default Codex model from the local login (preferring
// gpt-6.3-astra when listed, else the login's first listed model), or
// undefined when Codex is unavailable or its model list cannot be read.
export async function detectCodexDefaultModel(drivers: readonly ReviewerDriver[], repoRoot: string, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): Promise<string | undefined> {
  const spec = reviewerSpec("codex", specs);
  const driver = drivers.find((d) => d.name === "codex");
  if (spec === undefined || driver === undefined || driver.models === undefined) return undefined;
  const d = await driver.detect(repoRoot).catch(() => ({ ok: false as const, missing: "", fix: "" }));
  if (!d.ok) return undefined;
  const catalog = await driver.models(d.bin).catch(() => null);
  return resolveInitModel(spec, catalog, specs);
}

// Inspects an existing repo config without running any driver detection,
// reporting whether Option B auto-fill has anything to fill and whether
// Codex model detection is needed.
export function needsReviewerFill(before: string): { needed: boolean; missingList: boolean; needsCodexModel: boolean } {
  const parsed = parseDocument(before);
  if (parsed.errors.length > 0) return { needed: false, missingList: false, needsCodexModel: false };
  const doc = parsed as unknown as Document;
  const block = doc.has("pr_review") && !doc.has("review") ? "pr_review" : "review";
  if (blockKey(doc, block, "reviewers") === undefined) {
    if (namesSet(doc)) return { needed: false, missingList: false, needsCodexModel: false };
    return { needed: true, missingList: true, needsCodexModel: false };
  }
  const blockNode = doc.get(block, true);
  if (!isMap(blockNode)) return { needed: false, missingList: false, needsCodexModel: false };
  const seq = blockNode.get("reviewers", true);
  if (!isSeq(seq) || seq.items.length === 0) return { needed: false, missingList: false, needsCodexModel: false };
  let needed = false;
  let needsCodexModel = false;
  for (const item of seq.items) {
    if (!isMap(item) || item.has("provider")) continue;
    const tool = item.get("tool");
    if (tool === "claude") {
      // An explicit effort (for example `effort: high` without a model) is left
      // untouched so pinned configs stay byte-identical.
      if (item.has("effort")) continue;
      needed = true;
    } else if (tool === "codex") {
      if (item.has("effort")) continue;
      needed = true;
      if (!item.has("model")) needsCodexModel = true;
    } else if (tool === "antigravity") {
      if (!item.has("model")) needed = true;
    }
  }
  return { needed, missingList: false, needsCodexModel };
}

export type ReviewerFillResult = { text: string; addedList: boolean; addedModel: boolean; addedEffort: boolean };

// Fills ONLY missing default model/effort fields in an existing repo config
// (or inserts `fallbackEntries` when `review.reviewers` is absent and no
// `review.side_by_side` is set), preserving comments and formatting. Never
// overwrites an existing `model` or `effort`. Returns null when nothing changes.
export function fillReviewerDefaults(
  before: string,
  opts: { codexModel?: string; fallbackEntries?: readonly ReviewerEntry[]; specs?: readonly ReviewerSpec[]; running?: string } = {},
): ReviewerFillResult | null {
  const specs = opts.specs ?? REVIEWER_SPECS;
  const parsed = parseDocument(before);
  if (parsed.errors.length > 0) return null;
  const doc = parsed as unknown as Document;
  const block = doc.has("pr_review") && !doc.has("review") ? "pr_review" : "review";
  if (blockKey(doc, block, "reviewers") === undefined) {
    if (namesSet(doc) || opts.fallbackEntries === undefined || opts.fallbackEntries.length === 0) return null;
    const inserted = insertReviewerList(before, opts.fallbackEntries, opts.running);
    if (inserted === null) return null;
    return {
      text: inserted.text,
      addedList: true,
      addedModel: opts.fallbackEntries.some((e) => e.model !== undefined),
      addedEffort: opts.fallbackEntries.some((e) => e.effort !== undefined),
    };
  }
  const blockNode = doc.get(block, true);
  if (!isMap(blockNode)) return null;
  const seq = blockNode.get("reviewers", true);
  if (!isSeq(seq) || seq.items.length === 0) return null;
  let changed = false;
  let addedModel = false;
  let addedEffort = false;
  for (const item of seq.items) {
    if (!isMap(item) || item.has("provider")) continue;
    const tool = item.get("tool");
    if (tool === "claude") {
      if (item.has("effort")) continue;
      if (!item.has("model")) {
        item.set("model", "opus");
        addedModel = true;
        changed = true;
      }
      item.set("effort", "medium");
      addedEffort = true;
      changed = true;
    } else if (tool === "codex") {
      if (item.has("effort")) continue;
      if (!item.has("model") && opts.codexModel !== undefined && reviewerModelProblem("codex", opts.codexModel, specs) === null) {
        item.set("model", opts.codexModel);
        addedModel = true;
        changed = true;
      }
      item.set("effort", "medium");
      addedEffort = true;
      changed = true;
    } else if (tool === "antigravity") {
      if (!item.has("model")) {
        item.set("model", ANTIGRAVITY_DEFAULT_MODEL);
        addedModel = true;
        changed = true;
      }
    }
  }
  if (!changed) return null;
  return { text: doc.toString({ lineWidth: 0, flowCollectionPadding: false }), addedList: false, addedModel, addedEffort };
}

export function formatAutoFillNote(relPath: string, result: Pick<ReviewerFillResult, "addedList" | "addedModel" | "addedEffort">): string {
  if (result.addedList) return `openqodex: added default medium reviewers to ${relPath} (edit anytime to change)`;
  if (result.addedEffort && result.addedModel) return `openqodex: added default model and medium effort to ${relPath} (edit anytime to change)`;
  if (result.addedEffort) return `openqodex: added default medium effort to ${relPath} (edit anytime to change)`;
  return `openqodex: added default model to ${relPath} (edit anytime to change)`;
}

// Option B: fills missing default model/effort (or an absent review.reviewers
// list) in `.openqodex/config.yaml` on a local run, preserving comments and
// never overwriting explicit values. Legacy root `.openqodex.yaml` is left
// untouched because git change detection only excludes `.openqodex/`. Never
// throws: a read-only file or symlink warns once and lets the review continue.
export async function autoFillRepoConfig(
  repoRoot: string,
  configPath: string | null,
  drivers: readonly ReviewerDriver[],
  specs: readonly ReviewerSpec[] = REVIEWER_SPECS,
): Promise<{ updated: boolean; note: string | null }> {
  if (configPath === null) return { updated: false, note: null };
  const fullPath = resolve(configPath);
  if (fullPath !== resolve(repoRoot, CONFIG_FILE)) return { updated: false, note: null };
  const relPath = relative(resolve(repoRoot), fullPath);
  let before: string | null;
  try {
    before = readRepoFile(repoRoot, fullPath, CONFIG_MAX_BYTES);
  } catch {
    return { updated: false, note: null };
  }
  if (before === null) return { updated: false, note: null };
  const check = needsReviewerFill(before);
  if (!check.needed) return { updated: false, note: null };
  let filled: ReviewerFillResult | null;
  if (check.missingList) {
    const { entries } = await defaultReviewerList(drivers, repoRoot, specs);
    if (entries.length === 0) return { updated: false, note: null };
    filled = fillReviewerDefaults(before, { fallbackEntries: entries, specs });
  } else {
    const codexModel = check.needsCodexModel ? await detectCodexDefaultModel(drivers, repoRoot, specs) : undefined;
    filled = fillReviewerDefaults(before, { codexModel, specs });
  }
  if (filled === null || filled.text === before || Buffer.byteLength(filled.text, "utf8") > CONFIG_MAX_BYTES) {
    return { updated: false, note: null };
  }
  try {
    parseConfig(filled.text, relPath, { runtimeVersion: __OPENQODEX_VERSION__, specs });
  } catch {
    return { updated: false, note: null };
  }
  try {
    const guard = new Guard({ repoRoot: resolve(repoRoot), gitFolders: [], roots: [] });
    guard.write(fullPath, filled.text, { keepMode: true });
  } catch (error) {
    const why = (error instanceof Error ? error.message : String(error)).split("\n")[0];
    return { updated: false, note: `openqodex: could not write default reviewer settings to ${relPath} (${why}); continuing with medium effort` };
  }
  return { updated: true, note: formatAutoFillNote(relPath, filled) };
}

// Whether the project's settings file names review.reviewers at all, an
// empty list included: the team chose that, and init leaves it as it is.
// The parsed config cannot tell an empty list from none.
export function projectNamesReviewers(repoRoot: string): boolean {
  const path = loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ }).path;
  const text = path === null ? null : readRepoFile(repoRoot, path, CONFIG_MAX_BYTES);
  if (text === null) return false;
  const doc = parseDocument(text);
  const d = doc as unknown as Document;
  return blockKey(d, "review", "reviewers") !== undefined || blockKey(d, "pr_review", "reviewers") !== undefined || namesSet(d);
}

// Whether the file names a side by side set with entries, under review or
// its old name pr_review. An empty one means one reviewer, so it names no
// reviewers. The block or the set may be a YAML alias, which the config's
// parser follows, so this follows it too.
export function namesSet(doc: Document): boolean {
  return ["review", "pr_review"].some((block) => {
    const set = blockKey(doc, block, "side_by_side");
    return isSeq(set) && set.items.length > 0;
  });
}

// The node at <block>.<key>, following a YAML alias at either step, or
// undefined when the file has no such key.
function blockKey(doc: Document, block: string, key: string): unknown {
  const follow = (node: unknown): unknown => (isAlias(node) ? node.resolve(doc) : node);
  const at = follow(doc.get(block, true));
  return isMap(at) && at.has(key) ? (follow(at.get(key, true)) ?? null) : undefined;
}

// One question with a list of answers; null when the person cancels. init
// asks through @clack/prompts' select; the tests answer from a script.
export type PickOne = (message: string, options: { value: string; label: string }[]) => Promise<string | null>;

// The planned entry as a terminal shows it.
export const plannedLabel = (entry: ReviewerEntry, ready: boolean): string => `${entryLabel(entry)} (${ready ? "can start here" : "cannot start here yet"})`;

// What a person in a terminal makes of the planned list: the indexes of the
// entries to write, in their order. Kept as shown, picked again one place at
// a time (which reorders it and drops what is not picked), or none, which
// writes no list. A cancel writes no list: the team gets only a list the
// person saw through. Models and effort stay as planned.
export async function chooseReviewerList(entries: readonly ReviewerEntry[], ready: readonly boolean[], pick: PickOne): Promise<number[]> {
  const how = await pick("Write this reviewer list for the whole team?", [
    { value: "keep", label: "Yes, as shown" },
    { value: "change", label: "Change the order or leave reviewers out" },
    { value: "none", label: "No list: each review picks the first reviewer that can start" },
  ]);
  const all = entries.map((_, i) => i);
  if (how === "keep") return all;
  if (how !== "change") return [];
  const chosen: number[] = [];
  for (;;) {
    const left = all.filter((i) => !chosen.includes(i));
    if (left.length === 0) return chosen;
    const next = await pick(`Reviewer ${chosen.length + 1} of the list`, [
      ...left.map((i) => ({ value: String(i), label: plannedLabel(entries[i]!, ready[i]!) })),
      { value: "stop", label: chosen.length === 0 ? "None: write no list" : "No more" },
    ]);
    if (next === null) return [];
    if (next === "stop") return chosen;
    chosen.push(Number(next));
  }
}

const newer = (a: string, b: string): boolean => {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
};

// `before` with review.reviewers set to `entries`, and min_version set to
// REVIEWERS_SINCE right after `version` when the file has none, so an older
// openqodex stops and names the version it needs instead of ignoring the
// list. Null when the file already has review.reviewers (even an empty
// list), or names a review.side_by_side set: that is the team's choice and
// stays. Every other key, value and
// comment of the file is kept; a min_version already there is never
// changed. `oldMin` names a min_version older than REVIEWERS_SINCE.
//
// `running` is this openqodex. A build older than REVIEWERS_SINCE (one made
// before the release that sets it, by scripts/sync-version.mjs) writes no
// min_version: it would refuse the file it just wrote.
export function insertReviewerList(before: string, entries: readonly ReviewerEntry[], running: string = __OPENQODEX_VERSION__): { text: string; oldMin: string | null } | null {
  const parsed = parseDocument(before);
  if (parsed.errors.length > 0) return null;
  const doc = parsed as unknown as Document;
  const block = doc.has("pr_review") && !doc.has("review") ? "pr_review" : "review";
  if (blockKey(doc, block, "reviewers") !== undefined || namesSet(doc)) return null;
  // A file of comments only keeps them.
  asMapping(doc);
  if (!isMap(doc.contents)) return null;
  try {
    doc.setIn([block, "reviewers"], doc.createNode(entries.map((e) => ({ ...e }))));
  } catch {
    // The block is not a mapping (`review: x`): the parser names that, and
    // nothing is written.
    return null;
  }
  const min = doc.get("min_version");
  let oldMin: string | null = null;
  if (newer(REVIEWERS_SINCE, running)) {
    // Not released yet: see above.
  } else if (min === undefined || min === null) {
    // `min_version:` with no value is set in place, never written twice.
    if (doc.has("min_version")) doc.set("min_version", REVIEWERS_SINCE);
    else {
      const items = doc.contents.items as Pair[];
      const at = items.findIndex((p) => (p.key as { value?: unknown } | null)?.value === "version");
      items.splice(at < 0 ? 0 : at + 1, 0, doc.createPair("min_version", REVIEWERS_SINCE));
    }
  } else if (newer(REVIEWERS_SINCE, String(min))) oldMin = String(min);
  return { text: doc.toString(), oldMin };
}

// Each entry of a project's list, and whether it can start on this
// machine, with the reason when it cannot, and whether its model was
// confirmed. Nothing is started. Every entry shares one readiness cache, so
// each tool is checked once, however long the list.
//
// A keyed provider's row says where the code would go and which variable
// holds the key, never the key; `host` is set when it can start. `free`:
// where a keyed entry needs no consent, as the review decides it (the first
// entry of a plain list, every seat of a side by side set); anywhere else
// it can start only when this machine allows it to take over.
export async function listReadiness(entries: readonly ReviewerEntry[], drivers: readonly ReviewerDriver[], repoRoot: string, free: (i: number) => boolean = (i) => i === 0): Promise<{ entry: ReviewerEntry; label: string; version: string | null; line: string; host?: string }[]> {
  const cache = readinessCache();
  const found = await Promise.all(entries.map((e) => entryCanStart(e, drivers, repoRoot, cache)));
  const machine = entries.some((e) => e.provider !== undefined) ? machineProviders() : undefined;
  return entries.map((entry, i) => {
    if (entry.provider !== undefined) {
      const r = resolveProvider(entry.provider, entry.model, { repoRoot, machine });
      if (!r.ok) return { entry, label: entryLabel(entry), version: null, line: `cannot start here: ${r.reason}` };
      const refused = keyedTakeoverProblem(entry.provider, free(i), r.fallback);
      if (refused !== null) return { entry, label: entryLabel(entry), version: null, line: `cannot take over here: ${refused}` };
      return { entry, label: entryLabel(entry), version: entry.model, host: r.host, line: `can start here (${r.name} at ${r.host}, ${r.keyEnv === null ? "no key" : `key in ${r.keyEnv}`})` };
    }
    const f = found[i]!;
    return { entry, label: entryLabel(entry), version: f.ok ? f.version : null, line: f.ok ? `can start here (${f.driver.name} ${f.version})${f.modelChecked ? "" : `; whether model ${entry.model} serves this login shows only when a review starts`}` : `cannot start here: ${f.reason}` };
  });
}
