// Two recipes from docs/library.md, run against the built library entry
// (dist/lib.js) the way a host program loads it. Build first (`pnpm build`).
//
// Ways these recipes could fail, written before the code:
// 1. The scan-only recipe (runScanners with a LineSet coverage map) keeps a
//    scanner finding on a line the change did not touch, or drops the one
//    on a changed line, so a host that only scans reports the wrong lines.
// 2. With OPENQODEX_TELEMETRY unset, the library sends usage data or opens
//    any other outbound connection during reviewChange or runScanners, so a
//    host's code or its review leaves the machine without the host asking.
import { chmodSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { stagedAnswer } from "../../review/test/staged-fake.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const here = dirname(fileURLToPath(import.meta.url));
const libPath = join(dirname(here), "dist", "lib.js");

// The built entry, typed by its own declarations.
type Lib = typeof import("../dist/lib.js");
const loadLib = (): Promise<Lib> => import(libPath) as Promise<Lib>;

// A stand-in shellcheck: prints one finding on line 2 and one on line 5 of
// every file it is given, in shellcheck's `-f json` shape. The scanner's
// real output is not under test here; the changed-line filter is.
function fakeShellcheck(): string {
  const bin = join(tempDir("oq-lib-recipe-bin-"), "shellcheck");
  const script = [
    "#!/bin/sh",
    'for a in "$@"; do case "$a" in -*) ;; *) f="$a" ;; esac; done',
    'printf \'[{"file":"%s","line":2,"endLine":2,"column":1,"level":"warning","code":2086,"message":"Double quote to prevent globbing."},{"file":"%s","line":5,"endLine":5,"column":1,"level":"warning","code":2086,"message":"Double quote to prevent globbing."}]\' "$f" "$f"',
    "exit 1",
    "",
  ].join("\n");
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return bin;
}

// A small repository with one shell script of six lines.
function scriptRepo(): string {
  const repo = tempDir("oq-lib-recipe-repo-");
  writeFileSync(join(repo, "deploy.sh"), "#!/bin/sh\necho $A\necho one\necho two\necho $B\necho three\n");
  return repo;
}

async function scanOnly(lib: Lib, bin: string) {
  const repoDir = scriptRepo();
  // The change touched line 5 only.
  const coverage = new Map([["deploy.sh", new lib.LineSet().addRange(5, 5)]]);
  const { config } = lib.parseConfig("");
  return lib.runScanners({
    repoDir,
    changedPaths: ["deploy.sh"],
    coverage,
    config,
    only: ["shellcheck"],
    scratchRoot: tempDir("oq-lib-recipe-scratch-"),
    resolveTool: async (scanner) =>
      scanner === "shellcheck" ? { ok: true, tool: { path: bin, version: "0.0.0", env: {} } } : { ok: false, status: "not_installed", reason: "not in this test" },
  });
}

describe("the scan-only recipe on the built library", () => {
  it("keeps the finding on the changed line and drops the one outside the change (1)", async () => {
    const lib = await loadLib();
    const { scan } = await scanOnly(lib, fakeShellcheck());
    const shellcheck = scan.scanners.find((s) => s.scanner === "shellcheck");
    expect(shellcheck?.status, shellcheck?.reason ?? "").toBe("ran");
    expect(scan.candidates.map((c) => [c.filePath, c.lineStart])).toEqual([["deploy.sh", 5]]);
  });
});

// Every outbound route a Node program has in this thread: fetch, the http
// and https request functions, and the socket connect under all of them.
// Each attempt is recorded and refused.
function interceptNetwork(): { attempts: string[]; restore(): void } {
  const attempts: string[] = [];
  const refuse = (what: string) => {
    attempts.push(what);
    throw new Error(`outbound network call refused in this test: ${what}`);
  };
  const saved = {
    fetch: globalThis.fetch,
    httpRequest: http.request,
    httpGet: http.get,
    httpsRequest: https.request,
    httpsGet: https.get,
    connect: net.Socket.prototype.connect,
  };
  globalThis.fetch = (async (input: unknown) => refuse(`fetch ${String(input)}`)) as typeof fetch;
  http.request = ((...args: unknown[]) => refuse(`http.request ${String(args[0])}`)) as typeof http.request;
  http.get = ((...args: unknown[]) => refuse(`http.get ${String(args[0])}`)) as typeof http.get;
  https.request = ((...args: unknown[]) => refuse(`https.request ${String(args[0])}`)) as typeof https.request;
  https.get = ((...args: unknown[]) => refuse(`https.get ${String(args[0])}`)) as typeof https.get;
  net.Socket.prototype.connect = function (...args: unknown[]) {
    return refuse(`socket connect ${JSON.stringify(args[0])}`);
  } as typeof net.Socket.prototype.connect;
  // Named imports of node:http and node:https see the patched functions.
  syncBuiltinESMExports();
  return {
    attempts,
    restore() {
      globalThis.fetch = saved.fetch;
      http.request = saved.httpRequest;
      http.get = saved.httpGet;
      https.request = saved.httpsRequest;
      https.get = saved.httpsGet;
      net.Socket.prototype.connect = saved.connect;
      syncBuiltinESMExports();
    },
  };
}

// A host's clone: a base commit and a head commit with a small change.
function cloneWithChange(): { clone: string; base: string; head: string } {
  const clone = tempDir("oq-lib-recipe-clone-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: clone,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    }).trim();
  git("init", "-q");
  writeFileSync(join(clone, "add.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(clone, "add.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function double(a: number): number {\n  return add(a, a);\n}\n");
  git("commit", "-qam", "head");
  return { clone, base, head: git("rev-parse", "HEAD") };
}

describe("the built library with usage data left on (OPENQODEX_TELEMETRY unset)", () => {
  it("makes no outbound network call during reviewChange or runScanners (2)", async () => {
    const saved = process.env.OPENQODEX_TELEMETRY;
    delete process.env.OPENQODEX_TELEMETRY;
    const guard = interceptNetwork();
    try {
      const lib = await loadLib();
      const { clone, base, head } = cloneWithChange();
      // A fake model: answers from a fixed submission that raises nothing.
      const reviewer = {
        kind: "model" as const,
        model: "fixture-model",
        maxOutputTokens: 4096,
        async complete(request: { messages: { role: string; text: string }[] }) {
          const text = request.messages.find((m) => m.role === "user")?.text ?? "";
          const id = /change_id\W+([0-9a-f]{6,})/.exec(text)?.[1] ?? "";
          const answer = { version: 2, change_id: id, summary: "Reviewed the fixture change.", findings: [], dropped: [] };
          return { message: { text: stagedAnswer(text, JSON.stringify(answer), () => ""), toolCalls: [] }, usage: { model: "fixture-model", inputTokens: 100, outputTokens: 20, costUsd: null } };
        },
      };
      const result = await lib.reviewChange({ clonePath: clone, mergeBaseSha: base, headSha: head }, reviewer, {
        profile: "server",
        workDir: tempDir("oq-lib-recipe-work-"),
        installRoot: tempDir("oq-lib-recipe-tools-"),
        budget: { authorize: async () => true, deadlineMs: 120_000 },
        tools: { web: false, shell: false },
        scanners: "preinstalled",
      });
      expect(result.status, result.reason ?? "").toBe("complete");
      expect(result.usage.calls.length).toBeGreaterThan(0);

      const { scan } = await scanOnly(lib, fakeShellcheck());
      expect(scan.candidates).toHaveLength(1);

      expect(process.env.OPENQODEX_TELEMETRY).toBeUndefined();
      expect(guard.attempts, "the library opened an outbound connection").toEqual([]);
    } finally {
      guard.restore();
      if (saved === undefined) delete process.env.OPENQODEX_TELEMETRY;
      else process.env.OPENQODEX_TELEMETRY = saved;
    }
  }, 180_000);
});
