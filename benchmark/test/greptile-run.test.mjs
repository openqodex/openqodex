// Failures guarded: suite cases dropped from the denominator, incomplete
// findings lost, native bodies split, held tools partly judged, truth pins
// ignored, empty reviews sent to the model, an unbounded priced run, and a repeat range that is the best repeat.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { benchRoot } from "../lib/cases.mjs";
import { cacheRoot } from "../lib/licence.mjs";
import { comparisonHash, suiteFingerprint } from "../lib/comparison.mjs";
import { hash } from "../lib/calibration.mjs";
import { attemptDir, planJobs, runManifest, sampleRecord } from "../lib/runner.mjs";
import { SUITES, rawPath, readCase, readSuite, sha256, specCopy, truthOf } from "../lib/suites.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";
import { newWave, openWave, reserve, settle, waveState } from "../lib/wave.mjs";
import { boardSuiteFixture } from "./board-suite-fixture.mjs";
import { GREPTILE_PROMPT } from "../outside/boards/greptile-judge.mjs";
import { BOARDS, outsideProblems, readOutside } from "../lib/outside-boards.mjs";
import { boardRefusal } from "../lib/board-readback.mjs";
import { convertOpts, finding, fixturePlan, savedRun as martianRun, suite as martianSuite } from "./martian-board-fixture.mjs";
import { main as judgeMartian } from "../outside/boards/martian-judge.mjs";
import { convertRun } from "../outside/convert/martian.mjs";

afterAll(removeTempDirs);
const suite = readSuite("greptile");
const cases = suite.file.cases.map((e) => readCase(e.id));
const cache = cacheRoot();
const hasTruth = cases.every((c) => Object.values(c.truthSets).every((set) => existsSync(rawPath(cache, "greptile", { path: set.file }))));
const needsTruth = " (needs pinned Greptile truth in the bench cache; skipped without it)";
const test = (name, fn) => it.skipIf(!hasTruth)(name + needsTruth, fn);
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };
const tool = "openqodex-library-r1";
const fixtureBuild = read(join(benchRoot, "index/comparisons/compare-2026-10.json")).build;
const fixtureReviewers = {
  library: { path: "server", reviewer: "model:scripted", model: "scripted", version: "fixture", graph: "on", web: "off", effort: "high", maxOutputTokens: 32000 },
  control: { path: "laptop", reviewer: "control", model: "claude-opus-5-5", version: "fixture", graph: "off", web: "off", effort: null, maxOutputTokens: null },
};
const boardPath = (folder, file) => join(folder, "outside/greptile", file);
const report = (findings = [], status = "complete", extra = {}) => ({ completion: { status }, findings, outside_change: [], ...extra });

// reportOf(job), when given, picks each job's report, so repeats can differ.
function savedRun({ planned = cases.slice(0, 2), reviewers = ["model:scripted"], reports = [report([finding()]), report()], native = null, purpose = "diagnostic", repeat = 1, reportOf = null, truthCache = cache } = {}) {
  const folder = tempDir("oq-greptile-board-");
  const { jobs, configs } = planJobs({ cases: planned.map((c) => c.name), caseIds: Object.fromEntries(planned.map((c) => [c.name, c.id])), reviewers, graph: native === null ? ["on"] : ["off"], repeat });
  const pins = Object.values(fixtureReviewers).filter((r) => reviewers.includes(r.reviewer));
  const settings = { path: pins[0].path, web: pins[0].web, build: { ...fixtureBuild, cliVersion: fixtureBuild.version }, reviewers: Object.fromEntries(pins.map((r) => [r.reviewer, { model: r.model, version: r.version, settings: { effort: r.effort, maxOutputTokens: r.maxOutputTokens } }])), runId: "greptile-board-test", mode: "review", suite: "greptile", split: purpose === "tune" ? "dev" : "test", purpose, splitHash: suite.splitHash, cases: planned.map((c) => c.name), caseIds: planned.map((c) => c.id), caseHashes: Object.fromEntries(planned.map((c) => [c.name, c.hash])), configs, repeat };
  write(join(folder, "manifest.json"), runManifest({ startedAt: "2026-10-24T00:00:00Z", settings, jobs }));
  for (const c of planned) write(join(folder, "cases", `${c.name}.json`), specCopy(c, truthOf(c, { cache: truthCache })));
  for (const job of jobs) {
    const index = planned.findIndex((c) => c.id === job.caseId);
    const rep = reportOf ? reportOf(job, index) : reports[index];
    if (rep === "unstarted") continue;
    const dir = attemptDir(folder, job, 1);
    const row = sampleRecord({ usageRecord: { calls: [{ model: "claude-opus-5-5" }] }, job, attempt: 1, result: { code: rep === null ? 1 : 0, wallMs: 1 }, report: rep, startedAt: "2026-10-24T00:00:00Z" });
    write(join(dir, "sample.json"), native === null ? row : { ...row, reviewer: "control", status: "complete", nativeBody: native });
    if (native === null && rep !== null) write(join(dir, "report/report.json"), rep);
  }
  return folder;
}

// A scripted model provider is the only stand-in. The CLI starts its real
// uncached relay, whose connection probe is counted apart from judge calls.
// failAt fails that judge call (1 is the first); hang never answers a judge call.
// `judged` settles when the first judge call arrives, `reached` when any call
// does; hangProbe never answers the relay's connection probe.
async function provider({ fail = false, failAt = null, hang = false, hangProbe = false } = {}) {
  const seen = [];
  const calls = [];
  let firstJudged; let firstCall;
  const judged = new Promise((resolve) => { firstJudged = resolve; });
  const reached = new Promise((resolve) => { firstCall = resolve; });
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      const request = JSON.parse(text);
      calls.push(request);
      firstCall();
      const probe = request.messages?.at(-1)?.content === "Reply yes.";
      if (probe && hangProbe) return;
      if (!probe) { seen.push(request); firstJudged(); }
      if (!probe && hang) return;
      if (!probe && (fail || seen.length === failAt)) { res.writeHead(400); res.end("scripted provider failure"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "gpt-5.2", choices: [{ message: { content: probe ? "yes" : JSON.stringify({ match: true, reasoning: "Scripted match." }) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const envFile = join(tempDir("oq-greptile-provider-"), "model.env");
  writeFileSync(envFile, `AZURE_OPENAI_BASE_URL=http://127.0.0.1:${server.address().port}/v1\nAZURE_OPENAI_KEY=scripted-provider-key\n`);
  return { seen, calls, judged, reached, envFile, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

// Vitest stops a test at 30 seconds (vitest.config.ts testTimeout). A judge
// child still running at this deadline is killed and its call refused, so
// the test's finally block closes the provider and no child outlives it.
const DEADLINE_MS = 20_000;
function ended(child) {
  let stdout = ""; let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill("SIGKILL"); }, DEADLINE_MS);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (late) reject(new Error(`the judge did not end within ${DEADLINE_MS} ms and was killed; stdout: ${stdout} stderr: ${stderr}`));
      else resolve({ code, signal, stdout, stderr });
    });
  });
}

function recordFixture() {
  const root = tempDir("oq-greptile-record-");
  for (const file of ["outside/boards.json", "suites/greptile/cases.json", SUITES.greptile.split, "review-queue/people.json"]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(benchRoot, file), join(root, file));
  }
  const record = read(join(benchRoot, "index/comparisons/compare-2026-10.json"));
  record.release = "fixture-release";
  record.reviewers = structuredClone(fixtureReviewers);
  record.runs = [];
  record.boards = { greptile: record.boards.greptile };
  record.suites = { greptile: record.suites.greptile };
  // The fixture's own copy pins the split the suite reads now (O12 re-freezes the live record).
  record.suites.greptile.splitHash = suite.splitHash;
  record.calibrationRulings = record.calibrationRulings.filter((r) => r.board === "greptile");
  const ref = record.calibrations.find((c) => read(join(benchRoot, c.file)).board.name === "greptile");
  const calibration = read(join(benchRoot, ref.file));
  calibration.costUsd = 0.5;
  ref.file = "index/calibration/fixture-calibration.json";
  write(join(root, ref.file), calibration);
  ref.sha256 = hash(readFileSync(join(root, ref.file)));
  record.calibrations = [ref];
  // The fixture signs its own copy, so the live record's signature state never decides these tests.
  record.acceptance = { person: read(join(root, "review-queue/people.json")).people[0], date: "2026-10-24", hash: "" };
  record.acceptance.hash = comparisonHash(record);
  write(join(root, "index/comparisons", `${record.release}.json`), record);
  // A priced run names its wave (lib/wave.mjs); the fixture has one of its own.
  newWave("fixture-wave", { root });
  return { root, record, calibration };
}

function cli(folder, args = [], model = null, { root = null, record = null, release = "compare-2026-10", cache: truth = null } = {}) {
  const script = join(benchRoot, "outside/boards/greptile-run.mjs");
  const argv = [folder, ...(release === null ? [] : ["--release", release]), ...args, ...(root && !args.includes("--dry-run") ? ["--wave", "fixture-wave"] : [])];
  const module = JSON.stringify(pathToFileURL(script).href);
  const call = record ? `judgeRun(${JSON.stringify({ folder, dryRun: false, force: false, maxUsd: 1, wave: "fixture-wave" })}, ${JSON.stringify(record)}, { root: ${JSON.stringify(root)} })` : `main(${JSON.stringify(argv)}, { root: ${JSON.stringify(root)} })`;
  const invocation = record || root ? ["--input-type=module", "--eval", `import { ${record ? "judgeRun" : "main"} } from ${module}; ${call}.catch((e) => { console.error(e.message.replaceAll("\\n", " ")); process.exitCode = 2; });`] : [script, ...argv];
  const child = spawn(process.execPath, invocation, { env: { ...process.env, ...(truth ? { OPENQODEX_BENCH_CACHE: truth } : {}), ...(model ? { OPENQODEX_BENCH_MODEL_ENV: model.envFile } : { OPENQODEX_BENCH_MODEL_ENV: join(folder, "must-not-read-model.env") }) } });
  return ended(child);
}

// A diagnostic run's denominator is the cases it planned, never the whole
// suite: a run of 5 cases is judged over 5, not 50. A planned case the run
// never reviewed is still counted missed, not dropped.
test("a diagnostic run of 5 cases is judged over its 5 planned cases, and a planned case it never reviewed is counted missed", async () => {
  const planned = cases.slice(0, 5);
  const folder = savedRun({ planned, reports: [report([finding()]), report(), report(), report(), "unstarted"] });
  const fixture = recordFixture();
  const model = await provider();
  try {
    const result = await cli(folder, ["--max-usd", "1"], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code, result.stderr).toBe(0);
    const input = read(boardPath(folder, "input.json"));
    expect(input.suite, "a diagnostic run was judged over cases it never planned").toEqual({ name: "greptile", purpose: "diagnostic", subset: "planned", size: 5, cases: planned.map((c) => c.id) });
    expect(input.cases).toHaveLength(5);
    expect(read(boardPath(folder, "eval.json")).perTool[tool]).toMatchObject({ caught: 1, missed: 4, of: 5, planned: 5, notRun: 0, rate: 1 / 5 });
    const verdicts = read(boardPath(folder, `${tool}/verdicts.json`));
    expect(verdicts.map((v) => v.id)).toEqual(planned.map((c) => c.id));
    expect(verdicts[4]).toEqual({ id: planned[4].id, label: "missed", reason: "unstarted" });
  } finally { await model.close(); }

  const ctx = await martianSuite();
  const partial = { ...ctx, ids: new Map([...ctx.ids].slice(0, 2)) };
  const { data, record } = await convertRun(await martianRun(partial, { plan: fixturePlan() }), convertOpts(ctx));
  expect(Object.keys(data)).toHaveLength(ctx.ids.size);
  expect(record.notRun).toEqual([{ tool, caseId: [...ctx.ids.values()][2] }]);
  const missing = Object.values(data).find((entry) => entry.openqodex.caseId === [...ctx.ids.values()][2]);
  expect(missing.reviews[0]).toMatchObject({ review_comments: [], openqodex: { status: "not-run" } });
});

test("three repeats get a caught range of min, mean and max beside perTool, never the best repeat, and the reader refuses an edited one (O9)", async () => {
  // Case 0 has a finding in repeats 1 and 3 and none in repeat 2; case 1 has one in every repeat; the judge matches every comment.
  const folder = savedRun({ repeat: 3, reportOf: (job, index) => (index === 0 && job.repeat === 2 ? report() : report([finding()])) });
  const fixture = recordFixture();
  const model = await provider();
  try {
    const result = await cli(folder, ["--max-usd", "1"], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code, result.stderr).toBe(0);
  } finally { await model.close(); }
  const evaluation = read(boardPath(folder, "eval.json"));
  expect(Object.values(evaluation.perTool).map((t) => t.caught)).toEqual([2, 1, 2]);
  expect(evaluation.range).toEqual({ library: { metric: "caught", of: 2, repeats: 3, min: 1, mean: 5 / 3, max: 2 } });
  const jobs = read(join(folder, "manifest.json")).jobs;
  expect(BOARDS.greptile(folder, jobs, {}, { root: fixture.root }).range).toEqual(evaluation.range);
  write(boardPath(folder, "eval.json"), { ...evaluation, range: { library: { ...evaluation.range.library, mean: 2 } } });
  expect(() => BOARDS.greptile(folder, jobs, {}, { root: fixture.root })).toThrow(/range differs from its verdicts/);
});

test("an incomplete review sends what the developer was shown, as Martian does", async () => {
  const fixture = recordFixture();
  const f = finding();
  const observation = finding({ title: "An observation", line_number: null });
  const folder = savedRun({ reports: [report([f], "incomplete", { observations: [observation] }), report()] });
  const manifest = read(join(folder, "manifest.json"));
  const config = manifest.configs[0].id;
  const retry = attemptDir(folder, { case: cases[0].name, config, repeat: 1 }, 2);
  write(join(retry, "sample.json"), { case: cases[0].name, config, repeat: 1, attempt: 2 });
  write(join(retry, "report/report.json"), report([finding({ title: "Retry must not replace first" })]));
  const result = await cli(folder, ["--dry-run"], null, { root: fixture.root, release: fixture.record.release });
  expect(result.code, result.stderr).toBe(0);
  const first = read(boardPath(folder, "input.json")).cases[0];
  expect(first.status).toBe("incomplete");
  expect(first.comments).toEqual([
    "src/a.ts:10: Index read past the end. The loop reads one element past the array. It throws at run time. Fix: Stop the loop one element earlier.",
    "src/a.ts: An observation. The loop reads one element past the array. It throws at run time. Fix: Stop the loop one element earlier.",
  ]);
  expect(existsSync(boardPath(folder, "eval.json"))).toBe(false);
});

test("a control review becomes one comment and a finding without a fix sentence holds its tool name, not just the finding", async () => {
  const fixture = recordFixture();
  const body = "Native review.\n```json\n[{\"summary\":\"The loop overruns\"}]\n```";
  const native = savedRun({ reviewers: ["control"], native: body });
  expect((await cli(native, ["--dry-run"], null, { root: fixture.root, release: fixture.record.release })).code).toBe(0);
  expect(read(boardPath(native, "input.json")).cases[0]).toMatchObject({ tool: "claude-code-control-r1", comments: [body] });
  const folder = savedRun({ reports: [report([finding({ fix: " " })]), report([finding()])] });
  const model = await provider();
  try {
    const result = await cli(folder, ["--max-usd", "1"], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Held, not sent: ${tool}`);
    expect(model.seen).toHaveLength(0);
    const evaluation = read(boardPath(folder, "eval.json"));
    expect(evaluation.perTool[tool]).toEqual({ config: "model-scripted-graph-on", boardConfig: "library", held: [{ case: cases[0].name, index: 0, lacking: ["fix"] }], caught: null, missed: null, of: 2, planned: 2, notRun: 0, rate: null });
    expect(evaluation).toMatchObject({ judgeModel: null, relay: null });
    expect(read(boardPath(folder, "input.json")).tools).toContainEqual({ tool, config: "model-scripted-graph-on", boardConfig: "library", held: [{ case: cases[0].name, index: 0, lacking: ["fix"] }] });
    expect(existsSync(boardPath(folder, `${tool}/verdicts.json`))).toBe(false);
  } finally { await model.close(); }
});

test("the judge is sent the golden texts of the record's profile", async () => {
  const folder = savedRun();
  const fixture = recordFixture();
  fixture.record.boards.greptile.profile = "augment";
  const model = await provider();
  try {
    const result = await cli(folder, [], model, { ...fixture, release: fixture.record.release });
    expect(result.code, result.stderr).toBe(0);
    expect(model.seen).toHaveLength(1);
    const sent = JSON.parse(model.seen[0].messages.find((m) => m.role === "user").content);
    expect(sent.golden).toEqual(truthOf(cases[0], { cache }).sets.augment.items.map((g) => g.text));
    expect(sent.golden).not.toEqual(truthOf(cases[0], { cache }).sets.greptile.items.map((g) => g.text));
    expect(read(boardPath(folder, "eval.json")).truthSet).toBe("augment");
  } finally { await model.close(); }
});

it("an unknown record truth profile refuses in one line before any model call", async () => {
  const folder = tempDir("oq-greptile-truth-refusal-");
  const fixture = recordFixture();
  fixture.record.boards.greptile.profile = "unknown";
  const result = await cli(folder, [], null, { ...fixture, release: fixture.record.release });
  expect(result.code).toBe(2);
  expect(result.stderr.trim().split("\n")).toHaveLength(1);
  expect(result.stderr).toMatch(/profile unknown.*greptile or augment/);
  expect(existsSync(boardPath(folder, "input.json"))).toBe(false);
});

test("a case with no comment is missed without a model call", async () => {
  const folder = savedRun({ planned: cases.slice(0, 4), reports: [report([finding()]), null, "unstarted", report()] });
  const fixture = recordFixture();
  const model = await provider();
  try {
    const result = await cli(folder, ["--max-usd", "1"], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code, result.stderr).toBe(0);
    expect(model.seen).toHaveLength(1);
    expect(read(boardPath(folder, `${tool}/verdicts.json`)).slice(1, 4)).toEqual(cases.slice(1, 4).map((c, i) => ({ id: c.id, label: "missed", reason: ["failed", "unstarted", "empty"][i] })));
  } finally { await model.close(); }
});

test("a priced run requires a cap and refuses a forecast above it before contacting a provider", async () => {
  const folder = savedRun();
  const fixture = recordFixture();
  for (const [args, why] of [[[], /--max-usd.*required/], [["--max-usd", "0"], /forecast.*exceeds/]]) {
    const result = await cli(folder, args, null, { root: fixture.root, release: fixture.record.release });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(why);
    expect(existsSync(boardPath(folder, "eval.json"))).toBe(false);
  }
});

it("Martian refuses another comparison build before reading model settings or calling its pipeline", async () => {
  const fixture = recordFixture();
  const folder = tempDir("oq-martian-preflight-");
  const manifest = { release: fixture.record.release, package: { spec: "local" }, build: { ...fixtureBuild, commit: "d".repeat(40) }, reviewers: { "model:scripted": { model: "scripted", version: "fixture", settings: { effort: "high", maxOutputTokens: 32000 } } } };
  write(join(folder, "manifest.json"), manifest);
  write(join(folder, "outside/martian/convert.json"), { commit: read(join(benchRoot, "outside/boards.json")).boards.martian.commit, manifestSha256: hash(readFileSync(join(folder, "manifest.json"))) });
  await expect(judgeMartian([folder, "--checkout", folder, "--python", join(folder, "must-not-start")], { root: fixture.root })).rejects.toThrow(/build.*comparison/);
});

test("a run of another build is refused before any relay call", async () => {
  const folder = savedRun();
  const fixture = recordFixture();
  const manifest = read(join(folder, "manifest.json"));
  manifest.build.commit = "d".repeat(40); write(join(folder, "manifest.json"), manifest);
  const model = await provider();
  try {
    const result = await cli(folder, ["--max-usd", "1"], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code).toBe(2);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toMatch(/build.*comparison/);
    expect(model.calls).toHaveLength(0);
  } finally { await model.close(); }
});

test("a max-usd above the record cap is refused before any relay call", async () => {
  const folder = savedRun(); const fixture = recordFixture();
  const model = await provider();
  try {
    const result = await cli(folder, ["--max-usd", String(fixture.record.capUsd + 1)], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code).toBe(2);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toMatch(/--max-usd.*record cap/);
    expect(model.calls).toHaveLength(0);
  } finally { await model.close(); }
});

for (const field of ["path", "web", "graph"]) test(`a run whose ${field} setting differs from the pin is refused before any relay call`, async () => {
  const folder = savedRun(); const fixture = recordFixture();
  const pin = fixture.record.reviewers.library;
  pin[field] = field === "path" ? "laptop" : pin[field] === "on" ? "off" : "on";
  fixture.record.acceptance.hash = comparisonHash(fixture.record);
  write(join(fixture.root, "index/comparisons", `${fixture.record.release}.json`), fixture.record);
  const model = await provider();
  try {
    const result = await cli(folder, ["--max-usd", "1"], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code).toBe(2);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain(field);
    expect(model.calls).toHaveLength(0);
    expect(existsSync(boardPath(folder, "eval.json"))).toBe(false);
  } finally { await model.close(); }
});

for (const field of ["model", "version", "effort", "maxOutputTokens"]) test(`a run with another reviewer ${field} is refused before any relay call`, async () => {
  const folder = savedRun(); const fixture = recordFixture();
  const manifest = read(join(folder, "manifest.json"));
  const reviewer = manifest.reviewers["model:scripted"];
  if (["effort", "maxOutputTokens"].includes(field)) reviewer.settings[field] = field === "effort" ? "low" : 1;
  else reviewer[field] = "another-value";
  write(join(folder, "manifest.json"), manifest);
  const model = await provider();
  try {
    const result = await cli(folder, ["--max-usd", "1"], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code).toBe(2);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain(field);
    expect(model.calls).toHaveLength(0);
  } finally { await model.close(); }
});

test("a failed priced forced run leaves the old evaluation active and keeps pending output", async () => {
  const folder = savedRun(); const fixture = recordFixture();
  write(boardPath(folder, "input.json"), { saved: "input" });
  write(boardPath(folder, "eval.json"), { saved: true });
  const model = await provider({ fail: true });
  try {
    const result = await cli(folder, ["--max-usd", "1", "--force"], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code).toBe(2);
    expect(model.seen.length).toBeGreaterThan(0);
    expect(read(boardPath(folder, "eval.json"))).toEqual({ saved: true });
    expect(read(boardPath(folder, "input.json"))).toEqual({ saved: "input" });
    const pending = readdirSync(join(folder, "outside")).filter((name) => name.startsWith("greptile.pending-"));
    expect(pending).toHaveLength(1);
    expect(existsSync(join(folder, "outside", pending[0], "input.json"))).toBe(true);
    expect(readdirSync(join(folder, "outside")).some((name) => name.startsWith("greptile.superseded-"))).toBe(false);
  } finally { await model.close(); }
});

test("a dry run refuses a folder that holds a judged evaluation", async () => {
  const folder = savedRun();
  const fixture = recordFixture();
  write(boardPath(folder, "input.json"), { saved: "input" });
  write(boardPath(folder, "eval.json"), { saved: true });
  for (const args of [["--dry-run"], ["--dry-run", "--force"]]) {
    const refused = await cli(folder, args, null, { root: fixture.root, release: fixture.record.release });
    expect(refused.code).toBe(2);
    expect(refused.stderr.trim().split("\n")).toHaveLength(1);
    expect(refused.stderr).toMatch(/dry run|priced run/);
    expect(read(boardPath(folder, "input.json"))).toEqual({ saved: "input" });
    expect(read(boardPath(folder, "eval.json"))).toEqual({ saved: true });
    expect(readdirSync(join(folder, "outside"))).toEqual(["greptile"]);
  }

  const refused = await cli(savedRun(), ["--dry-run", "--force"], null, { root: fixture.root, release: fixture.record.release });
  expect(refused.code).toBe(2);
  expect(refused.stderr).toMatch(/--force.*priced run/);
});

test("a forced priced run moves the old evaluation aside after the checks pass and a refused forced run leaves it in place", async () => {
  const fixture = recordFixture();
  const refusals = [
    { args: [], why: /--max-usd.*required/ },
    { args: ["--max-usd", "0"], why: /forecast.*exceeds/ },
    { manifest: { suite: "martian" }, why: /suite martian/ },
    { manifest: { mode: "scan" }, why: /scanner-only/ },
    { manifest: { splitHash: "0".repeat(64) }, why: /split hash/ },
    { manifest: { caseHashes: { [cases[0].name]: "0".repeat(64) } }, why: /case hash.*suite/ },
    { change: (folder) => {
      const file = join(folder, "cases", `${cases[0].name}.json`);
      write(file, { ...read(file), hash: "0".repeat(64) });
    }, why: /saved case differs/ },
  ];
  for (const { args = ["--max-usd", "1"], manifest, change, why } of refusals) {
    const folder = savedRun();
    write(boardPath(folder, "input.json"), { saved: "input" });
    write(boardPath(folder, "eval.json"), { saved: true });
    write(boardPath(folder, `${tool}/verdicts.json`), [{ saved: "verdict" }]);
    if (manifest) write(join(folder, "manifest.json"), { ...read(join(folder, "manifest.json")), ...manifest });
    if (change) change(folder);
    const result = await cli(folder, [...args, "--force"], null, { root: fixture.root, release: fixture.record.release });
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toMatch(why);
    expect(read(boardPath(folder, "input.json"))).toEqual({ saved: "input" });
    expect(read(boardPath(folder, "eval.json"))).toEqual({ saved: true });
    expect(read(boardPath(folder, `${tool}/verdicts.json`))).toEqual([{ saved: "verdict" }]);
    expect(readdirSync(join(folder, "outside"))).toEqual(["greptile"]);
  }

  const folder = savedRun({ reports: [report([finding({ fix: " " })]), report()] });
  write(boardPath(folder, "input.json"), { saved: "input" });
  write(boardPath(folder, "eval.json"), { saved: true });
  write(boardPath(folder, `${tool}/verdicts.json`), [{ id: cases[0].id, label: "caught" }]);
  write(boardPath(folder, "obsolete/nested.json"), { stale: true });
  const result = await cli(folder, ["--max-usd", "0", "--force"], null, { root: fixture.root, release: fixture.record.release });
  expect(result.code, result.stderr).toBe(0);
  const superseded = readdirSync(join(folder, "outside")).filter((name) => name !== "greptile");
  expect(superseded).toHaveLength(1);
  expect(superseded[0]).toMatch(/^greptile\.superseded-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$/);
  const old = join(folder, "outside", superseded[0]);
  expect(read(join(old, "input.json"))).toEqual({ saved: "input" });
  expect(read(join(old, "eval.json"))).toEqual({ saved: true });
  expect(read(join(old, tool, "verdicts.json"))).toEqual([{ id: cases[0].id, label: "caught" }]);
  expect(read(join(old, "obsolete/nested.json"))).toEqual({ stale: true });
  expect(existsSync(boardPath(folder, `${tool}/verdicts.json`))).toBe(false);
  expect(existsSync(boardPath(folder, "obsolete"))).toBe(false);
  expect(read(boardPath(folder, "eval.json")).perTool[tool].caught).toBeNull();
});

test("an entirely empty run records no served model or relay counts", async () => {
  const folder = savedRun({ reports: [report(), report()] });
  const fixture = recordFixture();
  const result = await cli(folder, ["--max-usd", "0"], null, { root: fixture.root, release: fixture.record.release });
  expect(result.code, result.stderr).toBe(0);
  expect(read(boardPath(folder, "eval.json"))).toMatchObject({ judgeModel: null, relay: null, perTool: { [tool]: { caught: 0, missed: 2 } } });
});

test("a finding without a path sends only its body even when it has a line", async () => {
  const folder = savedRun({ reports: [report([finding({ file_path: null }), finding({ file_path: "", line_number: null }), finding({ line_number: null })]), report()] });
  const fixture = recordFixture();
  const result = await cli(folder, ["--dry-run"], null, { root: fixture.root, release: fixture.record.release });
  expect(result.code, result.stderr).toBe(0);
  const body = "Index read past the end. The loop reads one element past the array. It throws at run time. Fix: Stop the loop one element earlier.";
  expect(read(boardPath(folder, "input.json")).cases[0].comments).toEqual([body, body, `src/a.ts: ${body}`]);
});

test("the forecast charges each judged case once even when it has several comments", async () => {
  const folder = savedRun({ reports: [report([finding(), finding({ line_number: 20 })]), report([finding()])] });
  const fixture = recordFixture();
  const unit = fixture.calibration.costUsd / fixture.calibration.counts.total;
  const result = await cli(folder, ["--dry-run"], null, { root: fixture.root, release: fixture.record.release });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(`Forecast: USD ${(2 * unit).toFixed(6)} for 2 judged cases at USD ${unit.toFixed(8)} per case from calibration.`);
});

it("the script requires a release name instead of selecting a comparison itself", async () => {
  const fixture = recordFixture();
  const result = await cli(tempDir("oq-greptile-no-release-"), ["--dry-run"], null, { root: fixture.root, release: null });
  expect(result.code).toBe(2);
  expect(result.stderr).toMatch(/--release.*required/);
});

it("the script rejects the removed truth-set flag", async () => {
  const fixture = recordFixture();
  const result = await cli(tempDir("oq-greptile-old-flag-"), ["--truth-set", "augment"], null, { root: fixture.root, release: fixture.record.release });
  expect(result.code).toBe(2);
  expect(result.stderr).toMatch(/unknown.*--truth-set/);
});

it("the Martian converter refuses a planned case outside the frozen suite", async () => {
  const ctx = await martianSuite();
  const folder = await martianRun(ctx, { plan: fixturePlan() });
  const manifest = read(join(folder, "manifest.json"));
  manifest.jobs[0].caseId = "martian/not-in-suite@12345678";
  write(join(folder, "manifest.json"), manifest);
  await expect(convertRun(folder, convertOpts(ctx))).rejects.toThrow(/not-in-suite.*not in.*suite/);
});

test("the Greptile converter refuses a planned case outside the frozen suite in one line", async () => {
  const folder = savedRun();
  const fixture = recordFixture();
  const manifest = read(join(folder, "manifest.json"));
  manifest.jobs[0].caseId = "greptile/not-in-suite@12345678";
  write(join(folder, "manifest.json"), manifest);
  const result = await cli(folder, ["--dry-run"], null, { root: fixture.root, release: fixture.record.release });
  expect(result.code).toBe(2);
  expect(result.stderr.trim().split("\n")).toHaveLength(1);
  expect(result.stderr).toMatch(/not converted for Greptile's board:.*not-in-suite.*not in.*suite/);
});

test("a changed planned case hash refuses conversion before writing input", async () => {
  const folder = savedRun();
  const fixture = recordFixture();
  const manifest = read(join(folder, "manifest.json"));
  manifest.caseHashes[cases[0].name] = "0".repeat(64);
  write(join(folder, "manifest.json"), manifest);
  const result = await cli(folder, ["--dry-run"], null, { root: fixture.root, release: fixture.record.release });
  expect(result.code).toBe(2);
  expect(result.stderr).toMatch(/case hash.*suite/);
  expect(existsSync(boardPath(folder, "input.json"))).toBe(false);
});

// The tune and score halves, read from the split file, not from the code under test.
const splitFile = read(join(benchRoot, SUITES.greptile.split));
const tuneCases = cases.filter((c) => splitFile.subsets.tune.includes(c.name));
const scoreIds = new Set(cases.filter((c) => splitFile.subsets.score.includes(c.name)).map((c) => c.id));

test("a tune run judges only the tune cases: no score case is in the judge input or the denominator", async () => {
  const folder = savedRun({ planned: tuneCases.slice(0, 2), purpose: "tune" });
  const fixture = recordFixture();
  const model = await provider();
  try {
    const result = await cli(folder, ["--max-usd", "1"], model, { root: fixture.root, release: fixture.record.release });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout, "the printed numbers do not name the half").toContain("A tune run: the numbers are over the tune cases, 30 of the suite's 50.");
    const input = read(boardPath(folder, "input.json"));
    expect(input.suite, "the input does not name the tune half").toEqual({ name: "greptile", purpose: "tune", subset: "tune", size: 30, cases: tuneCases.map((c) => c.id) });
    expect(input.cases.filter((c) => scoreIds.has(c.caseId)), "a score case reached the judge input").toEqual([]);
    expect(input.cases).toHaveLength(30);
    const evaluation = read(boardPath(folder, "eval.json"));
    expect(evaluation.half).toEqual({ purpose: "tune", subset: "tune", cases: 30 });
    expect(evaluation.perTool[tool], "the denominator is not the tune half").toMatchObject({ caught: 1, missed: 29, of: 30, planned: 2, notRun: 28, rate: 1 / 30 });
    expect(read(boardPath(folder, `${tool}/verdicts.json`)).some((v) => scoreIds.has(v.id)), "a score case has a verdict").toBe(false);
  } finally { await model.close(); }
});

test("a tune run that holds a review of a score case is refused before any truth is read", async () => {
  const score = cases.find((c) => scoreIds.has(c.id));
  const folder = savedRun({ planned: [tuneCases[0], score], purpose: "tune" });
  const fixture = recordFixture();
  const result = await cli(folder, ["--dry-run"], null, { root: fixture.root, release: fixture.record.release });
  expect(result.code).toBe(2);
  expect(result.stderr, "the refusal does not name the score case").toContain(`${score.id}: a tune run reads tune cases only`);
  expect(existsSync(boardPath(folder, "input.json")), "an input was written for a refused run").toBe(false);
});

// A tune-side diagnostic (greptile-run.mjs --tune-diagnostic): a saved tune
// run of any build is judged with the board's judge, prompt and scoring,
// with no comparison record. Failures guarded, written before the code:
// T1. A tune diagnostic is read as a board number: its eval.json says it is
//     a tune-side diagnostic that is never published, and it is written only
//     to --out, never inside the run folder, where the board and the
//     comparison read outside/greptile.
// T2. A score or test case is judged without a signed record: a run whose
//     purpose is not tune (score, diagnostic or none) is refused before any
//     truth is read or any model is called; so is a tune run holding a score
//     case, a run of another suite (every Martian case is held out), and a
//     run made on another split hash, whose sides may have moved.
// T3. The diagnostic uses another judge or prompt: the board pin is read
//     from boards.json, the prompt must hash to it, and the judge is the
//     board's own function.
// T4. The spend escapes the wave: a priced diagnostic names --wave and
//     --max-usd, a forecast above the cap is refused before any call, and
//     the wave journal holds its reservation and its settlement.
// T5. The release path changes: a score run of another build is still
//     refused there exactly as before.
// T6. Tests that skip without the bench cache prove no lock in CI:
//     the tune diagnostic tests run on a fixture suite with synthetic truth
//     (test/board-suite-fixture.mjs), in a fixture root committed to git.
// T7. The wave cap is passed: a wave with too little room left refuses the
//     diagnostic before any truth is read or any call is made.
// T9. A diagnostic passes as a board number when its folder is copied into
//     the run's outside/greptile: its result is diagnostic.json, not the
//     eval.json the board reader reads, and the reader refuses an eval.json
//     that carries the diagnostic label, so score.mjs and publish-run.mjs get
//     no board number from it; the index refuses a board block that carries
//     the label, so the results page never shows one.
// T10. A score case is judged through an edited split: a split moved to put
//     a score case on the tune side, with the run's split hash edited to
//     match, lets the run read its truth. The diagnostic reads only the split
//     committed at HEAD, and only one that passes the exposure split check.
// T11. A run whose manifest names no runId writes this machine's folder
//     path into the committed wave journal: it is refused before any call.
// T12. [finding 14 of the 2026-12-05 review] A diagnostic with no judge call
//     to make needs a matching calibration: its forecast is 0 without one.
// T13. [finding 15] Two diagnostics with the same --out on different waves
//     share one staging folder: it is made by one run alone before any
//     spend, and the second run is refused.
// T8. A run that dies loses its spend: a judge call that fails settles the
//     reservation with what the relay measured, and a killed run leaves its
//     whole reservation standing against the cap.
function tuneFixture() {
  const { root } = recordFixture();
  const { cache: truth } = boardSuiteFixture("greptile", root);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Fixture");
  const s = readSuite("greptile", { root });
  const all = s.file.cases.map((e) => readCase(e.id, { root }));
  return { root, truth, tune: all.filter((c) => s.split.subsets.tune.includes(c.name)), score: all.filter((c) => s.split.subsets.score.includes(c.name)) };
}
function tuneChild(args, model, fixture) {
  const module = JSON.stringify(pathToFileURL(join(benchRoot, "outside/boards/greptile-run.mjs")).href);
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `import { main } from ${module}; main(${JSON.stringify(args)}, { root: ${JSON.stringify(fixture.root)} }).catch((e) => { console.error(e.message.replaceAll("\\n", " ")); process.exitCode = 2; });`], { env: { ...process.env, OPENQODEX_BENCH_CACHE: fixture.truth, OPENQODEX_BENCH_MODEL_ENV: model ? model.envFile : join(fixture.root, "must-not-read-model.env") } });
  return { child, done: ended(child) };
}
const tuneCli = (args, model, fixture) => tuneChild(args, model, fixture).done;
const otherBuild = (folder) => {
  const manifest = read(join(folder, "manifest.json"));
  manifest.build = { ...manifest.build, commit: "d".repeat(40), bundleHash: "e".repeat(64), cliVersion: "9.9.9" };
  write(join(folder, "manifest.json"), manifest);
  return folder;
};
const waveLines = (root) => readFileSync(join(root, "index/waves/fixture-wave.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const tuneRun = (fixture, options) => savedRun({ purpose: "tune", truthCache: fixture.truth, ...options });

it("T1 T3 T4 T6: a tune run of a build no record pins is judged by the board's judge as a tune-side diagnostic, outside the run, with its spend in the wave", async () => {
  const fixture = tuneFixture();
  const folder = otherBuild(tuneRun(fixture, { planned: fixture.tune.slice(0, 2) }));
  const out = join(tempDir("oq-greptile-tune-out-"), "tune");
  const model = await provider();
  try {
    const result = await tuneCli([folder, "--tune-diagnostic", "--out", out, "--max-usd", "1", "--wave", "fixture-wave"], model, fixture);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout, "the printed line does not say it is a diagnostic").toMatch(/tune-side diagnostic/);
    expect(model.seen, "one call per case with comments").toHaveLength(1);
    expect(model.seen[0].messages.find((m) => m.role === "system").content, "another prompt than the board's").toBe(GREPTILE_PROMPT);
    const pin = read(join(fixture.root, "index/comparisons/fixture-release.json")).boards.greptile;
    const evaluation = read(join(out, "diagnostic.json"));
    expect(evaluation.diagnostic, "the result is not labelled a tune-side diagnostic").toMatchObject({ kind: "tune-side diagnostic", purpose: "tune", publishable: false });
    expect(evaluation.board, "another board pin than the record's").toMatchObject({ commit: pin.commit, promptHash: pin.promptHash, judgeModel: pin.judgeModel });
    expect(evaluation.truthSet).toBe(pin.profile);
    expect(evaluation.perTool[tool], "the denominator is not the tune half").toMatchObject({ caught: 1, missed: 29, of: 30, planned: 2, notRun: 28 });
    const scoreIds = new Set(fixture.score.map((c) => c.id));
    expect(read(join(out, tool, "verdicts.json")).some((v) => scoreIds.has(v.id)), "a score case has a verdict").toBe(false);
    expect(read(join(out, "input.json")).cases.some((c) => scoreIds.has(c.id)), "a score case's truth is in the input").toBe(false);
    expect(existsSync(join(folder, "outside")), "the diagnostic wrote inside the run").toBe(false);
    const lines = waveLines(fixture.root);
    const reservation = lines.find((l) => l.kind === "reserve");
    expect(reservation, "no reservation in the wave").toMatchObject({ path: "judge-greptile", forecastUsd: 1 });
    expect(lines.some((l) => l.kind === "settle" && l.id === reservation.id), "the reservation was not settled").toBe(true);
  } finally { await model.close(); }
});

it("T2 T6: a tune diagnostic refuses every run that is not a tune run of Greptile on the split it reads now, before any truth or model call", async () => {
  const fixture = tuneFixture();
  const score = fixture.score[0];
  const runs = [
    [tuneRun(fixture, { planned: [score], purpose: "score" }), /tune run only.*purpose is score/],
    [tuneRun(fixture, { planned: fixture.tune.slice(0, 1), purpose: "diagnostic" }), /tune run only.*purpose is diagnostic/],
    [tuneRun(fixture, { planned: fixture.tune.slice(0, 1), purpose: null }), /tune run only.*purpose is none/],
    [tuneRun(fixture, { planned: [fixture.tune[0], score] }), new RegExp(`${score.id.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}: a tune run reads tune cases only`)],
  ];
  const moved = tuneRun(fixture, { planned: fixture.tune.slice(0, 1) });
  const manifest = read(join(moved, "manifest.json")); manifest.splitHash = "f".repeat(64); write(join(moved, "manifest.json"), manifest);
  runs.push([moved, /split hash/]);
  const martian = tempDir("oq-greptile-tune-martian-");
  write(join(martian, "manifest.json"), { suite: "martian", purpose: "tune", split: "dev", mode: "review" });
  runs.push([martian, /Greptile tune cases only.*martian/]);
  const model = await provider();
  try {
    for (const [folder, why] of runs) {
      const out = join(tempDir("oq-greptile-tune-refused-"), "tune");
      const result = await tuneCli([folder, "--tune-diagnostic", "--out", out, "--max-usd", "1", "--wave", "fixture-wave"], model, fixture);
      expect(result.code, result.stdout).toBe(2);
      expect(result.stderr).toMatch(why);
      expect(existsSync(out), "a refused run wrote output").toBe(false);
    }
    expect(model.calls, "a refused run reached the provider").toHaveLength(0);
    expect(existsSync(join(fixture.root, "index/waves/fixture-wave.lock")), "a refused run holds the wave").toBe(false);
  } finally { await model.close(); }
});

it("T5 T6: the release path still refuses a score run of another build, as before the tune diagnostic", async () => {
  const fixture = tuneFixture();
  // The fixture's record pins the fixture suite, and is signed again.
  const recordFile = join(fixture.root, "index/comparisons/fixture-release.json");
  const record = read(recordFile);
  record.suites.greptile = suiteFingerprint("greptile", { root: fixture.root });
  record.acceptance.hash = comparisonHash(record);
  write(recordFile, record);
  const score = fixture.score[0];
  const model = await provider();
  try {
    const release = await cli(otherBuild(tuneRun(fixture, { planned: [score], purpose: "score" })), ["--max-usd", "1"], model, { root: fixture.root, release: "fixture-release", cache: fixture.truth });
    expect(release.code).toBe(2);
    expect(release.stderr).toMatch(/build.*comparison/);
    expect(model.calls).toHaveLength(0);
  } finally { await model.close(); }
});

it("T1 T4 T6: a tune diagnostic refuses an --out inside the run, a --release beside it, a missing wave and a forecast above its cap, before any call", async () => {
  const fixture = tuneFixture();
  const folder = tuneRun(fixture, { planned: fixture.tune.slice(0, 2) });
  const out = join(tempDir("oq-greptile-tune-flags-"), "tune");
  const model = await provider();
  try {
    for (const [args, why] of [
      [["--out", join(folder, "outside/greptile"), "--max-usd", "1", "--wave", "fixture-wave"], /inside the run/],
      [["--out", out, "--release", "fixture-release", "--max-usd", "1", "--wave", "fixture-wave"], /names no comparison record/],
      [["--out", out, "--max-usd", "1"], /--wave/],
      [["--out", out, "--max-usd", "0", "--wave", "fixture-wave"], /forecast.*exceeds/],
      [["--max-usd", "1", "--wave", "fixture-wave"], /--out/],
    ]) {
      const result = await tuneCli([folder, "--tune-diagnostic", ...args], model, fixture);
      expect(result.code, result.stdout).toBe(2);
      expect(result.stderr).toMatch(why);
      expect(existsSync(out)).toBe(false);
      expect(existsSync(join(folder, "outside"))).toBe(false);
    }
    expect(model.calls).toHaveLength(0);
  } finally { await model.close(); }
});

it("T7: a tune diagnostic is refused when the wave has too little room left, before any call, and the wave is unchanged", async () => {
  const fixture = tuneFixture();
  const wave = openWave("fixture-wave", { root: fixture.root });
  reserve(wave, { id: "earlier-run:judge-greptile", path: "judge-greptile", forecastUsd: 9.5 });
  settle(wave, "earlier-run:judge-greptile", 9.5);
  const before = readFileSync(join(fixture.root, "index/waves/fixture-wave.jsonl"), "utf8");
  const folder = tuneRun(fixture, { planned: fixture.tune.slice(0, 2) });
  const out = join(tempDir("oq-greptile-tune-cap-"), "tune");
  const model = await provider();
  try {
    // The child reads an empty truth cache: a run that reads truth before the wave refuses it fails on the truth instead.
    const result = await tuneCli([folder, "--tune-diagnostic", "--out", out, "--max-usd", "1", "--wave", "fixture-wave"], model, { ...fixture, truth: tempDir("oq-greptile-tune-no-truth-") });
    expect(result.code, result.stdout).toBe(2);
    expect(result.stderr).toMatch(/cap of \$10.*No flag passes the wave cap/);
    expect(model.calls, "a run past the wave cap reached the provider").toHaveLength(0);
    expect(existsSync(out) || existsSync(`${out}.pending`), "a run past the wave cap wrote output").toBe(false);
    expect(readFileSync(join(fixture.root, "index/waves/fixture-wave.jsonl"), "utf8"), "a refused run wrote to the wave").toBe(before);
  } finally { await model.close(); }
});

it("T8: a judge call that fails mid-run keeps its spend counted against the wave cap, and writes no result", async () => {
  const fixture = tuneFixture();
  const folder = tuneRun(fixture, { planned: fixture.tune.slice(0, 3), reports: [report([finding()]), report([finding()]), report([finding()])] });
  const out = join(tempDir("oq-greptile-tune-fail-"), "tune");
  const model = await provider({ failAt: 2 });
  try {
    const result = await tuneCli([folder, "--tune-diagnostic", "--out", out, "--max-usd", "1", "--wave", "fixture-wave"], model, fixture);
    expect(result.code, result.stdout).toBe(2);
    expect(model.seen.length, "the run did not reach its second judge call").toBeGreaterThanOrEqual(2);
    expect(existsSync(out), "a failed run wrote a result").toBe(false);
    // The relay has no usage for the failed call, so it cannot say what the
    // run spent: the whole reservation stays standing until a person settles it.
    const lines = waveLines(fixture.root);
    const reservation = lines.find((l) => l.kind === "reserve");
    expect(reservation).toMatchObject({ id: "greptile-board-test:judge-greptile-tune", forecastUsd: 1 });
    expect(lines.some((l) => l.kind === "settle" && l.id === reservation.id), "a run whose spend the relay cannot measure was settled").toBe(false);
    const state = waveState(openWave("fixture-wave", { root: fixture.root }));
    expect(state.reservedUsd, "the failed run's spend stopped counting").toBe(1);
    expect(state.roomUsd).toBe(9);
  } finally { await model.close(); }
});

it("T8: a run killed mid-judge leaves its whole reservation counting against the wave cap", async () => {
  const fixture = tuneFixture();
  const folder = tuneRun(fixture, { planned: fixture.tune.slice(0, 2) });
  const out = join(tempDir("oq-greptile-tune-kill-"), "tune");
  const model = await provider({ hang: true });
  let run;
  try {
    run = tuneChild([folder, "--tune-diagnostic", "--out", out, "--max-usd", "2", "--wave", "fixture-wave"], model, fixture);
    // Waits for the judge call itself, not for a time: a run that ends first fails here.
    const first = await Promise.race([model.judged.then(() => "judged"), run.done.then((r) => `ended: ${r.stderr}`)]);
    expect(first, "the run never reached its judge call").toBe("judged");
    run.child.kill("SIGKILL");
    const result = await run.done;
    expect(result.signal).toBe("SIGKILL");
    expect(existsSync(out), "a killed run wrote a result").toBe(false);
    const state = waveState(openWave("fixture-wave", { root: fixture.root }));
    expect(state.reservedUsd, "the killed run's reservation stopped counting").toBe(2);
    expect(state.roomUsd).toBe(8);
    expect(state.outstanding.map((r) => r.id)).toEqual(["greptile-board-test:judge-greptile-tune"]);
  } finally {
    if (run && run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
    await run?.done.catch(() => {});
    await model.close();
  }
});

it("T9: a tune diagnostic copied into the run's board folder gives no board number to score, publish or the results page", async () => {
  const fixture = tuneFixture();
  const folder = tuneRun(fixture, { planned: fixture.tune.slice(0, 2) });
  const out = join(tempDir("oq-greptile-tune-copy-"), "tune");
  const model = await provider();
  try {
    const result = await tuneCli([folder, "--tune-diagnostic", "--out", out, "--max-usd", "1", "--wave", "fixture-wave"], model, fixture);
    expect(result.code, result.stderr).toBe(0);
  } finally { await model.close(); }
  expect(existsSync(join(out, "eval.json")), "a diagnostic wrote the file the board reads").toBe(false);
  expect(read(join(out, "diagnostic.json")).diagnostic).toMatchObject({ publishable: false });
  const options = { root: fixture.root, cache: fixture.truth };
  const jobs = read(join(folder, "manifest.json")).jobs;
  const board = join(folder, "outside/greptile");
  cpSync(out, board, { recursive: true });
  expect(() => BOARDS.greptile(folder, jobs, {}, options), "the board read a copied diagnostic").toThrow(/holds no eval\.json/);
  renameSync(join(board, "diagnostic.json"), join(board, "eval.json"));
  expect(() => BOARDS.greptile(folder, jobs, {}, options), "the board read a diagnostic renamed eval.json").toThrow(/eval\.json is a diagnostic/);
  // score.mjs --outside greptile reads the board through readOutside.
  expect(readOutside(folder, jobs, {}, ["greptile"], options), "score.mjs took a board number from a diagnostic").toEqual({ greptile: null });
  // publish-run.mjs recomputes the board block and refuses any number the entry claims.
  expect(boardRefusal(folder, "greptile-board-test", { greptile: { perTool: {} } }, options), "publish-run.mjs accepted board numbers from a diagnostic").toMatch(/^refused: /);
  // The results page shows only index entries that pass outsideProblems (lib/index.mjs entryProblems).
  const evaluation = read(join(board, "eval.json"));
  write(join(board, "eval.json"), { ...evaluation, diagnostic: undefined });
  const block = BOARDS.greptile(folder, jobs, {}, options);
  expect(outsideProblems({ greptile: block })).toEqual([]);
  expect(outsideProblems({ greptile: { ...block, diagnostic: evaluation.diagnostic } }), "the index took a board block labelled a diagnostic").toEqual(["outside.greptile: a diagnostic is never a board result"]);
});

it("T10: a tune diagnostic refuses a split edited to move a score case into tune, with the run's hash edited to match, and reads, judges and prints no score case", async () => {
  const fixture = tuneFixture();
  const moved = fixture.score[0];
  const truthText = `Fixture defect in ${moved.name}.`;
  const splitPath = join(fixture.root, SUITES.greptile.split);
  const committed = readFileSync(splitPath);
  const edit = (split) => {
    write(splitPath, split);
    return sha256(readFileSync(splitPath));
  };
  const moveIntoTune = () => {
    const split = JSON.parse(committed.toString("utf8"));
    split.cases.test = split.cases.test.filter((n) => n !== moved.name);
    split.cases.dev = [...split.cases.dev, moved.name].sort();
    split.subsets = { ...split.subsets, tune: split.cases.dev, score: split.cases.test };
    return edit(split);
  };
  const runOn = (splitHash) => {
    const folder = tuneRun(fixture, { planned: [fixture.tune[0], moved] });
    const manifest = read(join(folder, "manifest.json"));
    manifest.splitHash = splitHash;
    write(join(folder, "manifest.json"), manifest);
    return folder;
  };
  const git = (...args) => execFileSync("git", args, { cwd: fixture.root, stdio: ["ignore", "pipe", "pipe"] });
  const model = await provider();
  try {
    // Each refusal runs at once, against the split file as it stands then.
    const refused = async (folder, extra, why) => {
      const out = join(tempDir("oq-greptile-tune-split-"), "tune");
      const result = await tuneCli([folder, "--tune-diagnostic", "--out", out, ...extra], model, fixture);
      expect(result.code, result.stdout).toBe(2);
      expect(result.stderr).toMatch(why);
      expect(existsSync(out) || existsSync(`${out}.pending`), "a refused run wrote output").toBe(false);
      expect(result.stdout, "a refused run printed past the split check").toBe("");
      expect(`${result.stdout}${result.stderr}`, "a refused run printed the score case").not.toContain(moved.name);
      expect(`${result.stdout}${result.stderr}`, "a refused run printed the score case's truth").not.toContain(truthText);
    };
    // The move, not committed: refused by the committed split check.
    const uncommitted = runOn(moveIntoTune());
    await refused(uncommitted, ["--dry-run"], /committed at HEAD/);
    await refused(uncommitted, ["--max-usd", "1", "--wave", "fixture-wave"], /committed at HEAD/);
    // The committed split rewritten with another layout: still not the committed file.
    writeFileSync(splitPath, JSON.stringify(JSON.parse(committed.toString("utf8"))));
    await refused(runOn(sha256(readFileSync(splitPath))), ["--dry-run"], /committed at HEAD/);
    // The move, committed: refused by the exposure split check.
    const hash = moveIntoTune();
    git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Move a score case");
    await refused(runOn(hash), ["--dry-run"], /exposure split check/);
    expect(model.calls, "a refused run reached the provider").toHaveLength(0);
    expect(waveLines(fixture.root).filter((l) => l.kind !== "wave"), "a refused run reserved in the wave").toEqual([]);
  } finally { await model.close(); }
});

it("T11: a priced tune diagnostic of a run whose manifest names no runId is refused before any call, and the wave journal is unchanged", async () => {
  const fixture = tuneFixture();
  const folder = tuneRun(fixture, { planned: fixture.tune.slice(0, 2) });
  const manifest = read(join(folder, "manifest.json"));
  delete manifest.runId;
  write(join(folder, "manifest.json"), manifest);
  const before = readFileSync(join(fixture.root, "index/waves/fixture-wave.jsonl"), "utf8");
  const out = join(tempDir("oq-greptile-tune-runid-"), "tune");
  const model = await provider();
  try {
    const result = await tuneCli([folder, "--tune-diagnostic", "--out", out, "--max-usd", "1", "--wave", "fixture-wave"], model, fixture);
    expect(result.code, result.stdout).toBe(2);
    expect(result.stderr).toMatch(/names no runId/);
    expect(model.calls).toHaveLength(0);
    expect(existsSync(out)).toBe(false);
    expect(readFileSync(join(fixture.root, "index/waves/fixture-wave.jsonl"), "utf8"), "the wave journal changed").toBe(before);
  } finally { await model.close(); }
});

it("T12: a tune diagnostic with no judge call to make is judged without a matching calibration, at a forecast of 0", async () => {
  const fixture = tuneFixture();
  renameSync(join(fixture.root, "index/calibration"), join(fixture.root, "calibration-moved-aside"));
  const folder = tuneRun(fixture, { planned: fixture.tune.slice(0, 2), reports: [report(), report()] });
  const out = join(tempDir("oq-greptile-tune-nocalls-"), "tune");
  const model = await provider();
  try {
    const result = await tuneCli([folder, "--tune-diagnostic", "--out", out, "--max-usd", "1", "--wave", "fixture-wave"], model, fixture);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Forecast: USD 0\.000000 for 0 judged cases/);
    expect(model.calls, "a run with no judge call reached the provider").toHaveLength(0);
    expect(read(join(out, "diagnostic.json")).perTool[tool]).toMatchObject({ caught: 0, of: 30 });
  } finally { await model.close(); }
});

it("T13: a second tune diagnostic with the same --out on another wave is refused while the first starts its relay, before it spends", async () => {
  const fixture = tuneFixture();
  newWave("fixture-wave-2", { root: fixture.root });
  const folder = tuneRun(fixture, { planned: fixture.tune.slice(0, 2) });
  const out = join(tempDir("oq-greptile-tune-shared-"), "tune");
  const first = await provider({ hangProbe: true });
  const second = await provider();
  let run;
  try {
    run = tuneChild([folder, "--tune-diagnostic", "--out", out, "--max-usd", "1", "--wave", "fixture-wave"], first, fixture);
    const reached = await Promise.race([first.reached.then(() => "probing"), run.done.then((r) => `ended: ${r.stderr}`)]);
    expect(reached, "the first run never started its relay").toBe("probing");
    const result = await tuneCli([folder, "--tune-diagnostic", "--out", out, "--max-usd", "1", "--wave", "fixture-wave-2"], second, fixture);
    expect(result.code, result.stdout).toBe(2);
    expect(result.stderr).toMatch(/\.pending exists already/);
    expect(second.calls, "the second run reached its provider").toHaveLength(0);
    expect(waveState(openWave("fixture-wave-2", { root: fixture.root })).outstanding, "the second run reserved").toEqual([]);
  } finally {
    if (run && run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
    await run?.done.catch(() => {});
    await first.close();
    await second.close();
  }
});
