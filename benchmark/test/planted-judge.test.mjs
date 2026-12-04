// The planted text judge (benchmark/planted-judge.mjs): each planted bug is
// sent, with a review's text, to the Greptile board's judge, which answers
// whether the review names that bug. Both arms, the plain Claude control and
// OpenQodex, go through the same judge on the same cases.
//
// The model provider is the only stand-in: a local HTTP server in the chat
// completions shape that matches a bug when its truth text holds the word
// NAMED. The judge, the relay, the run folder readers and the wave journal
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
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { attemptDir, planJobs, runManifest, sampleRecord } from "../lib/runner.mjs";
import { newWave } from "../lib/wave.mjs";
import { GREPTILE_PROMPT } from "../outside/boards/greptile-judge.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";
import { benchRoot } from "../lib/cases.mjs";
import { finding } from "./martian-board-fixture.mjs";

afterAll(removeTempDirs);

const SCRIPT = fileURLToPath(new URL("../planted-judge.mjs", import.meta.url));
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

const bug = (id, truth) => ({ id, file: "src/a.ts", lines: [10, 12], anchor: { line: 10, text: "x" }, mentions: ["x"], kind: ["bug"], severity: "major", found_by: ["reasoning"], truth });
const SPECS = {
  "two-bugs": { id: "two-bugs", guards: "g", language: "ts", framework: "none", clean: false, graph: {}, bugs: [bug("first", "NAMED: the loop reads one element past the array."), bug("second", "The cache key drops the tenant, so tenants read each other's rows.")] },
  "one-bug": { id: "one-bug", guards: "g", language: "ts", framework: "none", clean: false, graph: {}, bugs: [bug("only", "NAMED: the handler reads req.params.userId, which the route never sets.")] },
  "clean-one": { id: "clean-one", guards: "g", language: "ts", framework: "none", clean: true, graph: {}, bugs: [] },
};
const NAMES = Object.keys(SPECS);
const caseIds = Object.fromEntries(NAMES.map((n, i) => [n, `planted/${n}@${String(i + 1).repeat(8)}`]));

// A planted run folder made by the runner's own helpers. `body(name)` is the
// control's answer for a case, `findings(name)` the OpenQodex arm's; either
// may return "unstarted" (no attempt) or "failed" (a failed attempt).
function savedRun({ reviewer = "control", body = () => "The change reads past the array end.", findings = () => [finding()], suite = "planted" } = {}) {
  const folder = tempDir("oq-planted-judge-run-");
  const { jobs, configs } = planJobs({ cases: NAMES, caseIds, reviewers: [reviewer], graph: [reviewer === "control" ? "off" : "on"], repeat: 1 });
  const settings = { runId: "planted-judge-test", mode: "review", suite, split: "dev", purpose: null, splitHash: null, path: "laptop", cases: NAMES, caseIds: NAMES.map((n) => caseIds[n]), caseHashes: Object.fromEntries(NAMES.map((n) => [n, `${String(NAMES.indexOf(n) + 1).repeat(8)}${"0".repeat(56)}`])), configs, repeat: 1, reviewers: { [reviewer]: { model: "claude-opus-5-5", version: "fixture" } }, build: { commit: "d".repeat(40), dirty: true } };
  write(join(folder, "manifest.json"), runManifest({ startedAt: "2026-12-04T00:00:00Z", settings, jobs }));
  for (const n of NAMES) write(join(folder, "cases", `${n}.json`), SPECS[n]);
  for (const job of jobs) {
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

async function provider() {
  const seen = [];
  const calls = [];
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
        match = JSON.parse(request.messages.find((m) => m.role === "user").content).golden.some((g) => g.includes("NAMED"));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "gpt-5.2", choices: [{ message: { content: probe ? "yes" : JSON.stringify({ match, reasoning: "Scripted." }) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const envFile = join(tempDir("oq-planted-judge-provider-"), "model.env");
  writeFileSync(envFile, `AZURE_OPENAI_BASE_URL=http://127.0.0.1:${server.address().port}/v1\nAZURE_OPENAI_KEY=scripted-provider-key\n`);
  return { seen, calls, envFile, close: () => new Promise((resolve) => server.close(resolve)) };
}

// The benchmark root the judge reads boards.json and calibrations from, with a wave of its own.
function rootFixture() {
  const root = tempDir("oq-planted-judge-root-");
  mkdirSync(join(root, "outside"), { recursive: true });
  writeFileSync(join(root, "outside/boards.json"), readFileSync(join(benchRoot, "outside/boards.json")));
  const calibration = read(join(benchRoot, "index/calibration/greptile-2026-10-27.json"));
  calibration.costUsd = 0.5;
  write(join(root, "index/calibration/fixture-calibration.json"), calibration);
  newWave("fixture-wave", { root });
  return root;
}

async function cli(args, model, root) {
  return new Promise((resolve, reject) => {
    const module = JSON.stringify(`file://${SCRIPT}`);
    const child = spawn(process.execPath, ["--input-type=module", "--eval", `import { main } from ${module}; main(${JSON.stringify(args)}, { root: ${JSON.stringify(root)} }).catch((e) => { console.error(e.message.replaceAll("\\n", " ")); process.exitCode = 2; });`], { env: { ...process.env, OPENQODEX_BENCH_MODEL_ENV: model ? model.envFile : join(root, "must-not-read-model.env") } });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const priced = (folder, out) => [folder, "--out", out, "--max-usd", "1", "--wave", "fixture-wave"];
const sentOf = (request) => JSON.parse(request.messages.find((m) => m.role === "user").content);

it("P1 P2 P4 P7 P8: the control's text that names a planted bug counts it found, one board-judge call per bug, clean cases unsent, written as a diagnostic outside the run", async () => {
  const root = rootFixture();
  const body = (name) => `Review of ${name}: the loop reads past the array end.`;
  const folder = savedRun({ body });
  const out = join(tempDir("oq-planted-judge-out-"), "control");
  const model = await provider();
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
    const lines = readFileSync(join(root, "index/waves/fixture-wave.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const reservation = lines.find((l) => l.kind === "reserve");
    expect(reservation).toMatchObject({ path: "judge-planted", forecastUsd: 1 });
    expect(lines.some((l) => l.kind === "settle" && l.id === reservation.id)).toBe(true);
  } finally { await model.close(); }
});

it("P2: the OpenQodex arm's findings are sent as the Greptile board formats them, through the same judge on the same bugs", async () => {
  const root = rootFixture();
  const folder = savedRun({ reviewer: "claude", findings: (name) => (name === "clean-one" ? [] : [finding()]) });
  const out = join(tempDir("oq-planted-judge-out-"), "claude");
  const model = await provider();
  try {
    const result = await cli(priced(folder, out), model, root);
    expect(result.code, result.stderr).toBe(0);
    expect(model.seen).toHaveLength(3);
    const f = finding();
    expect(sentOf(model.seen[0]).comments, "the finding is not formatted as the board formats it").toEqual([`${f.file_path}:${f.line_number}: ${f.title}${/[.!?]$/.test(f.title) ? "" : "."} ${f.problem} ${f.consequence} Fix: ${f.fix}`]);
    expect(read(join(out, "diagnostic.json")).perTool["openqodex-cli-claude-r1"]).toMatchObject({ found: 2, of: 3 });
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
