// A workspace package whose `exports` or `main` names a built file is read
// from its source when a tsconfig says how the one is made from the other.
// Many packages keep `outDir` and `rootDir` out of tsconfig.json, in a build
// config it references (issue #252). Ways it could fail, written before the
// code:
//  1. The build config's outDir and rootDir are not read, so every call
//     through the package's entry is a gap.
//  2. A test config referenced first has an outDir of its own, and the build
//     config after it is never tried.
//  3. The build config's outDir becomes the package's own, and an outDir of
//     "." then excludes every file of the package from its tsconfig: an
//     import its `paths` prove drops from certain to likely.
//  4. A referenced config with no rootDir is not read, though TypeScript
//     gives a referenced project its own folder as the default.
//  5. A reference that names a folder (`./src`) is not read.
//  6. An importer whose own build config references the package is told that
//     no project reference maps it.
//  7. A referenced config whose `extends` cannot be followed is taken to have
//     no rootDir, and the entry is mapped to the wrong folder.
//  8. A config is read again for each reference to it, or one tsconfig may
//     name any number of them, so a crafted file holds the build for minutes.
import { afterAll, describe, expect, it } from "vitest";
import { buildGraph, floorReasons } from "../src/index.js";
import type { Graph } from "../src/index.js";
import { discoverProjects } from "../src/discovery/projects.js";
import { RepoReader } from "../src/safe-fs.js";
import { makeRepo, symbol } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const json = (v: unknown) => `${JSON.stringify(v)}\n`;
const solution = (...paths: string[]) => json({ files: [], include: [], references: paths.map((path) => ({ path })) });

// packages/view, whose entry is `entry`, and packages/app, which calls greet through it.
const workspace = (entry: string, files: Record<string, string>): Record<string, string> => ({
  "package.json": json({ name: "root", private: true, workspaces: ["packages/*"] }),
  "packages/view/package.json": json({ name: "@acme/view", version: "1.0.0", exports: { ".": entry } }),
  "packages/app/package.json": json({ name: "@acme/app", version: "1.0.0", dependencies: { "@acme/view": "workspace:*" } }),
  "packages/app/src/main.ts": 'import { greet } from "@acme/view";\nexport function start(): string {\n  return greet("world");\n}\n',
  ...files,
});
const GREET = "export function greet(name: string): string {\n  return name;\n}\n";

// "file:line tier rule" of each call into greet, declared in `file`.
async function callsOf(files: Record<string, string>, file: string): Promise<{ graph: Graph; calls: string[]; notes: (string | null)[] }> {
  const graph = await buildGraph({ repoRoot: makeRepo(files), store: null });
  const sites = (graph.in.get(symbol(graph, file, "greet")) ?? []).filter((e) => e.kind === "calls").flatMap((e) => e.sites);
  return { graph, calls: sites.map((s) => `${s.file}:${s.line} ${s.tier}`).sort(), notes: sites.map((s) => s.note) };
}

describe("a built entry and the config that builds it", () => {
  it("follows outDir and rootDir of a referenced build config (1)", async () => {
    const { calls, notes } = await callsOf(
      workspace("./entry.js", {
        "packages/view/tsconfig.json": solution("./tsconfig.build.json"),
        "packages/view/tsconfig.build.json": json({ compilerOptions: { composite: true, outDir: ".", rootDir: "." } }),
        "packages/view/entry.ts": GREET,
      }),
      "packages/view/entry.ts",
    );
    expect(calls).toEqual(["packages/app/src/main.ts:3 likely"]);
    expect(notes[0]).toContain("packages/view/entry.js");
  });

  it("tries each referenced config, not only the first with an outDir (2)", async () => {
    const { calls } = await callsOf(
      workspace("./build-out/entry.js", {
        "packages/view/tsconfig.json": solution("./tsconfig.spec.json", "./tsconfig.lib.json"),
        "packages/view/tsconfig.spec.json": json({ compilerOptions: { outDir: "./spec-out", rootDir: "./code" } }),
        "packages/view/tsconfig.lib.json": json({ compilerOptions: { outDir: "./build-out", rootDir: "./code" } }),
        "packages/view/code/entry.ts": GREET,
      }),
      "packages/view/code/entry.ts",
    );
    expect(calls).toEqual(["packages/app/src/main.ts:3 likely"]);
  });

  it("leaves the package's own files in its tsconfig when the build writes beside them (3)", async () => {
    const { calls } = await callsOf(
      workspace("./entry.js", {
        "packages/view/tsconfig.json": json({ compilerOptions: { paths: { "~/*": ["./*"] } }, references: [{ path: "./tsconfig.build.json" }] }),
        "packages/view/tsconfig.build.json": json({ compilerOptions: { outDir: ".", rootDir: "." } }),
        "packages/view/entry.ts": GREET,
        "packages/view/parts/inner.ts": 'import { greet } from "~/entry";\nexport const hello = () => greet("inner");\n',
      }),
      "packages/view/entry.ts",
    );
    expect(calls).toEqual(["packages/app/src/main.ts:3 likely", "packages/view/parts/inner.ts:2 certain"]);
  });

  it("takes the folder of a referenced config as its rootDir when it sets none (4)", async () => {
    const { calls } = await callsOf(
      workspace("./dist/code/entry.js", {
        "packages/view/tsconfig.json": solution("./tsconfig.build.json"),
        "packages/view/tsconfig.build.json": json({ compilerOptions: { composite: true, outDir: "./dist" } }),
        "packages/view/code/entry.ts": GREET,
      }),
      "packages/view/code/entry.ts",
    );
    expect(calls).toEqual(["packages/app/src/main.ts:3 likely"]);
  });

  it("reads a reference that names a folder (5)", async () => {
    const { calls } = await callsOf(
      workspace("./build-out/entry.js", {
        "packages/view/tsconfig.json": solution("./code"),
        "packages/view/code/tsconfig.json": json({ compilerOptions: { outDir: "../build-out", rootDir: "." } }),
        "packages/view/code/entry.ts": GREET,
      }),
      "packages/view/code/entry.ts",
    );
    expect(calls).toEqual(["packages/app/src/main.ts:3 likely"]);
  });

  it("is certain when the importer's own build config references the package (6)", async () => {
    const files = workspace("./entry.js", {
      "packages/view/tsconfig.json": solution("./tsconfig.build.json"),
      "packages/view/tsconfig.build.json": json({ compilerOptions: { outDir: ".", rootDir: "." } }),
      "packages/view/entry.ts": GREET,
      "packages/app/tsconfig.json": solution("./tsconfig.build.json"),
      "packages/app/tsconfig.build.json": json({ compilerOptions: { outDir: "./dist", rootDir: "." }, exclude: ["**/*.spec.ts"], references: [{ path: "../view/tsconfig.build.json" }] }),
      // Left out of the build config: nothing says this file is built against the package.
      "packages/app/src/main.spec.ts": 'import { greet } from "@acme/view";\ngreet("spec");\n',
    });
    const { calls } = await callsOf(files, "packages/view/entry.ts");
    expect(calls).toEqual(["packages/app/src/main.spec.ts:2 likely", "packages/app/src/main.ts:3 certain"]);
  });

  it("does not guess a rootDir for a referenced config it could not read whole (7)", async () => {
    const { graph, calls } = await callsOf(
      workspace("./dist/entry.js", {
        "packages/view/tsconfig.json": solution("./tsconfig.build.json"),
        "packages/view/tsconfig.build.json": json({ extends: "./missing.json", compilerOptions: { outDir: "./dist" } }),
        "packages/view/entry.ts": GREET,
        "packages/view/code/entry.ts": GREET,
      }),
      "packages/view/entry.ts",
    );
    expect(calls).toEqual([]);
    expect(graph.unknowns.some((u) => u.file === "packages/app/src/main.ts" && u.cause === "unsupported-rule")).toBe(true);
  });

  it("reads a config once however often it is referenced, and at most 64 for one tsconfig (8)", () => {
    const many = Array.from({ length: 100 }, (_, i) => `packages/many/tsconfig.b${i}.json`);
    const files: Record<string, string> = {
      "tsconfig.json": solution("./packages/view/tsconfig.build.json"),
      "packages/view/tsconfig.json": solution(...Array.from({ length: 50 }, () => "./tsconfig.build.json")),
      "packages/view/tsconfig.build.json": json({ compilerOptions: { outDir: "./dist" } }),
      "packages/many/tsconfig.json": solution(...many.map((f) => `./${f.split("/")[2]}`)),
      ...Object.fromEntries(many.map((f) => [f, json({ compilerOptions: { outDir: "./dist" } })])),
    };
    const reads: string[] = [];
    class Counted extends RepoReader {
      override read(path: string, max: number): string | null {
        reads.push(path);
        return super.read(path, max);
      }
    }
    const model = discoverProjects(Object.keys(files), new Counted(makeRepo(files)));
    expect(reads.filter((p) => p === "packages/view/tsconfig.build.json")).toHaveLength(1);
    expect(model.tsconfigs.get("packages/view")?.builds.map((b) => b.file)).toEqual(["packages/view/tsconfig.build.json"]);
    expect(model.tsconfigs.get("packages/many")?.builds).toHaveLength(64);
  });

  it("says a caller may be missing when the config that maps the entry is past the 64 it reads (9)", async () => {
    const at = async (before: number) => {
      const others = Array.from({ length: before }, (_, i) => `tsconfig.b${i}.json`);
      const { graph, calls } = await callsOf(
        workspace("./dist/entry.js", {
          "packages/view/tsconfig.json": solution(...others.map((f) => `./${f}`), "./tsconfig.build.json"),
          ...Object.fromEntries(others.map((f) => [`packages/view/${f}`, json({ compilerOptions: { outDir: "./other", rootDir: "./other-code" } })])),
          "packages/view/tsconfig.build.json": json({ compilerOptions: { outDir: "./dist", rootDir: "./code" } }),
          "packages/view/code/entry.ts": GREET,
        }),
        "packages/view/code/entry.ts",
      );
      const file = "packages/view/code/entry.ts";
      return { calls, reasons: floorReasons(graph, { id: symbol(graph, file, "greet"), name: "greet", file }, new Set()).join(" ") };
    };
    const last = await at(63);
    expect(last.calls).toEqual(["packages/app/src/main.ts:3 likely"]);
    expect(last.reasons).not.toContain("could not be bound");
    const past = await at(64);
    expect(past.calls).toEqual([]);
    expect(past.reasons).toContain("1 call named `greet` in the repository could not be bound");
  });
});
