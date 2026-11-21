// What the benchmark needs to know about a reviewer before it spends on
// one: its version, whether it is logged in, which model it answers with,
// and, after a failed review, whether a limit or a login wall stopped it.
//
// Failure list, written before the code:
// 1. The probe answers with a different model than the reviewer would
//    (user settings pick another model): it runs with the same isolation
//    flags as the reviewer (no setting sources) and the same environment
//    allowlist, so the model it reports is the reviewer's.
// 2. A usage limit, a rate limit or a login wall reads as a product failure
//    and the run carries on into more failures: the probe's text is checked
//    for them, and the caller stops the run at once.
// 3. The probe hangs: it has a timeout and counts as failed.
// 4. The probe costs more than a few tokens: one short prompt, no tools.
// 5. The Codex model is guessed, or taken from a variable Codex never reads:
//    it is read from the header Codex prints, or recorded as unknown. A
//    pinned model goes to the probe as -m, as the driver passes it.
// 6. A run spends on a reviewer the build under test has no driver for
//    (Antigravity before its driver lands): the probe reads the build's
//    reviewer names first and says so in one line.
// 7. Antigravity signed out, or pinned to a model agy does not offer, is
//    found only when the first review fails: the probe runs `agy models`,
//    which needs the sign-in and makes no model call, in the environment
//    the driver gives agy, and the pin must be one of the ids it lists.
// 8. Antigravity's model is recorded from the --model it was asked for:
//    agy's stream only repeats the flag, so the probe makes one short call
//    with the pin and reads the model agy's transcript names on its model
//    step (as the driver does after each answer), or fails.
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildReviewers } from "./fair.mjs";

const run = promisify(execFile);

function withInput(cmd, args, input, env, timeoutMs, cwd = undefined) {
  return new Promise((done) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let error = null;
    const timer = setTimeout(() => {
      error = `timed out after ${timeoutMs / 1000} s`;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", (e) => (error = e.message));
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr, error });
    });
    child.stdin.end(input);
  });
}

// The environment the Claude Code reviewer gets (packages/review/src/agents/claude.ts reviewerEnv).
const ALWAYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM", "TZ", "CLAUDE_CONFIG_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
const ANTHROPIC = /^ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|MODEL|SMALL_FAST_MODEL|CUSTOM_HEADERS|DEFAULT_[A-Z_]+_MODEL)$/;

export function claudeEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (ALWAYS.includes(k) || k.startsWith("LC_") || ANTHROPIC.test(k)) out[k] = v;
  }
  return out;
}

// Words that mean the account, not the product, stopped the review.
export const BLOCKED = /usage limit|rate limit|rate_limit|limit reached|hit your limit|quota|credit balance|overloaded|not logged in|log in|login|authenticat|unauthorized|forbidden|billing/i;

// `effort`: passed as --effort, as the driver passes OPENQODEX_CLAUDE_EFFORT.
// Claude Code names no effort in its output, so the probe shows only that
// the flag is accepted; the run checks the value against the list first.
export async function probeClaude({ env = process.env, timeoutMs = 120_000, effort = null } = {}) {
  const e = claudeEnv(env);
  let version = null;
  try {
    const { stdout } = await run("claude", ["--version"], { env: e, timeout: 20_000 });
    version = /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? stdout.trim();
  } catch (error) {
    return { ok: false, blocked: false, version, model: null, text: `claude --version failed: ${String(error.message).split("\n")[0]}` };
  }
  const args = [
    "-p",
    "--output-format", "json",
    "--setting-sources", "",
    "--settings", JSON.stringify({ autoMemoryEnabled: false, hooks: {}, disableAllHooks: true }),
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {} }),
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(effort ? ["--effort", effort] : []),
    // --tools takes a list, so the prompt goes on standard input, not after it.
    "--tools", "",
  ];
  const r = await withInput("claude", args, "Reply with the single word ok.", e, timeoutMs);
  const out = r.stdout;
  if (out.trim() === "") {
    const text = `${r.error ?? `exit ${r.code}`} ${r.stderr}`.trim();
    return { ok: false, blocked: BLOCKED.test(text), version, model: null, text };
  }
  let result;
  try {
    result = JSON.parse(out);
  } catch {
    return { ok: false, blocked: BLOCKED.test(out), version, model: null, text: out.slice(0, 500) };
  }
  const models = Object.keys(result.modelUsage ?? {});
  const text = String(result.result ?? "");
  const ok = result.is_error !== true && /\bok\b/i.test(text);
  return { ok, blocked: !ok && BLOCKED.test(text), version, model: models.length === 1 ? models[0] : models.length === 0 ? null : models, text: text.slice(0, 500), costUsd: result.total_cost_usd ?? null };
}

// The environment the Codex reviewer gets (packages/review/src/agents/codex.ts codexEnv).
const CODEX_ALWAYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM", "TZ", "CODEX_HOME", "CODEX_CA_CERTIFICATE", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE"];

export function codexEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && (CODEX_ALWAYS.includes(k) || k.startsWith("LC_"))) out[k] = v;
  return out;
}

/**
 * Whether a laptop review bills per call, for the wave cap (lib/wave.mjs).
 * Claude Code does when its environment holds an Anthropic key or token;
 * without one it runs on the subscription. Codex gets no key from the
 * environment (codexEnv), so it bills per call unless its own login file
 * says a ChatGPT login. A login that cannot be read counts as billed.
 */
export function laptopMetered(name, env = process.env) {
  if (name === "claude" || name === "control") {
    const e = claudeEnv(env);
    return Boolean(e.ANTHROPIC_API_KEY || e.ANTHROPIC_AUTH_TOKEN);
  }
  // Antigravity on a Google login bills nothing per call; a Gemini key in
  // the environment may.
  if (name === "antigravity") return Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
  if (name === "codex") {
    try {
      const auth = JSON.parse(readFileSync(join(env.CODEX_HOME || join(env.HOME ?? "", ".codex"), "auth.json"), "utf8"));
      return !(auth.auth_mode === "chatgpt" && !auth.OPENAI_API_KEY);
    } catch {
      return true;
    }
  }
  return true;
}

// Codex's model comes from its own output: the reviewer runs with
// --ignore-user-config and its JSON stream never names the model, so the
// probe runs one tiny `codex exec` the same way (user config ignored) and
// reads the `model:` line of the header Codex prints. A pinned model goes
// in as -m, the way the driver passes OPENQODEX_CODEX_MODEL, so the header
// names the model the reviews will ask for.
// `effort`: passed as model_reasoning_effort, as the driver passes
// OPENQODEX_CODEX_EFFORT; the header's `reasoning effort:` line says what
// Codex used, so the run can refuse another.
export async function probeCodex({ env = process.env, timeoutMs = 120_000, model = null, effort = null } = {}) {
  const e = codexEnv(env);
  let version = null;
  try {
    const { stdout } = await run("codex", ["--version"], { env: e, timeout: 20_000 });
    version = /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? stdout.trim();
  } catch (error) {
    return { ok: false, blocked: false, version, model: null, text: `codex --version failed: ${String(error.message).split("\n")[0]}` };
  }
  const dir = mkdtempSync(join(tmpdir(), "oq-bench-codex-"));
  const args = ["exec", ...(model ? ["-m", model] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []), "--color", "never", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "-C", dir, "-c", 'approval_policy="never"', "-s", "read-only", "-"];
  const r = await withInput("codex", args, "Reply with the single word ok.", e, timeoutMs).finally(() => rmSync(dir, { recursive: true, force: true }));
  const ok = r.code === 0 && /\bok\b/i.test(r.stdout);
  return { ok, blocked: !ok && BLOCKED.test(`${r.stderr} ${r.stdout}`), version, model: codexModelFrom(r.stderr), effort: codexEffortFrom(r.stderr), text: ok ? "ok" : `${r.error ?? `exit ${r.code}`}: ${r.stderr.trim().split("\n").slice(-3).join(" | ")}` };
}

/** The `reasoning effort:` line of the header Codex prints, or null. */
export function codexEffortFrom(header) {
  return /^reasoning effort:\s*(\S+)\s*$/m.exec(String(header ?? ""))?.[1] ?? null;
}

export function codexModelFrom(header) {
  return /^model:\s*(\S+)\s*$/m.exec(String(header ?? ""))?.[1] ?? "unknown";
}

// The environment the Antigravity reviewer gets (packages/review/src/agents/antigravity.ts agyEnv):
// no Gemini key, so the probe is signed in only if the reviewer will be.
const AGY_ALWAYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM", "TZ", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE"];

export function agyEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && (AGY_ALWAYS.includes(k) || k.startsWith("LC_"))) out[k] = v;
  if (out.PATH !== undefined) out.PATH = out.PATH.split(":").filter((d) => d.startsWith("/")).join(":");
  out.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return out;
}

// The model ids `agy models` prints, one per line before a tab and its display name.
export function agyModelIds(stdout) {
  return [...String(stdout ?? "").matchAll(/^([a-z0-9][a-z0-9.-]*)\t/gm)].map((m) => m[1]);
}

// The models agy's transcript for a conversation names on its model steps,
// once each (packages/review/src/agents/antigravity.ts agyTranscriptModels).
export function agyTranscriptModels(home, conversationId) {
  if (typeof conversationId !== "string" || !/^[A-Za-z0-9-]{1,80}$/.test(conversationId)) return [];
  let text;
  try {
    text = readFileSync(join(home, ".gemini", "antigravity-cli", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"), "utf8");
  } catch {
    return [];
  }
  const models = [];
  for (const line of text.split("\n")) {
    let s;
    try {
      s = JSON.parse(line);
    } catch {
      continue;
    }
    if (s?.source === "MODEL" && typeof s.model === "string" && s.model !== "" && !models.includes(s.model)) models.push(s.model);
  }
  return models;
}

// Antigravity: the build must have its driver, `agy` must answer --version,
// and `agy models` must exit 0 (signed in; it makes no model call) and list
// the pin. Then one short call with the pin, in an empty folder, and the
// model is the one agy's transcript names for it; each review's usage record
// names its own the same way.
export async function probeAntigravity({ env = process.env, cli = null, model = null, timeoutMs = 120_000 } = {}) {
  const names = cli ? buildReviewers(cli) : null;
  if (!names?.includes("antigravity")) return { ok: false, blocked: false, version: null, model: null, text: `the build under test has no Antigravity reviewer driver (it knows ${names ? names.join(", ") : "no reviewer list"}); build a CLI that has packages/review/src/agents/antigravity.ts with node benchmark/build-cli.mjs` };
  const e = agyEnv(env);
  let version;
  try {
    const { stdout } = await run("agy", ["--version"], { env: e, timeout: 20_000 });
    version = /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? stdout.trim();
  } catch (error) {
    return { ok: false, blocked: false, version: null, model: null, text: `agy --version failed: ${String(error.message).split("\n")[0]}` };
  }
  let listed;
  try {
    listed = agyModelIds((await run("agy", ["models"], { env: e, timeout: 20_000 })).stdout);
  } catch (error) {
    const lastLine = (t) => String(t ?? "").split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
    const said = lastLine(error.stderr) ?? lastLine(error.stdout) ?? String(error.message).split("\n")[0];
    const signedOut = /sign in/i.test(said);
    return { ok: false, blocked: signedOut, version, model: null, text: `agy models failed${signedOut ? ", so Antigravity is not signed in" : ""}: ${said}` };
  }
  if (model && !listed.includes(model)) return { ok: false, blocked: false, version, model: null, text: `agy models does not list the pinned model ${model} (it lists ${listed.length > 0 ? listed.join(", ") : "none"})` };
  // The driver's model when unpinned (AGY_MODEL, or OPENQODEX_ANTIGRAVITY_MODEL).
  const asked = model ?? env.OPENQODEX_ANTIGRAVITY_MODEL ?? "gemini-4-neon-high";
  const dir = mkdtempSync(join(tmpdir(), "oq-bench-agy-"));
  const args = ["--print", "Reply with the single word ok.", "--output-format", "json", "--model", asked, "--sandbox", "--disable-slash-commands"];
  const r = await withInput("agy", args, "", e, timeoutMs, dir).finally(() => rmSync(dir, { recursive: true, force: true }));
  let result = null;
  try {
    result = JSON.parse(r.stdout);
  } catch {
    // reported below
  }
  if (r.code !== 0 || result?.status !== "SUCCESS" || !/\bok\b/i.test(String(result?.response ?? ""))) {
    const said = String(result?.error ?? r.error ?? r.stderr).trim().split("\n").slice(-3).join(" | ");
    return { ok: false, blocked: BLOCKED.test(`${r.stderr} ${r.stdout}`), version, model: null, text: `agy's probe call with the model ${asked} failed (${r.error ?? `exit ${r.code}`}): ${said}` };
  }
  const served = agyTranscriptModels(e.HOME ?? homedir(), result.conversation_id);
  if (served.length === 0) return { ok: false, blocked: false, version, model: null, text: `agy answered the probe call (conversation ${result.conversation_id}) but its transcript names no model, so the model that answered cannot be recorded` };
  return { ok: true, blocked: false, version, model: served.join(", "), text: "ok" };
}

export function probeReviewer(name, opts) {
  if (name === "claude") return probeClaude(opts);
  if (name === "codex") return probeCodex(opts);
  if (name === "antigravity") return probeAntigravity(opts);
  return Promise.resolve({ ok: false, blocked: false, version: null, model: null, text: `no probe for reviewer ${name}` });
}

// A review the reviewer did not finish because its process failed, timed
// out or could not start, as opposed to a review the product judged
// incomplete (an unread range, a failed answer check).
export const REVIEWER_FAILED = /^(the reviewer (timed out|stopped|exited|failed|is no longer running)|could not start the reviewer|no reviewer process)/;
