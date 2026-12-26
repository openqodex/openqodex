// A framework plugin runs only where the repository holds a language it
// reads, the brief gives no line to one the budget stopped, and a file that
// was not read is never taken for one that is not there. Ways it could fail,
// written before the code:
//  1. On a TypeScript repository whose budget ran out, the Django, Rails,
//     Gin and JUnit plugins are recorded as stopped by the budget, so the
//     review reads that their routes are missing.
//  2. The plugins of the repository's own language are skipped too, and a
//     cut build no longer says that their part is missing.
//  3. A language whose files are there and were not read (past the budget,
//     over the size cap, not selected) counts as absent, so a plugin that
//     could not look says there was nothing to find.
//  4. A plugin that would find nothing answers otherwise in a build that
//     had all its time.
//  5. The brief prints one line for each plugin the budget stopped, up to
//     eleven of them, on every review of a large repository.
//  6. With those lines gone, so is the line of a plugin that broke, or that
//     the memory bound stopped, or the gap itself in a query's answer.
//  7. A review that read only the files a change is about says that no
//     application root includes a route's table, or that no migration names
//     a model, when the file that does is one it left out.
//  8. A Rails class whose file was not read is said to come from outside the
//     repository.
//  9. A Rails controller includes a module whose file was not read, and a
//     route is bound to the parent class's action, or to a view alone, though
//     Ruby looks in the module first and it may define the action.
import { afterAll, describe, expect, it } from "vitest";
import type { ImpactCut, ImpactFrameworks, ImpactSummary } from "@openqodex/core";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact, emptyImpact, renderImpactBlock } from "../src/index.js";
import type { BuildArgs, Graph } from "../src/index.js";
import { commitAll, makeRepo, writeFiles } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const TS = { "src/a.ts": "export function a(): number {\n  return 1;\n}\n" };
const JS_PLUGINS = ["express", "hono", "nest", "nextjs", "react"];
const OTHER_PLUGINS = ["django", "fastapi", "gin", "go-http", "junit", "rails"];
const status = (g: Graph) => Object.fromEntries((g.frameworks?.plugins ?? []).map((p) => [p.id, p.status]));

async function build(files: Record<string, string>, args: Partial<BuildArgs> = {}): Promise<Graph> {
  const root = makeRepo(files);
  commitAll(root);
  return buildGraph({ repoRoot: root, store: null, ...args });
}

describe("framework plugins and the repository's languages", () => {
  it("records no stop for the plugins of a language the repository does not hold (1, 2)", async () => {
    const graph = await build(TS, { budgetMs: 0 });
    const got = status(graph);
    for (const id of OTHER_PLUGINS) expect(got[id], id).toBe("not-detected");
    for (const id of JS_PLUGINS) expect(got[id], id).toBe("stopped");
    expect(graph.frameworks?.plugins.filter((p) => p.status === "not-detected").map((p) => p.reason)).toEqual(OTHER_PLUGINS.map(() => null));
  });

  it("still records the stop of a plugin whose language is there and was not read (3)", async () => {
    const cut = status(await build({ ...TS, "app/urls.py": "urlpatterns = []\n" }, { budgetMs: 0 }));
    expect(cut.django).toBe("stopped");
    expect(cut.fastapi).toBe("stopped");
    expect(cut.rails).toBe("not-detected");
    // The one Ruby file is over the size cap, so it is in no list of files to read.
    const big = status(await build({ ...TS, "config/routes.rb": `# ${"x".repeat(300)}\n` }, { budgetMs: 0, maxFileBytes: 200 }));
    expect(big.rails).toBe("stopped");
    expect(big.django).toBe("not-detected");
  });

  it("gives the same answer as a plugin that looked and found nothing (4)", async () => {
    const graph = await build(TS);
    expect(new Set(Object.values(status(graph)))).toEqual(new Set(["not-detected"]));
    expect(graph.status.status).toBe("ok");
  });
});

const summaryWith = (frameworks: Partial<ImpactFrameworks>): ImpactSummary => ({
  ...emptyImpact("off", ""),
  status: "partial",
  reasons: ["the 10 s budget ran out"],
  frameworks: { plugins: [], routes: [], routesTotal: 0, renders: [], renderedBy: [], models: [], migrations: [], tests: [], testsTotal: 0, roles: [], unknown: [], unknownTotal: 0, ...frameworks },
});

describe("a framework file that was not read", () => {
  const found = summaryWith({
    routes: [{ plugin: "express", app: null, registration: "r", methods: ["GET"], pattern: "/users", partial: null, name: null, site: { file: "src/users.ts", line: 4 }, handler: "listUsers", status: "bound", mounted: false, reach: null, declared: true }],
    routesTotal: 1,
    models: [{ model: "shop/models.py#Item@1:7", name: "Item", migrations: [] }],
  });
  const notSelected: ImpactCut = { by: "not-selected", at: null, omitted: 900, exact: true, unit: "files", note: "" };
  const ROOT = "no application root in the files read includes its route table, so its path may lack a prefix |";
  const MIGRATIONS = "| `Item` | none in the files read |";

  it.each([{}, { compact: true }])("is no proof that nothing mounts a route or migrates a model (7): %o", (opts) => {
    const block = renderImpactBlock({ ...found, cuts: [notSelected] }, opts);
    expect(block).toContain(ROOT);
    expect(block).toContain(MIGRATIONS);
    expect(block).not.toMatch(/none in the repository|root includes/);
  });

  it("changes no word of a build that read every file (7)", () => {
    for (const opts of [{}, { compact: true }]) {
      const block = renderImpactBlock({ ...found, status: "ok", reasons: [] }, opts);
      expect(block).toContain("declared by this change; no application root includes its route table |");
      expect(block).toContain("| `Item` | none in the repository |");
    }
    // Any other cut keeps its words in the full form; the short form says it of every one.
    expect(renderImpactBlock(found)).toContain("; no application root includes its route table |");
    expect(renderImpactBlock(found, { compact: true })).toContain(ROOT);
  });

  it("is never said to be outside the repository (8)", async () => {
    const long = `# ${"x".repeat(600)}\n`;
    const graph = await build(
      {
        Gemfile: "source 'https://rubygems.org'\ngem 'rails'\n",
        "config/application.rb": "module Shop\n  class Application < Rails::Application\n  end\nend\n",
        "config/routes.rb": "Rails.application.routes.draw do\n  resources :items, only: %i[index create]\n  mount Blog::Engine => '/blog'\n  mount Sidekiq::Web => '/jobs'\nend\n",
        "app/controllers/application_controller.rb": `${long}class ApplicationController < ActionController::Base\n  def create\n  end\nend\n`,
        "app/controllers/items_controller.rb": "class ItemsController < ApplicationController\n  def index\n  end\nend\n",
        "engines/blog/lib/blog/engine.rb": `${long}module Blog\n  class Engine < ::Rails::Engine\n  end\nend\n`,
      },
      { maxFileBytes: 500 },
    );
    const gaps = (graph.frameworks?.unknowns ?? []).filter((u) => u.site?.file === "config/routes.rb").map((u) => `${u.site?.line} ${u.cause}: ${u.note}`).sort();
    expect(gaps).toEqual([
      "2 file-not-parsed: create is not defined in ItemsController, nor looked for in ApplicationController, whose file app/controllers/application_controller.rb was not read",
      "3 file-not-parsed: the route mounts Blog::Engine, whose file engines/blog/lib/blog/engine.rb was not read",
      "4 external: the mounted application Sidekiq::Web is outside the repository",
    ]);
  });
});

describe("a Rails action that a file not read may define", () => {
  const LONG = `# ${"x".repeat(600)}\n`;
  const shop = (over: Record<string, string> = {}): Record<string, string> => ({
    Gemfile: "source 'https://rubygems.org'\ngem 'rails'\n",
    "config/application.rb": "module Shop\n  class Application < Rails::Application\n  end\nend\n",
    "config/routes.rb": "Rails.application.routes.draw do\n  resources :items, only: %i[index create]\nend\n",
    "app/controllers/application_controller.rb": "class ApplicationController < ActionController::Base\n  def create\n  end\nend\n",
    "app/controllers/concerns/importing.rb": "module Importing\n  def create\n  end\nend\n",
    "app/controllers/items_controller.rb": "class ItemsController < ApplicationController\n  include Importing\n  def index\n  end\nend\n",
    "app/views/items/create.html.erb": "<p>made</p>\n",
    ...over,
  });
  // What `POST /items` is bound to, and what the plugin says of it.
  const create = async (files: Record<string, string>) => {
    const { entities = [], edges = [], unknowns = [] } = (await build(files, { maxFileBytes: 500 })).frameworks ?? {};
    const route = entities.find((e) => e.kind === "registration" && e.handler.written === "items#create");
    if (route?.kind !== "registration") throw new Error("no route for items#create");
    return { status: route.handler.status, targets: route.handler.targets, edges: edges.filter((e) => e.from === route.id).map((e) => e.kind), gaps: unknowns.filter((u) => u.name === "items#create").map((u) => `${u.cause}: ${u.note}`) };
  };
  const items = "app/controllers/items_controller.rb#ItemsController@1:7";
  const gap = (at: string, file: string) => ({ status: "unresolved", targets: [items], edges: [], gaps: [`file-not-parsed: create is not defined in ItemsController, nor looked for in ${at}, whose file ${file} was not read`] });

  it("is not taken from a class Ruby looks in later (9)", async () => {
    const concern = "app/controllers/concerns/importing.rb";
    expect(await create(shop({ [concern]: `${LONG}module Importing\n  def create\n  end\nend\n` }))).toEqual(gap("Importing", concern));
    // With the module read, its action is the one that runs.
    expect(await create(shop())).toMatchObject({ status: "bound", targets: [`${concern}#Importing.create@2:7`], edges: ["handles"], gaps: [] });
  });

  it("is not taken for one that is not there, with a view alone (9)", async () => {
    const parent = "app/controllers/application_controller.rb";
    const read = { "app/controllers/concerns/importing.rb": "module Importing\nend\n" };
    expect(await create(shop({ ...read, [parent]: `${LONG}class ApplicationController < ActionController::Base\n  def create\n  end\nend\n` }))).toEqual(gap("ApplicationController", parent));
    // With every class read and none that defines it, Rails renders the view.
    expect(await create(shop({ ...read, [parent]: "class ApplicationController < ActionController::Base\nend\n" }))).toMatchObject({ status: "bound", edges: ["renders"], gaps: [] });
  });
});

describe("the line of a plugin that did not finish", () => {
  type Plugin = ImpactFrameworks["plugins"][number];
  const withPlugins = (plugins: Plugin[]) => summaryWith({ plugins });
  const RAN_OUT = "the budget ran out before this plugin ran";
  const stopped: Plugin[] = [
    { id: "django", status: "stopped", reason: RAN_OUT, apps: 0, stoppedBy: "budget" },
    // A summary saved by an older version does not say what stopped it.
    { id: "gin", status: "stopped", reason: RAN_OUT, apps: 0 },
  ];

  it.each([{}, { compact: true }])("is not printed for one the budget stopped (5): %o", (opts) => {
    const block = renderImpactBlock(withPlugins(stopped), opts);
    expect(block).toContain("the 10 s budget ran out");
    expect(block).not.toMatch(/django|gin plugin|did not finish|Framework entries/);
  });

  it.each([{}, { compact: true }])("is still printed for one that broke or that the memory bound stopped (6): %o", (opts) => {
    const block = renderImpactBlock(withPlugins([...stopped, { id: "express", status: "failed", reason: "the express plugin failed: boom", apps: 0 }, { id: "react", status: "stopped", reason: "the heap passed the 1536 MB memory bound before this plugin ran", apps: 0, stoppedBy: "memory" }]), opts);
    expect(block).toContain("The express plugin did not finish (failed)");
    expect(block).toContain("the express plugin failed: boom");
    expect(block).toContain("The react plugin did not finish (stopped)");
    expect(block).not.toMatch(/The (django|gin) plugin/);
  });

  it("follows a real build: the budget's stops are quiet, the memory bound's are said (5, 6)", async () => {
    const root = makeRepo(TS);
    commitAll(root);
    writeFiles(root, { "src/a.ts": "export function a(): number {\n  return 2;\n}\n" });
    const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    const review = { files: change.changedPaths, base: { sha: change.baseSha, files: change.files } };
    const of = async (args: Partial<BuildArgs>) => {
      const graph = await buildGraph({ repoRoot: root, store: null, ...review, ...args });
      return { graph, block: renderImpactBlock(detectImpact(graph, change)) };
    };
    const budget = await of({ budgetMs: 0 });
    expect(status(budget.graph).express).toBe("stopped");
    expect(budget.block).toMatch(/budget ran out/);
    expect(budget.block).not.toMatch(/plugin did not finish/);
    // The heap passes its bound once every file is read.
    let asks = 0;
    const memory = await of({ heapUsed: () => (++asks > 3 ? Number.MAX_SAFE_INTEGER : 0) });
    expect(status(memory.graph).express).toBe("stopped");
    expect(memory.block).toMatch(/The express plugin did not finish \(stopped\)/);
  });
});
