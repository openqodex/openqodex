// The project's reviewer list (review.reviewers in .openqodex/config.yaml)
// as the commands use it: the one-run override from the command line, the
// list `init` writes when the file has none, and whether each entry can
// start on this machine (doctor, init).
import { CONFIG_MAX_BYTES, OpenQodexError, REVIEWERS_SINCE, REVIEWER_SPECS, entryLabel, hostReviewer, loadConfig, orList, readRepoFile, reviewerEffortProblem, reviewerModelProblem } from "@openqodex/core";
import type { ReviewerEntry, ReviewerSpec } from "@openqodex/core";
import { entryCanStart, readinessCache } from "@openqodex/review";
import type { ReviewerDriver } from "@openqodex/review";
import { isMap, parseDocument } from "yaml";
import type { Document, Pair } from "yaml";
import { asMapping } from "../user-config.js";

// What reviews this run. `--reviewer <tool>:<model>`, or a tool with
// --reviewer-effort, replaces the project's list for this run with that
// one entry, and nothing falls back from it. `--reviewer auto` and a tool
// named alone keep their old meaning: the first reviewer that can start, as
// `auto` orders them, with its own default model. With no flag, the
// project's list, else `auto`. The model is cut at the first `:` only, so
// a Bedrock id (`...-v1:0`) stays whole. `specs`: the reviewer table; tests
// pass their own.
export function reviewerChoice(flag: string | undefined, effort: string | undefined, listed: readonly ReviewerEntry[] | undefined, specs: readonly ReviewerSpec[] = REVIEWER_SPECS): string | ReviewerEntry[] {
  if (flag === undefined || flag === "auto") {
    if (effort !== undefined) throw new OpenQodexError(`--reviewer-effort goes with --reviewer <tool> or --reviewer <tool>:<model>, which says whose effort it is${flag === "auto" ? ", not auto" : ""}`);
    return flag ?? (listed !== undefined && listed.length > 0 ? [...listed] : "auto");
  }
  const at = flag.indexOf(":");
  const tool = at < 0 ? flag : flag.slice(0, at);
  const model = at < 0 ? undefined : flag.slice(at + 1);
  const names = specs.map((s) => s.name);
  if (!names.includes(tool)) throw new OpenQodexError(`--reviewer must be auto, one of ${names.join(", ")}, or <tool>:<model> such as claude:opus, not ${flag}`);
  if (model === undefined && effort === undefined) return tool;
  const modelBad = model === undefined ? null : reviewerModelProblem(tool, model, specs);
  if (modelBad !== null) throw new OpenQodexError(`--reviewer ${flag}: the model ${modelBad}`);
  const effortBad = effort === undefined ? null : reviewerEffortProblem(tool, effort, specs);
  if (effortBad !== null) throw new OpenQodexError(`--reviewer-effort ${effortBad}`);
  return [{ tool, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) }];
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

// The list `init` writes when the project has none: the agent running init
// first, then each other one a list may name, when it can start here. Each
// entry is its row's initEntry: Claude Code reviews with opus at high
// effort; Codex with the first model its login lists (left out when that
// list cannot be read, or its row's model rule refuses it) at high effort.
// Nothing when no such agent runs init nor can start: the project then
// reviews with `auto`.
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
    let model = init.model;
    if (init.firstModel) {
      const top = d.ok && driver.models ? ((await driver.models(d.bin))?.top ?? null) : null;
      if (top !== null && reviewerModelProblem(tool, top, specs) === null) model = top;
    }
    entries.push({ tool, ...(model !== undefined ? { model } : {}), ...(init.effort !== undefined ? { effort: init.effort } : {}) });
    ready.push(d.ok);
  }
  return { entries, ready };
}

// Whether the project's settings file names review.reviewers at all, an
// empty list included: the team chose that, and init leaves it as it is.
// The parsed config cannot tell an empty list from none.
export function projectNamesReviewers(repoRoot: string): boolean {
  const path = loadConfig(repoRoot, undefined, { runtimeVersion: __OPENQODEX_VERSION__ }).path;
  const text = path === null ? null : readRepoFile(repoRoot, path, CONFIG_MAX_BYTES);
  if (text === null) return false;
  const doc = parseDocument(text);
  return doc.hasIn(["review", "reviewers"]) || doc.hasIn(["pr_review", "reviewers"]);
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
// list): that is the team's choice and stays. Every other key, value and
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
  if (doc.hasIn([block, "reviewers"])) return null;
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
export async function listReadiness(entries: readonly ReviewerEntry[], drivers: readonly ReviewerDriver[], repoRoot: string): Promise<{ entry: ReviewerEntry; label: string; version: string | null; line: string }[]> {
  const cache = readinessCache();
  const found = await Promise.all(entries.map((e) => entryCanStart(e, drivers, repoRoot, cache)));
  return entries.map((entry, i) => {
    const f = found[i]!;
    return { entry, label: entryLabel(entry), version: f.ok ? f.version : null, line: f.ok ? `can start here (${f.driver.name} ${f.version})${f.modelChecked ? "" : `; whether model ${entry.model} serves this login shows only when a review starts`}` : `cannot start here: ${f.reason}` };
  });
}
