// The forecast unit of the two diagnostic judges (lib/diagnostic-judge.mjs
// calibrationUnit). Failures guarded, written before the code:
// D1. A form calibration (calibrate.mjs --form) or a failed one sets the
//     forecast: neither is ever used in a comparison, so neither sets the
//     unit, even when it is the newest record whose pins match.
// The spend of a priced pass (spendOnJudge), from the 2026-12-05 review
// (finding numbers in brackets). Only the model provider is a stand-in.
// D2. [2, 5] A paid call is sent though what it could cost passes what is
//     left of --max-usd, the startup probe included.
// D3. [3] A settlement that throws skips the relay's shutdown.
// D4. [12] A relay that fails after its probe was sent settles at 0.
// D5. [16] The relay judges with another model than the board pins.
// D6. [review 2, findings 3, 4, 5, 8] A judge call the provider never
//     answers waits forever, so the pass never settles and keeps the wave's
//     lock: no other spender can reserve while it waits.
// D7. A pass that ends with its spend unknown keeps the wave's lock past
//     its end, though its reservation already holds its room.
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { benchRoot } from "../lib/cases.mjs";
import { boardFingerprint } from "../lib/comparison.mjs";
import { JUDGE_MAX_OUTPUT_TOKENS, judgeBody } from "../lib/calibration-relay.mjs";
import { calibrationUnit, callCeilingUsd, spendOnJudge } from "../lib/diagnostic-judge.mjs";
import { lockHolder, newWave, openWave, settle, waveState } from "../lib/wave.mjs";
import { GREPTILE_PROMPT } from "../outside/boards/greptile-judge.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

it("D1: a form or failed calibration never sets the forecast unit, even when it is the newest whose pins match", () => {
  const root = tempDir("oq-diagnostic-unit-");
  const pin = boardFingerprint("greptile", { root: benchRoot });
  const base = read(join(benchRoot, "index/calibration/greptile-2026-10-27.json"));
  const { form: _form, status: _status, ...plain } = base;
  write(join(root, "index/calibration/a-complete.json"), { ...plain, status: "complete", costUsd: 0.5, counts: { ...base.counts, total: 50 }, endedAt: "2026-10-27T00:00:00Z" });
  write(join(root, "index/calibration/b-form.json"), { ...plain, form: "flat", status: "complete", costUsd: 50, counts: { ...base.counts, total: 50 }, endedAt: "2026-11-01T00:00:00Z" });
  write(join(root, "index/calibration/c-failed.json"), { ...plain, status: "failed", costUsd: 0, counts: { ...base.counts, total: 50 }, endedAt: "2026-11-02T00:00:00Z" });
  expect(calibrationUnit(pin, { root }), "a form or failed calibration set the unit").toBe(0.01);
});

// A scripted provider: `usage(request)` gives each answer's token counts and
// `status(request)` its HTTP status.
async function provider({ usage = () => ({ prompt_tokens: 1, completion_tokens: 1 }), status = () => 200, hang = () => false } = {}) {
  const calls = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      const request = JSON.parse(text);
      calls.push(request);
      const probe = request.messages?.at(-1)?.content === "Reply yes.";
      // A provider that never answers this request.
      if (hang(request)) return;
      const code = status(request);
      if (code !== 200) { res.writeHead(code).end("scripted failure"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: probe ? "yes" : JSON.stringify({ match: true, reasoning: "Scripted." }) }, finish_reason: "stop" }], usage: usage(request) }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const envFile = join(tempDir("oq-diagnostic-provider-"), "model.env");
  writeFileSync(envFile, `AZURE_OPENAI_BASE_URL=http://127.0.0.1:${server.address().port}/v1\nAZURE_OPENAI_KEY=scripted-provider-key\n`);
  return { calls, judged: () => calls.filter((r) => r.messages?.at(-1)?.content !== "Reply yes."), envFile, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

// Runs `fn` with the relay child reading `model`'s settings, and kills any relay child left behind.
async function withProvider(model, fn) {
  const before = process.env.OPENQODEX_BENCH_MODEL_ENV;
  process.env.OPENQODEX_BENCH_MODEL_ENV = model ? model.envFile : join(tempDir("oq-diagnostic-none-"), "missing.env");
  const relays = [];
  try { return await fn(relays); } finally {
    for (const r of relays) { try { process.kill(r.pid, "SIGKILL"); } catch { /* already gone */ } }
    if (before === undefined) delete process.env.OPENQODEX_BENCH_MODEL_ENV; else process.env.OPENQODEX_BENCH_MODEL_ENV = before;
    await model?.close();
  }
}

const pass = (root, extra = {}) => ({ wave: "w", maxUsd: 1, forecast: 0.01, id: "run-1:judge-planted", path: "judge-planted", calls: 1, root, model: "gpt-5.2", ...extra });
const waveRoot = () => { const root = tempDir("oq-diagnostic-wave-"); newWave("w", { root }); return root; };
const journal = (root) => readFileSync(join(root, "index/waves/w.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const request = { golden: ["NAMED: a bug."], comments: ["A review."] };

it("D2: the startup probe is refused when what it could cost passes --max-usd, before any call or reservation", async () => {
  const root = waveRoot();
  const model = await provider();
  await withProvider(model, async () => {
    let worked = false;
    await expect(spendOnJudge(pass(root, { maxUsd: 0.05 }), async () => { worked = true; })).rejects.toThrow(/probe could cost up to USD/);
    expect(worked).toBe(false);
    expect(model.calls, "the probe reached the provider").toHaveLength(0);
    expect(journal(root).filter((l) => l.kind !== "wave"), "a refused pass reserved in the wave").toEqual([]);
  });
});

it("D2: a judge call is refused when what it could cost passes what is left of --max-usd after the measured spend", async () => {
  const root = waveRoot();
  // The probe uses 39,000 output tokens (USD 0.546 at the pinned price) and each judge call 1,000 in and 1,000 out.
  const model = await provider({ usage: (r) => (r.messages?.at(-1)?.content === "Reply yes." ? { prompt_tokens: 10, completion_tokens: 39000 } : { prompt_tokens: 1000, completion_tokens: 1000 }) });
  const probeUsd = (10 * 1.75 + 39000 * 14) / 1e6;
  const callUsd = (1000 * 1.75 + 1000 * 14) / 1e6;
  const ceiling = callCeilingUsd(judgeBody("gpt-5.2", GREPTILE_PROMPT, request), JUDGE_MAX_OUTPUT_TOKENS, { input: 1.75, output: 14 });
  // Room for the first call's ceiling after the probe, and not for the second's after the first.
  const maxUsd = Number((probeUsd + callUsd + ceiling / 2).toFixed(6));
  await withProvider(model, async () => {
    let answered = 0;
    await expect(spendOnJudge(pass(root, { maxUsd }), async (relay) => {
      for (let i = 0; i < 3; i++) { await relay.complete(GREPTILE_PROMPT, request); answered++; }
    })).rejects.toThrow(/judge call could cost up to USD .* is left of --max-usd/);
    expect(answered, "the guard stopped at the wrong call").toBe(1);
    expect(model.judged(), "a judge call past the cap reached the provider").toHaveLength(1);
    const s = journal(root).find((l) => l.kind === "settle");
    expect(s?.actualUsd, "the measured spend was not settled").toBeCloseTo((10 * 1.75 + 39000 * 14 + 1000 * 1.75 + 1000 * 14) / 1e6, 9);
  });
});

it("D3: a settlement that throws still shuts the relay down", async () => {
  const root = waveRoot();
  const model = await provider();
  await withProvider(model, async (relays) => {
    // A person settles the reservation by hand while the pass runs, so the pass's own settlement is refused.
    await expect(spendOnJudge(pass(root), async (relay) => { relays.push(relay); settle(openWave("w", { root }), "run-1:judge-planted", 0); })).rejects.toThrow(/no reservation/);
    expect(relays).toHaveLength(1);
    expect(alive(relays[0].pid), "the relay child outlived the settlement error").toBe(false);
  });
});

it("D4: a relay that fails after its probe was sent leaves the reservation standing; one that failed before any request settles at 0", async () => {
  const probed = waveRoot();
  const model = await provider({ status: () => 500 });
  await withProvider(model, async () => {
    await expect(spendOnJudge(pass(probed), async () => {})).rejects.toThrow(/judge relay|upstream/);
    expect(model.calls, "the probe was not sent").toHaveLength(1);
    expect(waveState(openWave("w", { root: probed })).outstanding.map((r) => r.id), "a probe of unknown cost was settled").toEqual(["run-1:judge-planted"]);
  });
  const unsent = waveRoot();
  await withProvider(null, async () => {
    await expect(spendOnJudge(pass(unsent), async () => {})).rejects.toThrow();
    expect(waveState(openWave("w", { root: unsent })).outstanding, "a relay that sent nothing left its reservation standing").toEqual([]);
    expect(journal(unsent).find((l) => l.kind === "settle")).toMatchObject({ actualUsd: 0 });
  });
  // D7: the standing reservation holds the room; the lock goes with the pass.
  expect(lockHolder(openWave("w", { root: probed })), "a pass of unknown spend kept the wave's lock").toBeNull();
});

it("D6: a judge call the provider never answers stops at its time limit, leaves the reservation standing and gives back the lock", async () => {
  const root = waveRoot();
  const model = await provider({ hang: (r) => r.messages?.at(-1)?.content !== "Reply yes." });
  await withProvider(model, async () => {
    // A pass that hangs fails this test at the bound, never at a machine's speed.
    const ended = Promise.race([spendOnJudge(pass(root, { callMs: 500 }), (relay) => relay.complete(GREPTILE_PROMPT, request)).then(() => "answered", (error) => error.message), new Promise((resolve) => setTimeout(resolve, 15_000, "hung"))]);
    expect(await ended).toMatch(/no answer within 500 ms/);
    expect(waveState(openWave("w", { root })).outstanding.map((r) => r.id), "a call of unknown cost was settled").toEqual(["run-1:judge-planted"]);
    expect(lockHolder(openWave("w", { root })), "the pass kept the wave's lock").toBeNull();
  });
}, 30_000);

it("D5: a relay serving another model than the board pins is refused before any judge call", async () => {
  const root = waveRoot();
  const model = await provider();
  await withProvider(model, async () => {
    let worked = false;
    await expect(spendOnJudge(pass(root, { model: "gpt-6.1-sol" }), async () => { worked = true; })).rejects.toThrow(/relay model gpt-5\.2 differs from the board pin gpt-6\.1-sol/);
    expect(worked).toBe(false);
    expect(model.judged()).toHaveLength(0);
    expect(journal(root).find((l) => l.kind === "settle"), "the probe's measured spend was not settled").toBeDefined();
  });
});
