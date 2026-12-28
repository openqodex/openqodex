// The upfront review plan: which finder session reads which part of a change.
// It is made before any model call, from the sizes the inventory measured and
// the facts the code graph holds. No brief is rendered for it, so the plan
// never waits for the text it decides on.
//
// Source is read closely, in small units of files that belong together: those
// that call each other first, then those of one folder. Tests, prose and build
// files never share a unit with it. When the units need more sessions than the
// change's time holds, the units whose change reaches the least code grow
// first. No hunk is ever left out to save time.
import { posix } from "node:path";
import { HUNK_CONTEXT_ROWS, HUNK_CONTEXT_ROW_BYTES, diffEntry, fileKind, indexedLines, isGeneratedLockfilePath, partHeading } from "@openqodex/core";
import type { Change, FileKind, HunkRef, ImpactSite, ImpactSummary, ReviewUnit } from "@openqodex/core";
import { WALK_CUT } from "@openqodex/graph";
import { DELIVER_LINES } from "./conversation.js";
import { GROUP_DIFF_BYTES, MAX_BRIEF_BYTES, MAX_UNIT_DIFF_BYTES, PART_SLACK_BYTES, SOURCE_PART_BYTES, digestUnits } from "./units.js";

export type PlanInput = {
  change: Change;
  // The change's inventory (obligations), with the size of every part.
  hunks: HunkRef[];
  // The code graph's facts. Without them files are grouped by folder and no
  // unit is risky.
  impact?: ImpactSummary | null;
  // The sessions that run at once.
  lanes: number;
  // Whether each source unit gets a second look.
  deep?: boolean;
  // The seconds the review may take in all, when that may be less than its
  // size asks for.
  capSeconds?: number;
  // What every finder brief holds besides its unit's hunks (shared blocks).
  fixedBytes?: number;
  // Upper bound of a unit's own blocks (neighbourhood, surface, lenses).
  ownBytes?: number;
};

// `sessions`: the finder sessions that fit in `seconds`, second looks included.
export type PlanBudget = { seconds: number; sessions: number };
// `coarse`: the files of the units that grew, sorted.
export type ReviewPlan = { units: ReviewUnit[]; coarse: string[]; budget: PlanBudget };

// ---------- time ----------

// A reviewer session's length: 110 saved real ones took 89 seconds on average.
const SESSION_SECONDS = 90;
// The finders' share of the sessions. The verifiers get the rest.
const FINDER_SHARE = 0.6;
// The time a review aims for, by the files and the source diff of its change.
// Two minutes, four and a half, and ten for everything larger.
const TIMES = [
  { files: 5, sourceBytes: 30 * 1024, seconds: 120 },
  { files: 30, sourceBytes: 150 * 1024, seconds: 270 },
  { files: Infinity, sourceBytes: Infinity, seconds: 600 },
];

function budgetOf(files: number, sourceBytes: number, { lanes, deep, capSeconds = Infinity }: PlanInput): PlanBudget {
  const size = TIMES.find((t) => files <= t.files && sourceBytes <= t.sourceBytes)!;
  // The second looks take their own time.
  const seconds = Math.min(size.seconds * (deep ? 2 : 1), capSeconds);
  // The review stops its finders when half of its time is gone.
  const finding = Math.min(seconds * FINDER_SHARE, capSeconds / 2);
  // As many sessions as run at once take no longer than one.
  return { seconds, sessions: Math.max(1, lanes, Math.floor((lanes * finding) / SESSION_SECONDS)) };
}

// ---------- which files belong together ----------

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const folderOf = (path: string) => posix.dirname(path);
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };

// The changed files the graph links to each other by a call, an implementation
// or an import, both ways.
type Links = ReadonlyMap<string, ReadonlySet<string>>;
function linksOf(change: Change, impact: ImpactSummary | null | undefined): Links {
  const links = new Map<string, Set<string>>();
  if (!impact) return links;
  const changed = new Map(change.files.flatMap((f) => [...(f.oldPath ? [[f.oldPath, f.path] as const] : []), [f.path, f.path] as const]));
  const files = new Map(impact.symbols.map((s) => [s.id, s.file]));
  // An import joins two paths, every other edge two symbols.
  const fileOf = (id: string) => changed.get(files.get(id) ?? id);
  for (const edge of [...[...impact.callers, ...impact.callees].flatMap((path) => path.edges), ...impact.importers]) {
    const from = fileOf(edge.from);
    const to = fileOf(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    for (const [a, b] of [[from, to], [to, from]] as const) { const known = links.get(a); if (known) known.add(b); else links.set(a, new Set([b])); }
  }
  return links;
}

// Linked files first, walked from one to the next so that neighbours sit side
// by side, then the rest by folder.
function groupsOf(paths: readonly string[], links: Links): string[][] {
  const left = new Set([...paths].sort(byPath));
  const linked: string[][] = [];
  const folders = new Map<string, string[]>();
  for (const first of left) {
    const group: string[] = [];
    const next = [first];
    while (next.length > 0) {
      const path = next.pop()!;
      if (!left.delete(path)) continue;
      group.push(path);
      // The last one pushed is taken first: one of the same folder, then by path.
      const near = (other: string) => Number(folderOf(other) === folderOf(path));
      next.push(...[...(links.get(path) ?? [])].filter((other) => left.has(other)).sort((a, b) => near(a) - near(b) || byPath(b, a)));
    }
    if (group.length > 1) linked.push(group); else push(folders, folderOf(first), first);
  }
  return [...linked, ...folders.values()];
}

// ---------- what a change puts at risk ----------

// Whether a hunk changes something other code rests on, by the graph's facts
// alone: a signature or a declaration taken away that code outside the change
// calls, or a body whose callers the graph cannot all see. A signature counts
// as changed when the first line of its definition is.
function riskOf(change: Change, impact: ImpactSummary | null | undefined): (hunk: HunkRef) => boolean {
  if (!impact) return () => false;
  const renamed = new Map(change.files.flatMap((f) => (f.oldPath ? [[f.oldPath, f.path] as const] : [])));
  const changedLine = (file: string, line: number) => change.coverage.get(file)?.has(line) === true;
  const symbols = new Map(impact.symbols.map((s) => [s.id, s]));
  const sites = new Map<string, ImpactSite[]>();
  // The first edge of a path is the direct call.
  for (const { seed, edges } of [...impact.callers, ...(impact.possible ?? [])]) sites.set(seed, [...(sites.get(seed) ?? []), ...edges[0].sites]);
  const unseen = new Set<string>();
  // A list the graph cut short left out at least one caller the change does not touch.
  const cut = new Set<string>();
  for (const { seed, floor, reasons } of impact.unknown.seeds) {
    if (floor) unseen.add(seed);
    if (reasons.includes(WALK_CUT)) cut.add(seed);
  }
  const called = (id: string) => cut.has(id) || sites.has(id);
  const calledOutside = (id: string) => cut.has(id) || (sites.get(id) ?? []).some((site) => !changedLine(site.file, site.line));

  const spans = new Map<string, { base: boolean; from: number; to: number }[]>();
  const mark = (file: string, base: boolean, from: number, to: number) => push(spans, (base && renamed.get(file)) || file, { base, from, to });
  for (const id of impact.touched) {
    const s = symbols.get(id);
    if (s && ((called(id) && unseen.has(id)) || (changedLine(s.file, s.startLine) && calledOutside(id)))) mark(s.file, false, s.startLine, s.endLine);
  }
  for (const id of impact.removed) {
    const s = symbols.get(id);
    if (s && !s.movedTo && calledOutside(id)) mark(s.file, true, s.startLine, s.endLine);
  }
  for (const e of impact.exports) {
    if (e.consumers.some((c) => c.now === "broken" || c.now === "retargeted")) mark(e.file, true, e.line ?? 1, e.line ?? Infinity);
  }
  return (h) => (spans.get(h.path) ?? []).some(({ base, from, to }) => {
    const [first, last] = base ? h.old ?? [Infinity, -Infinity] : [h.start, h.end];
    return first <= to && last >= from;
  });
}

// ---------- packing ----------

// The most a unit holds. `alone`: its diff bytes when it is one file's.
type Limits = { bytes: number; alone: number; files: number; places: number };
// Source is read closely: a few files, a few places, little text.
const CLOSE: Limits = { bytes: 12 * 1024, alone: SOURCE_PART_BYTES, files: 4, places: 16 };
const upTo = (bytes: number): Limits => ({ bytes, alone: bytes, files: Infinity, places: Infinity });
const PACKED = upTo(GROUP_DIFF_BYTES);
const FULL = upTo(MAX_UNIT_DIFF_BYTES);

// What a unit may grow to when the plan has too many, a quarter more at each
// step, so that it grows no further than it must: up to 30 KB, then past it.
const quarters = (from: number, to: number): number[] => (from * 1.25 < to ? [from * 1.25, ...quarters(from * 1.25, to)] : [to]);
const WIDER: Limits[] = [
  ...quarters(1, 16).map((by) => ({ bytes: Math.min(CLOSE.bytes * by, PACKED.bytes), alone: Math.min(Math.max(CLOSE.alone, CLOSE.bytes * by), PACKED.bytes), files: CLOSE.files * by, places: CLOSE.places * by })),
  PACKED,
];
const FULLER = quarters(PACKED.bytes, FULL.bytes).map(upTo);

type Fits = (refs: readonly HunkRef[]) => boolean;

// Packs groups of hunks into units: a whole group where it fits, else its
// files, else its parts. A part no limit holds has a unit of its own.
function pack(groups: readonly (readonly HunkRef[])[], fits: Fits): HunkRef[][] {
  const out: HunkRef[][] = [];
  const place = (refs: readonly HunkRef[]): boolean => {
    const joined = [...(out.at(-1) ?? []), ...refs];
    if (out.length > 0 && fits(joined)) out[out.length - 1] = joined;
    else if (fits(refs)) out.push([...refs]);
    else return false;
    return true;
  };
  for (const group of groups) {
    if (group.length === 0 || place(group)) continue;
    const files = new Map<string, HunkRef[]>();
    for (const h of group) push(files, h.path, h);
    for (const refs of files.values()) if (!place(refs)) for (const h of refs) if (!place([h])) out.push([h]);
  }
  return out;
}

// What a finder brief holds for each hunk: its rows, its heading, its fence,
// the note on a deletion, and the unchanged rows around it.
function weigher(change: Change): (hunk: HunkRef) => number {
  const around = new Map<string, Map<number, number>>();
  const contextOf = (path: string) => {
    let rows = around.get(path);
    if (!rows) {
      rows = new Map();
      const entry = diffEntry(change, path);
      if (entry) for (const { line, mark, source } of indexedLines(entry, { start: 1, end: Infinity })) if (mark === " " && source.bytes <= HUNK_CONTEXT_ROW_BYTES) rows.set(line, source.bytes + 2);
      around.set(path, rows);
    }
    return rows;
  };
  const weights = new Map<HunkRef, number>();
  return (h) => {
    let weight = weights.get(h);
    if (weight === undefined) {
      weight = (h.bytes ?? 0) + Buffer.byteLength(partHeading(h, true, change) + h.path, "utf8") + 160;
      if (!h.fragment) for (let n = 1; n <= HUNK_CONTEXT_ROWS; n++) weight += (contextOf(h.path).get(h.start - n) ?? 0) + (contextOf(h.path).get(h.end + n) ?? 0);
      weights.set(h, weight);
    }
    return weight;
  };
}

// ---------- a unit's changed tests ----------

const RELATED_TESTS = 8;
const stemOf = (path: string) => posix.basename(path).replace(/\.[^.]+$/, "").replace(/^test_|[._-](?:test|spec)$|Tests?$/g, "").toLowerCase();

// The tests the graph links to one of the files or that carry its name, then
// those beside them.
function testsOf(files: readonly string[], tests: readonly string[], links: Links): string[] {
  const stems = new Set(files.map(stemOf));
  const folders = new Set(files.map(folderOf));
  const near = tests.filter((test) => stems.has(stemOf(test)) || files.some((file) => links.get(file)?.has(test)));
  const beside = tests.filter((test) => !near.includes(test) && folders.has(folderOf(test).replace(/\/(?:__tests__|tests?|specs?)$/, "")));
  return [...near, ...beside].slice(0, RELATED_TESTS);
}

// ---------- the plan ----------

export function planReview(input: PlanInput): ReviewPlan {
  const { change, hunks, impact, deep = false, fixedBytes = 0, ownBytes = 0 } = input;
  const digests = digestUnits(change, hunks, fixedBytes + ownBytes);
  const summarised = new Set(digests.flatMap((u) => u.hunks));
  const files = new Map<string, HunkRef[]>();
  // A noted hunk fits no brief. Its note goes to the report, not to a session.
  for (const h of hunks) if (!summarised.has(h) && !h.note) push(files, h.path, h);
  const paths: Record<FileKind, string[]> = { source: [], build: [], test: [], docs: [] };
  // Files with trivial deletions alone need no look.
  const idle: string[] = [];
  for (const [path, refs] of files) (refs.every((h) => h.exempt) ? idle : paths[fileKind(path)]).push(path);

  const refsOf = (path: string) => files.get(path)!;
  const links = linksOf(change, impact);
  const groups = groupsOf(paths.source, links).map((group) => group.flatMap(refsOf));
  const read = digests.filter((u) => !u.hunks.every((h) => h.exempt));
  const budget = budgetOf(
    files.size - idle.length + new Set(read.flatMap((u) => u.files)).size,
    groups.flat().reduce((n, h) => n + (h.bytes ?? 0), 0),
    input,
  );

  const weigh = weigher(change);
  // Keep at least a close look while shared blocks leave room for it, because
  // `ownBytes` is an upper bound few units reach. Never exceed the room left
  // after `fixedBytes`.
  const afterShared = Math.max(0, MAX_BRIEF_BYTES - fixedBytes - PART_SLACK_BYTES);
  const room = Math.min(afterShared, Math.max(CLOSE.bytes, MAX_BRIEF_BYTES - fixedBytes - ownBytes - PART_SLACK_BYTES));
  const within = (limits: Limits): Fits => (refs) => {
    const paths = new Set<string>();
    let [bytes, rows, weight, places] = [0, 0, 0, 0];
    for (const h of refs) {
      paths.add(h.path);
      bytes += h.bytes ?? 0;
      rows += h.rows ?? 0;
      weight += weigh(h);
      if (!h.exempt) places++;
    }
    // A lockfile has little to read closely, so one is not cut into looks.
    const most = [...paths].every(isGeneratedLockfilePath) ? FULL.bytes : paths.size === 1 ? limits.alone : limits.bytes;
    return bytes <= most && rows <= DELIVER_LINES && weight <= room && paths.size <= limits.files && places <= limits.places;
  };

  // Risky groups are packed apart, so that no other file joins theirs. A unit
  // is risky when one of its hunks is.
  const risky = riskOf(change, impact);
  const close = [...pack(groups.filter((group) => group.some(risky)), within(CLOSE)), ...pack(groups.filter((group) => !group.some(risky)), within(CLOSE))];
  const packs = {
    high: close.filter((refs) => refs.some(risky)),
    normal: close.filter((refs) => !refs.some(risky)),
    build: pack(paths.build.map(refsOf), within(PACKED)),
    test: pack(paths.test.map(refsOf), within(PACKED)),
    docs: pack(paths.docs.map(refsOf), within(PACKED)),
  };
  // What each of them is packed from again when it grows.
  const inHigh = new Set(packs.high.flat());
  const parts = {
    high: groups.map((group) => group.filter((h) => inHigh.has(h))),
    normal: groups.map((group) => group.filter((h) => !inHigh.has(h))),
    build: paths.build.map(refsOf),
    test: paths.test.map(refsOf),
    docs: paths.docs.map(refsOf),
  };

  // Too many units for the time: they grow, those whose change reaches the
  // least code first. Past 30 KB source grows only while it takes more than
  // half of the sessions, so that no pile of tests makes its look a coarse one.
  const sourceSessions = () => (packs.high.length + packs.normal.length) * (deep ? 2 : 1);
  const tooMany = () => sourceSessions() + packs.build.length + packs.test.length + packs.docs.length + read.length > budget.sessions;
  const tooMuchSource = () => tooMany() && sourceSessions() > budget.sessions / 2;
  const grow = (of: keyof typeof packs, steps: readonly Limits[], still: () => boolean) => { for (const to of steps) if (still()) packs[of] = pack(parts[of], within(to)); };
  grow("normal", WIDER, tooMany);
  for (const of of ["docs", "build", "test"] as const) grow(of, FULLER, tooMany);
  grow("high", WIDER, tooMany);
  for (const of of ["normal", "high"] as const) grow(of, FULLER, tooMuchSource);

  const order = new Map(hunks.map((h, i) => [h, i]));
  const tests = [...paths.test].sort(byPath);
  const unitOf = (refs: readonly HunkRef[], kind: FileKind, risk?: ReviewUnit["risk"]): ReviewUnit => {
    // In the change's own order, as a reader of its diff meets them.
    const own = [...refs].sort((a, b) => order.get(a)! - order.get(b)!);
    const names = [...new Set(own.map((h) => h.path))];
    const relatedTests = kind === "source" ? testsOf(names, tests, links) : [];
    return { id: "", files: names, hunks: own, diffBytes: own.reduce((n, h) => n + (h.bytes ?? 0), 0), kind, ...(risk ? { risk } : {}), ...(relatedTests.length > 0 ? { relatedTests } : {}) };
  };
  const units = [
    ...packs.high.map((refs) => unitOf(refs, "source", "high")),
    ...packs.normal.map((refs) => unitOf(refs, "source", "normal")),
    ...(["build", "test", "docs"] as const).flatMap((kind) => packs[kind].map((refs) => unitOf(refs, kind))),
    ...digests,
    ...(["source", "build", "test", "docs"] as const).flatMap((kind) => pack(idle.filter((path) => fileKind(path) === kind).map(refsOf), within(FULL)).map((refs) => unitOf(refs, kind))),
  ];
  units.forEach((unit, i) => { unit.id = `u${i + 1}`; });
  const grown = (refs: readonly HunkRef[], usual: Limits) => refs.length > 1 && !within(usual)(refs);
  const coarse = [...packs.high, ...packs.normal].filter((refs) => grown(refs, CLOSE)).concat([...packs.build, ...packs.test, ...packs.docs].filter((refs) => grown(refs, PACKED)));
  return { units, coarse: [...new Set(coarse.flat().map((h) => h.path))].sort(byPath), budget };
}
