// Failure cases: the one-step brief's work steps never name the graph block
// or its answer files, so the reviewer skips the callers the graph found;
// the steps name the graph when it did not run; the one-step brief never
// shows the code of the callers of a changed function, which only the
// staged contracts finder got; it shows a callers block for a change that
// has no caller.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import "./global-setup.js";
import { demo, git, reportDir, run, stagedProviderEnv, writeConfig } from "./support.js";
import { fixDemoSecret } from "../golden/fixture-secret.mjs";
import { removeTempDirs, tempDir } from "../temp-dirs.mjs";

afterAll(removeTempDirs);

const GRAPH_STEP = 'Start with "What this change reaches".';

// A one-step review of the demo's planted change; its brief.md.
function oneStepBrief(label: string, extra: string[] = []): string {
  const dir = demo(label);
  fixDemoSecret(dir);
  writeConfig(dir, "review:\n  stages: false\n");
  const result = run(label, dir, ["review", "--reviewer", "claude", "--skip", "semgrep,osv-scanner", "--no-color", ...extra], { timeout: 300_000, env: stagedProviderEnv("claude") });
  expect([0, 1], result.stderr).toContain(result.status);
  return readFileSync(join(reportDir(dir), "brief.md"), "utf8");
}

it("the one-step brief names the graph block and its answer files when the graph ran, and not without it", () => {
  const withGraph = oneStepBrief("onestep-graph");
  expect(withGraph).toContain(GRAPH_STEP);
  expect(withGraph).toContain("starting with their `index.md`");
  const without = oneStepBrief("onestep-no-graph", ["--no-graph"]);
  expect(without).toContain("## What this change reaches");
  expect(without).not.toContain(GRAPH_STEP);
});

// A Python repository: a function in lib/ and its caller in app/, committed;
// `edit` then changes one of them, left uncommitted.
function callerRepo(edit: "callee" | "caller"): string {
  const dir = tempDir("oq-onestep-callers-");
  mkdirSync(join(dir, "lib"));
  mkdirSync(join(dir, "app"));
  writeFileSync(join(dir, "lib/__init__.py"), "");
  writeFileSync(join(dir, "app/__init__.py"), "");
  // A helper the changed function calls: code around the change that is not a caller.
  writeFileSync(join(dir, "lib/fees.py"), "def handling_fee(items):\n    return len(items)\n");
  writeFileSync(join(dir, "lib/pricing.py"), "from lib.fees import handling_fee\n\n\ndef total(items):\n    return sum(i.price for i in items)\n");
  writeFileSync(join(dir, "app/cart.py"), "from lib.pricing import total\n\n\ndef checkout(cart):\n    return total(cart.items)\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  if (edit === "callee") writeFileSync(join(dir, "lib/pricing.py"), "from lib.fees import handling_fee\n\n\ndef total(items, tax):\n    return sum(i.price for i in items) * (1 + tax) + handling_fee(items)\n");
  else writeFileSync(join(dir, "app/cart.py"), "from lib.pricing import total\n\n\ndef checkout(cart):\n    return round(total(cart.items), 2)\n");
  writeConfig(dir, "review:\n  stages: false\n");
  return dir;
}

function briefOf(label: string, dir: string): string {
  const result = run(label, dir, ["review", "--reviewer", "claude", "--skip", "semgrep,osv-scanner", "--no-color"], { timeout: 300_000, env: stagedProviderEnv("claude") });
  expect([0, 1, 2], result.stderr).toContain(result.status);
  return readFileSync(join(reportDir(dir), "brief.md"), "utf8");
}

it("the one-step brief shows the code of a changed function's callers, and no such block when there is none", () => {
  const changed = briefOf("onestep-callers", callerRepo("callee"));
  const lines = changed.split("\n");
  const at = lines.indexOf("## Callers of the changed declarations");
  expect(at).toBeGreaterThan(0);
  const block = lines.slice(at, lines.findIndex((l, i) => i > at && l.startsWith("## "))).join("\n");
  expect(block).toContain("### total, declared at lib/pricing.py:4");
  expect(block).toMatch(/at app\/cart\.py:5 /);
  expect(block).toContain("return total(cart.items)");
  // The callers come before the code around the change, and no site is shown in both.
  const around = lines.indexOf("## Code around the change");
  expect(around).toBeGreaterThan(at);
  const aroundBlock = lines.slice(around, lines.findIndex((l, i) => i > around && l.startsWith("## "))).join("\n");
  const sites = (text: string) => [...text.matchAll(/ at (\S+:\d+) \(/g)].map((m) => m[1]);
  expect(sites(block)).toContain("app/cart.py:5");
  expect(sites(aroundBlock).filter((s) => sites(block).includes(s))).toEqual([]);
  const unchanged = briefOf("onestep-no-callers", callerRepo("caller"));
  expect(unchanged).not.toContain("## Callers of the changed declarations");
});
