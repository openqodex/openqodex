// Issue 652: a mount prefix another file exports as its default, or as a
// member of module.exports, was taken for middleware, so the route was listed
// without its prefix and with no unknown. Ways it could fail, written before
// the code: the prefix is dropped for `export default`, for a member of
// `module.exports = { n }` read with a destructured require, or for
// `module.exports` itself; the named export stops working; a prefix the graph
// cannot read (computed, or not a path) lists the bare route as certain, or
// keeps the text of the string.
import { afterAll, describe, expect, it } from "vitest";
import { buildGraph } from "../src/index.js";
import type { Registration } from "../src/index.js";
import { commitAll, makeRepo } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const PKG = JSON.stringify({ name: "app", private: true, dependencies: { express: "^4.21.2" } });
const esRouter = `import { Router } from "express";\nexport const router = Router();\nrouter.get("/a", (_req, res) => res.end());\n`;
const cjsRouter = `const { Router } = require("express");\nconst router = Router();\nrouter.get("/a", (_req, res) => res.end());\nmodule.exports = { router };\n`;
const esApp = (read: string) => `import express from "express";\n${read}\nimport { router } from "./r";\nconst app = express();\napp.use(prefix, router);\n`;
const cjsApp = (read: string) => `const express = require("express");\n${read}\nconst { router } = require("./r");\nconst app = express();\napp.use(prefix, router);\n`;

const es = (config: string, read: string) => ({ "package.json": PKG, "config.ts": config, "r.ts": esRouter, "app.ts": esApp(read) });
const cjs = (config: string, read: string) => ({ "package.json": PKG, "config.js": config, "r.js": cjsRouter, "app.js": cjsApp(read) });

async function read(files: Record<string, string>) {
  const root = makeRepo(files);
  commitAll(root);
  const graph = await buildGraph({ repoRoot: root, store: null });
  return {
    patterns: (graph.frameworks?.entities ?? [])
      .filter((e): e is Registration => e.kind === "registration" && e.plugin === "express")
      .map((r) => r.pattern),
    gaps: (graph.frameworks?.unknowns ?? []).filter((u) => u.plugin === "express"),
    text: JSON.stringify(graph.frameworks ?? null),
  };
}

describe("a mount prefix exported by another file (issue 652)", () => {
  const followed: [string, Record<string, string>][] = [
    ["export default of a path", es(`export default "/z";\n`, `import prefix from "./config";`)],
    ["a member of module.exports read with a destructured require", cjs(`module.exports = { prefix: "/z" };\n`, `const { prefix } = require("./config");`)],
    ["module.exports of a path", cjs(`module.exports = "/z";\n`, `const prefix = require("./config");`)],
    ["control: a named export of a path", es(`export const prefix = "/z";\n`, `import { prefix } from "./config";`)],
  ];
  it.each(followed)("puts the route under the prefix: %s", async (_name, files) => {
    const a = await read(files);
    expect(a.patterns).toEqual(["/z/a"]);
    expect(a.gaps).toEqual([]);
  });

  const unreadable: [string, Record<string, string>][] = [
    ["export default of a computed string", es("export default `/${process.env.TENANT}`;\n", `import prefix from "./config";`)],
    ["export default of a string that is not a path", es(`export default "hunter2-open-sesame";\n`, `import prefix from "./config";`)],
    ["a computed member of module.exports", cjs("module.exports = { prefix: `/${process.env.TENANT}` };\n", `const { prefix } = require("./config");`)],
    ["a computed module.exports", cjs("module.exports = `/${process.env.TENANT}`;\n", `const prefix = require("./config");`)],
  ];
  it.each(unreadable)("says the mount path is not known: %s", async (_name, files) => {
    const a = await read(files);
    expect(a.patterns).toEqual([null]);
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
    expect(a.text).not.toContain("hunter2-open-sesame");
  });

  // Review of pull request 654: a spread may overwrite a member inside a
  // parenthesized object too, and a destructured `default` is a property of
  // module.exports, not module.exports itself.
  const overwritten = (given: string) => `const other = { prefix: "/w" };\nmodule.exports = ${given};\n`;
  const prefixRead = `const { prefix } = require("./config");`;
  const defaultRead = `const { default: prefix } = require("./config");`;

  const notCertain: [string, Record<string, string>][] = [
    ["control: a spread after the member", cjs(overwritten(`{ prefix: "/z", ...other }`), prefixRead)],
    ["a spread after the member, in a parenthesized object", cjs(overwritten(`({ prefix: "/z", ...other })`), prefixRead)],
  ];
  it.each(notCertain)("does not list an overwritten prefix as certain: %s", async (_name, files) => {
    const a = await read(files);
    expect(a.patterns).not.toContain("/z/a");
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
  });

  const byDefault: [string, Record<string, string>][] = [
    ["a property named default of module.exports", cjs(`module.exports = { default: "/z" };\n`, defaultRead)],
    ["control: module.exports.default written on its own", cjs(`module.exports.default = "/z";\n`, defaultRead)],
  ];
  it.each(byDefault)("puts the route under a destructured default: %s", async (_name, files) => {
    const a = await read(files);
    expect(a.patterns).toEqual(["/z/a"]);
    expect(a.gaps).toEqual([]);
  });

  it("does not take module.exports itself for its default property", async () => {
    const a = await read(cjs(`module.exports = "/z";\n`, defaultRead));
    expect(a.patterns).not.toContain("/z/a");
  });

  // Second review of pull request 654: `module.exports.default = x` writes a
  // property of the object `module.exports` holds, it does not replace it.
  const bothWrites = `module.exports = {};
module.exports.default = "/z";
`;

  it("puts the route under a default written after module.exports", async () => {
    const a = await read(cjs(bothWrites, defaultRead));
    expect(a.patterns).toEqual(["/z/a"]);
    expect(a.gaps).toEqual([]);
  });

  const notRead: [string, string][] = [
    ["module.exports.default written before module.exports is replaced", `module.exports.default = "/z";
module.exports = {};
`],
    ["exports.default written after module.exports is replaced", `module.exports = {};
exports.default = "/z";
`],
  ];
  it.each(notRead)("does not read a default that module.exports does not hold: %s", async (_name, config) => {
    const a = await read(cjs(config, defaultRead));
    expect(a.patterns).not.toContain("/z/a");
  });

  const wholeObject: [string, string][] = [
    ["module.exports.default", `module.exports.default = "/z";
`],
    ["exports.default", `exports.default = "/z";
`],
  ];
  it.each(wholeObject)("does not take the exports object for its default property: %s", async (_name, config) => {
    const a = await read(cjs(config, `const prefix = require("./config");`));
    expect(a.patterns).not.toContain("/z/a");
    expect(a.gaps.length).toBeGreaterThan(0);
  });

  // Third review of pull request 654: a write below `module.exports.default`
  // is not the default, and an override that may not run proves no prefix.
  it("does not take a write below module.exports.default for the default", async () => {
    const config = `function mw(_req, _res, next) {
  next();
}
module.exports = { default: mw };
module.exports.default.sub = "/z";
`;
    const a = await read(cjs(config, defaultRead));
    expect(a.patterns).not.toContain("/z/a");
  });

  const mayNotRun: [string, string][] = [
    ["inside an if", `if (process.env.TENANT) module.exports.default = "/z";
`],
    ["inside a function", `function rename() {
  module.exports.default = "/z";
}
if (process.env.TENANT) rename();
`],
  ];
  it.each(mayNotRun)("lists neither prefix as certain when the override may not run: %s", async (_name, override) => {
    const a = await read(cjs(`module.exports = { default: "/w" };\n${override}`, defaultRead));
    expect(a.patterns).not.toContain("/z/a");
    expect(a.patterns).not.toContain("/w/a");
    expect(a.gaps.length).toBeGreaterThan(0);
  });

  it("control: puts the route under a default overwritten by the file itself", async () => {
    const a = await read(cjs(`module.exports = { default: "/w" };\nmodule.exports.default = "/z";\n`, defaultRead));
    expect(a.patterns).toEqual(["/z/a"]);
    expect(a.gaps).toEqual([]);
  });

  // Conditional CommonJS writes of a prefix (not a top-level statement) must
  // never give a certain prefix.
  const conditionalWrite: [string, Record<string, string>][] = [
    ["if around module.exports.default", cjs(`if (process.env.T) module.exports.default = "/z";\n`, defaultRead)],
    ["if around module.exports.prefix", cjs(`if (process.env.T) module.exports.prefix = "/z";\n`, prefixRead)],
    ["if around exports.prefix", cjs(`if (process.env.T) exports.prefix = "/z";\n`, prefixRead)],
    ["if around module.exports", cjs(`if (process.env.T) module.exports = "/z";\n`, `const prefix = require("./config");`)],
    ["if around module.exports object", cjs(`if (process.env.T) module.exports = { prefix: "/z" };\n`, prefixRead)],
    ["function around module.exports.prefix", cjs(`function set() {\n  module.exports.prefix = "/z";\n}\nif (process.env.T) set();\n`, prefixRead)],
    ["loop around module.exports.prefix", cjs(`for (let i = 0; i < 1; i++) module.exports.prefix = "/z";\n`, prefixRead)],
    ["try around module.exports.prefix", cjs(`try {\n  module.exports.prefix = "/z";\n} catch {}\n`, prefixRead)],
    ["short-circuit around module.exports.prefix", cjs(`process.env.T && (module.exports.prefix = "/z");\n`, prefixRead)],
  ];
  it.each(conditionalWrite)("does not give a certain prefix when the CommonJS write may not run: %s", async (_name, files) => {
    const a = await read(files);
    expect(a.patterns).not.toContain("/z/a");
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
  });

  const accessorOrMethod: [string, Record<string, string>][] = [
    ["accessor named default", cjs(`module.exports = { get default() { return "/w"; }, set default(_v) {} };\nmodule.exports.default = "/z";\n`, defaultRead)],
    ["method named default", cjs(`module.exports = { default() { return "/w"; } };\nmodule.exports.default = "/z";\n`, defaultRead)],
    ["accessor named prefix", cjs(`module.exports = { get prefix() { return "/w"; }, set prefix(_v) {} };\nmodule.exports.prefix = "/z";\n`, prefixRead)],
  ];
  it.each(accessorOrMethod)("does not give a certain prefix when the object holds an accessor or method of that name: %s", async (_name, files) => {
    const a = await read(files);
    expect(a.patterns).not.toContain("/z/a");
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
  });

  it("keeps a named prefix when module.exports.default is written after the object", async () => {
    const a = await read(cjs(`module.exports = { prefix: "/z" };\nmodule.exports.default = function () {};\n`, prefixRead));
    expect(a.patterns).toEqual(["/z/a"]);
    expect(a.gaps).toEqual([]);
  });

  // Round 1 review fixes: CommonJS exports via a local const, deep paths,
  // subscript writes, and augmented assignments.
  const constRef: [string, Record<string, string>][] = [
    ["shorthand member of module.exports", cjs(`const PREFIX = "/z";\nmodule.exports = { PREFIX };\n`, `const { PREFIX: prefix } = require("./config");`)],
    ["module.exports assigned a const", cjs(`const PREFIX = "/z";\nmodule.exports = PREFIX;\n`, `const prefix = require("./config");`)],
    ["exports member assigned a const", cjs(`const PREFIX = "/z";\nexports.PREFIX = PREFIX;\n`, `const { PREFIX: prefix } = require("./config");`)],
    ["named member of module.exports assigned a const", cjs(`const PREFIX = "/z";\nmodule.exports = { prefix: PREFIX };\n`, prefixRead)],
  ];
  it.each(constRef)("follows a CommonJS export referencing a top-level const string: %s", async (_name, files) => {
    const a = await read(files);
    expect(a.patterns).toEqual(["/z/a"]);
    expect(a.gaps).toEqual([]);
  });

  it("reports a dynamic mount path when a CommonJS exported const holds a computed string", async () => {
    const a = await read(cjs("const PREFIX = `/${process.env.TENANT}`;\nmodule.exports = { PREFIX };\n", `const { PREFIX: prefix } = require("./config");`));
    expect(a.patterns).toEqual([null]);
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
  });

  it("does not add a mount gap when a CommonJS exported const holds middleware", async () => {
    const a = await read(cjs(`const auth = (_req, _res, next) => next();\nmodule.exports = { auth };\n`, `const { auth: prefix } = require("./config");`));
    expect(a.patterns).toEqual(["/a"]);
    expect(a.gaps.filter((g) => g.affects.includes("mounts"))).toEqual([]);
  });

  it("ignores a module.exports write deeper than one member", async () => {
    const a = await read(cjs(`module.exports.auth.path = "/login";\n`, `const { auth: prefix } = require("./config");`));
    expect(a.patterns).not.toContain("/login/a");
  });

  const subscriptWrite: [string, Record<string, string>][] = [
    ["module.exports static subscript after object", cjs(`module.exports = { prefix: "/z" };\nmodule.exports["prefix"] = "/w";\n`, prefixRead)],
    ["exports static subscript after object", cjs(`module.exports = { prefix: "/z" };\nexports["prefix"] = "/w";\n`, prefixRead)],
    ["exports static subscript after dotted write", cjs(`exports.prefix = "/z";\nexports["prefix"] = "/w";\n`, prefixRead)],
    ["module.exports computed subscript after object", cjs(`const k = process.env.K;\nmodule.exports = { prefix: "/z" };\nmodule.exports[k] = "/w";\n`, prefixRead)],
    ["exports computed subscript after dotted write", cjs(`const k = process.env.K;\nexports.prefix = "/z";\nexports[k] = "/w";\n`, prefixRead)],
  ];
  it.each(subscriptWrite)("does not list a prefix as certain after a subscript write: %s", async (_name, files) => {
    const a = await read(files);
    expect(a.patterns).not.toContain("/z/a");
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
  });

  it("reads a standalone static subscript export like the dotted form", async () => {
    const a = await read(cjs(`module.exports["prefix"] = "/z";\n`, prefixRead));
    expect(a.patterns).toEqual(["/z/a"]);
    expect(a.gaps).toEqual([]);
  });

  const augmentedWrite: [string, Record<string, string>][] = [
    ["exports.prefix +=", cjs(`exports.prefix = "/z";\nexports.prefix += "/v1";\n`, prefixRead)],
    ["module.exports.prefix += after object", cjs(`module.exports = { prefix: "/z" };\nmodule.exports.prefix += "/v1";\n`, prefixRead)],
    ["module.exports.default += after object", cjs(`module.exports = { default: "/z" };\nmodule.exports.default += "/v1";\n`, defaultRead)],
  ];
  it.each(augmentedWrite)("does not list a prefix as certain after an augmented write: %s", async (_name, files) => {
    const a = await read(files);
    expect(a.patterns).not.toContain("/z/a");
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
  });

  // Issue 451 remaining Express edge cases: ESM importing from CJS with
  // conditional or mutable bindings, and top-level for-of / catch shadowing
  // process or String.
  it("treats a conditional CJS module.exports string as a dynamic default prefix from ESM", async () => {
    const a = await read({
      "package.json": PKG,
      "config.js": `const x = "/z";\nif (process.env.T) module.exports = x;\n`,
      "r.ts": esRouter,
      "app.ts": esApp(`import prefix from "./config";`),
    });
    expect(a.patterns).not.toContain("/z/a");
    expect(a.patterns).not.toContain("/a");
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
  });

  const esmMutableOrConditionalCjs: [string, string][] = [
    ["mutable let exported by CJS object and reassigned", `let prefix = "/z";\nmodule.exports = { prefix };\nprefix = "/w";\n`],
    ["uninitialized let exported by CJS object and assigned later", `let prefix;\nmodule.exports = { prefix };\nprefix = "/z";\n`],
    ["conditional CJS object export of const", `const prefix = "/z";\nif (process.env.T) module.exports = { prefix };\n`],
  ];
  it.each(esmMutableOrConditionalCjs)("treats a mutable or conditional CJS named string export imported in ESM as a dynamic mount prefix: %s", async (_name, config) => {
    const a = await read({
      "package.json": PKG,
      "config.js": config,
      "r.ts": esRouter,
      "app.ts": esApp(`import { prefix } from "./config";`),
    });
    expect(a.patterns).not.toContain("/z/a");
    expect(a.patterns).not.toContain("/a");
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
  });

  it("keeps an outer module const prefix when a block-scoped for-of loop reuses the same name", async () => {
    const a = await read({
      "package.json": PKG,
      "r.ts": esRouter,
      "app.ts": [
        `import express from "express";`,
        `import { router } from "./r";`,
        `const app = express();`,
        `const prefix = "/api";`,
        `for (const prefix of ["/other"]) {`,
        `  void prefix;`,
        `}`,
        `app.use(prefix, router);`,
        "",
      ].join("\n"),
    });
    expect(a.patterns).toEqual(["/api/a"]);
    expect(a.gaps.filter((g) => g.affects.includes("mounts"))).toEqual([]);
  });

  it("records a write when a for-of loop assigns an existing variable without a declaration keyword", async () => {
    const a = await read({
      "package.json": PKG,
      "r.ts": esRouter,
      "app.ts": [
        `import express from "express";`,
        `import { router } from "./r";`,
        `const app = express();`,
        `let prefix = "/a";`,
        `for (prefix of ["/b", "/c"]) {`,
        `  app.use(prefix, router);`,
        `}`,
        "",
      ].join("\n"),
    });
    expect(a.patterns).not.toContain("/a/a");
    expect(a.gaps.map((g) => g.cause)).toContain("dynamic");
  });

  it("does not treat top-level for-of binding of process as global process.env", async () => {
    const a = await read({
      "package.json": PKG,
      "r.ts": esRouter,
      "app.ts": [
        `import express from "express";`,
        `import { router } from "./r";`,
        `const app = express();`,
        `const xs = [{ env: { X: (_req: unknown, _res: unknown, next: () => void) => next() } }];`,
        `for (const process of xs) {`,
        `  app.use(process.env.X, router);`,
        `}`,
        "",
      ].join("\n"),
    });
    expect(a.patterns).toEqual(["/a"]);
    expect(a.gaps.filter((g) => g.affects.includes("mounts"))).toEqual([]);
  });

  it("does not treat top-level catch binding of String as global String()", async () => {
    const a = await read({
      "package.json": PKG,
      "r.ts": esRouter,
      "app.ts": [
        `import express from "express";`,
        `import { router } from "./r";`,
        `const app = express();`,
        `try {`,
        `  throw new Error("x");`,
        `} catch (String) {`,
        `  app.use((String as (x: unknown) => unknown)(router), router);`,
        `}`,
        "",
      ].join("\n"),
    });
    expect(a.patterns).toEqual(["/a"]);
    expect(a.gaps.filter((g) => g.affects.includes("mounts"))).toEqual([]);
  });
});
