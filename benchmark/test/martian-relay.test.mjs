// Failure cases guarded for Martian usage relay and real GPT-5.2 billing:
// 1. A transient upstream 429 or 503 permanently trips/aborts the relay on the
//    first error instead of retrying up to the bounded retry count.
// 2. A non-retryable 401/400 or a served-model mismatch retries or slips past
//    without aborting the relay.
// 3. Concurrent HTTP requests bypass the in-relay maxUsd budget cap and reach
//    upstream past the cap.
// 4. Unknown usage (missing usage fields or truncated response) or an abnormal
//    subprocess exit settles the wave reservation to $0 instead of leaving it
//    standing and releasing the lock.
// 5. OPENAI_BASE_URL / OPENAI_API_KEY or the real upstream key leaks into the
//    Martian Python subprocess environment instead of using the sanitized
//    loopback relay MARTIAN_BASE_URL + temporary bearer key.
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { startRelay } from "../lib/aacr-relay.mjs";
import { costOfUsage } from "../lib/calibration.mjs";
import { relayClient } from "../lib/calibration-relay.mjs";
import { diagnosticLabel } from "../lib/diagnostic-judge.mjs";
import { MARTIAN_BOARD } from "../lib/martian-board.mjs";
import { lockHolder, newWave, openWave, releaseLock, reserve, settle, waveState } from "../lib/wave.mjs";
import { defaultMartianCapUsd, MARTIAN_RELAY_DEFAULT_MAX_OUTPUT_TOKENS, martianJudge, runPipeline } from "../outside/boards/martian-judge.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const GPT52_PRICE = { input: 1.75, cachedInput: 0.175, output: 14 };

async function startUpstream(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const apiKey = "upstream-secret-key-do-not-leak";
  return {
    baseUrl,
    apiKey,
    settings: { baseUrl, apiKey, authHeader: "api-key" },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

const chatReq = (relay, payload) =>
  fetch(`${relay.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${relay.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

const completionJson = ({ model = "gpt-5.2", content = "ok", usage = { prompt_tokens: 1000, completion_tokens: 200 } } = {}) =>
  JSON.stringify({
    id: "cmpl-1",
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    ...(usage !== null ? { usage } : {}),
  });

describe("in-relay transient retries, budget cap admission, served-model pin, and usage accounting", () => {
  it("retries a simulated 429 and 503 followed by 200 without aborting, and settles actual token usage into the wave journal", async () => {
    let calls = 0;
    const failures = [];
    const upstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        calls++;
        if (calls === 1) { res.writeHead(429, { "retry-after": "0" }).end("rate limited"); return; }
        if (calls === 2) { res.writeHead(503).end("service unavailable"); return; }
        res.writeHead(200, { "content-type": "application/json" }).end(completionJson({ usage: { prompt_tokens: 2000, completion_tokens: 500 } }));
      });
    });
    const waveRoot = tempDir("oq-relay-429-wave-");
    const wave = newWave("relay-429", { root: waveRoot });
    const runId = "run-429:judge-martian";
    reserve(wave, { id: runId, path: "judge-martian", forecastUsd: 1.0 });
    const relay = await startRelay(upstream.settings, {
      trackUsage: true,
      maxTransientRetries: 3,
      retryBaseMs: 5,
      maxUsd: 1.0,
      price: GPT52_PRICE,
      expectedModel: "gpt-5.2",
      onFailure: (msg) => failures.push(msg),
    });
    try {
      const resp = await chatReq(relay, { model: "gpt-5.2", messages: [{ role: "user", content: "judge" }], max_completion_tokens: 1000 });
      expect(resp.status).toBe(200);
      expect(failures).toEqual([]);
      expect(calls).toBe(3);
      const counts = relay.counts();
      expect(counts.upstreamStatuses).toEqual({ 429: 1, 503: 1, 200: 1 });
      expect(counts.transientRetries).toBe(2);
      expect(counts.usage).toEqual({ responses: 1, missing: 0, inputTokens: 2000, outputTokens: 500, cachedTokens: 0 });
      expect(counts.servedModels).toEqual(["gpt-5.2"]);

      const actualUsd = costOfUsage(counts.usage, "gpt-5.2");
      const expectedUsd = (2000 * 1.75 + 500 * 14) / 1_000_000;
      expect(actualUsd).toBeCloseTo(expectedUsd, 9);
      settle(wave, runId, actualUsd);
      const journal = readFileSync(openWave("relay-429", { root: waveRoot }).file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(journal[2]).toMatchObject({ kind: "settle", id: runId });
      expect(journal[2].estimated).toBeUndefined();
      expect(journal[2].actualUsd).toBeCloseTo(expectedUsd, 9);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it("aborts immediately on non-retryable 401 and on served-model mismatch without retrying", async () => {
    let authCalls = 0;
    const authFailures = [];
    const authUpstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => { authCalls++; res.writeHead(401).end("unauthorized"); });
    });
    const authRelay = await startRelay(authUpstream.settings, {
      trackUsage: true,
      maxTransientRetries: 3,
      retryBaseMs: 5,
      onFailure: (msg) => authFailures.push(msg),
    });
    try {
      const r = await chatReq(authRelay, { model: "gpt-5.2", messages: [{ role: "user", content: "hi" }] });
      expect(r.status).toBe(401);
      expect(authCalls).toBe(1);
      expect(authFailures).toEqual(["judge relay: upstream returned 401; stopped"]);
      expect((await chatReq(authRelay, { model: "gpt-5.2", messages: [{ role: "user", content: "next" }] })).status).toBe(503);
    } finally {
      await authRelay.close();
      await authUpstream.close();
    }

    const mismatchFailures = [];
    const mismatchUpstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(completionJson({ model: "gpt-4o" })));
    });
    const mismatchRelay = await startRelay(mismatchUpstream.settings, {
      trackUsage: true,
      maxTransientRetries: 3,
      retryBaseMs: 5,
      expectedModel: "gpt-5.2",
      onFailure: (msg) => mismatchFailures.push(msg),
    });
    try {
      const r = await chatReq(mismatchRelay, { model: "gpt-5.2", messages: [{ role: "user", content: "hi" }] });
      expect(r.status).toBe(502);
      expect(mismatchFailures[0]).toMatch(/served model "gpt-4o", expected "gpt-5.2"/);
    } finally {
      await mismatchRelay.close();
      await mismatchUpstream.close();
    }
  });

  it("enforces in-relay budget cap admission across concurrent requests and aborts before sending over-budget calls upstream", async () => {
    let upstreamHits = 0;
    const failures = [];
    const upstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        upstreamHits++;
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" }).end(completionJson({ usage: { prompt_tokens: 100, completion_tokens: 100 } }));
        }, 40);
      });
    });
    // Each call with max_completion_tokens: 1000 has ceiling >= 0.014 USD.
    // A cap of 0.030 USD admits 2 concurrent calls (0.028+ USD) and refuses the 3rd BEFORE upstream.
    const relay = await startRelay(upstream.settings, {
      trackUsage: true,
      maxTransientRetries: 2,
      retryBaseMs: 5,
      maxUsd: 0.03,
      price: GPT52_PRICE,
      expectedModel: "gpt-5.2",
      onFailure: (msg) => failures.push(msg),
    });
    try {
      const body = { model: "gpt-5.2", messages: [{ role: "user", content: "concurrent" }], max_completion_tokens: 1000 };
      const results = await Promise.all([chatReq(relay, body), chatReq(relay, body), chatReq(relay, body)]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 200, 402]);
      expect(upstreamHits, "over-budget concurrent call reached upstream").toBe(2);
      expect(failures.some((f) => /budget cap USD 0\.03 exceeded/.test(f))).toBe(true);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it("leaves the wave reservation standing (never settling to $0) when upstream omits usage", async () => {
    const upstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(completionJson({ usage: null })));
    });
    const waveRoot = tempDir("oq-relay-unknown-wave-");
    const wave = newWave("relay-unknown", { root: waveRoot });
    const runId = "run-unknown:judge-martian";
    reserve(wave, { id: runId, path: "judge-martian", forecastUsd: 0.5 });
    const relay = await startRelay(upstream.settings, {
      trackUsage: true,
      maxTransientRetries: 2,
      retryBaseMs: 5,
      maxUsd: 0.5,
      price: GPT52_PRICE,
      expectedModel: "gpt-5.2",
    });
    try {
      const r = await chatReq(relay, { model: "gpt-5.2", messages: [{ role: "user", content: "no-usage" }], max_completion_tokens: 500 });
      expect(r.status).toBe(200);
      const counts = relay.counts();
      expect(counts.usage.missing).toBe(1);
      expect(() => costOfUsage(counts.usage, "gpt-5.2")).toThrow(/usage is missing/);
      // Mirror martian-judge.mjs finally block: unknown usage leaves reservation standing and releases lock.
      let spent = null;
      try { spent = costOfUsage(counts.usage, "gpt-5.2"); } catch { spent = null; }
      if (spent !== null) settle(wave, runId, spent);
      releaseLock(wave);
      expect(waveState(openWave("relay-unknown", { root: waveRoot })).outstanding.map((x) => x.id)).toEqual([runId]);
      expect(lockHolder(openWave("relay-unknown", { root: waveRoot }))).toBeNull();
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it("completes 16 concurrent calls without max_tokens under Martian's default cap and output ceiling", async () => {
    const failures = [];
    const upstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" }).end(completionJson({ usage: { prompt_tokens: 500, completion_tokens: 200 } }));
        }, 30);
      });
    });
    const capUsd = defaultMartianCapUsd(0.18, 10);
    const relay = await startRelay(upstream.settings, {
      trackUsage: true,
      maxTransientRetries: 2,
      retryBaseMs: 5,
      maxUsd: capUsd,
      price: GPT52_PRICE,
      defaultMaxOutputTokens: MARTIAN_RELAY_DEFAULT_MAX_OUTPUT_TOKENS,
      expectedModel: "gpt-5.2",
      onFailure: (msg) => failures.push(msg),
    });
    try {
      const body = { model: "gpt-5.2", messages: [{ role: "user", content: "judge this comment" }] };
      const results = await Promise.all(Array.from({ length: 16 }, () => chatReq(relay, body)));
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(failures).toEqual([]);
      expect(relay.counts().usage.responses).toBe(16);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it("does not fail the relay for concurrent requests when one client disconnects mid-request", async () => {
    const failures = [];
    const upstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        setTimeout(() => {
          if (!res.destroyed) res.writeHead(200, { "content-type": "application/json" }).end(completionJson({ usage: { prompt_tokens: 100, completion_tokens: 50 } }));
        }, 80);
      });
    });
    const relay = await startRelay(upstream.settings, {
      trackUsage: true,
      maxTransientRetries: 2,
      retryBaseMs: 5,
      maxUsd: 1,
      price: GPT52_PRICE,
      defaultMaxOutputTokens: MARTIAN_RELAY_DEFAULT_MAX_OUTPUT_TOKENS,
      expectedModel: "gpt-5.2",
      onFailure: (msg) => failures.push(msg),
    });
    try {
      const ac = new AbortController();
      const body = { model: "gpt-5.2", messages: [{ role: "user", content: "disconnect test" }] };
      const cancelled = fetch(`${relay.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${relay.apiKey}` },
        body: JSON.stringify(body),
        signal: ac.signal,
      }).catch(() => "aborted");
      setTimeout(() => ac.abort(), 20);
      expect(await cancelled).toBe("aborted");
      // A follow-up request after the client disconnect must still succeed cleanly.
      const followUp = await chatReq(relay, body);
      expect(followUp.status).toBe(200);
      expect(failures).toEqual([]);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });
});

/** Writes a minimal Python Martian stub checkout that exercises HTTP calls to MARTIAN_BASE_URL. */
function makePythonStub({ failStep = null } = {}) {
  const checkout = tempDir("oq-martian-py-stub-");
  const pkg = join(checkout, "code_review_benchmark");
  const analysis = join(checkout, "analysis");
  mkdirSync(pkg, { recursive: true });
  mkdirSync(analysis, { recursive: true });
  writeFileSync(join(pkg, "__init__.py"), "");
  writeFileSync(join(analysis, "__init__.py"), "");

  // Common HTTP helper using stdlib urllib (no external deps needed).
  writeFileSync(join(pkg, "_http.py"), [
    "import json, os, urllib.request",
    "def call_model(prompt):",
    "  assert 'OPENAI_BASE_URL' not in os.environ, 'OPENAI_BASE_URL leaked'",
    "  assert 'OPENAI_API_KEY' not in os.environ, 'OPENAI_API_KEY leaked'",
    "  assert 'AZURE_OPENAI_KEY' not in os.environ, 'AZURE_OPENAI_KEY leaked'",
    "  base = os.environ['MARTIAN_BASE_URL'].rstrip('/')",
    "  assert base.startswith('http://127.0.0.1:'), f'expected loopback relay, got {base}'",
    "  req = urllib.request.Request(",
    "    f'{base}/chat/completions',",
    "    data=json.dumps({'model': os.environ['MARTIAN_MODEL'], 'messages': [{'role': 'user', 'content': prompt}], 'max_tokens': 500}).encode(),",
    "    headers={'content-type': 'application/json', 'authorization': f\"Bearer {os.environ['MARTIAN_API_KEY']}\"},",
    "    method='POST',",
    "  )",
    "  with urllib.request.urlopen(req) as resp:",
    "    return json.loads(resp.read().decode())",
  ].join("\n"));

  writeFileSync(join(pkg, "step2_extract_comments.py"), [
    "import json, os, pathlib",
    "from code_review_benchmark._http import call_model",
    "data = json.loads(pathlib.Path('results/benchmark_data.json').read_text())",
    "model_dir = pathlib.Path('results') / os.environ['MARTIAN_MODEL']",
    "model_dir.mkdir(parents=True, exist_ok=True)",
    "out = {}",
    "for url, entry in data.items():",
    "  out[url] = {}",
    "  for r in entry['reviews']:",
    "    call_model('extract')",
    "    out[url][r['tool']] = [{'text': c['body']} for c in r['review_comments']]",
    "(model_dir / 'candidates.json').write_text(json.dumps(out))",
  ].join("\n"));

  writeFileSync(join(pkg, "step2_5_dedup_candidates.py"), [
    "import json, os, pathlib, sys",
    failStep === "dedup" ? "sys.exit(1)" : "",
    "from code_review_benchmark._http import call_model",
    "model_dir = pathlib.Path('results') / os.environ['MARTIAN_MODEL']",
    "cands = json.loads((model_dir / 'candidates.json').read_text())",
    "out = {}",
    "for url, tools in cands.items():",
    "  out[url] = {}",
    "  for tool, items in tools.items():",
    "    call_model('dedup')",
    "    out[url][tool] = [[i] for i in range(len(items))]",
    "(model_dir / 'dedup_groups.json').write_text(json.dumps(out))",
    "print('Fallbacks: 0')",
  ].join("\n"));

  writeFileSync(join(pkg, "step3_judge_comments.py"), [
    "import json, os, pathlib",
    "from code_review_benchmark._http import call_model",
    "data = json.loads(pathlib.Path('results/benchmark_data.json').read_text())",
    "model_dir = pathlib.Path('results') / os.environ['MARTIAN_MODEL']",
    "cands = json.loads((model_dir / 'candidates.json').read_text())",
    "out = {}",
    "for url, entry in data.items():",
    "  out[url] = {}",
    "  for r in entry['reviews']:",
    "    call_model('judge')",
    "    items = cands[url][r['tool']]",
    "    gold = entry['golden_comments']",
    "    tps = [{'golden_comment': gold[0]['comment'], 'matched_candidate': items[0]['text'], 'confidence': 0.9}] if items and gold else []",
    "    out[url][r['tool']] = {'total_candidates': len(items), 'total_golden': len(gold), 'errors_count': 0, 'true_positives': tps, 'false_positives': []}",
    "(model_dir / 'evaluations.json').write_text(json.dumps(out))",
  ].join("\n"));

  writeFileSync(join(analysis, "score_profiles.py"), [
    "PROFILE_CATEGORIES = {'strict': ['bug'], 'core': ['bug'], 'all': ['bug']}",
    "def _load_golden_categories(results): return {}",
    "def score_tools(evaluations, golden, profile, beta):",
    "  tools = {}",
    "  for url, by_tool in evaluations.items():",
    "    for tool, ev in by_tool.items():",
    "      tp = len(ev['true_positives'])",
    "      fp = len(ev['false_positives'])",
    "      fn = ev['total_golden'] - tp",
    "      p = tp / (tp + fp) if (tp + fp) else 0.0",
    "      r = tp / (tp + fn) if (tp + fn) else 0.0",
    "      f1 = (2 * p * r / (p + r)) if (p + r) else 0.0",
    "      tools[tool] = {'precision': p, 'recall': r, 'f1': f1, 'fbeta': f1, 'tp': tp, 'fp': fp, 'fn': fn, 'prs': 1}",
    "  return tools",
    "if __name__ == '__main__': print('Profile: CORE ok')",
  ].join("\n"));

  return checkout;
}

describe("end-to-end runPipeline through relayClient with Python subprocess", () => {
  it("routes Python through loopback relay with OPENAI_* sanitized, survives a 429->200, writes diagnostic.json with publishable: false, and settles actual usage", async () => {
    let calls = 0;
    const upstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        calls++;
        // Call 1 is the startup probe ("Reply yes."), call 2 hits 429, call 3+ return 200 with real tokens.
        if (calls === 2) { res.writeHead(429, { "retry-after": "0" }).end("rate limited"); return; }
        res.writeHead(200, { "content-type": "application/json" }).end(completionJson({ usage: { prompt_tokens: 500, completion_tokens: 100 } }));
      });
    });
    const envDir = tempDir("oq-martian-relay-env-");
    const envFile = join(envDir, "azure.env");
    writeFileSync(envFile, `AZURE_OPENAI_BASE_URL=${upstream.baseUrl}\nAZURE_OPENAI_KEY=${upstream.apiKey}\n`);
    chmodSync(envFile, 0o600);

    const prevEnv = {
      OPENQODEX_BENCH_MODEL_ENV: process.env.OPENQODEX_BENCH_MODEL_ENV,
      OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    process.env.OPENQODEX_BENCH_MODEL_ENV = envFile;
    process.env.OPENAI_BASE_URL = "https://should-be-stripped.example.test/v1";
    process.env.OPENAI_API_KEY = "should-be-stripped";

    const waveRoot = tempDir("oq-martian-relay-wave-");
    const wave = newWave("martian-e2e", { root: waveRoot });
    const runId = "seen-run:judge-martian-seen-diagnostic";
    reserve(wave, { id: runId, path: "judge-martian", forecastUsd: 2.0 });

    const out = tempDir("oq-martian-relay-out-");
    const url = "https://github.com/example/repo/pull/1";
    const fid = "a".repeat(64);
    const data = {
      [url]: {
        golden_comments: [{ comment: "Null check missing.", severity: "High", category: "bug" }],
        openqodex: { caseId: "martian/demo@12345678", case: "demo" },
        reviews: [{
          tool: "openqodex-cli-claude-r1",
          pr_url: url,
          review_comments: [{ path: "src/a.ts", line: 10, body: "Null check missing. Fails on empty input." }],
          openqodex: { caseId: "martian/demo@12345678", case: "demo", config: "claude-graph-on", repeat: 1, attempt: 1, status: "complete", findingIds: [fid] },
        }],
      },
    };
    writeFileSync(join(out, "benchmark_data.json"), `${JSON.stringify(data, null, 2)}\n`);
    const convert = { tools: [{ tool: "openqodex-cli-claude-r1", held: false }], half: { purpose: "diagnostic", subset: "exposed", cases: 1 } };
    const checkout = makePythonStub();
    const judge = martianJudge();
    const relay = await relayClient({ maxUsd: 2.0, maxTransientRetries: 3, retryBaseMs: 5, expectedModel: judge.served ?? judge.id });
    const meta = { stepsExitedNormally: false };
    try {
      const diagnostic = diagnosticLabel("martian-seen-diagnostic", { purpose: "diagnostic", subset: "exposed", cases: 1 });
      const code = await runPipeline({
        out,
        convert,
        checkout,
        python: "python3",
        state: { commit: MARTIAN_BOARD.commit, tree: "b".repeat(40) },
        judge,
        settings: relay.settings,
        signal: relay.signal,
        diagnostic,
        relay,
        resultMeta: meta,
      });
      expect(code).toBe(0);
      expect(meta.stepsExitedNormally).toBe(true);
      expect(existsSync(join(out, "eval.json")), "seen-diagnostic must never write eval.json").toBe(false);
      const diagDoc = JSON.parse(readFileSync(join(out, "diagnostic.json"), "utf8"));
      expect(diagDoc.publishable).toBe(false);
      expect(diagDoc.seenDiagnostic).toBe(true);
      expect(diagDoc.diagnostic).toMatchObject({ publishable: false });
      expect(diagDoc.relay.upstreamStatuses).toEqual({ 429: 1, 200: 4 });
      expect(diagDoc.relay.transientRetries).toBe(1);
      const toolEval = JSON.parse(readFileSync(join(out, "openqodex-cli-claude-r1", "evaluation.json"), "utf8"));
      expect(toolEval.publishable).toBe(false);

      const counters = await relay.counts();
      const spent = costOfUsage(counters.usage, relay.model);
      expect(spent).toBeCloseTo((4 * 500 * 1.75 + 4 * 100 * 14) / 1_000_000, 9);
      settle(wave, runId, spent);
      expect(waveState(openWave("martian-e2e", { root: waveRoot })).settledUsd).toBeCloseTo(spent, 9);
    } finally {
      await relay.close();
      await upstream.close();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("leaves the wave reservation standing when a Python step exits abnormally", async () => {
    const upstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(completionJson()));
    });
    const envDir = tempDir("oq-martian-abort-env-");
    const envFile = join(envDir, "azure.env");
    writeFileSync(envFile, `AZURE_OPENAI_BASE_URL=${upstream.baseUrl}\nAZURE_OPENAI_KEY=${upstream.apiKey}\n`);
    chmodSync(envFile, 0o600);
    const prevEnv = process.env.OPENQODEX_BENCH_MODEL_ENV;
    process.env.OPENQODEX_BENCH_MODEL_ENV = envFile;

    const waveRoot = tempDir("oq-martian-abort-wave-");
    const wave = newWave("martian-abort", { root: waveRoot });
    const runId = "abort-run:judge-martian";
    reserve(wave, { id: runId, path: "judge-martian", forecastUsd: 2.0 });

    const out = tempDir("oq-martian-abort-out-");
    const url = "https://github.com/example/repo/pull/2";
    writeFileSync(join(out, "benchmark_data.json"), JSON.stringify({
      [url]: {
        golden_comments: [{ comment: "Bug.", severity: "High", category: "bug" }],
        openqodex: { caseId: "martian/demo2@12345678", case: "demo2" },
        reviews: [{ tool: "openqodex-cli-claude-r1", pr_url: url, review_comments: [{ path: "src/a.ts", line: 1, body: "Bug. Details." }], openqodex: { caseId: "martian/demo2@12345678", case: "demo2", config: "claude-graph-on", repeat: 1, attempt: 1, status: "complete", findingIds: ["c".repeat(64)] } }],
      },
    }));
    const checkout = makePythonStub({ failStep: "dedup" });
    const judge = martianJudge();
    const relay = await relayClient({ maxUsd: 2.0, maxTransientRetries: 2, retryBaseMs: 5, expectedModel: judge.served ?? judge.id });
    const meta = { stepsExitedNormally: false };
    try {
      const code = await runPipeline({
        out,
        convert: { tools: [{ tool: "openqodex-cli-claude-r1", held: false }] },
        checkout,
        python: "python3",
        state: { commit: MARTIAN_BOARD.commit, tree: "b".repeat(40) },
        judge,
        settings: relay.settings,
        signal: relay.signal,
        relay,
        resultMeta: meta,
      });
      expect(code).toBe(1);
      expect(meta.stepsExitedNormally).toBe(false);
      // Mirror martian-judge.mjs settlement guard: abnormal exit leaves reservation standing!
      if (meta.stepsExitedNormally) settle(wave, runId, 0);
      releaseLock(wave);
      expect(waveState(openWave("martian-abort", { root: waveRoot })).outstanding.map((r) => r.id)).toEqual([runId]);
      expect(lockHolder(openWave("martian-abort", { root: waveRoot }))).toBeNull();
    } finally {
      await relay.close();
      await upstream.close();
      if (prevEnv === undefined) delete process.env.OPENQODEX_BENCH_MODEL_ENV;
      else process.env.OPENQODEX_BENCH_MODEL_ENV = prevEnv;
    }
  });
});
