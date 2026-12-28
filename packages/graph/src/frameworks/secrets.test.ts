// The framework plugins cache their facts beside the language facts under
// .openqodex/graph, and every plugin reads every file of its language. A
// string literal is kept in those facts only where a plugin reads it (a
// route path, a prefix, a method, a request target's path, a constant one
// of those names), so a secret written anywhere else in the code, such as
// an API key, a client's argument, a header, a URL's user or query, a
// decorator's argument or a test's title, is never copied into the graph
// folder: not into a facts file, not into a kept build's framework data
// (index/frameworks.json), and not into the packet or the graph block of a
// review's brief. The constants the routes are built from still resolve.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact, extractFacts, openStore, renderImpactBlock } from "../index.js";
import { writePacket } from "../review/packet.js";
import type { Graph, Registration } from "../index.js";

const S = `sk_live_${randomBytes(16).toString("hex")}`;

const files: Record<string, string> = {
  "py/pyproject.toml": '[project]\nname = "py"\nversion = "0.1.0"\ndependencies = ["fastapi>=0.115"]\n',
  "py/app/__init__.py": "",
  "py/app/main.py": `import os

import requests
from fastapi import FastAPI
from fastapi.testclient import TestClient

app = FastAPI(title="${S}")
API_KEY = "${S}"
billing = Billing("${S}", region="eu")
TOKEN = os.environ.get("TOKEN", "${S}")
PREFIX = "/items"
URL = "https://user:${S}@api.example.com/items?key=${S}"
VERSION = "v1"
BOT_TOKEN = "${S}"


@app.get(PREFIX, summary="${S}")
def items():
    return []


@app.get("/guarded")
@guard("${S}")
def guarded():
    return 1


@app.get("/" + VERSION + "/users")
def users():
    return []


def notify():
    requests.post("https://hooks.example.com/x?key=${S}", headers={"Authorization": "${S}"})
    requests.get("https://api.telegram.org/bot" + BOT_TOKEN + "/getMe")


def test_items():
    client = TestClient(app)
    client.get(URL)
`,
  "js/package.json": JSON.stringify({ name: "js", private: true, dependencies: { express: "^4.21.2", supertest: "^7.1.0" }, devDependencies: { vitest: "^3.2.4" } }),
  "js/src/server.js": `const express = require("express");
const API_KEY = "${S}";
const stripe = new Stripe("${S}");
const PATH = "/x";
const VERSION = "v1";
const BOT_TOKEN = "${S}";
const app = express();
app.get(\`/\${VERSION}/users\`, (req, res) => res.end());
axios.get("https://api.telegram.org/bot" + BOT_TOKEN + "/getMe");
app.use(basicAuth({ users: { admin: "${S}" } }));
app.get(PATH, (req, res) => res.send("${S}"));
axios.get("https://user:${S}@api.example.com/v1?key=${S}", { headers: { Authorization: "${S}" } });
module.exports = { app, key: "${S}" };
`,
  "js/src/server.test.js": `const request = require("supertest");
const { it } = require("vitest");
const { app } = require("./server.js");
it("${S}", async () => {
  await request(app).get("/x?token=${S}");
});
`,
  "go/go.mod": "module example.com/svc\n\ngo 1.22\n",
  "go/main.go": `package main

import "net/http"

const apiKey = "${S}"
const path = "/x"
const version = "v1"
const botToken = "${S}"

var token = "${S}"

func h(w http.ResponseWriter, r *http.Request) {}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc(path, h)
	mux.HandleFunc("/"+version+"/users", h)
	bot, _ := http.NewRequest("GET", "https://api.telegram.org/bot"+botToken+"/getMe", nil)
	_ = bot
	mux.Handle("/y", auth("${S}", http.HandlerFunc(h)))
	req, _ := http.NewRequest("GET", "https://user:${S}@api.example.com/v1?key=${S}", nil)
	_ = req
	http.ListenAndServe(":8080", mux)
}
`,
  "web/package.json": JSON.stringify({ name: "web", private: true, dependencies: { next: "^15.1.6", react: "^19.0.0" }, devDependencies: { "@testing-library/react": "^16.0.0", vitest: "^3.2.4" } }),
  "web/app/page.tsx": `const KEY = "${S}";\nexport default function Page() {\n  return <div data-key="${S}">{KEY}</div>;\n}\n`,
  "web/middleware.ts": `"${S}";\nexport function middleware() {\n  return undefined;\n}\nexport const config = { matcher: ["/dashboard/:path*", "${S}"] };\n`,
  "web/app/page.test.tsx": `import { render } from "@testing-library/react";\nimport { it } from "vitest";\nimport Page from "./page";\nit("${S}", () => {\n  render(<Page />);\n});\n`,
  // Issue 453: unclosed strings containing a key in TS, Python, Go, and Ruby symbol send.
  "js/src/broken-secret.ts": `const k = \`${S}\nexport function ok() { return 1; }\n`,
  "js/src/exported-secret.ts": `export const SECRET_EXPORT = "${S}";\nexport const PLAIN_WORD = "hunter2-open-sesame";\n`,
  "py/app/broken_secret.py": `x = "${S}\n`,
  "go/broken_secret.go": `package main\nvar k = '${S}\n`,
  "go/sibling_secret.go": `package main\nconst siblingKey = "${S}"\nconst siblingWord = "hunter2-open-sesame"\n`,
  "rb/secret_send.rb": `def run(obj)\n  obj.send(:${S})\n  [1].each(&:${S})\nend\n`,
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

describe("the framework plugins on a repository with a secret written in many places", () => {
  let root: string;
  let home: string;
  let graph: Graph;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "oq-fw-secrets-"));
    home = mkdtempSync(join(tmpdir(), "oq-fw-secrets-home-"));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const opened = await openStore(root, { home });
    if (!opened.ok) throw new Error(opened.reason);
    // Kept with its index, as a build over the five-second line is, so its framework data is written too.
    graph = await buildGraph({ repoRoot: root, store: opened.store, mode: "retained" });
  }, 120_000);
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("copies the secret into no file of the graph folder", () => {
    // Each file that holds it, with the JSON paths that hold it, so a failure names the fact.
    const holding = (o: unknown, at: string, out: string[]): string[] => {
      if (typeof o === "string" && o.includes(S)) out.push(at || "(the whole file)");
      else if (Array.isArray(o)) o.forEach((x, i) => holding(x, `${at}[${i}]`, out));
      else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) holding(v, `${at}.${k}`, out);
      return out;
    };
    const leaks = walk(join(root, ".openqodex"))
      .map((f) => ({ f, text: readFileSync(f, "utf8") }))
      .filter((x) => x.text.includes(S))
      .map((x) => {
        let parsed: unknown = x.text;
        try {
          parsed = JSON.parse(x.text);
        } catch {
          // Not JSON: the file as a whole.
        }
        return `${x.f.slice(root.length + 1)}: ${holding(parsed, "", []).join(" ")}`;
      });
    expect(leaks).toEqual([]);
    expect(walk(join(root, ".openqodex")).some((f) => f.endsWith("frameworks.json")), "the build kept no framework data").toBe(true);
  });

  it("still builds each route from the constants its path names, a later piece such as a version included", () => {
    const patterns = (plugin: string) =>
      (graph.frameworks?.entities ?? [])
        .filter((e): e is Registration => e.kind === "registration" && e.plugin === plugin)
        .map((r) => r.pattern)
        .sort();
    expect(patterns("fastapi")).toEqual(["/guarded", "/items", "/v1/users"]);
    expect(patterns("express")).toEqual(["/v1/users", "/x"]);
    expect(patterns("go-http")).toEqual(["/v1/users", "/x", "/y"]);
  });

  it("puts the key in no packet file and no line of the brief's graph block for a change the scanners find no key in", async () => {
    // A change to a file with no key in each project: nothing redacts the key elsewhere.
    for (const [path, body] of [["py/app/extra.py", "def extra():\n    return 1\n"], ["js/src/extra.js", "export function extra() {\n  return 1;\n}\n"], ["go/extra.go", "package main\n\nfunc extra() int {\n\treturn 1\n}\n"], ["web/app/extra.ts", "export function extra(): number {\n  return 1;\n}\n"]] as const) writeFileSync(join(root, path), body);
    const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    const g = await buildGraph({ repoRoot: root, store: null, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
    const impact = detectImpact(g, change);
    const packet = await writePacket({ root, repoRoot: root, graph: g, impact, baseSha: change.baseSha, secrets: [] });
    expect(packet.files.length).toBeGreaterThan(0);
    expect(walk(join(root, packet.dir)).filter((f) => readFileSync(f, "utf8").includes(S)).map((f) => f.slice(root.length + 1))).toEqual([]);
    expect(renderImpactBlock(impact).includes(S)).toBe(false);
    expect(JSON.stringify(g.frameworks ?? null).includes(S)).toBe(false);
  });

  it("scrubs key-shaped text in files with unread syntax regions while keeping clean identifiers intact (issue 453)", async () => {
    const samples: [Parameters<typeof extractFacts>[0], string][] = [
      ["typescript", `const k = \`${S}\n`],
      ["python", `k = "${S}\n`],
      ["python", `f(k="${S}\n)`],
      ["go", `package p\nvar k = '${S}\n`],
      ["ruby", `obj.send(:${S})\nitems.each(&:${S})\n`],
    ];
    for (const [lang, src] of samples) {
      const facts = await extractFacts(lang, src);
      expect(facts, lang).not.toBeNull();
      expect(JSON.stringify(facts), lang).not.toContain(S);
    }

    // Clean file defining and calling a long identifier with digits keeps both names.
    const clean = await extractFacts("typescript", `export function handleOAuth2CallbackV2() { return 1; }\nexport function run() { return handleOAuth2CallbackV2(); }\n`);
    expect(clean?.defs.map((d) => d.name)).toContain("handleOAuth2CallbackV2");
    expect(clean?.calls.map((c) => c.name)).toContain("handleOAuth2CallbackV2");

    // Clean identifier on another line in a file with a syntax error stays intact.
    const mixed = await extractFacts("typescript", `export function base64ToArrayBuffer() { return 1; }\nconst broken = "${S}\n`);
    expect(JSON.stringify(mixed)).not.toContain(S);
    expect(mixed?.defs.map((d) => d.name)).toContain("base64ToArrayBuffer");
  });

  it("scrubs a key from the facts that carry no line, or the line where their definition starts (issue 453)", async () => {
    const samples: [Parameters<typeof extractFacts>[0], string][] = [
      ["typescript", `export let ${S} = "abc\n;\nfunction f( {\n`],
      ["typescript", `export class A {\n  ok = 1;\n  ${S}: Foo = "abc\n  ;\n}\n`],
      ["typescript", `export function f(\n  a: string,\n  ${S}: Foo = "abc\n  b: Bar,\n) {\n  return a;\n}\n`],
      ["python", `class A:\n    ok: Foo = 1\n    ${S}: Foo = "abc\n    def m(self):\n        return 1\n`],
      // The same key in a whole string or a comment elsewhere in the file spares nothing.
      ["typescript", `const a = "${S}"; // ${S}\nuse("${S}");\nexport class A {\n  ok = 1;\n  ${S}: Foo = "abc\n  ;\n}\n`],
      ["python", `KEY = "${S}"\nclass A:\n    ok: Foo = 1\n    ${S}: Foo = "abc\n    def m(self):\n        return 1\n`],
    ];
    for (const [lang, src] of samples) {
      const facts = await extractFacts(lang, src);
      expect(facts?.unread?.length, src).toBeGreaterThan(0);
      expect(JSON.stringify(facts), src).not.toContain(S);
    }

    // A name the broken line only calls keeps its definition, also as the default export.
    const called = await extractFacts("typescript", `export default function base64ToArrayBuffer1() {\n  return 1;\n}\nconst broken = base64ToArrayBuffer1("abc\n`);
    expect(called?.unread?.length).toBeGreaterThan(0);
    expect(called?.defs.map((d) => d.name)).toContain("base64ToArrayBuffer1");
    expect(called?.defaultExport).toBe("base64ToArrayBuffer1");
  });
});
