// Failure cases, written before the change: a changed README line the code
// contradicts, confirmed as a finding at minor or above, is hidden by the
// default threshold or left out of the verdict; a wording note on the same
// line, confirmed as an observation, counts toward the verdict or is lost.
// The table of tier and severity, at the default threshold (minor):
//   finding, major     -> listed in findings, counted
//   finding, minor     -> listed in findings, counted
//   finding, nitpick   -> hidden, counted as below the threshold
//   observation, nitpick -> listed in observations, not counted
// The third row is why the verifier is told a wrong doc is minor or higher.
// The model provider is the only fake.
import { afterAll, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@openqodex/core";
import type { FindAnswer, VerifyAnswer, VerifyBatch, VerifyVerdict } from "@openqodex/core";
import { runStagedReview } from "../src/stages.js";
import type { StagedArgs } from "../src/stages.js";
import { modelSession } from "../src/model-loop.js";
import type { ModelReviewer } from "../src/reviewer.js";
import { candidate, cleanupFixtures, fixture, reply, verdict } from "./staged-fixture.js";

afterAll(cleanupFixtures);

function setup(tier: VerifyVerdict["tier"], severity: VerifyVerdict["severity"]) {
  const f = fixture(["README.md"]);
  f.config.severityThreshold = DEFAULT_CONFIG.severityThreshold;
  const model: ModelReviewer = { kind: "model", model: "fixture", maxOutputTokens: 4096, async complete(request) {
    const brief = JSON.parse(request.messages.find((m) => m.role === "user")!.text.split("\nPrevious answer:")[0]!) as { unit?: import("@openqodex/core").ReviewUnit; batch?: VerifyBatch; pass?: string };
    const answer: FindAnswer | VerifyAnswer = brief.unit
      ? { version: "find-1", change_id: f.change.id, unit: brief.unit.id, examined: brief.unit.hunks.map((h) => h.id), analysis: brief.unit.hunks.map((h) => ({ hunk: h.id, changed: "The documented default changed.", could_break: "Readers follow the old value." })), candidates: brief.pass === "contracts" ? [candidate("README.md", "README states the old default")] : [] }
      : { version: "verify-1", change_id: f.change.id, verdicts: brief.batch!.candidates.map((c) => ({ ...verdict(c), tier, severity })) };
    return reply(answer);
  } };
  const shared: import("../src/usage.js").CallRecord[] = [];
  const budgetState = { pending: Promise.resolve(), refused: false };
  const args: StagedArgs = {
    snapshotDir: f.dir, change: f.change, scan: f.scan, config: f.config, manifest: f.manifest, secrets: [], deadline: Date.now() + 60_000, now: () => Date.now(), traced: true, model: true, say: () => {},
    findBrief: (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(unit.files), carried: unit.hunks }),
    verifyBrief: (batch) => ({ text: JSON.stringify({ batch }), diffFiles: new Set([batch.file]), carried: batch.hunks }),
    openSession: (role) => {
      const session = modelSession({ reviewer: model, role, shared, budgetState, box: { snapshotDir: f.dir, change: f.change, secrets: [], graph: null, graphNote: null }, now: () => Date.now(), budget: { deadlineMs: 60_000, authorize: async () => true } });
      return { send: (text) => session.send(text), attempts: session.attempts, get sentRounds() { return session.sentRounds; }, kill: () => session.kill(), close: () => session.close() };
    },
  };
  return args;
}

it.each(["major", "minor"] as const)("lists a README line the code contradicts, confirmed as a %s finding, at the default threshold", async (severity) => {
  const r = await runStagedReview(setup("finding", severity));
  expect(r.missing).toEqual([]);
  expect(r.report.findings).toEqual([expect.objectContaining({ file_path: "README.md", line_number: 1, severity, title: "README states the old default" })]);
  expect(r.report.observations).toEqual([]);
  expect(r.report.below_threshold).toBe(0);
});

it("hides a README finding confirmed at nitpick under the default threshold", async () => {
  const r = await runStagedReview(setup("finding", "nitpick"));
  expect(r.report.findings).toEqual([]);
  expect(r.report.observations).toEqual([]);
  expect(r.report.below_threshold).toBe(1);
});

it("keeps a wording note on a README line as an observation, outside the verdict", async () => {
  const r = await runStagedReview(setup("observation", "nitpick"));
  expect(r.missing).toEqual([]);
  expect(r.report.findings).toEqual([]);
  expect(r.report.observations).toEqual([expect.objectContaining({ file_path: "README.md", line_number: 1, severity: "nitpick" })]);
});
