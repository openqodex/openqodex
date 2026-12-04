// Failure cases: the one-step brief's work steps never name the graph block
// or its answer files, so the reviewer skips the callers the graph found;
// the steps name the graph when it did not run.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import "./global-setup.js";
import { demo, reportDir, run, stagedProviderEnv, writeConfig } from "./support.js";
import { fixDemoSecret } from "../golden/fixture-secret.mjs";
import { removeTempDirs } from "../temp-dirs.mjs";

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
