// Cases a review of the Hono plugin found, each a way the plugin could
// state a middleware chain as proved when the code does not prove it. Each
// file of the repository below plants one; each test names the failure it
// guards.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph } from "../../index.js";
import type { FrameworkUnknown, Graph, Registration } from "../../index.js";
import { parserFor } from "../../parser.js";
import { readFacts } from "./facts.js";

const MW = "export async function auth(_c: unknown, next: () => Promise<void>) {\n  await next();\n}\nexport async function log(_c: unknown, next: () => Promise<void>) {\n  await next();\n}\nexport async function cors(_c: unknown, next: () => Promise<void>) {\n  await next();\n}\n";
const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "review", private: true, type: "module", dependencies: { hono: "^4.6.0", "@hono/zod-openapi": "^0.18.0" } }),
  "src/mw.ts": MW,
  // A middleware path read from the environment: the first argument of use may be a path, so auth's coverage is not known.
  // Two middleware with no path: both apply to every route (the negative control).
  "src/app.ts": ['import { Hono } from "hono";', 'import { auth, cors, log } from "./mw";', "const app = new Hono();", "app.use(process.env.AUTH_PATH, auth);", "app.use(log, cors);", 'app.get("/public", (c) => c.text("ok"));', "export default app;"].join("\n"),
  "src/handlers.ts": 'export function health(c: { text(s: string): unknown }) {\n  return c.text("ok");\n}\n',
  // Router factories written on one line: an inline handler's return on the
  // factory's line is not a return of the factory, and two factories on one
  // line are two functions. The last factory returns from two places on its
  // one line, so which router it gives stays unknown (the negative control).
  "src/one.ts": [
    'import { Hono } from "hono";',
    'import { health } from "./handlers";',
    'export const oneLine = () => new Hono().get("/one", (c) => c.json({ ok: true }));',
    'export const first = () => new Hono().get("/f", health), second = () => new Hono().get("/s", health);',
    'export const either = (f: boolean) => { if (f) return new Hono().get("/e1", health); return new Hono().get("/e2", health); };',
  ].join("\n"),
  "src/users.ts": ['import { Hono } from "hono";', 'import { health } from "./handlers";', "export const users = new Hono();", 'users.get("/list", health);'].join("\n"),
  // Files that import nothing of Hono: a wrapper that passes a router
  // through, and a route on an imported router whose handler is a function
  // declared inside another.
  "src/pass.ts": "export const passThrough = (r: unknown) => r;\n",
  "src/setup.ts": ['import { users } from "./users";', "export function setup() {", "  function nested(c: { text(s: string): unknown }) {", '    return c.text("n");', "  }", '  users.get("/nested", nested);', "}"].join("\n"),
  "src/main.ts": [
    'import { Hono } from "hono";',
    'import { health } from "./handlers";',
    'import { either, first, oneLine, second } from "./one";',
    'import { passThrough } from "./pass";',
    'import { users } from "./users";',
    "const main = new Hono();",
    'main.route("/r", oneLine());',
    'main.route("/a", first());',
    'main.route("/b", second());',
    'main.route("/e", either(true));',
    'main.route("/p", passThrough(users));',
    // A method call with no path registers at the last path set on the value.
    'main.get("/x", health).post(health);',
    "main.get(health);",
    // A path with no handler only sets the path: nothing is registered, nothing is unknown.
    'main.get("/only");',
    "export default main;",
  ].join("\n"),
  // A router and a createRoute constant exported through an export clause
  // (`export { name }`), which the graph binds to no definition, and a
  // router exported under another name. Unfollowed, each router was an
  // application of its own at its relative path.
  "src/clause.ts": ['import { Hono } from "hono";', 'import { health } from "./handlers";', "const clause = new Hono();", 'clause.get("/c", health);', "export { clause };"].join("\n"),
  "src/defs.ts": ['import { createRoute } from "@hono/zod-openapi";', 'const listRoute = createRoute({ method: "get", path: "/listed" });', "export { listRoute };"].join("\n"),
  "src/api.ts": ['import { OpenAPIHono } from "@hono/zod-openapi";', 'import { health } from "./handlers";', 'import { listRoute } from "./defs";', "export const api = new OpenAPIHono();", "api.openapi(listRoute, health);"].join("\n"),
  "src/alias.ts": ['import { Hono } from "hono";', 'import { health } from "./handlers";', "const inner = new Hono();", 'inner.get("/al", health);', "export { inner as aliased };"].join("\n"),
  "src/clauses.ts": [
    'import { Hono } from "hono";',
    'import { clause } from "./clause";',
    'import { api } from "./api";',
    'import { aliased } from "./alias";',
    "const site = new Hono();",
    'site.route("/clause", clause);',
    'site.route("/api", api);',
    'site.route("/alias", aliased);',
    "export default site;",
  ].join("\n"),
  // Wrappers that add middleware to the router they are given: untyped in a
  // file that imports nothing of Hono, and typed as Hono. The plugin does
  // not bind a use on a parameter, so each is an unknown on the middleware
  // chains it may change. The application's own use applies (the control).
  "src/guard.ts": ['import { auth } from "./mw";', "export function guard(r: any) {", "  r.use(auth);", "  return r;", "}"].join("\n"),
  "src/guard2.ts": ['import type { Hono } from "hono";', 'import { auth } from "./mw";', "export function guardTyped(r: Hono) {", "  r.use(auth);", "  return r;", "}"].join("\n"),
  "src/guarded.ts": [
    'import { Hono } from "hono";',
    'import { log } from "./mw";',
    'import { health } from "./handlers";',
    'import { guard } from "./guard";',
    'import { guardTyped } from "./guard2";',
    "const g = new Hono();",
    "g.use(log);",
    "const inner = new Hono();",
    'inner.get("/in", health);',
    "const typed = new Hono();",
    'typed.get("/ty", health);',
    'g.route("/g", guard(inner));',
    'g.route("/t", guardTyped(typed));',
    "export default g;",
  ].join("\n"),
  // A wrapper that registers a route on the router it is given, untyped:
  // the route is an unknown at its line. A Map's get and a one-argument get
  // on an untyped parameter are no routes and stay quiet (the controls).
  "src/add.ts": [
    'import { health } from "./handlers";',
    "export function add(r) {",
    '  r.get("/x", health);',
    "  return r;",
    "}",
    "export function read(m: Map<string, string>, c) {",
    '  m.get("k");',
    '  return c.get("user");',
    "}",
  ].join("\n"),
  "src/added.ts": ['import { Hono } from "hono";', 'import { health } from "./handlers";', 'import { add } from "./add";', "const a = new Hono();", 'a.get("/own", health);', "const inner = new Hono();", 'a.route("/add", add(inner));', "export default a;"].join("\n"),
  // A file that imports nothing of Hono: a route on a parameter typed with
  // another name (an Express Router) is no Hono route and stays quiet; a
  // route on an untyped parameter of the same file is an unknown (the control).
  "src/express-like.ts": [
    'import type { Router } from "express";',
    'import { health } from "./handlers";',
    "export function mountExpress(router: Router) {",
    '  router.get("/ex", health);',
    "}",
    "export function untyped(r) {",
    '  r.get("/un", health);',
    "}",
  ].join("\n"),
  // A router mounted on a parameter typed Hono, on an untyped parameter, and
  // on a value of a dependency: which prefix it is served under is decided
  // where the receiver comes from, so it is no application of its own. A
  // router mounted on an application the plugin follows is composed (the control).
  "src/register.ts": [
    'import { Hono } from "hono";',
    'import { other } from "some-dependency";',
    'import { health } from "./handlers";',
    "export function registerTyped(app: Hono) {",
    "  const typedSub = new Hono();",
    '  typedSub.get("/ts", health);',
    '  app.route("/typed", typedSub);',
    "}",
    "export function registerUntyped(app) {",
    "  const untypedSub = new Hono();",
    '  untypedSub.get("/us", health);',
    '  app.route("/untyped", untypedSub);',
    "}",
    "const depSub = new Hono();",
    'depSub.get("/ds", health);',
    'other.route("/dep", depSub);',
    "const host = new Hono();",
    "const okSub = new Hono();",
    'okSub.get("/ok", health);',
    'host.route("/host", okSub);',
    "export default host;",
  ].join("\n"),
  // Exported values in files that import nothing of Hono: a router a local
  // factory makes, and a basePath of an imported application. Other files
  // register routes on them.
  "src/factory.ts": ['import { Hono } from "hono";', "export function createRouter() {", "  return new Hono();", "}"].join("\n"),
  "src/made.ts": ['import { createRouter } from "./factory";', "export const made = createRouter();"].join("\n"),
  "src/base.ts": ['import { Hono } from "hono";', "export const base = new Hono();", "export default base;"].join("\n"),
  "src/v1.ts": ['import { base } from "./base";', 'export const v1 = base.basePath("/v1");'].join("\n"),
  "src/on-exported.ts": ['import { made } from "./made";', 'import { v1 } from "./v1";', 'import { health } from "./handlers";', 'made.get("/m", health);', 'v1.get("/r", health);'].join("\n"),
  // Types that stand for Hono, in one file; routes on parameters typed by
  // them in files that import nothing of Hono. Each was dropped with no
  // unknown (issue 359).
  "src/types.ts": [
    'import type { Hono } from "hono";',
    'import type { OpenAPIHono } from "@hono/zod-openapi";',
    'import type { Router } from "express";',
    "export type App = Hono<{ Bindings: { KEY: string } }>;",
    "export type Mixed = App & { version: string };",
    "export interface Extended extends OpenAPIHono {}",
    "export type Either = Hono | OpenAPIHono;",
    "export type Web = Router;",
    "export type Client = { get(path: string, options: unknown): void };",
    "export class Cache2 {",
    "  get(_path: string, _fallback: unknown): void {}",
    "}",
  ].join("\n"),
  "src/barrel.ts": 'export type { App as Renamed } from "./types";\n',
  "src/stands.ts": [
    'import type { App, Extended, Mixed } from "./types";',
    'import type { Renamed } from "./barrel";',
    'import { health } from "./handlers";',
    "type Local = App;",
    'export function a(r: App) { r.get("/imported", health); }',
    'export function b(r: Local) { r.get("/local", health); }',
    'export function c(r: Renamed) { r.get("/barrel", health); }',
    'export function d(r: Mixed) { r.get("/intersection", health); }',
    'export function e(r: Extended) { r.get("/interface", health); }',
    'export function f<T extends App>(r: T) { r.get("/parameter", health); }',
    'export function g(r: App | Extended | undefined) { r?.get("/skipped", health); r.get("/union", health); }',
  ].join("\n"),
  // Types the plugin cannot follow and that may be Hono's, one per function.
  "src/may-stand.ts": [
    'import type { App, Either, Web } from "./types";',
    'import type { Lost } from "@/lost";',
    'import { createRouter } from "./factory";',
    'import { health } from "./handlers";',
    "const made = createRouter();",
    "type Made = typeof made;",
    "type Returned = ReturnType<typeof createRouter>;",
    'export function a(r: Either) { r.get("/a", health); }',
    'export function b(r: Made) { r.get("/b", health); }',
    'export function c(r: Returned) { r.get("/c", health); }',
    'export function d(r: ReturnType<typeof createRouter>) { r.get("/d", health); }',
    'export function e(r: Lost) { r.get("/e", health); }',
    'export function f(r: Either | Web) { r.get("/f", health); }',
    'export function g(r: Omit<App, "fire">) { r.get("/g", health); }',
    "type Loose = any;",
    "type Opaque = unknown;",
    'export function h(r: Loose) { r.get("/h", health); }',
    'export function i(r: Opaque) { r.get("/i", health); }',
    'export function j(r: any) { r.get("/j", health); }',
  ].join("\n"),
  // Ordinary functions with a `get`, a `put` or a `use`: no Hono value, so no unknown.
  "src/ordinary.ts": [
    'import type { Cache2, Client, Web } from "./types";',
    'import type { Router } from "express";',
    'import { health } from "./handlers";',
    'export function a(r: Web) { r.get("/a", health); }',
    'export function b(r: Client) { r.get("/b", health); }',
    'export function c(r: Cache2) { r.get("/c", health); }',
    'export function d(r: Cache) { r.put("/d", health); }',
    'export function e(r: Client | Cache2) { r.get("/e", health); }',
    'export function f<T extends Client>(r: T) { r.get("/f", health); }',
    'export function g(r) { r.get("/g", { timeout: 5 }); }',
    "interface Store { get(path: string, options: unknown): void }",
    'interface Holder extends Store { app: import("hono").Hono }',
    'export function i(r: Store) { r.get("/i", health); }',
    'export function j(r: Holder) { r.get("/j", health); }',
    'export class Setup { h(r: Router) { r.use(health); r.get("/h", health); } }',
  ].join("\n"),
  // A typed parameter of a method, and of a function with no name.
  "src/unnamed.ts": [
    'import { Hono } from "hono";',
    'import { health } from "./handlers";',
    "export class Users {",
    "  register(app: Hono) {",
    '    app.get("/method", health);',
    "    const sub = new Hono();",
    '    sub.get("/sub", health);',
    '    app.route("/users", sub);',
    "  }",
    "}",
    "export default (app: Hono) => {",
    '  app.get("/arrow", health);',
    "};",
  ].join("\n"),
  // A createRoute object that spreads another: a key written after the
  // spread wins, one before it may be overwritten, one not written may come
  // from it.
  "src/spread.ts": [
    'import { createRoute, OpenAPIHono } from "@hono/zod-openapi";',
    'import { health } from "./handlers";',
    'import { base, key } from "./spread-base";',
    "export const spread = new OpenAPIHono();",
    'spread.openapi(createRoute({ ...base, method: "get", path: "/after" }), health);',
    'spread.openapi(createRoute({ method: "get", path: "/before", ...base }), health);',
    'spread.openapi(createRoute({ method: "get", ...base, path: "/between" }), health);',
    'spread.openapi(createRoute({ ...base, path: "/missing" }), health);',
    'spread.openapi(createRoute({ method: "get", path: "/computed", [key]: "/other" }), health);',
    'spread.openapi(createRoute({ method: "get", path: "/first", tags: ["x"], path: "/last" }), health);',
  ].join("\n"),
  "src/spread-base.ts": 'export const base = { method: "post", path: "/base" } as const;\nexport const key = "path";\n',
  // A parameter typed by a type parameter of an enclosing class or function,
  // nearest first (issue 653).
  "src/enclosing-type-params.ts": [
    'import type { Hono } from "hono";',
    'import type { Client } from "./types";',
    'import { health } from "./handlers";',
    "export class A<T extends Hono> {",
    '  reg(r: T) { r.get("/in-class", health); }',
    '  field = (r: T) => { r.get("/in-field", health); };',
    '  sub<U extends T>(r: U) { r.get("/chained", health); }',
    '  shadowOther<T extends Client>(r: T) { r.get("/shadow-other", health); }',
    '  shadowPlain<T>(r: T) { r.get("/shadow-plain", health); }',
    "}",
    "export abstract class Abs<T extends Hono> {",
    '  reg(r: T) { r.get("/in-abstract", health); }',
    "}",
    "export const Expr = class<T extends Hono> {",
    '  reg(r: T) { r.get("/in-expr", health); }',
    "};",
    "export function outer<T extends Hono>() {",
    '  return (r: T) => { r.get("/in-nested", health); };',
    "}",
    "export class OuterChain<T extends Hono, U extends T> {",
    '  sub<T extends Client>(r: U) { r.get("/outer-chain", health); }',
    "}",
    'export function f<T extends Hono>(r: T) { r.get("/in-function", health); }',
  ].join("\n"),
  // A type parameter list longer than MAX_ITEMS must stop the search instead
  // of falling back to an outer type parameter of the same name.
  "src/truncated-type-params.ts": [
    'import type { Hono } from "hono";',
    'import type { Client } from "./types";',
    'import { health } from "./handlers";',
    "export class C<T extends Hono> {",
    `  m<${Array.from({ length: 24 }, (_, i) => `A${i + 1}`).join(", ")}, T extends Client>(r: T) { r.get("/truncated", health); }`,
    "}",
  ].join("\n"),
  // An unconstrained type parameter shadows a file-level import of the same
  // name and must never resolve to it.
  "src/shadowed-import-type-param.ts": [
    'import type { Hono as T } from "hono";',
    'import { health } from "./handlers";',
    "export class C<T, U extends T> {",
    '  m(r: U) { r.get("/shadowed-chain", health); }',
    '  direct(r: T) { r.get("/shadowed-direct", health); }',
    "}",
  ].join("\n"),
};

let root: string;
let graph: Graph;
const regs = (file: string): Registration[] => (graph.frameworks?.entities ?? []).filter((e): e is Registration => e.kind === "registration" && e.plugin === "hono" && e.site.file === file);
const gaps = (file: string): FrameworkUnknown[] => (graph.frameworks?.unknowns ?? []).filter((u) => u.plugin === "hono" && u.site?.file === file);
// The names of the middleware applied to a registration, in order.
const chain = (r: Registration): string[] =>
  (graph.frameworks?.edges ?? [])
    .filter((e) => e.kind === "applies_middleware" && e.from === r.id)
    .map((e) => /#([^@]+)/.exec(e.to)?.[1] ?? e.to);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "oq-hono-review-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const run = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  run("init", "-q");
  run("config", "user.email", "test@example.com");
  run("config", "user.name", "test");
  run("add", "-A");
  run("commit", "-q", "-m", "base");
  graph = await buildGraph({ repoRoot: root, store: null });
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the Hono plugin on what a review found", () => {
  it("never applies a middleware to every route when the first argument of use may be a computed path, and says so", () => {
    const [route, ...rest] = regs("src/app.ts");
    expect(rest).toEqual([]);
    expect(route?.pattern).toBe("/public");
    // log and cors have no path: they apply to every route.
    expect(chain(route as Registration)).toEqual(["log", "cors"]);
    expect(gaps("src/app.ts").some((u) => u.site?.line === 4 && u.cause === "dynamic" && u.affects.includes("applies_middleware"))).toBe(true);
  });

  const MAIN = "fw:hono:app:src/main.ts:6";
  const listed = (file: string) => regs(file).map((r) => `${r.methods.join(",")} ${r.pattern} ${r.app ?? "unmounted"}`).sort();

  it("reads a one-line router factory's own return, not its inline handler's, and keeps two factories on one line apart", () => {
    expect(listed("src/one.ts").filter((r) => !r.includes("/e"))).toEqual([`GET /a/f ${MAIN}`, `GET /b/s ${MAIN}`, `GET /r/one ${MAIN}`]);
    expect(gaps("src/main.ts").filter((u) => u.site?.line !== undefined && u.site.line >= 7 && u.site.line <= 9)).toEqual([]);
  });

  it("still never mounts a one-line factory that returns from two places", () => {
    expect(listed("src/one.ts").filter((r) => r.includes("/e"))).toEqual(["GET /e1 unmounted", "GET /e2 unmounted"]);
    expect(gaps("src/main.ts").some((u) => u.site?.line === 10 && u.cause === "dynamic" && u.affects.includes("mounts"))).toBe(true);
  });

  it("names a route registered with no path as unknown instead of dropping it, and stays quiet on a path with no handler", () => {
    expect(listed("src/main.ts")).toEqual([`GET /x ${MAIN}`]);
    const noPath = gaps("src/main.ts").filter((u) => u.affects.includes("handles") && /no path/.test(u.note));
    expect(noPath.map((u) => u.site?.line).sort()).toEqual([12, 13]);
    expect(gaps("src/main.ts").filter((u) => u.site?.line === 14)).toEqual([]);
  });

  it("follows a wrapper and binds a nested handler in files that import nothing of Hono", () => {
    expect(gaps("src/main.ts").filter((u) => u.site?.line === 11)).toEqual([]);
    expect(listed("src/users.ts")).toEqual([`GET /p/list ${MAIN}`]);
    const [nested, ...rest] = regs("src/setup.ts");
    expect(rest).toEqual([]);
    expect(`${nested?.pattern} ${nested?.app}`).toBe(`/p/nested ${MAIN}`);
    expect(nested?.handler.status).toBe("bound");
    expect(nested?.handler.targets).toEqual(["src/setup.ts#setup.nested@3:12"]);
  });

  it("follows a router and a createRoute constant exported through an export clause, aliased or not", () => {
    const SITE = "fw:hono:app:src/clauses.ts:5";
    expect(listed("src/clause.ts")).toEqual([`GET /clause/c ${SITE}`]);
    expect(listed("src/api.ts")).toEqual([`GET /api/listed ${SITE}`]);
    expect(gaps("src/clauses.ts").filter((u) => u.site?.line === 6 || u.site?.line === 7)).toEqual([]);
    expect(gaps("src/api.ts")).toEqual([]);
    // The aliased router is read through the module's export table: `aliased` is `inner`.
    expect(listed("src/alias.ts")).toEqual([`GET /alias/al ${SITE}`]);
    expect(gaps("src/clauses.ts")).toEqual([]);
  });

  it("names a use on a router parameter as an unknown on the middleware chains, while the application's own use applies", () => {
    const G = "fw:hono:app:src/guarded.ts:6";
    const routes = regs("src/guarded.ts");
    expect(routes.map((r) => `${r.pattern} ${r.app}`).sort()).toEqual([`/g/in ${G}`, `/t/ty ${G}`]);
    for (const r of routes) expect(chain(r)).toEqual(["log"]);
    for (const [file, line] of [["src/guard.ts", 3], ["src/guard2.ts", 4]] as const) {
      expect(gaps(file).filter((u) => u.site?.line === line && u.affects.includes("applies_middleware") && /use/.test(u.note))).toHaveLength(1);
    }
    expect(gaps("src/guarded.ts")).toEqual([]);
  });

  it("names a route on an untyped router parameter as an unknown, while a route on a router it follows is listed", () => {
    expect(listed("src/added.ts")).toEqual(["GET /own fw:hono:app:src/added.ts:4"]);
    expect(regs("src/add.ts")).toEqual([]);
    expect(gaps("src/add.ts").filter((u) => u.site?.line === 3 && u.affects.includes("handles"))).toHaveLength(1);
    expect(gaps("src/add.ts").filter((u) => u.site?.line !== 3)).toEqual([]);
    expect(gaps("src/added.ts")).toEqual([]);
  });
});

describe("the Hono plugin on a second review's findings", () => {
  const listed = (file: string) => regs(file).map((r) => `${r.methods.join(",")} ${r.pattern} ${r.app ?? "unmounted"}`).sort();

  it("reads a parameter's type in a file that imports nothing of Hono, so a route on an Express router is no Hono unknown", () => {
    expect(regs("src/express-like.ts")).toEqual([]);
    expect(gaps("src/express-like.ts").filter((u) => u.site?.line === 4)).toEqual([]);
    // The untyped parameter of the same file is still an unknown.
    expect(gaps("src/express-like.ts").filter((u) => u.site?.line === 7 && u.affects.includes("handles"))).toHaveLength(1);
  });

  it("never lists a router mounted on a typed parameter, an untyped parameter or a dependency's value as an application of its own", () => {
    expect(listed("src/register.ts")).toEqual(["GET /ds unmounted", "GET /host/ok fw:hono:app:src/register.ts:17", "GET /ts unmounted", "GET /us unmounted"]);
    for (const line of [7, 12, 16]) expect(gaps("src/register.ts").filter((u) => u.site?.line === line && u.affects.includes("mounts"))).toHaveLength(1);
    expect(gaps("src/register.ts").filter((u) => u.site?.line === 20)).toEqual([]);
    const apps = (graph.frameworks?.apps ?? []).filter((a) => a.id.startsWith("fw:hono:app:src/register.ts"));
    expect(apps.map((a) => a.id)).toEqual(["fw:hono:app:src/register.ts:17"]);
  });

  it("follows an exported value of a file that imports nothing of Hono, or says it cannot", () => {
    // The basePath of an imported application: the route is served under it.
    expect(listed("src/on-exported.ts").filter((r) => r.includes("/r"))).toEqual(["GET /v1/r fw:hono:app:src/base.ts:2"]);
    // A router a factory returns, held in an exported constant: an unknown at the route, never silence.
    expect(gaps("src/on-exported.ts").filter((u) => u.site?.line === 4 && u.affects.includes("handles"))).toHaveLength(1);
    expect(gaps("src/on-exported.ts").filter((u) => u.site?.line === 5)).toEqual([]);
  });

  // A file that imports nothing of Hono keeps only what resolve may read, so
  // ordinary files do not fill the plugin's fact budget.
  const kept = async (text: string): Promise<string[]> => {
    const tree = (await parserFor("typescript")).parse(text);
    if (!tree) throw new Error("no tree");
    try {
      return readFacts(tree.rootNode).map((f) => (f.kind === "value" || f.kind === "param" ? `${f.kind} ${f.name}` : f.kind));
    } finally {
      tree.delete();
    }
  };
  it("keeps no fact of an ordinary file, and only the read parameters and exported values of a file resolve may read", async () => {
    expect(await kept(["export const total = 5;", "export const store = new Map();", 'export const label = "x";', "export function twice(n: number) {", "  return n * 2;", "}", "const local = makeThing();"].join("\n"))).toEqual([]);
    expect(await kept(files["src/express-like.ts"] as string)).toContain("param router");
    expect((await kept(files["src/express-like.ts"] as string)).filter((k) => k.startsWith("value"))).toEqual([]);
    expect(await kept(files["src/made.ts"] as string)).toEqual(["value made"]);
  });
});

describe("the Hono plugin on types that stand for Hono (issue 359)", () => {
  const listed = (file: string) => regs(file).map((r) => `${r.methods.join(",")} ${r.pattern} ${r.app ?? "unmounted"}`).sort();
  const lines = (file: string, affects: FrameworkUnknown["affects"][number]) => gaps(file).filter((u) => u.affects.includes(affects)).map((u) => u.site?.line);

  it("never drops a route on a parameter typed by an alias, an intersection, an interface, a type parameter or a union that stands for Hono", () => {
    expect(listed("src/stands.ts")).toEqual(["/barrel", "/imported", "/interface", "/intersection", "/local", "/parameter", "/union"].map((p) => `GET ${p} unmounted`).concat("GET /skipped unmounted").sort());
    // The caller decides where each lands, so each is an unknown too.
    expect([...new Set(lines("src/stands.ts", "mounts"))]).toEqual([5, 6, 7, 8, 9, 10, 11]);
  });

  it("names a route as unknown when the parameter's type may be Hono's and cannot be followed, instead of dropping it", () => {
    expect(regs("src/may-stand.ts")).toEqual([]);
    expect(lines("src/may-stand.ts", "handles")).toEqual([8, 9, 10, 11, 12, 13, 14, 17, 18, 19]);
  });

  it("stays quiet on ordinary functions whose parameter has a get, a put or a use and is no Hono value", () => {
    expect(regs("src/ordinary.ts")).toEqual([]);
    expect(gaps("src/ordinary.ts")).toEqual([]);
  });

  it("never drops a route on a typed parameter of a method or of a function with no name, nor lists a router mounted there as an application", () => {
    expect(listed("src/unnamed.ts")).toEqual(["GET /arrow unmounted", "GET /method unmounted", "GET /sub unmounted"]);
    expect(lines("src/unnamed.ts", "mounts")).toEqual([8, 5, 12]);
  });
});

describe("the Hono plugin on a createRoute object that spreads another (issue 364)", () => {
  it("lists a route only when nothing after its method and path may overwrite them, and names every other as unknown", () => {
    expect(regs("src/spread.ts").map((r) => `${r.site.line} ${r.methods.join(",")} ${r.pattern}`)).toEqual(["5 GET /after", "10 GET /last"]);
    expect(gaps("src/spread.ts").filter((u) => u.cause === "dynamic" && u.affects.includes("handles")).map((u) => u.site?.line)).toEqual([6, 7, 8, 9]);
  });
});

describe("the Hono plugin on a parameter typed by an enclosing type parameter (issue 653)", () => {
  const listed = (file: string) => regs(file).map((r) => `${r.methods.join(",")} ${r.pattern} ${r.app ?? "unmounted"}`).sort();

  it("never drops a route on a parameter typed by a type parameter of an enclosing class or function, and respects nearest-first shadowing", () => {
    expect(listed("src/enclosing-type-params.ts")).toEqual(
      ["/chained", "/in-abstract", "/in-class", "/in-expr", "/in-field", "/in-function", "/in-nested", "/outer-chain"].map((p) => `GET ${p} unmounted`).sort(),
    );
    // The caller decides where each lands, so each Hono route is an unknown,
    // while the shadowed methods stay quiet.
    expect(gaps("src/enclosing-type-params.ts").map((u) => u.site?.line)).toEqual([5, 6, 7, 12, 15, 18, 21, 23]);
  });

  it("stops searching when a nearer type parameter list is truncated instead of reading an outer constraint", () => {
    expect(regs("src/truncated-type-params.ts")).toEqual([]);
  });

  it("never resolves an unconstrained type parameter to a shadowed file-level import", () => {
    expect(regs("src/shadowed-import-type-param.ts")).toEqual([]);
  });
});
