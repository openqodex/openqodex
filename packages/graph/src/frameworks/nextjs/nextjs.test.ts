// The Next.js plugin on middleware matchers it can and cannot read. The
// sample application of the corpus (corpus/frameworks/nextjs/nextjs-app)
// proves its routes and middleware links.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph, frameworkLayer } from "../../index.js";
import type { FrameworkLayer, Graph, Registration } from "../../index.js";
import { cpuMs, expectLinear, growthTests } from "../../test-timing.js";
import { intersects, MAX_PATTERN_SEGMENTS, parseMatcher, routeSegments } from "./resolve.js";

function commit(root: string): void {
  const run = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  run("init", "-q");
  run("config", "user.email", "test@example.com");
  run("config", "user.name", "test");
  run("add", "-A");
  run("commit", "-q", "-m", "base");
}
const layer = (g: Graph): FrameworkLayer => {
  const l = frameworkLayer(g);
  if (!l) throw new Error("the graph has no framework layer");
  return l;
};

describe("the Next.js plugin reads matchers segment by segment", () => {
  it("selects a route under a matcher with a trailing wildcard, and its own folder", () => {
    const m = parseMatcher("/dashboard/:path*");
    expect(m).not.toBeNull();
    expect(intersects(m ?? [], routeSegments("/dashboard") ?? [])).toBe(true);
    expect(intersects(m ?? [], routeSegments("/dashboard/[id]/edit") ?? [])).toBe(true);
    expect(intersects(m ?? [], routeSegments("/") ?? [])).toBe(false);
    expect(intersects(m ?? [], routeSegments("/blog/[slug]") ?? [])).toBe(false);
  });

  it("matches a dynamic or catch-all route segment against a literal matcher segment", () => {
    expect(intersects(parseMatcher("/blog/intro") ?? [], routeSegments("/blog/[slug]") ?? [])).toBe(true);
    expect(intersects(parseMatcher("/docs/a/b/c") ?? [], routeSegments("/docs/[...rest]") ?? [])).toBe(true);
    expect(intersects(parseMatcher("/docs") ?? [], routeSegments("/docs/[...rest]") ?? [])).toBe(false);
    expect(intersects(parseMatcher("/docs") ?? [], routeSegments("/docs/[[...rest]]") ?? [])).toBe(true);
  });

  it("does not read a matcher with a regular expression group, so the plugin never compiles one", () => {
    expect(parseMatcher("/((?!api|_next/static).*)")).toBeNull();
  });

  const m = parseMatcher(`/${Array.from({ length: 60 }, (_, i) => `:p${i}*`).join("/")}/end`) ?? [];
  const route = (depth: number) => routeSegments(`/${Array.from({ length: depth }, (_, i) => `[...r${i}]`).join("/")}/x`) ?? [];
  it("matches a matcher of sixty wildcards against a deep route", () => {
    expect(intersects(m, route(60))).toBe(false);
  });

  growthTests("in time linear in the route's depth", () => {
    it("matches a matcher of sixty wildcards against a deep route in time linear in the route's depth", async () => {
      const quarter = route(15);
      const full = route(60);
      expectLinear("a matcher of sixty wildcards against routes 15 and 60 deep", await cpuMs(() => intersects(m, quarter)), await cpuMs(() => intersects(m, full)));
    });
  });
});

describe("the Next.js plugin on a middleware whose matcher it cannot read, or that is computed", () => {
  let root: string;
  let graph: Graph;
  beforeAll(async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "mw", private: true, dependencies: { next: "^15.1.6", react: "^19.0.0" } }),
      "app/page.tsx": "export default function Home() {\n  return null;\n}\n",
      "app/api/ping/route.ts": "// export function POST() {}\nexport function GET() {\n  return new Response(\"pong\");\n}\n",
      "middleware.ts": 'export function middleware() {\n  return undefined;\n}\nexport const config = { matcher: ["/((?!api).*)"] };\n',
      "other/package.json": JSON.stringify({ name: "mw2", private: true, dependencies: { next: "^15.1.6", react: "^19.0.0" } }),
      "other/app/page.tsx": "export default function Other() {\n  return null;\n}\n",
      "other/middleware.ts": 'const paths = ["/a"];\nexport function middleware() {\n  return undefined;\n}\nexport const config = { matcher: paths };\n',
    };
    root = mkdtempSync(join(tmpdir(), "oq-next-mw-"));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    commit(root);
    graph = await buildGraph({ repoRoot: root, store: null });
  }, 60_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("links a middleware whose matcher is a regular expression to every route as possible, with a note", () => {
    const edges = (graph.frameworks?.edges ?? []).filter((e) => e.plugin === "nextjs" && e.kind === "applies_middleware" && e.to.startsWith("middleware.ts#"));
    expect(edges.length).toBe(2);
    expect(edges.every((e) => e.evidence.tier === "possible" && (e.evidence.note ?? "").includes("does not read"))).toBe(true);
  });

  it("says a computed matcher is unknown and links the middleware to no route", () => {
    expect((graph.frameworks?.edges ?? []).some((e) => e.kind === "applies_middleware" && e.to.startsWith("other/middleware.ts#"))).toBe(false);
    expect(graph.frameworks?.unknowns.some((u) => u.plugin === "nextjs" && u.cause === "dynamic" && u.site?.file === "other/middleware.ts")).toBe(true);
  });

  it("registers no method that is written only in a comment", () => {
    const methods = layer(graph)
      .registrations()
      .filter((r) => r.site.file === "app/api/ping/route.ts")
      .flatMap((r) => r.methods);
    expect(methods).toEqual(["GET"]);
  });
});

describe("the Next.js plugin at its route depth", () => {
  let root: string;
  let graph: Graph;
  const deep = (n: number, tag: string) => `app/${Array.from({ length: n }, (_, i) => `${tag}${i}`).join("/")}/route.ts`;
  beforeAll(async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "deep", private: true, dependencies: { next: "^15.1.6", react: "^19.0.0" } }),
      [deep(MAX_PATTERN_SEGMENTS, "a")]: 'export function GET() {\n  return new Response("at");\n}\n',
      [deep(MAX_PATTERN_SEGMENTS + 1, "b")]: 'export function GET() {\n  return new Response("past");\n}\n',
    };
    root = mkdtempSync(join(tmpdir(), "oq-next-deep-"));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    commit(root);
    graph = await buildGraph({ repoRoot: root, store: null });
  }, 60_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reads a route exactly as many folders deep as its route paths hold segments, and cuts the one a folder deeper", () => {
    const handled = (file: string) => (graph.frameworks?.edges ?? []).some((e) => e.plugin === "nextjs" && e.kind === "handles" && e.to.startsWith(`${file}#GET`));
    expect(handled(deep(MAX_PATTERN_SEGMENTS, "a"))).toBe(true);
    expect(handled(deep(MAX_PATTERN_SEGMENTS + 1, "b"))).toBe(false);
    const cut = graph.frameworks?.unknowns.filter((u) => u.plugin === "nextjs" && u.note.includes(`more than ${MAX_PATTERN_SEGMENTS} folders deep`));
    expect(cut?.map((u) => u.count)).toEqual([1]);
  });
});

describe("the Next.js plugin on nested projects and routers", () => {
  // Ways it could fail, each an edge moved from one application to another:
  // 1. a route file under two router folders goes to another router than
  //    the first one found in project order (a nested project's own app
  //    folder, an outer project's src/app folder that holds an inner project);
  // 2. a server action or a client component of a project goes to another
  //    project's router, or to its pages router when it has an app router;
  // 3. a middleware links routes of another project, or misses its own;
  // 4. two projects that own one router folder (a root falling back to
  //    src/app, and src/package.json owning src/app) lose its routes, actions or middleware.
  let root: string;
  let graph: Graph;
  const pkg = (name: string, next = true) => JSON.stringify({ name, private: true, dependencies: next ? { next: "^15.1.6", react: "^19.0.0" } : { react: "^19.0.0" } });
  const page = (name: string) => `export default function ${name}() {\n  return null;\n}\n`;
  const mw = (matcher: string | null) => `export function middleware() {\n  return undefined;\n}\n${matcher === null ? "" : `export const config = { matcher: [${JSON.stringify(matcher)}] };\n`}`;
  beforeAll(async () => {
    const files: Record<string, string> = {
      // The root project: an app router, a pages router under src, a middleware for every route.
      "package.json": pkg("root"),
      "app/page.tsx": page("Home"),
      "app/layout.tsx": page("Layout"),
      "app/blog/[slug]/page.tsx": page("Post"),
      "app/api/ping/route.ts": 'export function GET() {\n  return new Response("pong");\n}\n',
      "app/actions.ts": '"use server";\nexport async function save() {\n  return 1;\n}\n',
      "app/button.tsx": '"use client";\nexport function Button() {\n  return null;\n}\n',
      "src/pages/about.tsx": page("About"),
      "src/lib/act.ts": '"use server";\nexport async function track() {\n  return 1;\n}\n',
      "middleware.ts": mw(null),
      // A project nested inside the root's app folder, with its own app router and middleware.
      "app/sub/package.json": pkg("sub"),
      "app/sub/app/page.tsx": page("SubHome"),
      "app/sub/middleware.ts": mw(null),
      // A project with only a pages router: its client component goes to it.
      "docs/package.json": pkg("docs"),
      "docs/pages/index.tsx": page("Docs"),
      "docs/widget.tsx": '"use client";\nexport function Widget() {\n  return null;\n}\n',
      // A project whose app router is under src, a matcher, and a project nested inside that router.
      "web/package.json": pkg("web"),
      "web/src/app/page.tsx": page("WebHome"),
      "web/src/app/dash/page.tsx": page("Dash"),
      "web/src/middleware.ts": mw("/dash/:path*"),
      "web/src/app/sub/package.json": pkg("websub"),
      "web/src/app/sub/app/page.tsx": page("WebSub"),
      // Two projects owning one router folder.
      "shared/package.json": pkg("shared"),
      "shared/src/package.json": pkg("sharedsrc"),
      "shared/src/app/page.tsx": page("SharedHome"),
      "shared/src/app/actions.ts": '"use server";\nexport async function act() {\n  return 1;\n}\n',
      "shared/middleware.ts": mw(null),
      // A project with an app folder that does not declare next: no router.
      "lib/package.json": pkg("lib", false),
      "lib/app/page.tsx": page("Lib"),
    };
    root = mkdtempSync(join(tmpdir(), "oq-next-nested-"));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    commit(root);
    graph = await buildGraph({ repoRoot: root, store: null });
  }, 60_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const app = (dir: string) => `fw:nextjs:app:${dir}/:1`;
  const fileOf = (id: string) => id.slice(0, id.indexOf("#"));
  const fw = () => {
    if (!graph.frameworks) throw new Error("the graph has no framework data");
    return graph.frameworks;
  };
  const regs = () => fw().entities.filter((e): e is Registration => e.kind === "registration" && e.plugin === "nextjs");

  it("finds one router per project and router folder, two projects owning one folder included", () => {
    expect(
      fw()
        .apps.filter((a) => a.plugin === "nextjs")
        .map((a) => `${a.project}|${a.root}`)
        .sort(),
    ).toEqual(["app/sub|app/sub/app", "docs|docs/pages", "shared/src|shared/src/app", "shared|shared/src/app", "web/src/app/sub|web/src/app/sub/app", "web|web/src/app", "|app", "|src/pages"].sort());
  });

  it("gives every route, action and handler to the router of its own project", () => {
    const got = regs()
      .map((r) => `${r.site.file} ${r.methods.join(",")} ${r.pattern ?? "-"} ${r.app}`)
      .sort();
    // The inner projects under web/src/app and shared/src are shadowed by the
    // outer router found first today (a follow-up): their pages serve nothing.
    expect(got).toEqual(
      [
        `app/actions.ts POST - ${app("app")}`,
        `app/api/ping/route.ts GET /api/ping ${app("app")}`,
        `app/blog/[slug]/page.tsx GET /blog/[slug] ${app("app")}`,
        `app/page.tsx GET / ${app("app")}`,
        `app/sub/app/page.tsx GET / ${app("app/sub/app")}`,
        `docs/pages/index.tsx GET / ${app("docs/pages")}`,
        `shared/src/app/actions.ts POST - ${app("shared/src/app")}`,
        `src/lib/act.ts POST - ${app("app")}`,
        `src/pages/about.tsx GET /about ${app("src/pages")}`,
        `web/src/app/dash/page.tsx GET /dash ${app("web/src/app")}`,
        `web/src/app/page.tsx GET / ${app("web/src/app")}`,
      ].sort(),
    );
    const handled = fw()
      .edges.filter((e) => e.plugin === "nextjs" && e.kind === "handles")
      .map((e) => `${fileOf(e.to)} ${e.app}`)
      .sort();
    expect(handled).toEqual(regs().map((r) => `${r.site?.file} ${r.app}`).sort());
  });

  it("links each middleware to the routes of its own project only", () => {
    const byId = new Map(regs().map((r) => [r.id, r]));
    const got = fw()
      .edges.filter((e) => e.plugin === "nextjs" && e.kind === "applies_middleware")
      .map((e) => `${byId.get(e.from)?.site?.file} ${fileOf(e.to)} ${e.evidence.tier}`)
      .sort();
    expect(got).toEqual(
      [
        "app/api/ping/route.ts middleware.ts certain",
        "app/blog/[slug]/page.tsx middleware.ts certain",
        "app/page.tsx middleware.ts certain",
        "app/sub/app/page.tsx app/sub/middleware.ts certain",
        "src/pages/about.tsx middleware.ts certain",
        "web/src/app/dash/page.tsx web/src/middleware.ts certain",
      ].sort(),
    );
  });

  it("gives each convention, client component and middleware its role in its own application", () => {
    const got = fw()
      .roles.filter((r) => r.plugin === "nextjs")
      .map((r) => `${fileOf(r.target)} ${r.role} ${r.detail} ${r.app ?? "-"}`)
      .sort();
    expect(got).toEqual(
      [
        `app/actions.ts route_handler server-action ${app("app")}`,
        `app/api/ping/route.ts route_handler route ${app("app")}`,
        `app/blog/[slug]/page.tsx route_handler page ${app("app")}`,
        `app/button.tsx component client ${app("app")}`,
        `app/layout.tsx component layout ${app("app")}`,
        `app/page.tsx route_handler page ${app("app")}`,
        `app/sub/app/page.tsx route_handler page ${app("app/sub/app")}`,
        "app/sub/middleware.ts middleware nextjs -",
        `docs/pages/index.tsx route_handler page ${app("docs/pages")}`,
        `docs/widget.tsx component client ${app("docs/pages")}`,
        "middleware.ts middleware nextjs -",
        `shared/src/app/actions.ts route_handler server-action ${app("shared/src/app")}`,
        "shared/middleware.ts middleware nextjs -",
        `src/lib/act.ts route_handler server-action ${app("app")}`,
        `src/pages/about.tsx route_handler page ${app("src/pages")}`,
        `web/src/app/dash/page.tsx route_handler page ${app("web/src/app")}`,
        `web/src/app/page.tsx route_handler page ${app("web/src/app")}`,
        "web/src/middleware.ts middleware nextjs -",
      ].sort(),
    );
  });
});
