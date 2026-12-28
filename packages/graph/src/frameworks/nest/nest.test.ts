// The Nest plugin on the sample application of the corpus
// (corpus/frameworks/nest/nest-app), built as a real git repository and
// asked `graph routes` through the query layer; then each rule on a small
// repository of its own, and the plugin on code written to fool or stall
// it. Ways it could fail, written before the code:
//  1. A route is listed at a path the server does not answer: the global
//     prefix, a version, a RouterModule path or an exclusion is left out,
//     or one the plugin cannot read is taken as absent.
//  2. A decorator or a factory named like Nest's but not Nest's makes a route.
//  3. A route is bound to the wrong method, or an inherited route is listed
//     although the subclass overrides its method.
//  4. A string the plugin never reads (a tag, a role, a local) is copied
//     into the cached facts.
//  5. A crafted repository (module cycles, base class cycles, path fan-out)
//     stalls the build or passes a cap without saying so.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildGraph } from "../../index.js";
import type { Graph, Registration } from "../../index.js";
import { parserFor } from "../../parser.js";
import { query } from "../../query/engine.js";
import { expectLinear, growthTests, onCpuClock, pluginCpuMs, readerCpuMs } from "../../test-timing.js";
import { MAX_SOURCE_BYTES, readFacts } from "./facts.js";
import { composePaths, excludes, MAX_MIDDLEWARE_EDGES, MAX_PATHS_PER_ROUTE, MAX_REGISTRATIONS } from "./resolve.js";

// Every repository a test makes, removed when the file ends.
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "oq-nest-"));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
function commitAll(root: string): void {
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
}

const PKG = JSON.stringify({ name: "n", private: true, dependencies: { "@nestjs/common": "^10.4.0", "@nestjs/core": "^10.4.0" } });
const build = async (files: Record<string, string>): Promise<Graph> => {
  const root = makeRepo({ "package.json": PKG, ...files });
  commitAll(root);
  return buildGraph({ repoRoot: root, store: null });
};
const regs = (g: Graph): Registration[] => (g.frameworks?.entities ?? []).filter((e): e is Registration => e.kind === "registration" && e.plugin === "nest");
// "METHOD pattern-or-partial handler" for every registration, sorted.
const lines = (g: Graph, app?: string | null): string[] =>
  regs(g)
    .filter((r) => app === undefined || r.app === app)
    .map((r) => `${r.methods.join(",")} ${r.pattern ?? `(${r.partial ?? "?"})`} ${r.handler.written}`)
    .sort();
const gaps = (g: Graph) => (g.frameworks?.unknowns ?? []).filter((u) => u.plugin === "nest");
const BOOT = (root: string, extra = "") => `import { NestFactory } from "@nestjs/core";\nimport { ${root} } from "./app.module";\n\nasync function bootstrap() {\n  const app = await NestFactory.create(${root});\n${extra}  await app.listen(3000);\n}\nvoid bootstrap();\n`;
const MODULE = (controllers: string[], from: Record<string, string>) =>
  `import { Module } from "@nestjs/common";\n${Object.entries(from)
    .map(([name, file]) => `import { ${name} } from "${file}";`)
    .join("\n")}\n\n@Module({ controllers: [${controllers.join(", ")}] })\nexport class AppModule {}\n`;

describe("the Nest plugin on a small real application", () => {
  let graph: Graph;
  beforeAll(async () => {
    const corpus = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "corpus", "frameworks", "nest", "nest-app");
    const root = makeRepo(readTree(join(corpus, "base")));
    commitAll(root);
    graph = await buildGraph({ repoRoot: root, store: null });
  }, 120_000);

  it("answers `graph routes` with each route's method, full path, controller method and application (1)", () => {
    const answer = query({ graph, generation: "test", treeSha: null, builtAt: null, laterEditsKnown: false }, { apiVersion: 1, kind: "routes", limit: 100 });
    expect(answer.error).toBeNull();
    const items = answer.items as { methods: string[]; pattern: string | null; app: string | null; handler: { written: string; status: string; targets: string[] } }[];
    expect(items.map((r) => `${r.methods.join(",")} ${r.pattern} ${r.handler.written} ${r.handler.status} ${r.app}`).sort()).toEqual(
      [
        "DELETE /api/users/:id UsersController.remove bound fw:nest:app:src/main.ts:5",
        "GET /api/health HealthController.check bound fw:nest:app:src/main.ts:5",
        "GET /api/users UsersController.list bound fw:nest:app:src/main.ts:5",
        "GET /api/users/:id UsersController.getUser bound fw:nest:app:src/main.ts:5",
        "GET /api/users/me UsersController.me bound fw:nest:app:src/main.ts:5",
        "POST /api/users UsersController.create bound fw:nest:app:src/main.ts:5",
      ].sort(),
    );
    expect(items.find((r) => r.handler.written === "UsersController.getUser")?.handler.targets).toEqual([expect.stringContaining("src/users/users.controller.ts#UsersController.getUser@")]);
    // The route whose path is read from the environment is a gap of the answer, not a route.
    expect(answer.unknown.floor).toBe(true);
    expect(answer.unknown.reasons.join("\n")).toContain("UsersController.extra");
  });

  it("makes no route of a decorator of the repository's own named Get (2)", () => {
    expect(regs(graph).filter((r) => r.site.file === "src/cache.ts")).toEqual([]);
  });
});

// Every file under a folder, by its path relative to it.
function readTree(dir: string, at = "", out: Record<string, string> = {}): Record<string, string> {
  for (const e of readdirSync(join(dir, at), { withFileTypes: true })) {
    const rel = at ? `${at}/${e.name}` : e.name;
    if (e.isDirectory()) readTree(dir, rel, out);
    else out[rel] = readFileSync(join(dir, rel), "utf8");
  }
  return out;
}

describe("the Nest plugin's rules, one repository each", () => {
  it("leaves a computed global prefix's routes with no pattern and their known part, and says why (1)", async () => {
    const g = await build({
      "src/main.ts": BOOT("AppModule", "  app.setGlobalPrefix(process.env.PREFIX ?? \"api\");\n"),
      "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
      "src/cats.controller.ts": 'import { Controller, Get } from "@nestjs/common";\n\n@Controller("cats")\nexport class CatsController {\n  @Get(":id")\n  find(): string {\n    return "cat";\n  }\n}\n',
    });
    expect(lines(g)).toEqual(["GET (/{computed}/cats/:id) CatsController.find"]);
    expect(gaps(g).some((u) => u.cause === "dynamic" && u.site?.file === "src/main.ts" && u.affects.includes("handles"))).toBe(true);
  }, 60_000);

  it("never applies a prefix set inside a condition, or on a value it cannot tie to the application, as if it were certain (1)", async () => {
    const ctl = 'import { Controller, Get } from "@nestjs/common";\n\n@Controller("cats")\nexport class CatsController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n}\n';
    const conditional = await build({
      "src/main.ts": BOOT("AppModule", '  if (process.env.API) {\n    app.setGlobalPrefix("api");\n  }\n'),
      "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
      "src/cats.controller.ts": ctl,
    });
    expect(lines(conditional)).toEqual(["GET (/{computed}/cats) CatsController.list"]);
    const helper = await build({
      "src/main.ts": BOOT("AppModule", "  configure(app);\n").replace('import { AppModule } from "./app.module";', 'import { AppModule } from "./app.module";\nimport { configure } from "./configure";'),
      "src/configure.ts": 'import type { INestApplication } from "@nestjs/common";\n\nexport function configure(app: INestApplication): void {\n  app.setGlobalPrefix("api");\n}\n',
      "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
      "src/cats.controller.ts": ctl,
    });
    expect(lines(helper)).toEqual(["GET (/{computed}/cats) CatsController.list"]);
    expect(gaps(helper).some((u) => u.site?.file === "src/configure.ts" && u.cause === "dynamic")).toBe(true);
    // The same call in a test file configures the test's own application.
    const tested = await build({
      "src/main.ts": BOOT("AppModule", '  app.setGlobalPrefix("api");\n'),
      "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
      "src/cats.controller.ts": ctl,
      "test/cats.e2e-spec.ts": 'export async function setup(app: { setGlobalPrefix(p: string): void }): Promise<void> {\n  app.setGlobalPrefix("other");\n}\n',
      "test/cats.spec.ts": 'export function setup(app: { setGlobalPrefix(p: string): void }): void {\n  app.setGlobalPrefix("other");\n}\n',
    });
    expect(lines(tested)).toEqual(["GET /api/cats CatsController.list"]);
  }, 120_000);

  it("reads a prefix kept in a constant of the bootstrap function, and a computed one there as computed (1)", async () => {
    const g = await build({
      "src/main.ts": BOOT("AppModule", '  const globalPrefix = "api";\n  app.setGlobalPrefix(globalPrefix);\n'),
      "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
      "src/cats.controller.ts": 'import { Controller, Get } from "@nestjs/common";\n\n@Controller("cats")\nexport class CatsController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n}\n',
    });
    expect(lines(g)).toEqual(["GET /api/cats CatsController.list"]);
    const shadow = await build({
      "src/main.ts": 'import { NestFactory } from "@nestjs/core";\nimport { AppModule } from "./app.module";\n\nconst PREFIX = "api";\n\nexport async function bootstrap(PREFIX: string) {\n  const app = await NestFactory.create(AppModule);\n  app.setGlobalPrefix(PREFIX);\n  await app.listen(3000);\n}\n',
      "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
      "src/cats.controller.ts": 'import { Controller, Get } from "@nestjs/common";\n\n@Controller("cats")\nexport class CatsController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n}\n',
    });
    expect(lines(shadow)).toEqual(["GET (/{computed}/cats) CatsController.list"]);
  }, 120_000);

  it("lists a route once per controller path, reads RequestMapping and Sse, and binds each to its method (3)", async () => {
    const g = await build({
      "src/main.ts": BOOT("AppModule"),
      "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
      "src/cats.controller.ts":
        'import { Controller, Get, RequestMapping, RequestMethod, Sse } from "@nestjs/common";\n\n@Controller(["cats", "kittens"])\nexport class CatsController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n\n  @RequestMapping({ path: "feed", method: RequestMethod.PUT })\n  feed(): void {}\n\n  @Sse("events")\n  events(): void {}\n\n  static helper(): void {}\n}\n',
    });
    expect(lines(g)).toEqual(["GET /cats CatsController.list", "GET /cats/events CatsController.events", "GET /kittens CatsController.list", "GET /kittens/events CatsController.events", "PUT /cats/feed CatsController.feed", "PUT /kittens/feed CatsController.feed"]);
    expect(regs(g).every((r) => r.handler.status === "bound" && r.mounted)).toBe(true);
  }, 60_000);

  it("lists the routes a controller inherits from a base class of the repository, but not one its own undecorated method overrides (3)", async () => {
    const g = await build({
      "src/main.ts": BOOT("AppModule"),
      "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
      "src/base.controller.ts": 'import { Delete, Get } from "@nestjs/common";\n\nexport abstract class BaseController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n\n  @Delete(":id")\n  remove(): void {}\n}\n',
      "src/cats.controller.ts": 'import { Controller, Get } from "@nestjs/common";\nimport { BaseController } from "./base.controller";\n\n@Controller("cats")\nexport class CatsController extends BaseController {\n  @Get(":id")\n  find(): string {\n    return "cat";\n  }\n\n  remove(): void {}\n}\n',
    });
    expect(lines(g)).toEqual(["GET /cats BaseController.list", "GET /cats/:id CatsController.find"]);
    expect(regs(g).find((r) => r.handler.written === "BaseController.list")?.handler.targets).toEqual([expect.stringContaining("src/base.controller.ts#BaseController.list@")]);
  }, 60_000);

  it("matches the global prefix's exclusions with a parameter, and leaves a route an exclusion it cannot match may cover with no pattern (1)", async () => {
    const ctl = 'import { Controller, Get } from "@nestjs/common";\n\n@Controller("files")\nexport class FilesController {\n  @Get(":id")\n  one(): string {\n    return "f";\n  }\n\n  @Get("list/all")\n  all(): string[] {\n    return [];\n  }\n}\n';
    const g = await build({
      "src/main.ts": BOOT("AppModule", '  app.setGlobalPrefix("api", { exclude: ["FILES/:name"] });\n'),
      "src/app.module.ts": MODULE(["FilesController"], { FilesController: "./files.controller" }),
      "src/files.controller.ts": ctl,
    });
    expect(lines(g)).toEqual(["GET /api/files/list/all FilesController.all", "GET /files/:id FilesController.one"]);
    const wild = await build({
      "src/main.ts": BOOT("AppModule", '  app.setGlobalPrefix("api", { exclude: ["files/{*rest}"] });\n'),
      "src/app.module.ts": MODULE(["FilesController"], { FilesController: "./files.controller" }),
      "src/files.controller.ts": ctl,
    });
    expect(lines(wild)).toEqual(["GET (/{computed}/files/:id) FilesController.one", "GET (/{computed}/files/list/all) FilesController.all"]);
  }, 120_000);

  it("reads a JavaScript controller whose decorators Babel compiles (3)", async () => {
    const g = await build({
      "src/main.js": 'import { NestFactory } from "@nestjs/core";\nimport { AppModule } from "./app.module";\n\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(3000);\n}\nbootstrap();\n',
      "src/app.module.js": 'import { Module } from "@nestjs/common";\nimport { CatsController } from "./cats.controller";\n\n@Module({ controllers: [CatsController] })\nexport class AppModule {}\n',
      "src/cats.controller.js": 'import { Bind, Controller, Get, Param } from "@nestjs/common";\n\n@Controller("cats")\nexport class CatsController {\n  @Get(":id")\n  @Bind(Param("id"))\n  findOne(id) {\n    return id;\n  }\n}\n',
    });
    expect(lines(g)).toEqual(["GET /cats/:id CatsController.findOne"]);
    expect(regs(g)[0]?.handler.status).toBe("bound");
  }, 60_000);

  it("makes no route of a class written inside a function whose parameter is named Controller (2)", async () => {
    const g = await build({
      "src/make.ts": 'import { Controller, Get } from "@nestjs/common";\n\nexport function make(Controller: (p: string) => ClassDecorator) {\n  @Controller("made")\n  class Made {\n    @Get()\n    list(): string[] {\n      return [];\n    }\n  }\n  return Made;\n}\n\nexport const real = Controller;\n',
    });
    expect(lines(g)).toEqual([]);
  }, 60_000);

  it("says a module's computed controllers and imports may hide routes, and still lists what it can read", async () => {
    const g = await build({
      "src/main.ts": BOOT("AppModule"),
      "src/app.module.ts": 'import { Module } from "@nestjs/common";\nimport { CatsController } from "./cats.controller";\n\nconst extra: never[] = [];\n\n@Module({ imports: [...extra], controllers: [CatsController, ...extra] })\nexport class AppModule {}\n',
      "src/cats.controller.ts": 'import { Controller, Get } from "@nestjs/common";\n\n@Controller("cats")\nexport class CatsController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n}\n',
    });
    expect(lines(g)).toEqual(["GET /cats CatsController.list"]);
    expect(gaps(g).filter((u) => u.site?.file === "src/app.module.ts" && u.cause === "dynamic").length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it("keeps no string it does not read in its cached facts: a tag, a role, a local of another function, an exported sentence (4)", async () => {
    const secret = ["hunter2", "open", "sesame"].join("-");
    const source = [
      'import { Controller, Get, SetMetadata } from "@nestjs/common";',
      `const Roles = (r: string) => SetMetadata("roles", r);`,
      `export const GREETING = "say ${secret} now";`,
      `const UNREAD = "${secret}";`,
      `export function local(): string {`,
      `  const PATH = "${secret}";`,
      "  return PATH;",
      "}",
      '@Controller("cats")',
      "export class CatsController {",
      `  @Roles("${secret}")`,
      '  @Get(":id")',
      "  find(): string {",
      `    return "${secret}" + UNREAD;`,
      "  }",
      "}",
    ].join("\n");
    const parser = await parserFor("typescript");
    const tree = parser.parse(source);
    if (!tree) throw new Error("no tree");
    try {
      const facts = JSON.stringify(readFacts(tree.rootNode));
      expect(facts).toContain(":id");
      expect(facts).not.toContain(secret);
    } finally {
      tree.delete();
    }
  });
});

describe("the Nest plugin on what a review found", () => {
  const ctl = 'import { Controller, Get } from "@nestjs/common";\n\n@Controller("cats")\nexport class CatsController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n}\n';
  const cats = { "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }), "src/cats.controller.ts": ctl };

  it("never applies a prefix set under a condition written without braces, or behind && (1)", async () => {
    const bare = await build({ "src/main.ts": BOOT("AppModule", '  if (process.env.API) app.setGlobalPrefix("api");\n'), ...cats });
    expect(lines(bare)).toEqual(["GET (/{computed}/cats) CatsController.list"]);
    const loop = await build({ "src/main.ts": BOOT("AppModule", '  for (const p of ["api"]) app.setGlobalPrefix(p);\n'), ...cats });
    expect(lines(loop)).toEqual(["GET (/{computed}/cats) CatsController.list"]);
    const and = await build({ "src/main.ts": BOOT("AppModule", '  process.env.API && app.setGlobalPrefix("api");\n'), ...cats });
    expect(lines(and)).toEqual(["GET (/{computed}/cats) CatsController.list"]);
  }, 120_000);

  it("marks the RouterModule table incomplete when its entries pass the cap at a top-level entry (1)", async () => {
    const z = Array.from({ length: 63 }, () => "ZModule").join(", ");
    const filler = Array.from({ length: 4 }, (_, i) => `{ path: "z${i}", module: ZModule, children: [${z}] }`).join(", ");
    const g = await build({
      "src/main.ts": BOOT("AppModule"),
      "src/z.module.ts": 'import { Module } from "@nestjs/common";\n\n@Module({})\nexport class ZModule {}\n',
      "src/users.module.ts": 'import { Controller, Get, Module } from "@nestjs/common";\n\n@Controller("users")\nexport class UsersController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n}\n\n@Module({ controllers: [UsersController] })\nexport class UsersModule {}\n',
      "src/app.module.ts": `import { Module } from "@nestjs/common";\nimport { RouterModule } from "@nestjs/core";\nimport { UsersModule } from "./users.module";\nimport { ZModule } from "./z.module";\n\n@Module({ imports: [UsersModule, ZModule, RouterModule.register([${filler}, { path: "admin", module: UsersModule }])] })\nexport class AppModule {}\n`,
    });
    expect(lines(g)).toEqual(["GET (/{computed}/users) UsersController.list"]);
  }, 60_000);

  it("keeps no URL credential or query value of a route path in its facts, and lists no route at a shortened path (4)", async () => {
    const secret = ["my", "Pass", "word"].join("");
    const source = [
      'import { Controller, Get } from "@nestjs/common";',
      '@Controller("cats")',
      "export class CatsController {",
      `  @Get("https://alice:${secret}@example.test/items")`,
      "  a(): void {}",
      `  @Get("/items?token=${secret}")`,
      "  b(): void {}",
      '  @Get(":id?")',
      "  c(): void {}",
      "}",
    ].join("\n");
    const parser = await parserFor("typescript");
    const tree = parser.parse(source);
    if (!tree) throw new Error("no tree");
    try {
      const facts = JSON.stringify(readFacts(tree.rootNode));
      expect(facts).not.toContain(secret);
      // An optional parameter's "?" is the route's own, and is kept.
      expect(facts).toContain(":id?");
    } finally {
      tree.delete();
    }
    const g = await build({ "src/main.ts": BOOT("AppModule"), "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }), "src/cats.controller.ts": source });
    expect(lines(g)).toEqual(["GET /cats/:id? CatsController.c"]);
  }, 60_000);

  it("decodes a path's JavaScript escapes as the language does, and reads a path with an escape it rejects as computed (5)", async () => {
    const g = await build({
      "src/main.ts": BOOT("AppModule"),
      "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
      "src/cats.controller.ts": 'import { Controller, Get } from "@nestjs/common";\n\n@Controller("cats")\nexport class CatsController {\n  @Get("a\\u002fb")\n  a(): void {}\n\n  @Get("\\x63\\u{64}")\n  b(): void {}\n\n  @Get("e\\/f")\n  c(): void {}\n\n  @Get("g\\1")\n  d(): void {}\n}\n',
    });
    expect(lines(g)).toEqual(["GET /cats/a/b CatsController.a", "GET /cats/cd CatsController.b", "GET /cats/e/f CatsController.c"]);
    expect(gaps(g).some((u) => u.site?.file === "src/cats.controller.ts" && u.site.line === 14 && u.cause === "dynamic")).toBe(true);
  }, 60_000);

  it("makes no application of a NestFactory a parameter shadows (2)", async () => {
    const g = await build({
      "src/main.ts": 'import { NestFactory } from "@nestjs/core";\nimport { AppModule } from "./app.module";\n\nexport async function bootstrap(NestFactory: { create(m: unknown): Promise<{ listen(p: number): Promise<void> }> }) {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(3000);\n}\nexport const real = NestFactory;\n',
      ...cats,
    });
    expect(regs(g).filter((r) => r.app !== null)).toEqual([]);
    // The negative control: the same file with the import in use makes one.
    const real = await build({ "src/main.ts": BOOT("AppModule"), ...cats });
    expect(regs(real).filter((r) => r.app !== null).length).toBe(1);
  }, 120_000);
});

describe("the Nest plugin on what the release review found", () => {
  const app = { "src/main.ts": BOOT("AppModule"), "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }) };
  const controller = (head: string, path: string) => `import { Controller, Get } from "@nestjs/common";\n${head}\n@Controller(${path})\nexport class CatsController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n}\n`;

  it("reads a path constant that names a constant declared before it, through more than one step (1)", async () => {
    const one = await build({ ...app, "src/cats.controller.ts": controller('const BASE = "cats";\nconst P = BASE;\n', "P") });
    expect(lines(one)).toEqual(["GET /cats CatsController.list"]);
    const three = await build({ ...app, "src/cats.controller.ts": controller('const A = "cats";\nconst B = A;\nconst C = B;\n', "C") });
    expect(lines(three)).toEqual(["GET /cats CatsController.list"]);
    const table = await build({
      "src/main.ts": BOOT("AppModule"),
      "src/users.module.ts": 'import { Controller, Get, Module } from "@nestjs/common";\n\n@Controller("users")\nexport class UsersController {\n  @Get()\n  list(): string[] {\n    return [];\n  }\n}\n\n@Module({ controllers: [UsersController] })\nexport class UsersModule {}\n',
      "src/app.module.ts": 'import { Module } from "@nestjs/common";\nimport { RouterModule } from "@nestjs/core";\nimport { UsersModule } from "./users.module";\n\nconst ADMIN = "admin";\nconst ROUTES = [{ path: ADMIN, module: UsersModule }];\n\n@Module({ imports: [UsersModule, RouterModule.register(ROUTES)] })\nexport class AppModule {}\n',
    });
    expect(lines(table)).toEqual(["GET /admin/users UsersController.list"]);
    // The negative control: a `let` read through a constant stays computed.
    const changing = await build({ ...app, "src/cats.controller.ts": controller('let BASE = "cats";\nconst P = BASE;\n', "P") });
    expect(lines(changing)).not.toContain("GET /cats CatsController.list");
    expect(regs(changing).every((r) => r.pattern === null)).toBe(true);
  }, 120_000);

  it("reads a chain of path constants up to the steps a lookup follows, and one past them as computed (1)", async () => {
    // C0 is read by the decorator; the string sits 4 steps on (read) or 5 (computed).
    const chain = (steps: number) => Array.from({ length: steps + 1 }, (_, i) => `const C${i} = ${i === steps ? '"cats"' : `C${i + 1}`};`).reverse().join("\n");
    const four = await build({ ...app, "src/cats.controller.ts": controller(chain(4), "C0") });
    expect(lines(four)).toEqual(["GET /cats CatsController.list"]);
    const five = await build({ ...app, "src/cats.controller.ts": controller(chain(5), "C0") });
    expect(regs(five).map((r) => r.pattern)).toEqual([null]);
  }, 120_000);

  it("reads a file of 20,000 constants chained against declaration order in time that grows with it, keeping only the steps a lookup follows (5)", async () => {
    // k0 = "cats", k1 = k0, ...: the decorator reads the last, and each step names one declared before it.
    const names = Array.from({ length: 20_000 }, (_, i) => `k${i.toString(36)}`);
    const decls = names.map((n, i) => (i === 0 ? `${n}="cats"` : `${n}=${names[i - 1]}`)).join(",");
    const source = `import { Controller } from "@nestjs/common";\nconst ${decls};\n@Controller(${names[names.length - 1]})\nexport class C {}\n`;
    expect(Buffer.byteLength(source)).toBeLessThan(MAX_SOURCE_BYTES);
    expect(await readerCpuMs("typescript", [source], readFacts)).toBeLessThan(500);
    const parser = await parserFor("typescript");
    const tree = parser.parse(source);
    if (!tree) throw new Error("no tree");
    try {
      expect(readFacts(tree.rootNode).filter((f) => f.kind === "value").length).toBe(5);
    } finally {
      tree.delete();
    }
  }, 120_000);

  it("reads a path constant exported through an export clause, and never an aliased one, which may name another constant (1)", async () => {
    const using = (name: string) => controller(`import { ${name} } from "./paths";\n`, name);
    const clause = await build({ ...app, "src/paths.ts": 'const PREFIX = "cats";\nexport { PREFIX };\n', "src/cats.controller.ts": using("PREFIX") });
    expect(lines(clause)).toEqual(["GET /cats CatsController.list"]);
    // The negative controls: a swap by alias, and a constant never exported.
    const swapped = await build({ ...app, "src/paths.ts": 'const A = "cats";\nconst B = "dogs";\nexport { A as B, B as A };\n', "src/cats.controller.ts": using("B") });
    expect(regs(swapped).map((r) => r.pattern)).toEqual([null]);
    const hidden = await build({ ...app, "src/paths.ts": 'const PREFIX = "cats";\nexport const OTHER = "dogs";\n', "src/cats.controller.ts": using("PREFIX") });
    expect(regs(hidden).map((r) => r.pattern)).toEqual([null]);
  }, 120_000);

  it("counts every guard and interceptor edge it leaves out past its cap, not one per route", async () => {
    // Two controllers of 300 routes (under the cap on one class's members), each route with 60 guards.
    const guards = Array.from({ length: 60 }, (_, i) => `G${i}`);
    const routes = 300;
    const methods = Array.from({ length: routes }, (_, i) => `  @Get("r${i}")\n  r${i}(): void {}\n`).join("\n");
    const ctl = (name: string, path: string) => `@Controller("${path}")\n@UseGuards(${guards.join(", ")})\nexport class ${name} {\n${methods}}\n`;
    const g = await build({
      "src/main.ts": BOOT("AppModule"),
      "src/app.module.ts": MODULE(["CatsController", "DogsController"], { CatsController: "./cats.controller", DogsController: "./cats.controller" }),
      "src/guards.ts": guards.map((n) => `export class ${n} {}\n`).join(""),
      "src/cats.controller.ts": `import { Controller, Get, UseGuards } from "@nestjs/common";\nimport { ${guards.join(", ")} } from "./guards";\n\n${ctl("CatsController", "cats")}\n${ctl("DogsController", "dogs")}`,
    });
    expect(regs(g).length).toBe(2 * routes);
    const edges = (g.frameworks?.edges ?? []).filter((e) => e.plugin === "nest" && e.kind === "applies_middleware").length;
    expect(edges).toBe(MAX_MIDDLEWARE_EDGES);
    const cap = gaps(g).find((u) => u.note?.includes("guard and interceptor edges"));
    expect(cap?.count).toBe(2 * routes * guards.length - MAX_MIDDLEWARE_EDGES);
  }, 120_000);
});

describe("the Nest plugin on what the second review found", () => {
  const app = { "src/main.ts": BOOT("AppModule"), "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }) };
  // The guards and interceptors each route applies, in order, by class name.
  const mw = (g: Graph, handler: string): string[] => {
    const id = regs(g).find((r) => r.handler.written === handler)?.id;
    return (g.frameworks?.edges ?? [])
      .filter((e) => e.plugin === "nest" && e.kind === "applies_middleware" && e.from === id)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((e) => /#([^@]+)@/.exec(e.to)?.[1] ?? e.to);
  };

  it("keeps a method's route decorators when a comment stands between them and the method, and never gives them to a later method (3)", async () => {
    const g = await build({
      ...app,
      "src/cats.controller.ts":
        'import { Controller, Get, Post } from "@nestjs/common";\n\n@Controller("cats")\nexport class CatsController {\n  @Get(":id")\n  // finds one cat\n  find(): string {\n    return "cat";\n  }\n\n  @Get()\n  /* every cat */\n  // and a second comment\n  list(): string[] {\n    return [];\n  }\n\n  @Post()\n  create(): void {}\n\n  @Get("stray")\n  // a field, not a method\n  label = "cats";\n\n  plain(): void {}\n}\n',
    });
    expect(lines(g)).toEqual(["GET /cats CatsController.list", "GET /cats/:id CatsController.find", "POST /cats CatsController.create"]);
  }, 60_000);

  it("applies a base class's guards and interceptors before a subclass's own, as Nest's metadata merge does, and only the base's when the subclass declares none, through a base with no decorators (3)", async () => {
    const g = await build({
      "src/main.ts": BOOT("AppModule"),
      "src/app.module.ts": MODULE(["CatsController", "DogsController", "BirdsController"], { CatsController: "./cats.controller", DogsController: "./cats.controller", BirdsController: "./cats.controller" }),
      "src/guards.ts": "export class AuthGuard {}\nexport class RoleGuard {}\nexport class TeamGuard {}\nexport class LogInterceptor {}\nexport class TimeInterceptor {}\n",
      "src/base.controller.ts":
        'import { Get, UseGuards, UseInterceptors } from "@nestjs/common";\nimport { AuthGuard, LogInterceptor, TeamGuard } from "./guards";\n\n@UseGuards(AuthGuard)\n@UseInterceptors(LogInterceptor)\nexport abstract class RootController {\n  @Get("health")\n  health(): void {}\n\n  @Get("ping")\n  ping(): void {}\n}\n\nexport abstract class MidController extends RootController {\n  health(): void {}\n}\n\n@UseGuards(TeamGuard)\nexport abstract class TeamController extends MidController {}\n',
      "src/cats.controller.ts":
        'import { Controller, Get, UseGuards, UseInterceptors } from "@nestjs/common";\nimport { RootController, TeamController } from "./base.controller";\nimport { RoleGuard, TimeInterceptor } from "./guards";\n\n@Controller("cats")\n@UseGuards(RoleGuard)\n@UseInterceptors(TimeInterceptor)\nexport class CatsController extends TeamController {\n  @Get()\n  list(): void {}\n}\n\n@Controller("dogs")\nexport class DogsController extends RootController {\n  @Get()\n  list(): void {}\n}\n\n@Controller("birds")\n@UseGuards(RoleGuard)\nexport class BirdsController {\n  @Get()\n  list(): void {}\n}\n',
    });
    // Routes and guards reach a controller through a base class with no decorators; its undecorated health() overrides the route.
    expect(lines(g)).toEqual(["GET /birds BirdsController.list", "GET /cats CatsController.list", "GET /cats/ping RootController.ping", "GET /dogs DogsController.list", "GET /dogs/health RootController.health", "GET /dogs/ping RootController.ping"]);
    expect(mw(g, "CatsController.list")).toEqual(["AuthGuard", "TeamGuard", "RoleGuard", "LogInterceptor", "TimeInterceptor"]);
    expect(mw(g, "DogsController.list")).toEqual(["AuthGuard", "LogInterceptor"]);
    expect(mw(g, "BirdsController.list")).toEqual(["RoleGuard"]);
  }, 60_000);
});

describe("the Nest plugin on an options object that spreads another (issue 364)", () => {
  // The language keeps the last write of a key: one written after the spread
  // wins, one before it may be overwritten, one not written may come from it.
  const ctl = (deco: string, method = '  @Get()\n  one(): void {}\n') => `import { Controller, Get, RequestMapping, RequestMethod } from "@nestjs/common";\nimport { base } from "./base";\n\n${deco}\nexport class CatsController {\n${method}}\n`;
  const app = {
    "src/main.ts": BOOT("AppModule", '  app.setGlobalPrefix("api");\n'),
    "src/app.module.ts": MODULE(["CatsController"], { CatsController: "./cats.controller" }),
    "src/base.ts": 'import { RequestMethod } from "@nestjs/common";\n\nexport const base = { path: "base", method: RequestMethod.POST };\n',
  };

  it("lists a RequestMapping route only when nothing after its path and method may overwrite them, and names every other as unknown (1)", async () => {
    const put = "method: RequestMethod.PUT";
    const rows: [string, string | null][] = [
      [`{ ...base, path: "a", ${put} }`, "PUT /api/cats/a"],
      [`{ path: "b", ${put}, ...base }`, null],
      [`{ path: "c", ...base, ${put} }`, null],
      [`{ ${put}, ...base, path: "d" }`, null],
      ['{ ...base, path: "e" }', null],
      [`{ ...base, ${put} }`, null],
      ["{ ...base }", null],
      [`{ path: "h", ${put}, [String(base)]: "x" }`, null],
      // The controls: no spread, with a key left out or written twice.
      ['{ path: "i" }', "GET /api/cats/i"],
      [`{ path: "j", ${put}, path: "k" }`, "PUT /api/cats/k"],
    ];
    const g = await build({ ...app, "src/cats.controller.ts": ctl('@Controller("cats")', rows.map(([o], i) => `  @RequestMapping(${o})\n  m${i}(): void {}\n`).join("")) });
    expect(lines(g)).toEqual(rows.flatMap(([, route], i) => (route ? [`${route} CatsController.m${i}`] : [])).sort());
    const unread = gaps(g).filter((u) => u.cause === "dynamic" && u.affects.includes("handles")).map((u) => u.name);
    expect(unread).toEqual(rows.flatMap(([, route], i) => (route ? [] : [`CatsController.m${i}`])));
  }, 60_000);

  it("keeps a controller's path written after a spread, and leaves one written before it with no pattern (1)", async () => {
    const after = await build({ ...app, "src/cats.controller.ts": ctl('@Controller({ ...base, path: "cats" })') });
    expect(lines(after)).toEqual(["GET /api/cats CatsController.one"]);
    // The spread may still set a version, which matters once versioning is on.
    expect(gaps(after).some((u) => u.site?.file === "src/cats.controller.ts" && u.note.includes("version"))).toBe(true);
    const before = await build({ ...app, "src/cats.controller.ts": ctl('@Controller({ path: "cats", ...base })') });
    expect(regs(before).map((r) => r.pattern)).toEqual([null]);
  }, 120_000);

  it("mounts a module's controllers written after a spread, and never as certain those a later spread may replace (1)", async () => {
    const module = (meta: string) => `import { Module } from "@nestjs/common";\nimport { CatsController } from "./cats.controller";\nimport { shared } from "./shared";\n\n@Module(${meta})\nexport class AppModule {}\n`;
    const files = { ...app, "src/cats.controller.ts": ctl('@Controller("cats")'), "src/shared.ts": "export const shared = { controllers: [], imports: [] };\n" };
    const said = (g: Graph) => gaps(g).filter((u) => u.site?.file === "src/app.module.ts").length;
    const after = await build({ ...files, "src/app.module.ts": module("{ ...shared, controllers: [CatsController], imports: [] }") });
    expect(lines(after)).toEqual(["GET /api/cats CatsController.one"]);
    // Both lists are written after the spread, so it hides nothing.
    expect(said(after)).toBe(0);
    const before = await build({ ...files, "src/app.module.ts": module("{ controllers: [CatsController], ...shared }") });
    expect(regs(before).map((r) => `${r.pattern} ${r.mounted}`)).toEqual(["/cats false"]);
    expect(said(before)).toBe(1);
  }, 120_000);
});

describe("Nest's own path rules", () => {
  it("composes paths exactly as Nest's RoutePathFactory does, with each piece's slashes (1)", () => {
    const p = (o: Partial<Parameters<typeof composePaths>[0]>) => composePaths({ versioning: undefined, version: undefined, module: undefined, ctrl: "/", method: "/", prefix: undefined, exclude: [], requestMethod: "GET", ...o }).map((x) => x.pattern ?? `(${x.partial})`);
    expect(p({})).toEqual(["/"]);
    expect(p({ ctrl: "users/", method: ":id" })).toEqual(["/users/:id"]);
    expect(p({ ctrl: "/", method: "" })).toEqual(["/"]);
    expect(p({ prefix: "/api/", ctrl: "users", method: "/" })).toEqual(["/api/users"]);
    expect(p({ prefix: "api", ctrl: "/", method: "/" })).toEqual(["/api"]);
    expect(p({ versioning: { uri: true, prefix: "v", def: undefined }, version: [{ v: "1" }, { neutral: true }], ctrl: "cats" })).toEqual(["/v1/cats", "/cats"]);
    expect(p({ versioning: { uri: true, prefix: "", def: [{ v: "2" }] }, ctrl: "cats" })).toEqual(["/2/cats"]);
    expect(p({ versioning: { uri: false, prefix: "v", def: [{ v: "2" }] }, ctrl: "cats" })).toEqual(["/cats"]);
    expect(p({ versioning: { uri: true, prefix: "v", def: [{ v: "1" }] }, prefix: "api", exclude: [{ path: "/health", method: "*" }], ctrl: "health" })).toEqual(["/v1/health"]);
    expect(p({ prefix: "api", exclude: [{ path: "health", method: "POST" }], ctrl: "health" })).toEqual(["/api/health"]);
    expect(p({ module: "/pets", ctrl: "cats", method: ":id" })).toEqual(["/pets/cats/:id"]);
    expect(p({ module: null, ctrl: "cats" })).toEqual(["(/{computed}/cats)"]);
    expect(p({ versioning: null, ctrl: "cats" })).toEqual(["(/{computed}/cats)"]);
  });

  it("matches an exclusion as path-to-regexp would on the route's written path: literal parts ignoring case, a parameter any one part, anything else unknown", () => {
    expect(excludes("health", "/health")).toBe("yes");
    expect(excludes("/Health/", "/health")).toBe("yes");
    expect(excludes("users/me", "/users/:id")).toBe("no");
    expect(excludes("users/:id", "/users/me")).toBe("yes");
    expect(excludes("users/:id", "/users")).toBe("no");
    expect(excludes("users/(.*)", "/users/x")).toBe("maybe");
    expect(excludes("users/{*rest}", "/users/x")).toBe("maybe");
  });
});

// ---------- a repository written to stall the plugin ----------
function pad(source: string, bytes: number): string {
  const filler = "\n// padding to reach the size of a large generated file\n";
  return source + filler.repeat(Math.max(0, Math.ceil((bytes - source.length) / filler.length)));
}
const HEAD = 'import { Controller, Get, Module, Version, UseGuards, forwardRef } from "@nestjs/common";\nimport { RouterModule } from "@nestjs/core";\n';
function hostile(scale: 1 | 4): Record<string, string> {
  const q = scale / 4;
  const kib = (n: number) => n * q * 1024;
  const files: Record<string, string> = { "package.json": PKG };
  // A chain of modules that loops back to its start, each declaring a controller of many routes.
  const chain = [HEAD];
  const n = Math.floor(400 * q);
  for (let i = 0; i < n; i++) {
    chain.push(`@UseGuards(G${i % 7})\n@Controller("c${i}")\nexport class C${i} {`);
    for (let j = 0; j < 4; j++) chain.push(`  @Get(":p${j}")\n  m${j}(): void {}`);
    chain.push("}");
    chain.push(`export class G${i} {}`);
    chain.push(`@Module({ imports: [forwardRef(() => M${(i + 1) % n}), M${i}], controllers: [C${i}, C${(i * 7) % n}] })\nexport class M${i} {}`);
  }
  files["src/aa-chain.ts"] = pad(chain.join("\n"), kib(250));
  // Path fan-out: every controller path, method path and version as a list.
  const list = (prefix: string) => `[${Array.from({ length: 60 }, (_, i) => `"${prefix}${i}"`).join(", ")}]`;
  files["src/fan.ts"] = pad(`${HEAD}@Controller({ path: ${list("c")}, version: ${list("")} })\nexport class Fan {\n  @Version(${list("")})\n  @Get(${list("m")})\n  all(): void {}\n}\n@Module({ controllers: [Fan] })\nexport class FanModule {}\n`, kib(150));
  // Base classes that extend each other in a loop.
  files["src/bases.ts"] = pad(`${HEAD}export class A extends B {\n  @Get("a")\n  a(): void {}\n}\nexport class B extends A {\n  @Get("b")\n  b(): void {}\n}\n@Controller("loop")\nexport class Loop extends A {}\n@Module({ controllers: [Loop] })\nexport class LoopModule {}\n`, kib(150));
  // A RouterModule table nested deep and wide.
  let table = "{ path: \"t\", module: M0 }";
  for (let d = 0; d < 12; d++) table = `{ path: "d${d}", module: M${d % n}, children: [${Array.from({ length: 6 }, () => table).slice(0, d < 4 ? 6 : 1).join(", ")}] }`;
  files["src/table.ts"] = pad(`${HEAD}import { M0, M1, M2, M3, M4, M5, M6, M7, M8, M9, M10, M11 } from "./aa-chain";\n@Module({ imports: [M0, RouterModule.register([${table}])] })\nexport class TableModule {}\n`, kib(240));
  files["src/main.ts"] = 'import { NestFactory } from "@nestjs/core";\nimport { M0 } from "./aa-chain";\nimport { FanModule } from "./fan";\nimport { LoopModule } from "./bases";\nimport { TableModule } from "./table";\n\nasync function bootstrap() {\n  for (const m of [M0, FanModule, LoopModule, TableModule]) {\n    const app = await NestFactory.create(m);\n    await app.listen(0);\n  }\n  const a = await NestFactory.create(M0);\n  const b = await NestFactory.create(FanModule);\n  const c = await NestFactory.create(LoopModule);\n  const d = await NestFactory.create(TableModule);\n  void [a, b, c, d];\n}\nvoid bootstrap();\n';
  // Over the byte cap: not read, and said.
  files["src/huge.ts"] = pad(`${HEAD}@Controller("huge")\nexport class Huge {\n  @Get()\n  h(): void {}\n}\n`, MAX_SOURCE_BYTES + 64 * 1024);
  return files;
}

describe("the Nest plugin on a repository written to stall it (5)", () => {
  const files = hostile(4);
  let graph: Graph;
  let root: string;
  let quarter: string;
  beforeAll(async () => {
    const total = Object.values(files).reduce((s, x) => s + Buffer.byteLength(x), 0);
    expect(total).toBeGreaterThan(1024 * 1024);
    root = makeRepo(files);
    commitAll(root);
    quarter = makeRepo(hostile(1));
    commitAll(quarter);
    graph = await onCpuClock(() => buildGraph({ repoRoot: root, store: null, maxFileBytes: 2 * 1024 * 1024, budgetMs: 120_000 }));
  }, 600_000);

  it("finishes, stays within its caps, and says where it stopped", () => {
    const run = graph.frameworks?.plugins.find((p) => p.id === "nest");
    expect(run?.status).toBe("ok");
    const all = regs(graph);
    expect(all.length).toBeGreaterThan(1000);
    expect(all.length).toBeLessThanOrEqual(MAX_REGISTRATIONS);
    const fan = all.filter((r) => r.site.file === "src/fan.ts");
    // Two applications reach the fan-out controller; each keeps at most the cap.
    expect(fan.length).toBeLessThanOrEqual(2 * MAX_PATHS_PER_ROUTE);
    expect(gaps(graph).some((u) => u.site?.file === "src/fan.ts" && u.cause === "fan-out-capped")).toBe(true);
    expect(gaps(graph).some((u) => u.site?.file === "src/huge.ts" && u.cause === "file-not-parsed")).toBe(true);
    expect(all.some((r) => r.site.file === "src/huge.ts")).toBe(false);
    // The loop of base classes ends: both inherited routes, once each per application.
    expect(lines(graph).filter((l) => l.includes("/loop")).length).toBeGreaterThan(0);
  });

  it("reads and resolves more than 1 MiB of crafted Nest code in under a second of CPU each", async () => {
    const sources = Object.entries(files)
      .filter(([p, c]) => p.endsWith(".ts") && Buffer.byteLength(c) <= MAX_SOURCE_BYTES)
      .map(([, c]) => c);
    expect(await readerCpuMs("typescript", sources, readFacts)).toBeLessThan(1000);
    expect(graph.frameworks?.plugins.find((p) => p.id === "nest")?.ms ?? Number.POSITIVE_INFINITY).toBeLessThan(1000);
  }, 120_000);

  growthTests("in time that grows with it", () => {
    it("reads and resolves the crafted repository in time that grows with its size and no faster", async () => {
      const src = (of: Record<string, string>) =>
        Object.entries(of)
          .filter(([p, c]) => p.endsWith(".ts") && Buffer.byteLength(c) <= MAX_SOURCE_BYTES)
          .map(([, c]) => c);
      expectLinear("the Nest fact reader on the crafted files", await readerCpuMs("typescript", src(hostile(1)), readFacts), await readerCpuMs("typescript", src(files), readFacts));
      const build = (repoRoot: string) => () => buildGraph({ repoRoot, store: null, maxFileBytes: 2 * 1024 * 1024, budgetMs: 120_000 });
      expectLinear("the Nest plugin on the crafted repository", await pluginCpuMs(build(quarter), "nest"), await pluginCpuMs(build(root), "nest"));
    }, 300_000);
  });
});
