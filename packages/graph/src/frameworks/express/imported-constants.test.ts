// Issue 438: Express imported string constants as mount prefixes and route paths.
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph } from "../../index.js";
import type { Registration } from "../../index.js";

const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "oq-express-const-"));
  dirs.push(root);
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), content);
  }
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "test");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

const PKG = JSON.stringify({ name: "app", private: true, dependencies: { express: "^4.21.2" } });

describe("Express imported path constants (issue 438)", () => {
  it("resolves imported path constants and aliased imports as mount prefixes", async () => {
    const root = makeRepo({
      "package.json": PKG,
      "src/config.ts": `export const PREFIX = "/api";\nexport const USERS = "/users";\n`,
      "src/router.ts": `import express from "express";\nexport const router = express.Router();\nrouter.get("/items", (_req, res) => res.end());\n`,
      "src/app.ts": `import express from "express";\nimport { PREFIX, USERS as U } from "./config.js";\nimport { router } from "./router.js";\nconst app = express();\napp.use(PREFIX, router);\napp.get(U, (_req, res) => res.end());\n`,
    });
    const g = await buildGraph({ repoRoot: root, store: null });
    const routes = (g.frameworks?.entities ?? [])
      .filter((e): e is Registration => e.kind === "registration" && e.plugin === "express")
      .map((r) => `${r.methods.join(",")} ${r.pattern}`)
      .sort();
    const gaps = (g.frameworks?.unknowns ?? []).filter((u) => u.plugin === "express");
    expect(routes).toEqual(["GET /api/items", "GET /users"]);
    expect(gaps).toEqual([]);
  });

  it("keeps dynamic or non-path exported constants as unknown mount paths without leaking text", async () => {
    const root = makeRepo({
      "package.json": PKG,
      "src/config.ts": "export const DYN = `/${process.env.V}`;\nexport const SECRET = \"hunter2-open-sesame\";\nexport let MUTABLE = \"/a\";\nMUTABLE = \"/b\";\n",
      "src/router.ts": `import express from "express";\nexport const router = express.Router();\nrouter.get("/items", (_req, res) => res.end());\n`,
      "src/app.ts": `import express from "express";\nimport { DYN, SECRET, MUTABLE } from "./config.js";\nimport { router } from "./router.js";\nconst app = express();\napp.use(DYN, router);\napp.use(SECRET, router);\napp.use(MUTABLE, router);\n`,
    });
    const g = await buildGraph({ repoRoot: root, store: null });
    const routes = (g.frameworks?.entities ?? [])
      .filter((e): e is Registration => e.kind === "registration" && e.plugin === "express")
      .map((r) => r.pattern);
    expect(routes.every((p) => p === null)).toBe(true);
    expect(JSON.stringify(g.frameworks ?? null)).not.toContain("hunter2-open-sesame");
  });

  it("respects parameter shadowing of an imported constant", async () => {
    const root = makeRepo({
      "package.json": PKG,
      "src/config.ts": `export const PREFIX = "/api";\n`,
      "src/app.ts": `import express from "express";\nimport { PREFIX } from "./config.js";\nconst app = express();\nexport function mount(PREFIX: string) {\n  app.get(PREFIX, (_req, res) => res.end());\n}\n`,
    });
    const g = await buildGraph({ repoRoot: root, store: null });
    const routes = (g.frameworks?.entities ?? [])
      .filter((e): e is Registration => e.kind === "registration" && e.plugin === "express")
      .map((r) => r.pattern);
    const gaps = (g.frameworks?.unknowns ?? []).filter((u) => u.plugin === "express");
    expect(routes).toEqual([]);
    expect(gaps.some((u) => u.cause === "dynamic")).toBe(true);
  });
});
