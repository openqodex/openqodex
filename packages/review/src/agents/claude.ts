// Claude Code as the reviewer: `claude -p` in the snapshot folder, the brief
// and each correction round as JSON lines on standard input, the event
// stream on standard output as the trace. Every flag below was shown to do
// what its comment says with Claude Code 2.1.289; docs/internal-reviewer-drivers.md
// records the runs.
import { execFile } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { promisify } from "node:util";
import type { ReviewerUsage } from "@openqodex/core";
import { DELIVERY_ROW_BYTES, REVIEWER_TOOLS, REVIEWER_WEB_TOOLS } from "@openqodex/core";
import { checkoutsDir } from "../checkouts.js";
import { redactStored } from "../redact.js";
import { fromEnv } from "./homes.js";
import { DEPTH_ENV, SILENCE_TIMED_OUT, SILENCE_TIMEOUT_MS, START_UNCHECKED, TIMED_OUT, createSilenceWatchdog, findOnPath, killGroup, launch, onAllowlist, reviewerError, spawnGroup } from "./driver.js";
import type { Detected, ReviewerDriver, ReviewerSession, StartOptions, Turn } from "./driver.js";
import { FOLDER_ID, WEB_PAGES, savedBy } from "./trace.js";
import type { CallIds, ToolCall } from "./trace.js";

const execFileAsync = promisify(execFile);

// `web`: WebSearch and WebFetch are added unless the project's config sets
// `review.reviewer_web: off`. `model` and `effort`: the project's list
// entry; `--model` wins over ANTHROPIC_MODEL, which the reviewer still gets
// (shown with Claude Code 2.1.331: `--model haiku --effort low` started
// claude-haiku-5-5). CLAUDE_CODE_EFFORT_LEVEL, which would win over
// `--effort`, is not in the reviewer's environment.
export function claudeArgs(web: boolean, model: string | null = null, effort: string | null = null): string[] {
  const tools = web ? [...REVIEWER_TOOLS, ...REVIEWER_WEB_TOOLS] : REVIEWER_TOOLS;
  return [
    "-p",
    // One JSON event per line out, user messages as JSON lines in: the session
    // stays open between answers, so a correction round goes to the same session.
    // Partial message events keep the 5-minute silence watchdog alive during
    // long thinking blocks or replies with no tool calls, and are ignored by
    // the event parser.
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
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
    ...(model !== null ? ["--model", model] : []),
    ...(effort !== null ? ["--effort", effort] : []),
    // dontAsk refuses the web tools unless they are allowed by name.
    ...(web ? ["--allowedTools", REVIEWER_WEB_TOOLS.join(",")] : []),
  ];
}

// How long Claude Code keeps the reviewer's prompt cache: what the developer
// chose, else five minutes. A review's sessions start minutes apart, and a
// cache kept for an hour costs more to write.
const CACHE_TTL = "CLAUDE_CODE_PROMPT_CACHE_TTL";

// The reviewer's environment, from an allowlist: what Claude Code needs to
// run and to find its login (the keychain needs USER on macOS) and nothing
// else, so no token of the developer's (GITHUB_TOKEN, NPM_TOKEN, cloud keys)
// reaches the agent. Cloud provider variables pass only when the developer
// set Claude Code to use that provider. Nothing ties it to a running Claude
// Code session, whether or not `review` runs inside one.
const ALWAYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM", "TZ", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", CACHE_TTL];
const ANTHROPIC = /^ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|MODEL|SMALL_FAST_MODEL|CUSTOM_HEADERS|DEFAULT_[A-Z_]+_MODEL)$/;
const PROVIDERS: [string, RegExp][] = [
  ["CLAUDE_CODE_USE_BEDROCK", /^(AWS_[A-Z_]+|ANTHROPIC_BEDROCK_BASE_URL)$/],
  ["CLAUDE_CODE_USE_VERTEX", /^(GOOGLE_[A-Z_]+|GCLOUD_[A-Z_]+|CLOUD_ML_REGION|ANTHROPIC_VERTEX_[A-Z_]+|VERTEX_REGION_[A-Z0-9_]+)$/],
  ["CLAUDE_CODE_USE_FOUNDRY", /^ANTHROPIC_FOUNDRY_[A-Z_]+$/],
];

export function reviewerEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const provider = PROVIDERS.some(([flag, re]) => env[flag] && (k === flag || re.test(k)));
    if (onAllowlist(ALWAYS, k, platform) || k.startsWith("LC_") || ANTHROPIC.test(k) || provider) out[k] = v;
  }
  if (envValue(out, CACHE_TTL, platform) === undefined) out[CACHE_TTL] = "5m";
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
// The call ids kept for a whole session, and the length of one (a file name
// holds no more). A result saved for a call past a bound is not known as the
// session's own: a read of it counts as outside.
const MAX_CALL_IDS = 10_000;
const MAX_CALL_ID_CHARS = 255;
// A tool call or an answer before the start-up event passed its checks, or a
// start-up event whose tool or MCP server list the driver cannot read.
const UNCHECKED_START = `${START_UNCHECKED}: Claude Code gave no readable list of tools, MCP servers and memory. Update OpenQodex with openqodex update, and check your Claude Code version with claude --version.`;

async function detect(repoRoot: string): Promise<Detected> {
  const bin = findOnPath("claude", [repoRoot, checkoutsDir()]);
  if (bin === null) return { ok: false, missing: "Claude Code (claude) is not on PATH", fix: "install Claude Code and log in, then review again" };
  const env = reviewerEnv();
  let version: string;
  try {
    const { stdout } = await execFileAsync(...launch(bin, ["--version"]), { env, timeout: DETECT_TIMEOUT_MS, windowsHide: true });
    version = /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? stdout.trim();
  } catch (error) {
    return { ok: false, missing: `claude --version failed: ${String((error as Error).message).split("\n")[0]}`, fix: "reinstall Claude Code" };
  }
  if (env.ANTHROPIC_API_KEY) return { ok: true, version, bin };
  let status: { loggedIn?: unknown } = {};
  try {
    const { stdout } = await execFileAsync(...launch(bin, ["auth", "status"]), { env, timeout: DETECT_TIMEOUT_MS, windowsHide: true });
    status = JSON.parse(stdout) as { loggedIn?: unknown };
  } catch (error) {
    const out = (error as { stdout?: string }).stdout;
    try {
      status = JSON.parse(out ?? "") as { loggedIn?: unknown };
    } catch {
      status = {};
    }
  }
  if (status.loggedIn !== true) return { ok: false, missing: `Claude Code ${version} is not logged in`, fix: "run claude auth login (it prints a link you can open on another device), then review again" };
  return { ok: true, version, bin };
}

type Event = Record<string, unknown> & { type?: string; subtype?: string };

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Claude Code's names for a working folder under <configuration folder>/projects,
// for the folder as given and by its real path, the one Claude Code sees:
// every character other than a letter or a digit becomes "-" (read from the
// code of Claude Code 2.1.296, seen with 2.1.358). A name over 200 characters
// it cuts and ends with a hash of its own; that name is not worked out here,
// so what is saved there is neither known as ours nor removed.
function projectNames(folder: string): string[] {
  const spellings = [folder];
  try {
    spellings.push(realpathSync(folder));
  } catch {
    // named as given
  }
  return [...new Set(spellings.map((s) => s.replace(/[^a-zA-Z0-9]/g, "-")))].filter((name) => name.length <= 200);
}

const isReal = (path: string, kind: "isDirectory" | "isFile"): boolean => {
  try {
    return lstatSync(path)[kind]();
  } catch {
    return false;
  }
};

const entries = (folder: string): string[] => {
  try {
    return isReal(folder, "isDirectory") ? readdirSync(folder) : [];
  } catch {
    return [];
  }
};

// The call ids of the sessions running in this process. A provider may
// number its calls per session (`call_1`), so one name can be a file of two
// sessions of one review, which share the snapshot.
const running = new Set<CallIds>();

// Removes the output Claude Code saved for this session (a long tool result
// holds text of the reviewed code, issue 95): in a real folder
// <configuration folder>/projects/<the snapshot's name>, never through a
// link, the real folder named by the session id and each that holds a real
// file named by one of the session's calls; then the project folder itself
// when it is empty, as Claude Code leaves it on a normal exit. Another
// session's folder and another working folder's stay. A folder that a
// running session's calls name too stays until the last of them ends.
function removeSavedOutput(configDir: string, names: readonly string[], sessionId: string, calls: CallIds): void {
  const projects = join(configDir, "projects");
  if (!isReal(projects, "isDirectory")) return;
  for (const project of names.map((name) => join(projects, name))) {
    for (const folder of entries(project)) {
      const results = join(project, folder, "tool-results");
      if (!FOLDER_ID.test(folder) || !isReal(join(project, folder), "isDirectory")) continue;
      const files = entries(results).filter((name) => isReal(join(results, name), "isFile"));
      const holds = (ids: CallIds) => files.some((name) => savedBy(ids, name) !== undefined);
      if (folder !== sessionId && (!holds(calls) || [...running].some(holds))) continue;
      try {
        rmSync(join(project, folder), { recursive: true, force: true });
      } catch {
        // not removed: left
      }
    }
    try {
      if (isReal(project, "isDirectory")) rmdirSync(project);
    } catch {
      // other sessions' output still there: left
    }
  }
}

// The value of the variable `name` in `env`, a plain copy of an environment.
// On Windows a variable's name has no case and the copy keeps the case it
// was set with, so there the name is matched ignoring ASCII case.
function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name];
  return Object.entries(env).find(([k]) => k.replace(/[a-z]+/g, (c) => c.toUpperCase()) === name)?.[1];
}

// The configuration folder the agent uses, read from the environment it
// was given as init reads it; it saves its own output for the session there.
// Claude Code joins a relative CLAUDE_CONFIG_DIR as given, so it lands in
// its working folder, the snapshot. Without one it is .claude in the home
// folder: on Windows USERPROFILE, which Claude Code reads, not the POSIX
// HOME that Git Bash sets.
export function claudeConfigDir(snapshotDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, fallbackHome: string = homedir()): string {
  const paths = platform === "win32" ? win32 : posix;
  const dir = envValue(env, "CLAUDE_CONFIG_DIR", platform);
  const home = (platform === "win32" ? envValue(env, "USERPROFILE", platform) : undefined) ?? envValue(env, "HOME", platform) ?? fallbackHome;
  return fromEnv(dir && !paths.isAbsolute(dir) ? `${snapshotDir}${paths.sep}${dir}` : dir, paths) ?? paths.join(home, ".claude");
}

// Path-bearing tool input fields read by classify() for boundary and coverage
// checks; kept intact so a short placeholder key never alters path coverage.
const PATH_INPUT_FIELDS = new Set(["file_path", "path", "notebook_path", "cwd", "directory", "glob"]);

function redactCallNonPaths(call: ToolCall, tokenSecrets: string[]): ToolCall {
  if (tokenSecrets.length === 0) return call;
  if (call.input === null || typeof call.input !== "object" || Array.isArray(call.input)) {
    return { ...call, input: redactStored(call.input, tokenSecrets) };
  }
  const input: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(call.input as Record<string, unknown>)) {
    const isPath = PATH_INPUT_FIELDS.has(k) || (k === "pattern" && call.tool !== "Grep");
    input[k] = isPath ? v : redactStored(v, tokenSecrets);
  }
  return { ...call, input };
}

// Without a model, Claude Code's model comes from ANTHROPIC_MODEL, which
// reviewerEnv passes on, else from its own default.
function start(opts: StartOptions): ReviewerSession {
  const allowed = opts.web ? [...REVIEWER_TOOLS, ...REVIEWER_WEB_TOOLS] : REVIEWER_TOOLS;
  const env = reviewerEnv();
  const tokenSecrets = [
    envValue(env, "CLAUDE_CODE_OAUTH_TOKEN", process.platform),
    envValue(env, "ANTHROPIC_API_KEY", process.platform),
    envValue(env, "ANTHROPIC_AUTH_TOKEN", process.platform),
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  const secrets = tokenSecrets.length > 0 ? [...(opts.secrets ?? []), ...tokenSecrets] : opts.secrets;
  const child = spawnGroup(opts.bin, claudeArgs(opts.web, opts.model ?? null, opts.effort ?? null), { cwd: opts.snapshotDir, env });
  const configDir = claudeConfigDir(opts.snapshotDir, env);
  const projects = projectNames(opts.snapshotDir);
  // Every tool call is kept from the moment the agent asks for it, whether or
  // not a result follows, and whichever turn or nesting it came from.
  const pending = new Map<string, ToolCall>();
  // Every call id of the session, across its turns, from the events alone:
  // what names the files Claude Code saved for it.
  const callIds = new Map<string, number>();
  let results = 0;
  running.add(callIds);
  let calls: ToolCall[] = [];
  let traceChars = 0;
  let usage: ReviewerUsage = { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null };
  let sessionId: string | null = null;
  // The models the last result event named (its modelUsage keys).
  let models: string[] = [];
  let failure: string | null = null;
  // What the stream said of an API error before the result: the assistant
  // message's `error` (model_not_found, rate_limit, overloaded) and a
  // rate_limit_event whose status is rejected. Added to the result's text,
  // so reviewerError can tell a limit or a model that cannot serve.
  const apiErrors = new Set<string>();
  let waiting: ((t: Turn) => void) | null = null;
  let exited = false;
  // Set once a start-up event arrived and its tool, MCP and memory checks
  // passed. The tools are fixed by the flags the process started with.
  let checked = false;

  const finish = (finalText: string, why: string | null): void => {
    watchdog.disarm();
    const done = waiting;
    waiting = null;
    const savedCalls = tokenSecrets.length > 0 ? calls.map((call) => redactCallNonPaths(call, tokenSecrets)) : calls;
    const turn: Turn = { finalText, calls: savedCalls, usage, sessionId, failure: why, ...(models.length > 0 ? { models } : {}), own: sessionId === null ? null : { configDir, projects, sessionId, calls: callIds } };
    calls = [];
    traceChars = 0;
    // An API error belongs to the turn it came in, never to a later one.
    apiErrors.clear();
    done?.(turn);
  };
  const fail = (why: string): void => {
    watchdog.disarm();
    failure ??= why;
    killGroup(child);
    finish("", failure);
  };
  const watchdog = createSilenceWatchdog(opts.silenceTimeoutMs ?? SILENCE_TIMEOUT_MS, () => fail(SILENCE_TIMED_OUT));
  const timer = setTimeout(() => fail(TIMED_OUT), Math.max(0, opts.deadline - Date.now()));
  timer.unref();

  const onEvent = (e: Event): void => {
    // Partial streaming deltas from --include-partial-messages keep the silence
    // watchdog alive (via stdout data chunks) and carry nothing the trace or
    // result parser reads.
    if (e.type === "stream_event") return;
    // A hook can put text into the session: one that runs means the reviewer is not isolated.
    if (e.type === "system" && typeof e.subtype === "string" && e.subtype.startsWith("hook")) {
      return fail(`a hook ran in the reviewer session (${str(e.hook_name) ?? "unnamed"}); the reviewer is not isolated`);
    }
    if (e.type === "system" && e.subtype === "init") {
      sessionId = str(e.session_id);
      if (!Array.isArray(e.tools) || !Array.isArray(e.mcp_servers)) return fail(UNCHECKED_START);
      const extra = (e.tools as unknown[]).map(String).filter((t) => !allowed.includes(t));
      const mcp = (e.mcp_servers as unknown[]).length;
      if (extra.length > 0) fail(`the reviewer started with tools it must not have: ${extra.join(", ")}`);
      else if (mcp > 0) fail("the reviewer started with MCP servers");
      else if (e.memory_paths !== undefined && e.memory_paths !== null) fail("the reviewer started with memory turned on");
      else checked = true;
      return;
    }
    if (e.type === "rate_limit_event" && (e.rate_limit_info as { status?: unknown } | undefined)?.status === "rejected") apiErrors.add("rate_limit rejected");
    if (e.type === "assistant" && str(e.error) !== null) apiErrors.add(str(e.error)!);
    const content = ((e.message as { content?: unknown } | undefined)?.content ?? []) as Record<string, unknown>[];
    if (e.type === "assistant" && Array.isArray(content)) {
      for (const c of content) {
        if (c.type !== "tool_use") continue;
        if (!checked) return fail(UNCHECKED_START);
        const call: ToolCall = { tool: String(c.name), input: c.input, ok: true, read: null, after: results };
        traceChars += JSON.stringify(c.input ?? null).length;
        if (traceChars > MAX_TRACE_CHARS) return fail(`the reviewer stopped: its trace over ${MAX_TRACE_CHARS / 1024 / 1024} MB of tool input in one answer`);
        calls.push(call);
        if (typeof c.id !== "string") continue;
        pending.set(c.id, call);
        if (!callIds.has(c.id) && callIds.size < MAX_CALL_IDS && c.id.length <= MAX_CALL_ID_CHARS) callIds.set(c.id, Infinity);
        if (c.name === "WebFetch" && !callIds.has(WEB_PAGES)) callIds.set(WEB_PAGES, Infinity);
      }
      return;
    }
    if (e.type === "user" && Array.isArray(content)) {
      for (const c of content) {
        if (c.type !== "tool_result" || typeof c.tool_use_id !== "string") continue;
        const call = pending.get(c.tool_use_id);
        if (!call) continue;
        pending.delete(c.tool_use_id);
        for (const id of call.tool === "WebFetch" ? [c.tool_use_id, WEB_PAGES] : [c.tool_use_id]) if (callIds.get(id) === Infinity) callIds.set(id, results);
        results++;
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
    if (e.type === "result") {
      const byModel = (e.modelUsage ?? {}) as Record<string, Record<string, unknown>>;
      models = Object.keys(byModel);
      const each = Object.values(byModel);
      const sumAny = (key: string) => (each.length === 0 ? null : each.reduce((n, m) => n + (num(m[key]) ?? 0), 0));
      const sumAll = (key: string): number | null => {
        if (each.length === 0) return null;
        let total = 0;
        for (const m of each) {
          const v = num(m[key]);
          if (v === null) return null;
          total += v;
        }
        return total;
      };
      const fresh = sumAll("inputTokens");
      const cacheRead = sumAll("cacheReadInputTokens");
      const cacheWrite = sumAll("cacheCreationInputTokens");
      usage = {
        turns: usage.turns + (num(e.num_turns) ?? 0),
        input_tokens: fresh === null ? null : fresh + (sumAny("cacheReadInputTokens") ?? 0) + (sumAny("cacheCreationInputTokens") ?? 0),
        output_tokens: sumAll("outputTokens"),
        ...(fresh !== null ? { fresh_input_tokens: fresh } : {}),
        ...(cacheRead !== null ? { cache_read_tokens: cacheRead } : {}),
        ...(cacheWrite !== null ? { cache_write_tokens: cacheWrite } : {}),
        cost_usd: num(e.total_cost_usd),
      };
      const answer = str(e.result) ?? "";
      // The reason is in `result`; `subtype` can say "success" even then.
      if (e.is_error === true) {
        const said = [str(e.result), ...apiErrors, str(e.api_error_type)].filter((s) => s !== null).join(" ");
        fail(reviewerError(said === "" ? null : said, str(e.subtype) ?? undefined, secrets));
      }
      else if (Buffer.byteLength(answer, "utf8") > MAX_ANSWER_BYTES) fail(`the reviewer stopped: its answer over ${MAX_ANSWER_BYTES / 1024 / 1024} MB`);
      else if (!checked) fail(UNCHECKED_START);
      else finish(answer, null);
    }
  };

  let buf = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (failure !== null) return;
    if (chunk.length > 0) watchdog.touch();
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl !== -1 && failure === null; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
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
  child.stderr?.on("data", (chunk: Buffer | string) => {
    if (failure === null && chunk.length > 0) watchdog.touch();
  });
  child.on("error", (e) => fail(`could not start the reviewer: ${e.message}`));
  child.on("exit", (code, signal) => {
    exited = true;
    clearTimeout(timer);
    watchdog.disarm();
    if (waiting) fail(`the reviewer exited (${signal ?? `exit ${code}`}) before it answered`);
  });
  child.stdin?.on("error", () => {
    // the process is gone; its exit reports why
  });

  // The agent may leave children of its own, also after it exited itself:
  // the whole group goes, then the output it saved for the session.
  const stop = (): void => {
    killGroup(child);
    running.delete(callIds);
    if (sessionId !== null) removeSavedOutput(configDir, projects, sessionId, callIds);
  };

  return {
    pid: child.pid ?? null,
    send(text: string): Promise<Turn> {
      if (failure !== null || exited) return Promise.resolve({ finalText: "", calls: [], usage, sessionId, failure: failure ?? "the reviewer is no longer running" });
      return new Promise((done) => {
        waiting = done;
        watchdog.arm();
        child.stdin?.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
      });
    },
    // The stop handler calls this and exits right after, so the saved
    // output goes here too, synchronously.
    kill(): void {
      clearTimeout(timer);
      watchdog.disarm();
      stop();
    },
    async close(): Promise<void> {
      clearTimeout(timer);
      watchdog.disarm();
      if (!exited) {
        child.stdin?.end();
        const gone = new Promise<void>((done) => child.once("exit", () => done()));
        const grace = new Promise<void>((done) => setTimeout(done, 3_000).unref());
        await Promise.race([gone, grace]);
      }
      stop();
    },
  };
}

export const claudeDriver: ReviewerDriver = { name: "claude", traced: true, detect, start };
