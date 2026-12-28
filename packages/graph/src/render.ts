// The brief's "What this change reaches" block, rendered from the same
// ImpactSummary the report carries (PLAN.md 3.4): coverage first, then the
// symbols the change touched, removed or moved with the public names it
// removed or bound elsewhere, then the callers by tier with their evidence
// (certain, likely, then possible: a call through an interface or a base
// type, a function value something may call), then the other uses of the
// touched code, then what the graph could not see near the change.
// Every cut names the packet file that holds the rest; the packet lies
// inside the folder the reviewer reads, so following the brief never reads
// outside it. The short form (`compact`) fits the same parts to a number of
// bytes, and says what the graph could not see before anything else.
//
// File paths, symbol names and the notes and reasons that quote them come
// from the repository, and the reviewer reads this text (#71). So each is
// made one line by core's `display` (line breaks and every other run of
// whitespace become one space; control characters are dropped): a name is
// a bounded code span whose own quote character is replaced, a path and a
// note have every character markdown gives meaning to escaped with core's
// `escapeMarkdown`. Repository text never starts a line of the brief and
// never opens markdown in it. As the framework lines do
// (frameworks/render.ts).
import { display, escapeMarkdown } from "@openqodex/core";
import type { ImpactCut, ImpactEdge, ImpactFrameworks, ImpactSite, ImpactSummary, ImpactSymbol } from "@openqodex/core";
import { frameworkParts, unfinishedPlugins } from "./frameworks/render.js";
import { HUB_SHOWN, INLINE_POSSIBLE, INLINE_SITES, isTestPath } from "./impact.js";
import { TIER_RANK, weakest } from "./model/records.js";

const MAX_NAME = 120;
const MAX_PROSE = 600;

function bounded(text: string, max: number): string {
  const one = display(text).trim();
  const chars = [...one];
  return chars.length > max ? `${chars.slice(0, max - 3).join("")}...` : one;
}

// A name from the repository: one line, bounded, a code span that cannot be closed from inside.
// The packet's index.md uses it too.
export function code(text: string, max = MAX_NAME): string {
  return `\`${bounded(text, max).replaceAll("`", "'")}\``;
}

// A path from the repository: one line, markdown escaped, never cut (the reviewer opens it).
export function path(text: string): string {
  return escapeMarkdown(display(text).trim());
}

// Prose that quotes the repository (a note, a reason): one line, bounded, markdown escaped.
function prose(text: string, max = MAX_PROSE): string {
  return escapeMarkdown(bounded(text, max));
}

const MAX_TOUCHED = 25;
const MAX_IMPORTERS = 12;
const MAX_CALLEES = 12;
const MAX_EXPORTS = 12;
const MAX_CONSUMERS = 8;
const MAX_FLOOR_SEEDS = 8;
const MAX_GENERAL = 8;
const MAX_REFERENCES = 20;
const MAX_MISSES = 5;

function n(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

// Names in a sentence: `a`, `b` and `c`, or `a`, `b` and 7 more names.
function listed(names: string[], max: number): string {
  const shown = names.length > max ? [...names.slice(0, max), n(names.length - max, "more name")] : names;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

// Ends a text that may have been cut.
const sentence = (text: string) => (text.endsWith("...") ? text : `${text}.`);

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

// The key a symbol's packet files are named by.
export function symbolKey(id: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193) >>> 0;
  const name = id.slice(id.indexOf("#") + 1, id.lastIndexOf("@")).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 60);
  return `${name || "file"}-${h.toString(16).padStart(8, "0")}`;
}

const instruction = (packet: string | null) =>
  [
    "How to read this block. A change in behaviour to a touched symbol (its signature, return shape, errors, side effects or ordering) can break a caller outside the diff. Open the call sites that matter for this change and read them. Raise a finding only when a caller actually breaks, and anchor it on the changed line that breaks it.",
    "\"certain\" means an import, a definition in the same scope or a known receiver type proves the call, and every step it rests on is proved. \"likely\" means a stated convention picked the one target; its note says which, and it is a lead to check, not a fact. \"possible\" means the call may run this code and nothing proves it does: a call through an interface or a base type that one of several implementations or overrides answers, or a function used as a value that a callee, an alias, a table or a returned value may call. A possible caller is a lead to check, never proof that the code runs, and never proof that nothing else does.",
    "A caller list marked as a floor may be short: the graph could not bind some calls (a value of unknown type, a callback, a computed member), a call may reach the symbol only possibly, or some files were not read. Zero callers on a floor never means unused.",
    packet !== null
      ? `Everything this block leaves out is in \`${packet}\`, inside the folder you read: \`index.md\` lists the files, \`callers/<key>.json\` holds each caller the graph found for a symbol, with its tier, \`implementers/<key>.json\` what implements or overrides it, \`references/<key>.json\` where it is used as a value or a type, \`unknowns.json\` what the graph could not see. Reading them does not count as reading the changed lines.`
      : "",
  ]
    .filter((l) => l !== "")
    .join(" ");

// A caller two hops out is as sure as the weaker of its own call and the
// step it reaches the change through (that step's surest site); a weaker
// step brings its note.
function throughStep(site: ImpactSite, step: ImpactSite | null): ImpactSite {
  if (step === null || TIER_RANK[step.tier] >= TIER_RANK[site.tier]) return site;
  const notes = [site.note, step.note].filter((n): n is string => typeof n === "string" && n !== "");
  return { ...site, tier: weakest(site.tier, step.tier), note: notes.length > 0 ? [...new Set(notes)].join(" ") : null };
}

// A method as `Owner.name`, anything else by its name.
function qualifiedOf(id: string, fallback: string): string {
  const hash = id.indexOf("#");
  const at = id.lastIndexOf("@");
  return hash >= 0 && at > hash ? id.slice(hash + 1, at) : fallback;
}

const VERB: Record<string, string> = { calls: "calls", inherits: "extends", implements: "implements", dispatches_to: "may call", may_invoke: "may invoke" };

function siteTier(site: ImpactSite): string {
  if (site.tier === "certain") return "certain";
  return site.note ? `${site.tier}: ${prose(site.note)}` : site.tier;
}

// Scopes an ImpactSummary to `files` for staged unit and batch briefs, keeping
// only symbols, callers, references, callees, exports, importers, unknowns and
// framework entries belonging to those files, and returning how many other
// changed files in the summary were omitted.
function scopeImpact(raw: ImpactSummary, files: readonly string[]): { impact: ImpactSummary; omittedFiles: number } {
  const fileSet = new Set(files);
  const goDirs = new Set(files.map((f) => {
    const slash = f.lastIndexOf("/");
    return slash === -1 ? "." : f.slice(0, slash);
  }));
  const inScopeTarget = (to: string) => (to.startsWith("go:") ? goDirs.has(to.slice(3)) : fileSet.has(to));
  const sym = new Map<string, ImpactSymbol>(raw.symbols.map((s) => [s.id, s]));

  const otherFiles = new Set<string>();
  const noteFile = (file: string | null | undefined) => {
    if (file && !fileSet.has(file)) otherFiles.add(file);
  };
  for (const id of raw.touched) noteFile(sym.get(id)?.file);
  for (const id of raw.removed) {
    const s = sym.get(id);
    if (!s) continue;
    const inMoved = s.movedTo !== undefined && fileSet.has(s.movedTo.file);
    if (!inMoved) noteFile(s.file);
  }
  for (const e of raw.exports) noteFile(e.file);
  for (const imp of raw.importers) {
    if (!imp.to.startsWith("go:")) noteFile(imp.to);
  }
  if (raw.frameworks) {
    for (const f of raw.frameworks.changedFiles ?? []) noteFile(f);
    for (const m of raw.frameworks.migrations) noteFile(m.file);
  }

  const touched = raw.touched.filter((id) => {
    const s = sym.get(id);
    return s !== undefined && fileSet.has(s.file);
  });
  const removed = raw.removed.filter((id) => {
    const s = sym.get(id);
    return s !== undefined && (fileSet.has(s.file) || (s.movedTo !== undefined && fileSet.has(s.movedTo.file)));
  });
  const seeds = new Set([...touched, ...removed]);
  const callers = raw.callers.filter((p) => seeds.has(p.seed));
  const possible = (raw.possible ?? []).filter((p) => seeds.has(p.seed));
  const references = (raw.references ?? []).filter((r) => seeds.has(r.seed));
  const callees = raw.callees.filter((p) => seeds.has(p.seed));
  const importers = raw.importers.filter((e) => inScopeTarget(e.to));
  const hubs = raw.hubs.filter((h) => seeds.has(h.symbol));
  const exports = raw.exports.filter((e) => fileSet.has(e.file));
  const cuts = raw.cuts.filter((c) => c.at === null || seeds.has(c.at));

  const callerFiles = new Set<string>();
  for (const p of [...callers, ...possible]) {
    const last = p.edges[p.edges.length - 1] as ImpactEdge;
    for (const site of last.sites) callerFiles.add(site.file);
  }
  const unknownSeeds = raw.unknown.seeds.filter((s) => seeds.has(s.seed));
  const unknownNear = raw.unknown.near.filter((u) => u.file !== null && (fileSet.has(u.file) || callerFiles.has(u.file)));
  const unknown = {
    ...raw.unknown,
    floor: unknownSeeds.some((s) => s.floor) || raw.status === "partial",
    seeds: unknownSeeds,
    near: unknownNear,
    nearTotal: otherFiles.size > 0 ? unknownNear.length : raw.unknown.nearTotal,
    causes: otherFiles.size > 0
      ? unknownNear.reduce<Record<string, number>>((acc, u) => { acc[u.cause] = (acc[u.cause] ?? 0) + 1; return acc; }, {})
      : raw.unknown.causes,
  };

  let frameworks: ImpactFrameworks | undefined;
  if (raw.frameworks) {
    const fw = raw.frameworks;
    const routes = fw.routes.filter((r) => fileSet.has(r.site.file) || (r.reach !== null && seeds.has(r.reach.seed)));
    const renders = fw.renders.filter((r) => seeds.has(r.from) || fileSet.has(r.site.file) || (r.file !== null && fileSet.has(r.file)));
    const renderedBy = fw.renderedBy.filter((r) => fileSet.has(r.template) || fileSet.has(r.site.file) || seeds.has(r.by));
    const models = fw.models.filter((m) => seeds.has(m.model));
    const migrations = fw.migrations.filter((m) => fileSet.has(m.file));
    const tests = fw.tests.filter((t) => seeds.has(t.target) || fileSet.has(t.site.file));
    const roles = fw.roles.filter((r) => seeds.has(r.target));
    const fwUnknown = fw.unknown.filter((u) => u.file === null || fileSet.has(u.file));
    frameworks = {
      ...fw,
      routes,
      routesTotal: otherFiles.size > 0 ? routes.length : fw.routesTotal,
      renders,
      renderedBy,
      models,
      migrations,
      tests,
      testsTotal: otherFiles.size > 0 ? tests.length : fw.testsTotal,
      roles,
      unknown: fwUnknown,
      unknownTotal: otherFiles.size > 0 ? fwUnknown.length : fw.unknownTotal,
    };
  }

  return {
    impact: {
      ...raw,
      touched,
      removed,
      callers,
      possible,
      references,
      callees,
      importers,
      hubs,
      exports,
      cuts,
      unknown,
      ...(frameworks ? { frameworks } : {}),
    },
    omittedFiles: otherFiles.size,
  };
}

// One list of the block: its title and its rows, in order. The full form
// shows the first `max` rows, then `after`, which says what it left out.
// The short form shows what fits and counts the rest: `what` names one row,
// `total` is their number where the summary itself holds only the first. A
// part with no `what` is a sentence, its title. One marked `last` is shown
// only once every other row is.
export type Part = { title: string; rows: string[]; max?: number; after?: string[]; what?: string; total?: number; last?: true };

const HEADING = ["## What this change reaches", ""];

// `overflow`: where the rest is when there is no packet (the agent-led
// review keeps impact.json beside its brief, in a folder that agent reads).
// `files`: when given (staged finder units and verifier batches), scopes the
// rendered block to those files and adds a one-line omitted count for any
// other changed files in the summary.
// `compact`: the short form, never longer than `maxBytes` (fit).
export function renderImpactBlock(rawImpact: ImpactSummary, opts: { overflow?: string; files?: readonly string[]; compact?: boolean; maxBytes?: number } = {}): string {
  const maxBytes = opts.maxBytes ?? COMPACT_BYTES;
  if (rawImpact.status === "off" || rawImpact.status === "skipped" || rawImpact.status === "failed") {
    const lead = rawImpact.status === "off" ? "The code graph is off" : rawImpact.status === "skipped" ? "The code graph was skipped" : "The code graph could not be built";
    const block = (max: number) => [...HEADING, `${lead}: ${prose(rawImpact.reasons.join("; "), max) || rawImpact.status}. Find the callers of changed code with your own tools.`];
    return opts.compact ? fit((d) => block(d.why || d.width), [], "", [`${lead}.`], maxBytes) : block(MAX_PROSE).join("\n");
  }
  const scoped = opts.files ? scopeImpact(rawImpact, opts.files) : { impact: rawImpact, omittedFiles: 0 };
  const impact = scoped.impact;
  const b = impact.build;
  const packet = impact.packet;
  const at = (rel: string, lead = ", in") => (packet ? `${lead} \`${packet}${rel}\`` : opts.overflow ? `, listed in ${opts.overflow}` : "");

  const sym = new Map<string, ImpactSymbol>(impact.symbols.map((s) => [s.id, s]));
  // A symbol's name as a code span (a file's top level by its path); where it is, escaped.
  const name = (id: string, max?: number) => code(sym.get(id)?.name ?? id, max);
  const where = (s: ImpactSymbol) => `${path(s.file)}:${s.startLine}`;
  // The short form may have room for a few symbols only: code before tests.
  const isTest = (id: string) => Number(isTestPath(sym.get(id)?.file ?? ""));
  const inOrder = (ids: string[]) => (opts.compact ? [...ids].sort((x, y) => isTest(x) - isTest(y)) : ids);
  const moved = inOrder(impact.removed.filter((id) => sym.get(id)?.movedTo));
  const removed = inOrder(impact.removed.filter((id) => !sym.get(id)?.movedTo));
  const nothing = impact.touched.length === 0 && impact.removed.length === 0 && impact.exports.length === 0;

  const possible = impact.possible ?? [];
  const callerIds = new Set(impact.callers.map((p) => (p.edges[p.edges.length - 1] as ImpactEdge).from));
  const callerFiles = new Set(impact.callers.flatMap((p) => (p.edges[p.edges.length - 1] as ImpactEdge).sites.map((s) => s.file)));
  const possibleIds = new Set(possible.map((p) => (p.edges[p.edges.length - 1] as ImpactEdge).from));
  const totals = [n(impact.touched.length, "symbol") + " touched"];
  if (removed.length > 0) totals.push(`${removed.length} removed`);
  if (moved.length > 0) totals.push(`${moved.length} moved`);
  if (impact.exports.length > 0) totals.push(`${n(impact.exports.length, "public name")} changed`);
  totals.push(`${n(callerIds.size, "caller")} in ${n(callerFiles.size, "file")}${possibleIds.size > 0 ? ` and ${n(possibleIds.size, "possible caller")}` : ""}${impact.unknown.floor ? ", a floor" : ""}`);
  const lead = nothing
    ? "The change touches no function, method, class or type in a TypeScript, JavaScript, Python, Go, Ruby or Java file, so there is no caller to trace."
    : `Risk: ${impact.risk ?? "none"} (${totals.join(", ")})`;

  const list = (title: string, rows: string[], max: number, what: string, more = (left: number) => `- and ${left} more`): Part[] =>
    rows.length === 0 ? [] : [{ title, rows, max, after: rows.length > max ? [more(rows.length - max)] : [], what }];

  // 3. Touched, removed and moved symbols, and the export surface diff.
  const symbols = (title: string, ids: string[], max: number, what: string, more: (s: ImpactSymbol) => string = () => ""): Part[] =>
    list(title, ids.flatMap((id) => sym.get(id) ?? []).map((s) => `- ${where(s)} ${code(s.name)} (${s.kind})${more(s)}`), max, what);
  const called = new Map<string, number>();
  for (const p of impact.callers) {
    const first = p.edges[0] as ImpactEdge;
    if (p.edges.length === 1 && removed.includes(p.seed)) called.set(p.seed, (called.get(p.seed) ?? 0) + first.sites.length);
  }
  // A hub's list was cut to its nearest callers; its count was taken before the cut.
  for (const h of impact.hubs) if (removed.includes(h.symbol)) called.set(h.symbol, h.sites);
  const touchedPart = symbols("Touched symbols:", inOrder(impact.touched), MAX_TOUCHED, "touched symbol");
  const removedPart = symbols("Removed by this change (from the base version):", removed, MAX_TOUCHED, "removed symbol", (s) => {
    const c = called.get(s.id) ?? 0;
    return c > 0 ? `, still called from ${n(c, "site")}` : "";
  });
  const movedPart = symbols("Moved to another file by this change:", moved, MAX_TOUCHED, "moved symbol", ({ movedTo: to }) =>
    !to ? "" : to.renamed ? `, moved and renamed to ${name(to.id)} at ${path(to.file)}:${to.line} (the same body)` : `, moved to ${path(to.file)}:${to.line}`);
  const exported = impact.exports.map((e) => {
    const what = e.change === "removed" ? "no longer exported" : `now bound to ${e.after ? `${name(e.after.id)} at ${path(e.after.file)}:${e.after.line}` : "another definition"}`;
    const was = e.before ? `, was ${path(e.before.file)}:${e.before.line}` : "";
    const users = e.consumersTotal === 0 ? "no consumer in the repository used it" : `${n(e.consumersTotal, "site")} used it`;
    const lines = [`- ${code(e.name)} in ${path(e.file)}${e.line ? `:${e.line}` : ""}: ${what}${was}; ${users}`];
    for (const c of e.consumers.slice(0, MAX_CONSUMERS)) {
      const now = c.now === "broken" ? "binds nothing now" : c.now === "retargeted" ? "binds another definition now" : c.now === "unchanged" ? "binds the same definition now" : "its file changed too";
      lines.push(`  - ${path(c.file)}:${c.line} in ${name(c.from)}, ${now}`);
    }
    const more = e.consumersTotal - Math.min(e.consumers.length, MAX_CONSUMERS);
    // The packet holds every consumer; impact.json beside the brief holds the summary's first ones.
    const held = e.consumers.length - Math.min(e.consumers.length, MAX_CONSUMERS);
    if (more > 0) lines.push(`  - and ${more} more${packet || held === more ? at("changes.json") : held > 0 && opts.overflow ? `; ${opts.overflow} lists ${held} of them` : ""}`);
    return lines.join("\n");
  });
  const exportsPart = list("Public names this change removed or bound to another definition (compared in the base and the changed version):", exported, MAX_EXPORTS, "changed public name", (left) => `- and ${left} more${at("changes.json")}`);

  // 4. Callers by tier: certain first, then likely with their notes, then
  // possible (each step of a path counted at its weakest), capped apart.
  const rowsOf = (paths: typeof impact.callers, qualified: boolean): string[] => {
    const rows: { tier: number; text: string }[] = [];
    const label = (id: string) => (qualified ? code(qualifiedOf(id, sym.get(id)?.name ?? id)) : name(id));
    for (const p of paths) {
      const last = p.edges[p.edges.length - 1] as ImpactEdge;
      const first = p.edges[0] as ImpactEdge;
      const via = p.edges.length === 2 ? `, which ${VERB[first.kind] ?? "calls"} ${label(p.seed)} (2 hops` : " (1 hop";
      const verb = VERB[last.kind] ?? "calls";
      const inner = p.edges.length === 2 ? [...first.sites].sort((a, b) => TIER_RANK[b.tier] - TIER_RANK[a.tier])[0] ?? null : null;
      for (const raw of last.sites) {
        const site = throughStep(raw, inner);
        rows.push({ tier: site.tier === "certain" ? 0 : site.tier === "likely" ? 1 : 2, text: `- ${path(site.file)}:${site.line} in ${name(last.from)} ${verb} ${label(last.to)}${via}, ${siteTier(site)})` });
      }
    }
    return rows.sort((a, b) => a.tier - b.tier).map((r) => r.text);
  };
  const callersPart = list("Call sites of the touched and removed code, certain first:", rowsOf(impact.callers, false), INLINE_SITES, "call site", (left) => `- and ${n(left, "more call site")}${at("callers/", ", every one in")}`);
  if (impact.callers.length === 0 && !nothing) {
    callersPart.push({ title: impact.unknown.floor ? `No certain or likely caller of the touched code was found in the graph; the list is a floor${opts.compact ? "" : " (below)"}, so callers may exist.` : "No caller of the touched code was found in the graph.", rows: [] });
  }
  const possiblePart = list("Possible call sites, which may run the touched code and are not proved to (through an interface or a base type, or a function used as a value):", rowsOf(possible, true), INLINE_POSSIBLE, "possible call site", (left) => `- and ${n(left, "more possible call site")}${at("callers/", ", every one in")}`);

  // Other uses of the touched code: as a value, as a type, implemented or overridden.
  const refs = impact.references ?? [];
  const ORDER: Record<string, number> = { overrides: 0, uses_value: 1, uses_type: 2 };
  const uses = refs
    .flatMap((r) => r.edge.sites.map((s) => ({ r, s })))
    .sort((a, b) => (ORDER[a.r.edge.kind] ?? 3) - (ORDER[b.r.edge.kind] ?? 3) || TIER_RANK[b.s.tier] - TIER_RANK[a.s.tier] || a.s.file.localeCompare(b.s.file) || a.s.line - b.s.line)
    .map(({ r, s }) => {
      const from = code(qualifiedOf(r.edge.from, sym.get(r.edge.from)?.name ?? r.edge.from));
      const to = code(qualifiedOf(r.seed, sym.get(r.seed)?.name ?? r.seed));
      const what = r.edge.kind === "overrides" ? `${from} overrides or implements ${to}` : r.edge.kind === "uses_value" ? `in ${name(r.edge.from)} uses ${to} as a value` : `in ${name(r.edge.from)} names ${to} as a type`;
      return `- ${path(s.file)}:${s.line} ${what} (${siteTier(s)})`;
    });
  const usedSeeds = [...new Set(refs.map((r) => r.seed))];
  const pages = usedSeeds.length === 1 ? at(`references/${symbolKey(usedSeeds[0] as string)}.json`, ", every one in") : at("references/", ", every one in");
  const usesPart = list("Other uses of the touched and removed code, not calls:", uses, MAX_REFERENCES, "other use", (left) => `- and ${n(left, "more use")}${pages}`);
  const usesCut = impact.cuts.filter((c) => c.by === "references");
  for (const p of usesPart) {
    p.after?.push(...usesCut.map((c) => `- ${prose(c.note)}.`));
    p.total = uses.length + usesCut.reduce((sum, c) => sum + (c.omitted ?? 0), 0);
  }

  const calleesPart = symbols("Called by the touched code:", [...new Set(impact.callees.map((p) => (p.edges[0] as ImpactEdge).to))], MAX_CALLEES, "callee");
  const importers = impact.importers.map((e) => {
    const site = e.sites[0];
    const to = e.to.startsWith("go:") ? `package ${path(e.to.slice(3))}` : path(e.to);
    return `- ${site ? `${path(site.file)}:${site.line}` : path(e.from)} imports ${to}${site && site.tier !== "certain" ? ` (${siteTier(site)})` : ""}`;
  });
  const importersPart = list("Files that import a changed file:", importers, MAX_IMPORTERS, "importer", (left) => `- and ${left} more${at("importers/")}`);
  // The full form keeps the words it has always had for every cut but the
  // one a change to a large repository makes at each review.
  const partial = opts.compact ? impact.status === "partial" : impact.cuts.some((c) => c.by === "not-selected");
  const frameworks = frameworkParts(impact.frameworks, packet, partial);

  // 9. What the graph could not see near the change. The limits several
  // symbols share are said once, the one that holds for the most first.
  const seeds = impact.unknown.seeds;
  const limits = (impact.unknown.general ?? [])
    .map((text, i) => ({ text, count: seeds.filter((s) => s.general?.includes(i)).length }))
    .filter((l) => l.count > 0)
    .sort((a, b) => b.count - a.count);
  const byCause = Object.entries(impact.unknown.causes)
    .filter(([, v]) => v !== null && v > 0)
    .map(([k, v]) => `${v} ${k}`);
  // One count line, never a row per site: the rows crowded the callers out of the brief.
  const unbound = byCause.length > 0 ? [`- In the changed files and their callers' files, ${n(impact.unknown.nearTotal, "call site")} could not be bound to one definition (${byCause.join(", ")})${at("unknowns.json", ", listed in")}.`] : [];
  // A call to a name that does not exist now may be the bug itself: a few
  // rows, the changed files' first (the summary sorts them first). With
  // no row to show, the count says where the list is.
  const misses = impact.unknown.near.filter((u) => u.cause === "miss").map((u) => {
    const place = u.file && u.line ? `${path(u.file)}:${u.line}` : u.file ? path(u.file) : "the repository";
    return `- ${place}${u.name ? ` ${code(u.name)}` : ""}${u.note ? `: ${prose(u.note)}` : ""}`;
  });
  const missTotal = Math.max(impact.unknown.causes.miss ?? 0, misses.length);
  const missTitle = `${n(missTotal, "call names", "calls name")} a definition that does not exist now`;
  const cutNote = (c: ImpactCut): string[] => {
    if (c.by === "second-hop" && (c.omitted ?? 0) > 0) return [`- The second hop left out ${n(c.omitted!, "caller")} of ${name(c.at ?? "")}${at(`second-hop/${symbolKey(c.at ?? "")}.json`, "; every one is in")}.`];
    if (c.by === "walk-limit") return [`- ${prose(c.note)}.`];
    if (c.by === "hub" && c.note.includes("possible callers")) return [`- ${name(c.at ?? "")} has ${prose(c.note)}${at(`callers/${symbolKey(c.at ?? "")}.json`, ", the rest in")}.`];
    if (c.by === "fan-out") return [`- ${prose(`${c.note.charAt(0).toUpperCase()}${c.note.slice(1)}`)} (the fan-out cap).`];
    return [];
  };

  if (opts.compact) {
    const ranked = [...seeds].sort((x, y) => isTest(x.seed) - isTest(y.seed) || Number(!x.unread) - Number(!y.unread));
    // A reason that holds for several symbols is said once, for all of them.
    const byReason = new Map<string, string[]>();
    for (const s of ranked) {
      for (const reason of s.reasons) {
        const held = byReason.get(reason);
        if (held) held.push(s.seed);
        else byReason.set(reason, [s.seed]);
      }
    }
    const floors = [...byReason].map(([reason, ids]) => `- The callers of ${listed(ids.map((id) => name(id)), MAX_FLOOR_SEEDS)} are a floor: ${prose(reason)}.`);
    const brokenPart: Part = { title: `${missTitle}:`, rows: misses, what: "broken call", total: missTotal };
    const floorPart: Part = { title: "What the graph could not see:", rows: [...floors, ...impact.cuts.filter((c) => c.by === "fan-out").flatMap(cutNote), ...unbound], what: "floor reason" };

    const times = new Map<string, number>();
    for (const r of impact.reasons) times.set(r, (times.get(r) ?? 0) + 1);
    const reasons = [...times].map(([r, k]) => (k > 1 ? `${r}, ${k} times` : r)).join("; ");
    const read = `Code graph: ${impact.status === "partial" ? "partial, " : ""}${b.parsedFiles.toLocaleString("en-US")} of ${n(b.eligibleFiles, "eligible file")} read`;
    const unread = ranked.flatMap((s) => (s.unread && s.unread.total > 0 ? [{ id: s.seed, total: s.unread.total }] : []));
    // The callers past the ones the walk kept, by the folder of the packet that holds them.
    const past = ([["hub", "callers/"], ["second-hop", "second-hop/"]] as const).flatMap(([by, folder]) => {
      const cuts = impact.cuts.flatMap((c) => (c.by === by && c.at !== null && c.omitted ? [{ id: c.at, omitted: c.omitted, possible: c.note.includes("possible callers") }] : []));
      return cuts.length > 0 ? [{ folder, cuts }] : [];
    });
    const unfinished = unfinishedPlugins(impact.frameworks);
    const gaps = (d: Detail): string[] => {
      const short = (id: string) => name(id, Math.min(MAX_NAME, d.width));
      const why = impact.status === "partial" && d.why > 0 ? `: ${sentence(prose(reasons, d.why))} Callers in the files left out are missing.` : ".";
      const lines = [...HEADING, `${read}${why}${scoped.omittedFiles > 0 ? ` Scoped to these files (${n(scoped.omittedFiles, "other changed file")} omitted).` : ""}`, lead];
      if (d.why > 0) lines.push(...unfinished);
      else if (unfinished.length > 0) lines.push(`- ${n(unfinished.length, "framework plugin")} did not finish.`);
      if (unread.length > 0) lines.push(`- Changed names in unread files: ${listed(unread.map((u) => `${short(u.id)} in ${u.total}`), d.names)}.`);
      for (const l of limits.slice(0, d.limits)) lines.push(`- Limit on ${l.count} of ${n(seeds.length, "symbol")}: ${sentence(prose(l.text, d.width))}`);
      if (limits.length > d.limits) lines.push(d.limits === 0 ? `- ${n(limits.length, "shared limit")} may hide callers.` : `- and ${n(limits.length - d.limits, "more shared limit")}.`);
      const left = past.map(({ folder, cuts }) => `${listed(cuts.map((c) => `${short(c.id)} ${c.omitted} of ${c.omitted + HUB_SHOWN}${c.possible ? " possible" : ""}`), d.names)}${d.why > 0 && packet ? at(folder, ", every one in") : ""}`);
      if (left.length > 0) lines.push(`- Callers past the nearest ${HUB_SHOWN}, left out: ${left.join("; ")}.`);
      for (const c of impact.cuts) if (c.by === "walk-limit") lines.push(`- ${sentence(prose(c.note, d.width))}`);
      return lines;
    };
    // The rows that matter most first: a small block shows only these. The
    // framework sentences are left out: `gaps` says which plugin did not finish.
    const touchedCode = symbols("Touched symbols:", impact.touched.filter((id) => !isTest(id)), MAX_TOUCHED, "touched symbol");
    const touchedTests = symbols("Touched tests:", impact.touched.filter(isTest), MAX_TOUCHED, "touched test").map((p) => ({ ...p, last: true as const }));
    const parts = [brokenPart, ...callersPart, ...removedPart, ...exportsPart, floorPart, ...possiblePart, ...touchedCode, ...movedPart, ...usesPart, ...frameworks.filter((p) => p.what), ...calleesPart, ...importersPart, ...touchedTests];
    const counts = [...(unread.length > 0 ? [`${n(unread.length, "changed name is", "changed names are")} in unread files.`] : []), ...(limits.length > 0 ? [`${n(limits.length, "shared limit")} may hide callers.`] : [])];
    // The coverage never stands alone: it would pass for the whole answer.
    const last = [[...counts, "The rest does not fit here."], ...(counts.length > 0 ? [counts] : []), ["Its callers do not fit here."]].map((says) => [`${read}.`, ...says].join(" "));
    return fit(gaps, parts, at("index.md"), last, maxBytes);
  }

  // 1. Coverage.
  const counted = b.unresolvedSites === null ? "" : `; ${n(b.unresolvedSites, "call site")} in the repository could not be bound`;
  const out = [...HEADING, `Built on this machine from ${n(b.parsedFiles, "file")} of ${n(b.eligibleFiles, "eligible file")} in ${seconds(b.durationMs)}${b.mode ? `, ${b.mode === "fresh" ? "fresh from cached facts" : "from the retained index"}` : ""}${counted}.`];
  if (impact.status === "partial") {
    out.push(`The graph is partial: ${prose(impact.reasons.join("; "))}. Callers in the files left out are missing, so check the ones that matter with your own tools.`);
  }
  if (scoped.omittedFiles > 0) {
    out.push(`Scoped to these files (${n(scoped.omittedFiles, "other changed file")} omitted${packet ? `; full graph in \`${packet}index.md\`` : ""}).`);
  }
  const full = (...parts: Part[][]) => parts.flat().flatMap((p) => ["", p.title, ...p.rows.slice(0, p.max), ...(p.after ?? [])]);
  if (nothing) return [...out, "", lead, ...full(importersPart, frameworks)].join("\n");
  out.push("", instruction(packet), "", lead, ...full(touchedPart, removedPart, movedPart, exportsPart, callersPart, possiblePart));
  for (const h of impact.hubs) {
    out.push(`- ${name(h.symbol)} is a hub: called by ${n(h.callers, "symbol")} from ${n(h.sites, "site")} in ${n(h.files, "file")}; the 20 nearest callers are listed${at(`callers/${symbolKey(h.symbol)}.json`, ", the rest in")}.`);
  }
  out.push(...impact.cuts.flatMap(cutNote), ...full(usesPart, calleesPart, importersPart, frameworks));

  const floored = seeds.filter((s) => s.floor);
  // Those with files to open come first: the list stops at MAX_FLOOR_SEEDS.
  const floors = floored.filter((s) => s.reasons.length > 0).sort((a, b) => Number(!a.unread) - Number(!b.unread));
  const generalOnly = floored.length - floors.length;
  const unknownLines: string[] = [];
  for (const s of floors.slice(0, MAX_FLOOR_SEEDS)) unknownLines.push(`- The callers of ${name(s.seed)} are a floor: ${prose(s.reasons.join("; "))}.`);
  if (floors.length > MAX_FLOOR_SEEDS) unknownLines.push(`- and ${floors.length - MAX_FLOOR_SEEDS} more symbols with a floor`);
  if (generalOnly > 0) {
    const label = floors.length > 0 ? `the other ${n(generalOnly, "symbol")}` : `the ${n(generalOnly, "symbol")}`;
    unknownLines.push(`- For ${label} the graph found no place to check beyond the general limits below.`);
  }
  if (limits.length > 0) {
    unknownLines.push("- General limits, each said once for every symbol it holds for:");
    for (const l of limits.slice(0, MAX_GENERAL)) unknownLines.push(`  - ${l.count} of ${n(seeds.length, "symbol")}: ${prose(l.text)}`);
    if (limits.length > MAX_GENERAL) unknownLines.push(`  - and ${limits.length - MAX_GENERAL} more${at("callers/")}`);
  }
  unknownLines.push(...unbound);
  if (missTotal > 0) {
    const shown = misses.slice(0, MAX_MISSES);
    unknownLines.push(`- ${missTitle}${shown.length > 0 ? ":" : `${at("unknowns.json", ", listed in")}.`}`, ...shown.map((row) => `  ${row}`));
    if (shown.length > 0 && missTotal > shown.length) unknownLines.push(`  - and ${missTotal - shown.length} more${at("unknowns.json", ", listed in")}`);
  }
  if (impact.unknown.notReadTotal > 0) {
    const sample = impact.unknown.notRead.slice(0, 5).map((f) => `${path(f.file)} (${f.reason})`);
    unknownLines.push(`- ${n(impact.unknown.notReadTotal, "eligible file")} ${impact.unknown.notReadTotal === 1 ? "was" : "were"} not read: ${sample.join(", ")}${impact.unknown.notReadTotal > sample.length ? ", ..." : ""}`);
  }
  if (unknownLines.length > 0) out.push("", "What the graph could not see:", ...unknownLines);
  return out.join("\n");
}

// How much the short form says of what the graph could not see, from the
// fullest wording to the barest: the names a line lists, the shared limits
// it gives, the characters of each, and the characters it has for why the
// graph is partial.
type Detail = { names: number; limits: number; width: number; why: number };
const DETAIL: readonly Detail[] = [
  { names: 40, limits: MAX_GENERAL, width: MAX_PROSE, why: MAX_PROSE },
  { names: 20, limits: MAX_GENERAL, width: 240, why: 400 },
  { names: 8, limits: 3, width: 160, why: 240 },
  { names: 4, limits: 1, width: 100, why: 120 },
  { names: 2, limits: 1, width: 48, why: 0 },
  { names: 1, limits: 0, width: 48, why: 0 },
];
const COMPACT_BYTES = 4096; // the short form's limit when the caller gives none
const GAP_BYTES = 700; // what a small block may give to the gaps when half of it is less

// Fits the short form to `maxBytes`, on whole lines. What the graph could
// not see gets its room first, in the fullest wording that takes at most
// half of the block. The lists share the rest, each showing its first rows,
// and the last line counts the rows left out. A limit too small for the
// barest wording gets one sentence that says so (`last`), or nothing.
function fit(gaps: (d: Detail) => string[], parts: readonly Part[], rest: string, last: readonly string[], maxBytes: number): string {
  // A line costs its line break too; the last one has none, hence the byte more.
  const cost = (lines: readonly string[]) => lines.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, 0);
  const limit = maxBytes + 1;
  // What a part prints in turn: its title with the first row, then each row. A sentence is its title.
  const lists = parts.map((part) => ({ part, shown: 0, steps: part.what === undefined ? [["", part.title]] : part.rows.map((row, i) => (i === 0 ? ["", part.title, row] : [row])) }));
  const tail = (named: boolean): string[] => {
    const left = lists.map((l) => ({ count: (l.part.total ?? l.part.rows.length) - l.shown, what: l.part.what ?? "row" })).filter((l) => l.count > 0);
    if (left.length === 0) return [];
    return ["", `Left out: ${named ? left.map((l) => n(l.count, l.what)).join(", ") : n(left.reduce((sum, l) => sum + l.count, 0), "row")}${rest}.`];
  };
  const levels = DETAIL.map(gaps);
  const fullest = (most: number, of = levels) => of.find((l) => cost(l) <= most);
  const room = limit - cost(tail(false));
  const first = fullest(Math.min(room, Math.max(GAP_BYTES, maxBytes / 2))) ?? fullest(room, levels.slice(-1));
  if (!first) return last.find((l) => cost([l]) <= limit) ?? "";
  // The last line names each kind of row unless that takes from the gaps.
  const named = cost(first) + cost(tail(true)) <= limit;
  let free = limit - cost(first) - cost(tail(named));
  // Twice: at first a list takes at most half of what is free, so that none hides the next.
  for (const share of [2, 1]) {
    for (const l of lists) {
      if (l.part.last && lists.some((o) => !o.part.last && o.shown < o.steps.length)) continue;
      let most = Math.floor(free / share);
      for (const lines of l.steps.slice(l.shown)) {
        if (cost(lines) > most) break;
        l.shown++;
        most -= cost(lines);
        free -= cost(lines);
      }
    }
  }
  return [...(fullest(cost(first) + free) ?? first), ...lists.flatMap((l) => l.steps.slice(0, l.shown).flat()), ...tail(named)].join("\n");
}
