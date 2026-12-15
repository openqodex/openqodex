// What the real-binary adapter checks share: the per-file isolated scanner
// home linked to the shared built-in tools, one scan of a tiny planted repo,
// and a proxy that logs every host a scanner opens a connection to. Run by
// the end-to-end config, not the unit config.
import { makeLineSet } from "../../../tests/line-set.mjs";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname, join } from "node:path";
import { parseConfig } from "@openqodex/core";
import type { BuiltinScanner } from "@openqodex/core";
import { createToolResolver, runScanners } from "@openqodex/scanners";
import { cacheFolder, tempDir } from "../../../tests/temp-dirs.mjs";

// The shared scanner install root the end-to-end globalSetup filled with this
// build's `doctor --install --all-scanners`, kept between runs outside the
// run's own temp folder; OPENQODEX_E2E_HOME names another one so filled.
export const toolsHome = process.env.OPENQODEX_E2E_HOME ?? cacheFolder("openqodex-e2e-home");
export const installRoot = join(toolsHome, "tools");

// Each subprocess test file gets its own OpenQodex home whose `tools/` folder
// links only to the immutable built-in scanner folders inside `installRoot`,
// keeping caches (golangci, kubeconform, cargo-deny), checkouts, trust.json
// and custom scanners completely private to the file. Each file removes the
// temp folders it made with afterAll(removeTempDirs) (tests/temp-dirs.mjs).
const fileHome = tempDir("oq-adapter-oqhome-");
const linkedTools = join(fileHome, "tools");
mkdirSync(linkedTools, { recursive: true });
if (existsSync(installRoot)) {
  for (const e of readdirSync(installRoot, { withFileTypes: true })) {
    if ((!e.isDirectory() && !e.isSymbolicLink()) || e.name === "custom" || e.name === "_trust") continue;
    symlinkSync(join(installRoot, e.name), join(linkedTools, e.name));
  }
}
process.env.OPENQODEX_HOME = fileHome;
process.env.HOME = tempDir("oq-adapter-user-");

// runtime: the language runtime a scanner needs that this machine may lack,
// and the reason the product must give when it is missing. network: the case
// needs the network, and OPENQODEX_E2E_OFFLINE=1 skips it.
// also: more scanners run in the same scan, after `scanner`.
export type Case = { scanner: BuiltinScanner; rule: string; files: Record<string, string>; anchor: string; runtime?: RegExp; network?: true; also?: BuiltinScanner[] };

// The checks never install a scanner: the end-to-end setup installs every
// one first with the built CLI's `doctor --install`, so a check measures a
// scan, never a download, and a missing scanner fails its case with the
// reason.
export const installedOnly = () => createToolResolver({ allowInstall: false, installBudgetMs: null });

// The planted files in a new temp folder.
export function plant(spec: Case): string {
  const repo = tempDir(`oq-adapter-${spec.scanner}-`);
  for (const [name, body] of Object.entries(spec.files)) {
    const path = join(repo, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  return repo;
}

// Every line of every planted file counts as changed, as for a new file.
export async function scan(spec: Case, repo = plant(spec)) {
  const paths = Object.keys(spec.files);
  const coverage = new Map(paths.map((p) => [p, makeLineSet(readFileSync(join(repo, p), "utf8").split("\n").map((_, i) => i + 1))]));
  return runScanners({ repoDir: repo, changedPaths: paths, coverage, config: parseConfig("").config, resolveTool: installedOnly(), only: [spec.scanner, ...(spec.also ?? [])] });
}

// Finds the installed scanner before a proxy is up, so only the scan's own
// connections are counted.
export async function resolveFirst(scanner: BuiltinScanner): Promise<void> {
  await installedOnly()(scanner);
}

// Runs `fn` with the proxy variables pointing at a local proxy that tunnels
// every CONNECT and refuses plain HTTP, and returns the hosts the scanners
// asked for, first seen first. A scanner that ignores the proxy variables is
// not seen here.
export async function withLoggingProxy<T>(fn: () => Promise<T>): Promise<{ result: T; hosts: string[] }> {
  const hosts: string[] = [];
  const proxy = http.createServer((req, res) => {
    try {
      hosts.push(new URL(req.url ?? "").hostname);
    } catch {
      hosts.push(req.headers.host ?? "");
    }
    res.writeHead(403).end();
  });
  proxy.on("connect", (req, socket, head) => {
    const [host, port] = (req.url ?? "").split(":");
    hosts.push(host ?? "");
    const upstream = net.connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const { port } = proxy.address() as net.AddressInfo;
  const names = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"];
  const saved = new Map(names.map((k) => [k, process.env[k]]));
  for (const k of names) process.env[k] = `http://127.0.0.1:${port}`;
  try {
    const result = await fn();
    return { result, hosts: [...new Set(hosts)] };
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    proxy.close();
  }
}
