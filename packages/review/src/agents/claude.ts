// Claude Code as the reviewer: `claude -p` in the snapshot folder, the brief
// and each correction round as JSON lines on standard input, the event
// stream on standard output as the trace. Every flag below was shown to do
// what its comment says with Claude Code 2.1.289; docs/internal-reviewer-drivers.md
// records the runs.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { ReviewerUsage } from "@openqodex/core";
import { DELIVERY_ROW_BYTES, REVIEWER_TOOLS, REVIEWER_WEB_TOOLS } from "@openqodex/core";
import { checkoutsDir } from "../checkouts.js";
import { claudeHome } from "./homes.js";
import { DEPTH_ENV, TIMED_OUT, findOnPath, killGroup, spawnGroup, streamLog } from "./driver.js";
import type { Detected, ReviewerDriver, ReviewerSession, Turn } from "./driver.js";
import type { ToolCall } from "./trace.js";

const execFileAsync = promisify(execFile);

// The effort levels `claude --effort` takes (Claude Code 2.1.330). Claude
// Code warns and runs at its default on any other value, and names the
// effort nowhere in its output, so a value not on this list is never passed.
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
// The variable that names the effort a review asks Claude Code for, read by
// the driver itself; reviewerEnv never passes it to Claude Code.
export const CLAUDE_EFFORT_ENV = "OPENQODEX_CLAUDE_EFFORT";
export function claudeEffort(env: NodeJS.ProcessEnv = process.env): string | null {
  const e = env[CLAUDE_EFFORT_ENV]?.trim() ?? "";
  return (CLAUDE_EFFORTS as readonly string[]).includes(e) ? e : null;
}

// `web`: WebSearch and WebFetch are added unless the user config sets
// `reviewer_web: off`. `effort`: --effort, else Claude Code's default.
// `partial`: the stream also carries each API response's own events
// (message_start, content deltas, message_stop), which only the
// benchmark's call timing reads (STREAMS_ENV).
export function claudeArgs(web: boolean, effort: string | null = null, partial = false): string[] {
  const tools = web ? [...REVIEWER_TOOLS, ...REVIEWER_WEB_TOOLS] : REVIEWER_TOOLS;
  return [
    "-p",
    // One JSON event per line out, user messages as JSON lines in: the session
    // stays open between answers, so a correction round goes to the same session.
    "--output-format",
    "stream-json",
    "--verbose",
    "--input-format",
    "stream-json",
    // Reading, searching and listing only (and the web, when allowed): no
    // shell, no edits, no subagent.
    "--tools",
    tools.join(","),
    // Anything not allowed is refused without a prompt; reads outside the
    // working folder are not allowed.
    "--permission-mode",
    "dontAsk",
    // No user, project or local settings: no CLAUDE.md, no hooks, no plugins,
    // no permission rules of the developer's.
    "--setting-sources",
    "",
    "--settings",
    // disableAllHooks also stops a hook that a wrapper around the agent adds.
    JSON.stringify({ autoMemoryEnabled: false, hooks: {}, disableAllHooks: true }),
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({ mcpServers: {} }),
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(effort ? ["--effort", effort] : []),
    ...(partial ? ["--include-partial-messages"] : []),
    // dontAsk refuses the web tools unless they are allowed by name.
    ...(web ? ["--allowedTools", REVIEWER_WEB_TOOLS.join(",")] : []),
  ];
}

// The reviewer's environment, from an allowlist: what Claude Code needs to
// run and to find its login (the keychain needs USER on macOS) and nothing
// else, so no token of the developer's (GITHUB_TOKEN, NPM_TOKEN, cloud keys)
// reaches the agent. Cloud provider variables pass only when the developer
// set Claude Code to use that provider. Nothing ties it to a running Claude
// Code session, whether or not `review` runs inside one.
const ALWAYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM", "TZ", "CLAUDE_CONFIG_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
const ANTHROPIC = /^ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|MODEL|SMALL_FAST_MODEL|CUSTOM_HEADERS|DEFAULT_[A-Z_]+_MODEL)$/;
const PROVIDERS: [string, RegExp][] = [
  ["CLAUDE_CODE_USE_BEDROCK", /^(AWS_[A-Z_]+|ANTHROPIC_BEDROCK_BASE_URL)$/],
  ["CLAUDE_CODE_USE_VERTEX", /^(GOOGLE_[A-Z_]+|GCLOUD_[A-Z_]+|CLOUD_ML_REGION|ANTHROPIC_VERTEX_[A-Z_]+|VERTEX_REGION_[A-Z0-9_]+)$/],
  ["CLAUDE_CODE_USE_FOUNDRY", /^ANTHROPIC_FOUNDRY_[A-Z_]+$/],
];

export function reviewerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const provider = PROVIDERS.some(([flag, re]) => env[flag] && (k === flag || re.test(k)));
    if (ALWAYS.includes(k) || k.startsWith("LC_") || ANTHROPIC.test(k) || provider) out[k] = v;
  }
  out[DEPTH_ENV] = "1";
  return out;
}

const DETECT_TIMEOUT_MS = 20_000;

// Bounds on what the stream reader holds, checked as the bytes arrive, so a
// reviewer that prints without end is stopped before it fills memory. One
// event line (a read's result carries the text it read); the tool inputs of
// one answer, as the trace keeps them; and the answer itself, the same limit
// the run applies when it parses it.
const MAX_EVENT_LINE_CHARS = 16 * 1024 * 1024;
const MAX_TRACE_CHARS = 8 * 1024 * 1024;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

async function detect(repoRoot: string): Promise<Detected> {
  const bin = findOnPath("claude", [repoRoot, checkoutsDir()]);
  if (bin === null) return { ok: false, missing: "Claude Code (claude) is not on PATH", fix: "install Claude Code and log in, then review again" };
  const env = reviewerEnv();
  let version: string;
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], { env, timeout: DETECT_TIMEOUT_MS });
    version = /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? stdout.trim();
  } catch (error) {
    return { ok: false, missing: `claude --version failed: ${String((error as Error).message).split("\n")[0]}`, fix: "reinstall Claude Code" };
  }
  if (env.ANTHROPIC_API_KEY) return { ok: true, version, bin };
  let status: { loggedIn?: unknown } = {};
  try {
    const { stdout } = await execFileAsync(bin, ["auth", "status"], { env, timeout: DETECT_TIMEOUT_MS });
    status = JSON.parse(stdout) as { loggedIn?: unknown };
  } catch (error) {
    const out = (error as { stdout?: string }).stdout;
    try {
      status = JSON.parse(out ?? "") as { loggedIn?: unknown };
    } catch {
      status = {};
    }
  }
  if (status.loggedIn !== true) return { ok: false, missing: `Claude Code ${version} is not logged in`, fix: "run claude once and log in, then review again" };
  return { ok: true, version, bin };
}

type Event = Record<string, unknown> & { type?: string; subtype?: string };

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function start(opts: { snapshotDir: string; deadline: number; bin: string; web: boolean }): ReviewerSession {
  const allowed = opts.web ? [...REVIEWER_TOOLS, ...REVIEWER_WEB_TOOLS] : REVIEWER_TOOLS;
  const env = reviewerEnv();
  const log = streamLog("claude");
  const child = spawnGroup(opts.bin, claudeArgs(opts.web, claudeEffort(), log !== null), { cwd: opts.snapshotDir, env });
  // The configuration folder the agent uses, read from the environment it
  // was given as init reads it; it saves its own output for the session there.
  const configDir = claudeHome(env.HOME ?? homedir(), env);
  // Every tool call is kept from the moment the agent asks for it, whether or
  // not a result follows, and whichever turn or nesting it came from.
  const pending = new Map<string, ToolCall>();
  let calls: ToolCall[] = [];
  let traceChars = 0;
  let usage: ReviewerUsage = { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null };
  let sessionId: string | null = null;
  // The models the last result event named (its modelUsage keys).
  let models: string[] = [];
  let failure: string | null = null;
  let waiting: ((t: Turn) => void) | null = null;
  let exited = false;
  // When the account's limit refused the last request, the time it resets
  // (a rate_limit_event that is not "allowed"), so a failure can say when.
  let resetsAt: number | null = null;

  const finish = (finalText: string, why: string | null): void => {
    const done = waiting;
    waiting = null;
    const turn: Turn = { finalText, calls, usage, sessionId, failure: why, ...(models.length > 0 ? { models } : {}), own: sessionId === null ? null : { configDir, sessionId } };
    calls = [];
    traceChars = 0;
    done?.(turn);
  };
  const fail = (why: string): void => {
    failure ??= why;
    killGroup(child);
    finish("", failure);
  };
  const timer = setTimeout(() => fail(TIMED_OUT), Math.max(0, opts.deadline - Date.now()));
  timer.unref();

  const onEvent = (e: Event): void => {
    // A hook can put text into the session: one that runs means the reviewer is not isolated.
    if (e.type === "system" && typeof e.subtype === "string" && e.subtype.startsWith("hook")) {
      return fail(`a hook ran in the reviewer session (${str(e.hook_name) ?? "unnamed"}); the reviewer is not isolated`);
    }
    if (e.type === "system" && e.subtype === "init") {
      sessionId = str(e.session_id);
      const tools = Array.isArray(e.tools) ? (e.tools as unknown[]).map(String) : [];
      const extra = tools.filter((t) => !allowed.includes(t));
      const mcp = Array.isArray(e.mcp_servers) ? e.mcp_servers.length : 0;
      if (extra.length > 0) fail(`the reviewer started with tools it must not have: ${extra.join(", ")}`);
      else if (mcp > 0) fail("the reviewer started with MCP servers");
      else if (e.memory_paths !== undefined && e.memory_paths !== null) fail("the reviewer started with memory turned on");
      return;
    }
    const content = ((e.message as { content?: unknown } | undefined)?.content ?? []) as Record<string, unknown>[];
    if (e.type === "assistant" && Array.isArray(content)) {
      for (const c of content) {
        if (c.type !== "tool_use") continue;
        const call: ToolCall = { tool: String(c.name), input: c.input, ok: true, read: null };
        traceChars += JSON.stringify(c.input ?? null).length;
        if (traceChars > MAX_TRACE_CHARS) return fail(`the reviewer stopped: its trace over ${MAX_TRACE_CHARS / 1024 / 1024} MB of tool input in one answer`);
        calls.push(call);
        if (typeof c.id === "string") pending.set(c.id, call);
      }
      return;
    }
    if (e.type === "user" && Array.isArray(content)) {
      for (const c of content) {
        if (c.type !== "tool_result" || typeof c.tool_use_id !== "string") continue;
        const call = pending.get(c.tool_use_id);
        if (!call) continue;
        pending.delete(c.tool_use_id);
        call.ok = c.is_error !== true;
        const file = ((e.tool_use_result as Record<string, unknown> | undefined)?.file ?? null) as Record<string, unknown> | null;
        const path = str(file?.filePath);
        const start = num(file?.startLine);
        const lines = num(file?.numLines);
        if (call.ok && call.tool === "Read" && path !== null && start !== null && lines !== null) {
          // Claude Code cuts a line at 2,000 characters. Record what such a line returned.
          const content = str(file?.content);
          const bytes = content === null ? [] : content.replace(/\n$/, "").split("\n").map((text, i) => ({ line: start + i, from: 1, to: Buffer.byteLength(text) })).filter((row) => row.to >= DELIVERY_ROW_BYTES);
          call.read = { path, start, lines, ...(bytes.length ? { byteRanges: bytes } : {}) };
        }
      }
      return;
    }
    if (e.type === "rate_limit_event") {
      const info = (e.rate_limit_info ?? {}) as Record<string, unknown>;
      resetsAt = info.status !== "allowed" ? num(info.resetsAt) : null;
      return;
    }
    if (e.type === "result") {
      const byModel = (e.modelUsage ?? {}) as Record<string, Record<string, unknown>>;
      models = Object.keys(byModel);
      const each = Object.values(byModel);
      const sum = (key: string) => (each.length === 0 ? null : each.reduce((n, m) => n + (num(m[key]) ?? 0), 0));
      // A part no model's record names is not reported, so null rather than 0.
      const part = (key: string) => (each.some((m) => num(m[key]) !== null) ? sum(key) : null);
      const input = sum("inputTokens");
      const split = (e.usage as Record<string, unknown> | undefined)?.cache_creation as Record<string, unknown> | undefined;
      const cacheWrite5m = num(split?.ephemeral_5m_input_tokens);
      const cacheWrite1h = num(split?.ephemeral_1h_input_tokens);
      usage = {
        turns: usage.turns + (num(e.num_turns) ?? 0),
        input_tokens: input === null ? null : input + (sum("cacheReadInputTokens") ?? 0) + (sum("cacheCreationInputTokens") ?? 0),
        output_tokens: sum("outputTokens"),
        cost_usd: num(e.total_cost_usd),
        // Parts of input_tokens. Claude Code counts thinking in outputTokens and reports no split.
        cache_read_tokens: part("cacheReadInputTokens"),
        cache_write_tokens: part("cacheCreationInputTokens"),
        // The result event's own usage splits cache writes by lifetime; modelUsage does not.
        ...(cacheWrite5m === null && cacheWrite1h === null ? {} : { cache_write_5m_tokens: cacheWrite5m, cache_write_1h_tokens: cacheWrite1h }),
      };
      const answer = str(e.result) ?? "";
      // The error's own first line, and the reset time of a limit, so a run can tell a limit from a fault.
      const said = answer.split("\n")[0]?.slice(0, 200) ?? "";
      const reset = resetsAt === null ? "" : `, resets at ${new Date(resetsAt * 1000).toISOString()}`;
      if (e.is_error === true) fail(`the reviewer stopped with an error (${str(e.subtype) ?? "unknown"}${said ? `: ${said}` : ""}${reset})`);
      else if (Buffer.byteLength(answer, "utf8") > MAX_ANSWER_BYTES) fail(`the reviewer stopped: its answer over ${MAX_ANSWER_BYTES / 1024 / 1024} MB`);
      else finish(answer, null);
    }
  };

  let buf = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (failure !== null) return;
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl !== -1 && failure === null; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      log?.got(line);
      if (line.length > MAX_EVENT_LINE_CHARS) buf = line;
      else {
        try {
          onEvent(JSON.parse(line) as Event);
        } catch {
          // a line that is not an event: ignored
        }
      }
    }
    if (failure === null && buf.length > MAX_EVENT_LINE_CHARS) fail(`the reviewer stopped: an event line over ${MAX_EVENT_LINE_CHARS / 1024 / 1024} MB`);
    if (failure !== null) buf = "";
  });
  // Read and dropped: it may hold the agent's view of the code.
  child.stderr?.resume();
  child.on("error", (e) => fail(`could not start the reviewer: ${e.message}`));
  child.on("exit", (code, signal) => {
    exited = true;
    clearTimeout(timer);
    if (waiting) fail(`the reviewer exited (${signal ?? `exit ${code}`}) before it answered`);
  });
  child.stdin?.on("error", () => {
    // the process is gone; its exit reports why
  });

  return {
    pid: child.pid ?? null,
    send(text: string): Promise<Turn> {
      if (failure !== null || exited) return Promise.resolve({ finalText: "", calls: [], usage, sessionId, failure: failure ?? "the reviewer is no longer running" });
      return new Promise((done) => {
        waiting = done;
        const line = JSON.stringify({ type: "user", message: { role: "user", content: text } });
        log?.sent(line);
        child.stdin?.write(`${line}\n`);
      });
    },
    kill(): void {
      clearTimeout(timer);
      killGroup(child);
    },
    async close(): Promise<void> {
      clearTimeout(timer);
      if (!exited) {
        child.stdin?.end();
        const gone = new Promise<void>((done) => child.once("exit", () => done()));
        const grace = new Promise<void>((done) => setTimeout(done, 3_000).unref());
        await Promise.race([gone, grace]);
      }
      // The agent may leave children of its own, also after it exited
      // itself: the whole group goes.
      killGroup(child);
    },
  };
}

export const claudeDriver: ReviewerDriver = { name: "claude", traced: true, detect, start };
