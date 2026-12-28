// Every cap of the graph is backed by the escape corpus, so a new place
// where the graph gives up cannot come back silent. Ways it could fail,
// written before the code:
//  1. A new cap, depth limit or budget (a constant named like MAX_*,
//     *_CAP, *_BUDGET, *_LIMIT or *_STEPS in packages/graph/src) ships
//     with no corpus case that trips it and proves the hidden caller is
//     floored: no case of escape-corpus/ names it in `caps`, and it is not
//     listed below with the reason it needs none.
//  2. A constant is renamed or removed and a case or the list below still
//     names it, so the backing reads as present when it is not.
//  3. A constant is both tripped by a case and excused below, so the
//     excuse outlives the case.
//  4. An excuse that points at another test names a file that is gone.
//
// The list below is every cap that no corpus case trips, one line each:
// "no-caller", it cannot hide a caller of a `callers` answer; "elsewhere",
// another test trips it and proves the floor (the input is a clock, the
// heap, or too large for a case). There is no third kind: a cap that may
// hide a caller with no test proving the floor does not pass this file.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "src");
const corpus = join(here, "escape-corpus");

type Excuse = { kind: "no-caller" | "elsewhere"; why: string };
const EXCUSED: Record<string, Excuse> = {
  "build.ts#DEFAULT_BUDGET_MS": { kind: "elsewhere", why: "caps.test.ts (2): a build out of time reads no more files and is partial, which floors every answer; how far it gets is time, not input" },
  "build.ts#MAX_ORDER_MS": { kind: "elsewhere", why: "parse-order.test.ts: it bounds the search that orders or chooses the files; past it the build uses what was found and says so" },
  "build.ts#MAX_ORDER_NAMES": { kind: "elsewhere", why: "targeted-set.test.ts (5): it bounds the names the files are ordered or chosen by; a file no name chose is said to be not read, which floors every caller list it may belong to" },
  "build.ts#DEFAULT_MAX_HEAP_MB": { kind: "elsewhere", why: "caps.test.ts (3): a build past the memory bound reads no more files and is partial; the bound is the heap, not input" },
  "capture/capture.ts#MAX_CAPTURE_FILE_BYTES": { kind: "no-caller", why: "bounds the copy of a file kept for later reading; the graph reads the file itself, under DEFAULT_MAX_FILE_BYTES" },
  "discovery/projects.ts#MAX_BUILDS": { kind: "elsewhere", why: "built-entry.test.ts (9): a call through an entry only a config past it could map is not bound, and the callers of that name are a floor" },
  "discovery/projects.ts#MAX_REQUIREMENT_INCLUDES": { kind: "no-caller", why: "a requirements file past it only leaves a Python package undeclared, which hides no call (docs/graph.md, the metadata table)" },
  "extract.ts#LABEL_MAX": { kind: "no-caller", why: "shortens the label of a callback (`<on click>`); no call is dropped" },
  "extract.ts#MAX_LITERALS": { kind: "no-caller", why: "a file past it is marked (literalsCut), which the resolver reads as a literal that may fill any interface, so a cut can only keep a call through an interface open, never close one; a method written in a literal is a symbol that open call lists, and a function a literal names floors by its value use" },
  "extract.ts#MAX_LITERAL_KEYS": { kind: "no-caller", why: "the keys past it are counted as members whose names are not read (unread), which lets the literal fill any interface, so a cut can only keep a call through an interface open, never close one" },
  "extract.ts#MAX_TYPE_NODES": { kind: "no-caller", why: "a type annotation holds no call: the cut hides type uses, read by `references`, never a caller" },
  "frameworks/django/resolve.ts#MAX_FIELD_CHAIN": { kind: "no-caller", why: "a model field's base chain: its gaps reach declares_field, which is data, never a call" },
  "frameworks/django/routes.ts#MAX_REQUEST": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/django/routes.ts#MAX_TOKENS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/express/resolve.ts#LIMIT": { kind: "no-caller", why: "the table of this plugin's step budgets; each is listed here under its own MAX_ name" },
  "frameworks/express/resolve.ts#MAX_MATCH_WORK": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/express/resolve.ts#MAX_PATTERN_SEGMENTS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/express/resolve.ts#MAX_STRING_WRITES": { kind: "no-caller", why: "a name written more than 32 times is read as middleware, not a mount prefix: the routes under it stay registered, under a path without that prefix, and no handler is dropped (express/review.test.ts)" },
  "frameworks/express/resolve.ts#MAX_TEST_LINKS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/express/resolve.ts#MAX_TEST_REQUESTS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/fastapi/resolve.ts#MAX_EDGES": { kind: "elsewhere", why: "framework-cap-exits.test.ts (1): spent and said through the plugin's cap table (fastapi EXITS), which the typecheck keeps whole and whose every row the test floors; cap-fw-fastapi-apps.json trips the table end to end" },
  "frameworks/fastapi/resolve.ts#MAX_LOOKUPS": { kind: "elsewhere", why: "framework-cap-exits.test.ts (1): spent and said through the plugin's cap table (fastapi EXITS), which the typecheck keeps whole and whose every row the test floors; cap-fw-fastapi-apps.json trips the table end to end" },
  "frameworks/fastapi/resolve.ts#MAX_MATCH_WORK": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/fastapi/resolve.ts#MAX_MIDDLEWARE_EDGES": { kind: "elsewhere", why: "framework-cap-exits.test.ts (1): spent and said through the plugin's cap table (fastapi EXITS), which the typecheck keeps whole and whose every row the test floors; cap-fw-fastapi-apps.json trips the table end to end" },
  "frameworks/fastapi/resolve.ts#MAX_MODEL_DEPTH": { kind: "no-caller", why: "decides only whether a class is a Pydantic model: the plugin gives a model a role and no edge, so no call is dropped" },
  "frameworks/fastapi/resolve.ts#MAX_MOUNTS": { kind: "elsewhere", why: "framework-cap-exits.test.ts (1): spent and said through the plugin's cap table (fastapi EXITS), which the typecheck keeps whole and whose every row the test floors; cap-fw-fastapi-apps.json trips the table end to end" },
  "frameworks/fastapi/resolve.ts#MAX_PATTERN_SEGMENTS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/fastapi/resolve.ts#MAX_REGISTRATIONS": { kind: "elsewhere", why: "framework-cap-exits.test.ts (1): spent and said through the plugin's cap table (fastapi EXITS), which the typecheck keeps whole and whose every row the test floors; cap-fw-fastapi-apps.json trips the table end to end" },
  "frameworks/fastapi/resolve.ts#MAX_ROLES": { kind: "elsewhere", why: "framework-cap-exits.test.ts (1): spent and said through the plugin's cap table (fastapi EXITS), which the typecheck keeps whole and whose every row the test floors; cap-fw-fastapi-apps.json trips the table end to end" },
  "frameworks/fastapi/resolve.ts#MAX_SEGMENT_CHARS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/fastapi/resolve.ts#MAX_TEST_REQUESTS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/gin/resolve.ts#MAX_ROLES": { kind: "no-caller", why: "each role is added beside an edge to the same target, and a callers answer reads edges, never roles; an edge left out is MAX_EDGES's floor" },
  "frameworks/go-http/facts.ts#MAX_SCOPES": { kind: "no-caller", why: "it drops the outermost enclosing functions of a fact; the plugins read only the innermost (`scopes[0]`, gin's Use order), which is always kept" },
  "frameworks/go-http/resolve.ts#MAX_MATCH_WORK": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/go-http/resolve.ts#MAX_PATTERN_SEGMENTS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/go-http/resolve.ts#MAX_ROLES": { kind: "no-caller", why: "a callers answer reads edges, never roles: a route or middleware role is added beside its edge (an edge left out is MAX_EDGES's floor), and a test role only marks a named test function" },
  "frameworks/go-http/resolve.ts#MAX_TEST_LINKS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/go-http/resolve.ts#MAX_TEST_REQUESTS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/hono/resolve.ts#LIMIT": { kind: "no-caller", why: "the table of this plugin's step budgets; each is listed here under its own MAX_ name" },
  "frameworks/impact.ts#MAX_ROUTES": { kind: "no-caller", why: "what the framework block of the brief shows or keeps as text; no relation is dropped" },
  "frameworks/impact.ts#MAX_ROWS": { kind: "no-caller", why: "what the framework block of the brief shows or keeps as text; no relation is dropped" },
  "frameworks/impact.ts#MAX_SEEDS": { kind: "no-caller", why: "what the framework block of the brief shows or keeps as text; no relation is dropped" },
  "frameworks/impact.ts#MAX_TESTS": { kind: "no-caller", why: "what the framework block of the brief shows or keeps as text; no relation is dropped" },
  "frameworks/junit/facts.ts#MAX_ANNOTATIONS": { kind: "no-caller", why: "the junit plugin links tests to the code they test; its gaps reach `tests` only" },
  "frameworks/junit/facts.ts#MAX_NAME": { kind: "no-caller", why: "the junit plugin links tests to the code they test; its gaps reach `tests` only" },
  "frameworks/junit/facts.ts#MAX_NESTING": { kind: "no-caller", why: "the junit plugin links tests to the code they test; its gaps reach `tests` only" },
  "frameworks/junit/resolve.ts#MAX_HIERARCHY": { kind: "no-caller", why: "the junit plugin links tests to the code they test; its gaps reach `tests` only" },
  "frameworks/junit/resolve.ts#MAX_WORK": { kind: "no-caller", why: "the junit plugin links tests to the code they test; its gaps reach `tests` only" },
  "frameworks/nest/facts.ts#MAX_CONSTANT_STEPS": { kind: "no-caller", why: "a constant past 4 steps reads as computed; the plugin reads constants only as route paths and RouterModule tables, so a route keeps its handler under a computed path" },
  "frameworks/nest/facts.ts#MAX_DEPTH": { kind: "no-caller", why: "an argument deeper than 8 reads as computed; only RouterModule tables and module metadata nest that deep, and a controller keeps its registration whether a module reaches it or not, under a computed path at worst" },
  "frameworks/nest/facts.ts#MAX_EXPORTED_CONSTANT": { kind: "no-caller", why: "an exported constant over 100 characters is not kept, so a route path read from it in another file is computed; the route keeps its handler" },
  "frameworks/nest/resolve.ts#MAX_LOOKUPS": { kind: "elsewhere", why: "framework-cap-exits.test.ts (1): said through the plugin's budget table (nest EXITS), which the typecheck keeps whole and whose every row the test floors; cap-fw-nest-apps.json trips the table end to end" },
  "frameworks/nest/resolve.ts#MAX_MIDDLEWARE_EDGES": { kind: "elsewhere", why: "framework-cap-exits.test.ts (1): said through the plugin's budget table (nest EXITS), which the typecheck keeps whole and whose every row the test floors; cap-fw-nest-apps.json trips the table end to end" },
  "frameworks/nest/resolve.ts#MAX_PATHS_PER_ROUTE": { kind: "no-caller", why: "past 64 paths of one route the handler stays registered under the first 64; only the extra paths are cut, and a gap says so" },
  "frameworks/nest/resolve.ts#MAX_REGISTRATIONS": { kind: "elsewhere", why: "framework-cap-exits.test.ts (1): said through the plugin's budget table (nest EXITS), which the typecheck keeps whole and whose every row the test floors; cap-fw-nest-apps.json trips the table end to end" },
  "frameworks/nest/resolve.ts#MAX_ROUTE_TABLE": { kind: "no-caller", why: "past 256 RouterModule entries the table reads as computed: every controller keeps its registration and guards, under a computed path (nest.test.ts), so no handler loses its route" },
  "frameworks/nextjs/facts.ts#MAX_MATCHERS": { kind: "no-caller", why: "never trips from source: the reader keeps at most 24 items of an array (express/js.ts MAX_ITEMS); a cached fact past it fails the shape check, and the stage floors that file" },
  "frameworks/nextjs/resolve.ts#LIMIT": { kind: "no-caller", why: "the table of this plugin's step budgets; each is listed here under its own MAX_ name" },
  "frameworks/plugin.ts#MAX_EDGES_PER_APP": { kind: "elsewhere", why: "framework-cap-exits.test.ts (3): the stage's cut, tripped there, floors the callers of the application it names, or of every project for what no application reaches" },
  "frameworks/plugin.ts#MAX_ENTITIES_PER_APP": { kind: "elsewhere", why: "framework-cap-exits.test.ts (3): the stage's cut, tripped there, floors the callers of the application it names, or of every project for what no application reaches" },
  "frameworks/rails/facts.ts#MAX_COLUMN_NODES": { kind: "no-caller", why: "the columns of a create_table or change_table block: no resolver reads them, and a migration's edges are changes_schema, which is data, never a call" },
  "frameworks/rails/facts.ts#MAX_HELPER": { kind: "no-caller", why: "a URL helper name in a test (`posts_path`): it only links a test's request or route name to a route, so its gaps reach `tests` only" },
  "frameworks/rails/match.ts#MAX_OPTIONAL_GROUPS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/rails/match.ts#MAX_PATTERN_SEGMENTS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/rails/match.ts#MAX_REQUEST_CHARS": { kind: "no-caller", why: "matches a test's request to a route; its gaps reach `tests` only" },
  "frameworks/rails/resolve.ts#MAX_THROUGH": { kind: "no-caller", why: "a `through:` association chain: its target class is a uses_type edge, which is data, never a call" },
  "frameworks/react/resolve.ts#LIMIT": { kind: "no-caller", why: "a React renders edge repeats the JSX element the core graph reads as a call, so a callers answer never rests on one; a component an element reaches through a value floors by its use as a value (walked-floors.test.ts 5)" },
  "frameworks/react/resolve.ts#MAX_CHAIN_DEPTH": { kind: "no-caller", why: "a React renders edge repeats the JSX element the core graph reads as a call, so a callers answer never rests on one; a component an element reaches through a value floors by its use as a value (walked-floors.test.ts 5)" },
  "frameworks/react/resolve.ts#MAX_FACTS_READ": { kind: "no-caller", why: "a React renders edge repeats the JSX element the core graph reads as a call, so a callers answer never rests on one; a component an element reaches through a value floors by its use as a value (walked-floors.test.ts 5)" },
  "frameworks/react/resolve.ts#MAX_LOOKUPS": { kind: "no-caller", why: "a React renders edge repeats the JSX element the core graph reads as a call, so a callers answer never rests on one; a component an element reaches through a value floors by its use as a value (walked-floors.test.ts 5)" },
  "frameworks/react/resolve.ts#MAX_RENDER_EDGES": { kind: "no-caller", why: "a React renders edge repeats the JSX element the core graph reads as a call, so a callers answer never rests on one; a component an element reaches through a value floors by its use as a value (walked-floors.test.ts 5)" },
  "frameworks/react/resolve.ts#MAX_ROLES": { kind: "no-caller", why: "a React renders edge repeats the JSX element the core graph reads as a call, so a callers answer never rests on one; a component an element reaches through a value floors by its use as a value (walked-floors.test.ts 5)" },
  "frameworks/react/resolve.ts#MAX_TEST_LINKS": { kind: "no-caller", why: "a React renders edge repeats the JSX element the core graph reads as a call, so a callers answer never rests on one; a component an element reaches through a value floors by its use as a value (walked-floors.test.ts 5)" },
  "frameworks/react/resolve.ts#MAX_UNKNOWNS": { kind: "no-caller", why: "a React renders edge repeats the JSX element the core graph reads as a call, so a callers answer never rests on one; a component an element reaches through a value floors by its use as a value (walked-floors.test.ts 5)" },
  "frameworks/render.ts#MAX_LITERAL": { kind: "no-caller", why: "what the framework block of the brief shows or keeps as text; no relation is dropped" },
  "frameworks/render.ts#MAX_ROWS": { kind: "no-caller", why: "what the framework block of the brief shows or keeps as text; no relation is dropped" },
  "frameworks/shared/kept.ts#MAX_KEPT": { kind: "no-caller", why: "what the framework block of the brief shows or keeps as text; no relation is dropped" },
  "impact.ts#WALK_LIMIT": { kind: "elsewhere", why: "gaps.test.ts (8): the review's change-impact walk only; its cut floors the impact answer with a gap at the cut seed's definition; the corpus asks `callers`" },
  "query/context.ts#MAX_CONTEXT": { kind: "no-caller", why: "source lines shown beside a row; no row is dropped" },
  "query/context.ts#MAX_LINE": { kind: "no-caller", why: "source lines shown beside a row; no row is dropped" },
  "query/ids.ts#MAX_EDGE_ID": { kind: "no-caller", why: "the longest edge id a question accepts back; no row is dropped" },
  "query/page.ts#DEFAULT_LIMIT": { kind: "no-caller", why: "a page of an answer; `truncated` gives the cursor of the next one" },
  "query/page.ts#MAX_CURSOR": { kind: "no-caller", why: "a page of an answer; `truncated` gives the cursor of the next one" },
  "query/page.ts#MAX_LIMIT": { kind: "no-caller", why: "a page of an answer; `truncated` gives the cursor of the next one" },
  "query/traverse.ts#MAX_QUERY_MS": { kind: "elsewhere", why: "query-budget.test.ts: a question stopped by its time budget is a floor that names where it stopped" },
  "render.ts#MAX_CALLEES": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_CONSUMERS": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_EXPORTS": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_FLOOR_SEEDS": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_GENERAL": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_IMPORTERS": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_MISSES": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_NAME": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_PROSE": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_REFERENCES": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "render.ts#MAX_TOUCHED": { kind: "no-caller", why: "what the review brief shows; it says how much it left out, and the packet holds the rest" },
  "resolve.ts#EXPORT_WALK_STEPS": { kind: "elsewhere", why: "export-walk.test.ts (3, 4, 9): the cut walk floors what it did not reach; it needs over 2,000 barrel files" },
  "review/packet.ts#MAX_BASE_BYTES": { kind: "no-caller", why: "what the review packet writes beside the callers it lists; no caller is dropped" },
  "review/packet.ts#MAX_BASE_LINES": { kind: "no-caller", why: "what the review packet writes beside the callers it lists; no caller is dropped" },
  "review/packet.ts#MAX_UNKNOWNS": { kind: "no-caller", why: "what the review packet writes beside the callers it lists; no caller is dropped" },
  "safe-fs.ts#MAX_ITEMS": { kind: "no-caller", why: "saved facts past it fail their check and the file is parsed again" },
  "store/leases.ts#LEASE_MAX_BYTES": { kind: "no-caller", why: "the largest file of the graph's folder kept or read back; a larger one is not kept or reads as absent, and the graph is built again" },
  "store/lock.ts#MAX_PID": { kind: "no-caller", why: "the largest process id a lock file may name; no call is read through it" },
  "store/store.ts#FACTS_MAX_BYTES": { kind: "no-caller", why: "the largest file of the graph's folder kept or read back; a larger one is not kept or reads as absent, and the graph is built again" },
  "store/store.ts#GENERATION_FILE_MAX_BYTES": { kind: "no-caller", why: "the largest file of the graph's folder kept or read back; a larger one is not kept or reads as absent, and the graph is built again" },
  "store/store.ts#LOCK_MAX_BYTES": { kind: "no-caller", why: "the largest file of the graph's folder kept or read back; a larger one is not kept or reads as absent, and the graph is built again" },
  "store/store.ts#MANIFEST_MAX_BYTES": { kind: "no-caller", why: "the largest file of the graph's folder kept or read back; a larger one is not kept or reads as absent, and the graph is built again" },
  "store/store.ts#META_MAX_BYTES": { kind: "no-caller", why: "the largest file of the graph's folder kept or read back; a larger one is not kept or reads as absent, and the graph is built again" },
  "store/store.ts#POINTER_MAX_BYTES": { kind: "no-caller", why: "the largest file of the graph's folder kept or read back; a larger one is not kept or reads as absent, and the graph is built again" },
  "store/trust.ts#RECORD_MAX_BYTES": { kind: "no-caller", why: "the largest file of the graph's folder kept or read back; a larger one is not kept or reads as absent, and the graph is built again" },
  "store/trust.ts#SWEEP_MAX_MS": { kind: "no-caller", why: "stops the daily removal of old records whose repository is gone; the next day's takes the rest, and no answer reads one" },
  "store/types.ts#DEFAULT_MAX_CACHE_MB": { kind: "no-caller", why: "the graph folder's size bound: facts past it are not stored, and the build keeps them in memory (caps.test.ts 5)" },
  "store/types.ts#LEASE_MAX_AGE_MS": { kind: "no-caller", why: "how long a lease keeps a build from the collector; no call is read through it" },
  "targeted.ts#MAX_SELECTED": { kind: "elsewhere", why: "targeted-set.test.ts (14): a file past it that names the change is said to be not read, and the caller list it belongs to is a floor that names it" },
  "test-timing.ts#MAX_GROWTH": { kind: "no-caller", why: "a helper of the speed tests, not code the graph runs" },
  "test-timing.ts#MAX_REPEATS": { kind: "no-caller", why: "a helper of the speed tests, not code the graph runs" },
  "types.ts#MAX_AMBIENT_NAMES": { kind: "no-caller", why: "a global name past it is not vouched for as plain data, which can only add a floor" },
  "types.ts#MAX_FACT_STRING": { kind: "no-caller", why: "saved facts with a longer string fail their check and are parsed again; a longer global name is not vouched for, which only adds a floor" },
  "unread.ts#MAX_SEARCH_MS": { kind: "elsewhere", why: "unread-names.test.ts (4): stops the unread-file text search and counts the remaining files as not searched" },
};

// A cap's name: a word of it is MAX, CAP, BUDGET, LIMIT or STEPS.
const CAP_NAME = /(^|_)(MAX|CAP|BUDGET|LIMIT|STEPS)(_|$)/;

// "path#NAME" of every constant declared in packages/graph/src whose name reads as a cap.
function capsInSource(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) {
        for (const line of readFileSync(path, "utf8").split("\n")) {
          const m = /^\s*(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*[:=]/.exec(line);
          if (m && CAP_NAME.test(m[1] as string)) out.push(`${relative(src, path).split("\\").join("/")}#${m[1]}`);
        }
      }
    }
  };
  walk(src);
  return out.sort();
}

// Each cap a corpus case names, with the cases that name it.
function capsInCorpus(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of readdirSync(corpus).filter((x) => x.endsWith(".json"))) {
    const spec = JSON.parse(readFileSync(join(corpus, f), "utf8")) as { caps?: string[] };
    for (const cap of spec.caps ?? []) out.set(cap, [...(out.get(cap) ?? []), f]);
  }
  return out;
}

describe("every cap of the graph is backed by the escape corpus", () => {
  const source = capsInSource();
  const rows = capsInCorpus();

  it("finds the caps it checks (a scan that finds none would pass anything)", () => {
    expect(source).toContain("resolve.ts#DISPATCH_CAP");
    expect(source.length).toBeGreaterThan(100);
  });

  it("names each cap in a corpus case or in the list of excuses (1)", () => {
    const bare = source.filter((k) => !rows.has(k) && !(k in EXCUSED));
    expect(bare, "add a corpus case that trips each of these, with the constant in its `caps`, or list it in EXCUSED with why").toEqual([]);
  });

  it("names no cap that is not in the source (2)", () => {
    const known = new Set(source);
    expect([...rows.keys()].filter((k) => !known.has(k)), "corpus `caps` naming no constant").toEqual([]);
    expect(Object.keys(EXCUSED).filter((k) => !known.has(k)), "EXCUSED naming no constant").toEqual([]);
  });

  it("excuses no cap a corpus case trips (3)", () => {
    expect(Object.keys(EXCUSED).filter((k) => rows.has(k))).toEqual([]);
  });

  it("points each excuse that names another test at a test file that exists (4)", () => {
    for (const [k, e] of Object.entries(EXCUSED)) {
      if (e.kind !== "elsewhere") continue;
      const file = /([\w-]+\.test\.ts)/.exec(e.why)?.[1];
      expect(file, `${k}: an excuse "elsewhere" names the test that trips it`).toBeDefined();
      expect(existsSync(join(here, file as string)), `${k}: ${file}`).toBe(true);
    }
  });
});
