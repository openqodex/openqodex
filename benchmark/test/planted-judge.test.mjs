// The planted text judge (benchmark/planted-judge.mjs): each planted bug is
// sent, with a review's text, to the Greptile board's judge, which answers
// whether the review names that bug. Both arms, the plain Claude control and
// OpenQodex, go through the same judge on the same cases.
//
// The model provider is the only stand-in: a local HTTP server in the chat
// completions shape that matches a bug when its truth text holds the word
// NAMED and the review text sent with it names the bug's own case, so a
// judge that sends one case's review with another case's bug misses. The judge, the relay, the run folder readers and the wave journal
// are the real ones.
//
// Failures guarded, written before the code:
// P1. The control's free text names a planted bug and reads as a miss: each
//     bug of each review is sent to the board's judge with the review's
//     text, and a match counts it found.
// P2. The two arms are judged by different rules: both go through the
//     board's own judge function and prompt, one call per bug per review,
//     with the comments formatted as the Greptile board formats them.
// P3. A failed or unstarted review's text reaches the judge: it sends
//     nothing, and its bugs are missed with the reason.
// P4. A clean case is sent to the judge: it has no bug, so no call.
// P5. A finding lacking a sentence the judge reads is judged on part of its
//     tool's reviews: the whole tool is held, as on the board.
// P6. A held-out case reaches this judge: only a planted run is read; its
//     truth is in the repository and is not held out.
// P7. The result is read as a board or comparison number: it is labelled a
//     diagnostic that is never published, and it is written only to --out,
//     never inside the run folder.
// P8. The spend escapes the wave: a priced pass names --wave and --max-usd,
//     a forecast above the cap is refused before any call, and the journal
//     holds the reservation and its settlement.
// P9. A standard planted run cannot be judged: it reviews with the graph off
//     and on, and the board has no name for a graph-off configuration. Each
//     configuration gets its own tool name, and two configurations that
//     would share one are refused, never pooled.
// P11. A run whose manifest names no runId writes this machine's folder
//     path into the committed wave journal: it is refused before any call.
// P12. [finding 5 of the 2026-12-05 review] A judge call is sent though
//     what it could cost passes what is left of --max-usd after the spend
//     the relay measured: the forecast alone never stops a call.
// P13. [finding 4] A later job of a case carries a stale case id, and is
//     judged against the current truth under that id: every job's case id
//     is checked against the case lock, not only the first job's.
// P14. [finding 6] A configuration name with parent folder steps sends
//     verdicts outside the staging folder: a tool name that is not one safe
//     folder name is refused before any call.
// P15. [finding 14] A run with no judge call to make needs a matching
//     calibration: its forecast is 0 without one.
// P16. [finding 17] Two runs on different waves share one staging folder:
//     the staging folder is made by one run alone before any spend, and a
//     second run with the same --out is refused.
// P10. The judged truth is not the repository's: each saved case file must
//     be the case.json that benchmark/cases.lock.json froze, under the run's
//     case id and hash, before any call.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { attemptDir, planJobs, runManifest, sampleRecord } from "../lib/runner.mjs";
import { newWave, openWave, waveState } from "../lib/wave.mjs";
import { GREPTILE_PROMPT } from "../outside/boards/greptile-judge.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";
import { benchRoot, caseHash, caseIdFromHash } from "../lib/cases.mjs";
import { finding } from "./martian-board-fixture.mjs";

afterAll(removeTempDirs);

const SCRIPT = fileURLToPath(new URL("../planted-judge.mjs", import.meta.url));
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

const bug = (id, truth) => ({ id, file: "src/a.ts", lines: [10, 12], anchor: { line: 10, text: "x" }, mentions: ["x"], kind: ["bug"], class: "access-control", tags: [], evidence: [], severity: "major", found_by: ["reasoning"], truth });
const SPECS = {
  "two-bugs": { id: "two-bugs", guards: "g", language: "ts", framework: "none", clean: false, graph: {}, bugs: [bug("first", "NAMED: the loop reads one element past the array."), bug("second", "The cache key drops the tenant, so tenants read each other's rows.")] },
  "one-bug": { id: "one-bug", guards: "g", language: "ts", framework: "none", clean: false, graph: {}, bugs: [bug("only", "NAMED: the handler reads req.params.userId, which the route never sets.")] },
  "clean-one": { id: "clean-one", guards: "g", language: "ts", framework: "none", clean: true, graph: {}, bugs: [] },
};
const NAMES = Object.keys(SPECS);
const CASE_OF_TRUTH = Object.fromEntries(Object.values(SPECS).flatMap((spec) => spec.bugs.map((b) => [b.truth, spec.id])));
// An OpenQodex finding whose text names its case.
const namedFinding = (name, extra = {}) => finding({ problem: `The loop in ${name} reads past the array end.`, ...extra });
// The cases as the repository holds them, with a case lock of their own.
const CASES = tempDir("oq-planted-judge-cases-");
for (const n of NAMES) {
  write(join(CASES, n, "case.json"), SPECS[n]);
  for (const side of ["base", "change"]) writeFileSync((mkdirSync(join(CASES, n, side, "src"), { recursive: true }), join(CASES, n, side, "src/a.ts")), `export const side = "${side}";\n`);
}
const HASHES = Object.fromEntries(NAMES.map((n) => [n, caseHash(n, CASES)]));
const LOCK = { version: 1, cases: Object.fromEntries(NAMES.map((n) => [n, { hash: HASHES[n], frozenAt: "2026-12-04", history: null, retired: false }])) };
const caseIds = Object.fromEntries(NAMES.map((n) => [n, caseIdFromHash(n, HASHES[n])]));

// A planted run folder made by the runner's own helpers. `body(name)` is the
// control's answer for a case, `findings(name)` the OpenQodex arm's; either
// may return "unstarted" (no attempt) or "failed" (a failed attempt).
function savedRun({ reviewer = "control", reviewers = [reviewer], graph = [reviewer === "control" ? "off" : "on"], body = () => "The change reads past the array end.", findings = () => [finding()], suite = "planted" } = {}) {
  const folder = tempDir("oq-planted-judge-run-");
  const { jobs, configs } = planJobs({ cases: NAMES, caseIds, reviewers, graph, repeat: 1 });
  const settings = { runId: "planted-judge-test", mode: "review", suite, split: "dev", purpose: null, splitHash: null, path: "laptop", cases: NAMES, caseIds: NAMES.map((n) => caseIds[n]), caseHashes: HASHES, configs, repeat: 1, reviewers: Object.fromEntries(reviewers.map((r) => [r, { model: "claude-opus-5-5", version: "fixture" }])), build: { commit: "d".repeat(40), dirty: true } };
  write(join(folder, "manifest.json"), runManifest({ startedAt: "2026-12-04T00:00:00Z", settings, jobs }));
  for (const n of NAMES) writeFileSync((mkdirSync(join(folder, "cases"), { recursive: true }), join(folder, "cases", `${n}.json`)), readFileSync(join(CASES, n, "case.json")));
  for (const job of jobs) {
    const reviewer = job.reviewer;
    const given = reviewer === "control" ? body(job.case) : findings(job.case);
    if (given === "unstarted") continue;
    const dir = attemptDir(folder, job, 1);
    const failed = given === "failed";
    const row = sampleRecord({ usageRecord: { calls: [{ model: "claude-opus-5-5" }] }, job, attempt: 1, result: { code: failed ? 1 : 0, wallMs: 1 }, report: failed || reviewer === "control" ? null : { completion: { status: "complete" }, findings: given }, startedAt: "2026-12-04T00:00:00Z" });
    if (reviewer === "control") write(join(dir, "sample.json"), { ...row, reviewer: "control", status: failed ? "failed" : "complete", nativeBody: failed ? "Claude Code exited 1" : given, modelStatus: "known", models: ["claude-opus-5-5"], usage: { input_tokens: 10, output_tokens: 10 } });
    else {
      write(join(dir, "sample.json"), row);
      if (!failed) write(join(dir, "report/report.json"), { completion: { status: "complete" }, findings: given, outside_change: [] });
    }
  }
  return folder;
}

// `usage(request, probe)` gives each answer's token counts.
// `hang` never answers a judge call; `judged` settles when the first one arrives.
async function provider({ usage = () => ({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }), hang = false } = {}) {
  const seen = [];
  const calls = [];
  let firstJudged;
  const judged = new Promise((resolve) => { firstJudged = resolve; });
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      const request = JSON.parse(text);
      calls.push(request);
      const probe = request.messages?.at(-1)?.content === "Reply yes.";
      let match = false;
      if (!probe) {
        seen.push(request);
        firstJudged();
        if (hang) return;
        const sent = JSON.parse(request.messages.find((m) => m.role === "user").content);
        match = sent.golden.some((g) => g.includes("NAMED") && sent.comments.some((c) => c.includes(CASE_OF_TRUTH[g])));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "gpt-5.2", choices: [{ message: { content: probe ? "yes" : JSON.stringify({ match, reasoning: "Scripted." }) }, finish_reason: "stop" }], usage: usage(request, probe) }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const envFile = join(tempDir("oq-planted-judge-provider-"), "model.env");
  writeFileSync(envFile, `AZURE_OPENAI_BASE_URL=http://127.0.0.1:${server.address().port}/v1\nAZURE_OPENAI_KEY=scripted-provider-key\n`);
  return { seen, calls, judged, envFile, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

// The benchmark root the judge reads boards.json and calibrations from, with a wave of its own.
function rootFixture() {
  const root = tempDir("oq-planted-judge-root-");
  mkdirSync(join(root, "outside"), { recursive: true });
  writeFileSync(join(root, "outside/boards.json"), readFileSync(join(benchRoot, "outside/boards.json")));
  const calibration = read(join(benchRoot, "index/calibration/greptile-2026-10-27.json"));
  calibration.costUsd = 0.5;
  write(join(root, "index/calibration/fixture-calibration.json"), calibration);
  cpSync(CASES, join(root, "cases"), { recursive: true });
  write(join(root, "cases.lock.json"), LOCK);
  newWave("fixture-wave", { root });
  return root;
}

// Vitest stops a test at 30 seconds (vitest.config.ts testTimeout). A judge
// child still running at this deadline is killed and its call refused, so
// the test's finally block closes the provider and no child outlives it.
const DEADLINE_MS = 20_000;
function cliChild(args, model, root) {
  const module = JSON.stringify(pathToFileURL(SCRIPT).href);
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `import { main } from ${module}; main(${JSON.stringify(args)}, { root: ${JSON.stringify(root)} }).catch((e) => { console.error(e.message.replaceAll("\\n", " ")); process.exitCode = 2; });`], { env: { ...process.env, OPENQODEX_BENCH_MODEL_ENV: model ? model.envFile : join(root, "must-not-read-model.env") } });
  let stdout = ""; let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill("SIGKILL"); }, DEADLINE_MS);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (late) reject(new Error(`the judge did not end within ${DEADLINE_MS} ms and was killed; stdout: ${stdout} stderr: ${stderr}`));
      else resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, done };
}
const cli = (args, model, root) => cliChild(args, model, root).done;
// Every file under a folder, by its path inside it, with its bytes.
const snapshot = (folder) => Object.fromEntries(readdirSync(folder, { recursive: true }).sort().map((path) => [path, statSync(join(folder, path)).isFile() ? readFileSync(join(folder, path)).toString("base64") : "folder"]));
const priced = (folder, out) => [folder, "--out", out, "--max-usd", "1", "--wave", "fixture-wave"];
const sentOf = (request) => JSON.parse(request.messages.find((m) => m.role === "user").content);

it("P1 P2 P4 P7 P8: the control's text that names a planted bug counts it found, one board-judge call per bug, clean cases unsent, written as a diagnostic outside the run", async () => {
  const root = rootFixture();
  const body = (name) => `Review of ${name}: the loop reads past the array end.`;
  const folder = savedRun({ body });
  const out = join(tempDir("oq-planted-judge-out-"), "control");
  const model = await provider();
  const before = snapshot(folder);
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stderr).toBe(0);
    expect(model.seen, "not one call per bug of a reviewed case").toHaveLength(3);
    for (const request of model.seen) expect(request.messages.find((m) => m.role === "system").content, "another prompt than the board's").toBe(GREPTILE_PROMPT);
    const sent = model.seen.map(sentOf);
    expect(sent.map((s) => s.golden), "a bug was sent with another bug's truth").toEqual([[SPECS["one-bug"].bugs[0].truth], [SPECS["two-bugs"].bugs[0].truth], [SPECS["two-bugs"].bugs[1].truth]]);
    expect(sent[0].comments, "the control's text was not sent whole").toEqual([body("one-bug")]);
    const evaluation = read(join(out, "diagnostic.json"));
    expect(evaluation.diagnostic).toMatchObject({ publishable: false });
    expect(evaluation.promptHash, "another prompt than the board pins").toBe(read(join(benchRoot, "index/comparisons/compare-2026-10.json")).boards.greptile.promptHash);
    expect(evaluation.perTool["claude-code-control-r1"]).toMatchObject({ found: 2, of: 3, cases: 3, clean: 1 });
    const verdicts = read(join(out, "claude-code-control-r1", "verdicts.json"));
    expect(verdicts.map((v) => [v.case, v.bug, v.label])).toEqual([["one-bug", "only", "found"], ["two-bugs", "first", "found"], ["two-bugs", "second", "missed"]]);
    expect(existsSync(join(folder, "outside")), "the judge wrote inside the run").toBe(false);
    expect(snapshot(folder), "the judge changed a file inside the run").toEqual(before);
    const lines = readFileSync(join(root, "index/waves/fixture-wave.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const reservation = lines.find((l) => l.kind === "reserve");
    expect(reservation).toMatchObject({ path: "judge-planted", forecastUsd: 1 });
    expect(lines.some((l) => l.kind === "settle" && l.id === reservation.id)).toBe(true);
  } finally { await model.close(); }
});

it("P2: the OpenQodex arm's findings are sent as the Greptile board formats them, through the same judge on the same bugs", async () => {
  const root = rootFixture();
  const folder = savedRun({ reviewer: "claude", findings: (name) => (name === "clean-one" ? [] : [namedFinding(name)]) });
  const out = join(tempDir("oq-planted-judge-out-"), "claude");
  const model = await provider();
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stderr).toBe(0);
    expect(model.seen).toHaveLength(3);
    const f = namedFinding("one-bug");
    expect(sentOf(model.seen[0]).comments, "the finding is not formatted as the board formats it").toEqual([`${f.file_path}:${f.line_number}: ${f.title}${/[.!?]$/.test(f.title) ? "" : "."} ${f.problem} ${f.consequence} Fix: ${f.fix}`]);
    expect(read(join(out, "diagnostic.json")).perTool["openqodex-cli-claude-r1"]).toMatchObject({ found: 2, of: 3 });
  } finally { await model.close(); }
});

it("G1 (lib/gate-recall.mjs): a review whose counted items are its shown items costs no gate call, and each verdict carries its gate verdicts", async () => {
  const root = rootFixture();
  const folder = savedRun({ reviewer: "claude", findings: (name) => (name === "clean-one" ? [] : [namedFinding(name)]) });
  const out = join(tempDir("oq-planted-judge-out-"), "claude");
  const model = await provider();
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("3 judge calls");
    expect(model.seen, "a gate pass called the judge on the shown list again").toHaveLength(3);
    const verdicts = read(join(out, "openqodex-cli-claude-r1", "verdicts.json"));
    for (const v of verdicts) expect(v.gate).toEqual({ minor: v.label, major: v.label });
    expect(read(join(out, "diagnostic.json")).perTool["openqodex-cli-claude-r1"]).toMatchObject({ found: 2, gateFound: { minor: 2, major: 2 } });
  } finally { await model.close(); }
});

it("P3: a failed or unstarted review sends nothing, and its bugs are missed with the reason", async () => {
  const root = rootFixture();
  const folder = savedRun({ body: (name) => (name === "one-bug" ? "failed" : name === "two-bugs" ? "unstarted" : "Looks fine.") });
  const out = join(tempDir("oq-planted-judge-out-"), "control");
  const model = await provider();
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stderr).toBe(0);
    expect(model.seen, "a failed or unstarted review reached the judge").toHaveLength(0);
    const verdicts = read(join(out, "claude-code-control-r1", "verdicts.json"));
    expect(verdicts.map((v) => [v.case, v.label, v.reason])).toEqual([["one-bug", "missed", "failed"], ["two-bugs", "missed", "unstarted"], ["two-bugs", "missed", "unstarted"]]);
  } finally { await model.close(); }
});

it("P5: a finding without a fix sentence holds its whole tool, with no call", async () => {
  const root = rootFixture();
  const folder = savedRun({ reviewer: "claude", findings: (name) => (name === "one-bug" ? [finding({ fix: " " })] : [finding()]) });
  const out = join(tempDir("oq-planted-judge-out-"), "claude");
  const model = await provider();
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Held, not sent: openqodex-cli-claude-r1/);
    expect(model.seen).toHaveLength(0);
    expect(model.calls, "the relay probed the provider for a held tool").toHaveLength(0);
    expect(read(join(out, "diagnostic.json")).perTool["openqodex-cli-claude-r1"]).toMatchObject({ found: null, of: 3, held: [{ case: "one-bug", index: 0, lacking: ["fix"] }] });
  } finally { await model.close(); }
});

it("P6 P7 P8: a run that is not planted, an --out inside the run, a missing wave and a forecast above the cap are refused before any call", async () => {
  const root = rootFixture();
  const folder = savedRun();
  const greptile = savedRun({ suite: "greptile" });
  const out = join(tempDir("oq-planted-judge-out-"), "refused");
  const model = await provider();
  try {
    for (const [args, why] of [
      [priced(greptile, out), /planted runs only.*greptile/],
      [[folder, "--out", join(folder, "judged"), "--max-usd", "1", "--wave", "fixture-wave"], /inside the run/],
      [[folder, "--out", out, "--max-usd", "1"], /--wave/],
      [[folder, "--out", out, "--max-usd", "0", "--wave", "fixture-wave"], /forecast.*exceeds/],
      [[folder, "--max-usd", "1", "--wave", "fixture-wave"], /--out/],
    ]) {
      const result = await cli(args, model, root);
      expect(result.code, result.stdout).toBe(2);
      expect(result.stderr).toMatch(why);
      expect(existsSync(out)).toBe(false);
      expect(existsSync(join(folder, "judged"))).toBe(false);
    }
    expect(model.calls).toHaveLength(0);
  } finally { await model.close(); }
});

it("P9: a standard planted run, with the graph off and on, is judged with a tool name per configuration", async () => {
  const root = rootFixture();
  const folder = savedRun({ reviewer: "claude", graph: ["off", "on"], findings: (name) => (name === "clean-one" ? [] : [namedFinding(name)]) });
  const out = join(tempDir("oq-planted-judge-out-"), "standard");
  const model = await provider();
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stderr).toBe(0);
    expect(model.seen, "not one call per bug per configuration").toHaveLength(6);
    const perTool = read(join(out, "diagnostic.json")).perTool;
    expect(Object.keys(perTool).sort()).toEqual(["openqodex-claude-graph-off-r1", "openqodex-cli-claude-r1"]);
    expect(perTool["openqodex-claude-graph-off-r1"]).toMatchObject({ config: "claude-graph-off", found: 2, of: 3, cases: 3 });
    expect(perTool["openqodex-cli-claude-r1"]).toMatchObject({ config: "claude-graph-on", found: 2, of: 3, cases: 3 });
  } finally { await model.close(); }
});

it("P9: two configurations that would share one tool name are refused before any call, never pooled", async () => {
  const root = rootFixture();
  const folder = savedRun({ reviewers: ["model:one", "model:two"], graph: ["on"] });
  const out = join(tempDir("oq-planted-judge-out-"), "pooled");
  const model = await provider();
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stdout).toBe(2);
    expect(result.stderr).toMatch(/model-one-graph-on and model-two-graph-on would both go by the tool name openqodex-library-r1/);
    expect(model.calls).toHaveLength(0);
    expect(existsSync(out)).toBe(false);
  } finally { await model.close(); }
});

it("P10: a saved case file that is not the one the case lock froze is refused before any call", async () => {
  const model = await provider();
  try {
    const cases = [
      ["an edited saved truth", (folder) => write(join(folder, "cases/one-bug.json"), { ...SPECS["one-bug"], bugs: [{ ...SPECS["one-bug"].bugs[0], truth: "NAMED: any text at all." }] }), /one-bug.*differs from the case\.json the case lock froze/],
      ["a case the lock does not hold", (folder, root) => { const lock = structuredClone(LOCK); delete lock.cases["one-bug"]; write(join(root, "cases.lock.json"), lock); }, /one-bug: the case lock holds no such case/],
      ["a run's case hash that differs from the lock", (folder) => { const m = read(join(folder, "manifest.json")); m.caseHashes["one-bug"] = "a".repeat(64); write(join(folder, "manifest.json"), m); }, /one-bug: the run's case id or hash differs from the case lock/],
      ["a repository case folder edited after the lock", (folder, root) => writeFileSync(join(root, "cases/one-bug/change/src/a.ts"), "edited\n"), /one-bug: the repository's case folder differs from its lock entry/],
    ];
    for (const [what, edit, why] of cases) {
      const root = rootFixture();
      const folder = savedRun();
      edit(folder, root);
      const out = join(tempDir("oq-planted-judge-out-"), "locked");
      for (const extra of [["--dry-run"], ["--max-usd", "1", "--wave", "fixture-wave"]]) {
        const result = await cli([folder, "--out", out, ...extra], model, root);
        expect(result.code, `${what}: ${result.stdout}`).toBe(2);
        expect(result.stderr, what).toMatch(why);
        expect(existsSync(out), what).toBe(false);
      }
    }
    expect(model.calls, "a refused run reached the provider").toHaveLength(0);
  } finally { await model.close(); }
});

it("P11: a priced pass on a run whose manifest names no runId is refused before any call, and the wave journal is unchanged", async () => {
  const root = rootFixture();
  const folder = savedRun();
  const manifest = read(join(folder, "manifest.json"));
  delete manifest.runId;
  write(join(folder, "manifest.json"), manifest);
  const before = readFileSync(join(root, "index/waves/fixture-wave.jsonl"), "utf8");
  const out = join(tempDir("oq-planted-judge-out-"), "runid");
  const model = await provider();
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stdout).toBe(2);
    expect(result.stderr).toMatch(/names no runId/);
    expect(model.calls).toHaveLength(0);
    expect(existsSync(out)).toBe(false);
    expect(readFileSync(join(root, "index/waves/fixture-wave.jsonl"), "utf8"), "the wave journal changed").toBe(before);
  } finally { await model.close(); }
});

it("P12: a judge call that could cost more than is left of --max-usd is refused, and the measured spend is settled", async () => {
  const root = rootFixture();
  const folder = savedRun({ body: (name) => `Review of ${name}: the loop reads past the array end.` });
  const out = join(tempDir("oq-planted-judge-out-"), "capped");
  // The first judge call reports USD 0.994 at the pinned price; no later call fits in the USD 0.006 left of 1.
  const model = await provider({ usage: (_, probe) => (probe ? { prompt_tokens: 1, completion_tokens: 1 } : { prompt_tokens: 0, completion_tokens: 71000 }) });
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stdout).toBe(2);
    expect(result.stderr).toMatch(/next judge call could cost up to USD .* is left of --max-usd 1/);
    expect(model.seen, "a call past the cap reached the provider").toHaveLength(1);
    expect(existsSync(out), "a refused run wrote a result").toBe(false);
    const settlement = readFileSync(join(root, "index/waves/fixture-wave.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.kind === "settle");
    expect(settlement?.actualUsd, "the measured spend was not settled").toBeCloseTo((1 * 1.75 + 1 * 14 + 71000 * 14) / 1e6, 9);
  } finally { await model.close(); }
});

it("P13: a later job of a case with a stale case id is refused before any call, as the first job would be", async () => {
  const root = rootFixture();
  const folder = savedRun({ reviewer: "claude", graph: ["off", "on"], findings: (name) => (name === "clean-one" ? [] : [namedFinding(name)]) });
  const manifest = read(join(folder, "manifest.json"));
  const later = manifest.jobs.filter((j) => j.caseId === caseIds["one-bug"]).slice(1);
  expect(later.length, "the fixture has no later job of one-bug").toBeGreaterThan(0);
  for (const job of later) job.caseId = caseIdFromHash("one-bug", "a".repeat(64));
  write(join(folder, "manifest.json"), manifest);
  const model = await provider();
  try {
    for (const extra of [["--dry-run"], ["--max-usd", "1", "--wave", "fixture-wave"]]) {
      const out = join(tempDir("oq-planted-judge-out-"), "stale");
      const result = await cli([folder, "--out", out, ...extra], model, root);
      expect(result.code, result.stdout).toBe(2);
      expect(result.stderr).toMatch(/one-bug: the run's case id or hash differs from the case lock/);
      expect(existsSync(out)).toBe(false);
    }
    expect(model.calls, "a stale case id reached the provider").toHaveLength(0);
  } finally { await model.close(); }
});

it("P14: a configuration name with parent folder steps is refused before any call, and nothing is written outside --out", async () => {
  const root = rootFixture();
  const folder = savedRun({ reviewer: "claude", graph: ["off"], findings: () => [] });
  const manifest = read(join(folder, "manifest.json"));
  const config = "x/../../../escaped-graph-off";
  for (const job of manifest.jobs) job.config = config;
  manifest.configs = manifest.configs.map((c) => ({ ...c, id: config }));
  write(join(folder, "manifest.json"), manifest);
  const base = tempDir("oq-planted-judge-out-");
  const out = join(base, "a", "b", "out");
  const model = await provider();
  try {
    for (const extra of [["--dry-run"], ["--max-usd", "1", "--wave", "fixture-wave"]]) {
      const result = await cli([folder, "--out", out, ...extra], model, root);
      expect(result.code, result.stdout).toBe(2);
      expect(result.stderr).toMatch(/is not one safe folder name/);
    }
    expect(existsSync(join(base, "a", "escaped-graph-off-r1")), "a verdict was written outside --out").toBe(false);
    expect(existsSync(out) || existsSync(`${out}.pending`)).toBe(false);
    expect(model.calls).toHaveLength(0);
  } finally { await model.close(); }
});

it("P15: a run with no judge call to make is judged without a matching calibration, at a forecast of 0", async () => {
  const root = rootFixture();
  renameSync(join(root, "index/calibration"), join(root, "calibration-moved-aside"));
  const folder = savedRun({ body: (name) => (name === "one-bug" ? "failed" : name === "two-bugs" ? "unstarted" : "Looks fine.") });
  const out = join(tempDir("oq-planted-judge-out-"), "nocalls");
  const model = await provider();
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/0 judge calls\. Forecast: USD 0\.000000/);
    expect(model.calls, "a run with no judge call reached the provider").toHaveLength(0);
    expect(read(join(out, "diagnostic.json")).perTool["claude-code-control-r1"]).toMatchObject({ found: 0, of: 3 });
  } finally { await model.close(); }
});

it("P16: a second run with the same --out on another wave is refused while the first judges, before it spends", async () => {
  const root = rootFixture();
  newWave("fixture-wave-2", { root });
  const folder = savedRun({ body: (name) => `Review of ${name}: the loop reads past the array end.` });
  const out = join(tempDir("oq-planted-judge-out-"), "shared");
  const first = await provider({ hang: true });
  const second = await provider();
  let run;
  try {
    run = cliChild(priced(folder, out), first, root);
    const reached = await Promise.race([first.judged.then(() => "judged"), run.done.then((r) => `ended: ${r.stderr}`)]);
    expect(reached, "the first run never reached its judge call").toBe("judged");
    const result = await cli([folder, "--out", out, "--max-usd", "1", "--wave", "fixture-wave-2"], second, root);
    expect(result.code, result.stdout).toBe(2);
    expect(result.stderr).toMatch(/\.pending exists already/);
    expect(second.calls, "the second run reached its provider").toHaveLength(0);
    expect(waveState(openWave("fixture-wave-2", { root })).outstanding, "the second run reserved").toEqual([]);
  } finally {
    if (run && run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
    await run?.done.catch(() => {});
    await first.close();
    await second.close();
  }
});
