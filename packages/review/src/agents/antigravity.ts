// Antigravity (Google's `agy` CLI) as the reviewer: one `agy --print` session
// in a folder of its own, the brief and each correction round as JSON lines
// on standard input, the stream-json events on standard output as the trace.
// Every part of the command line below was shown to do what its comment says
// with agy 1.5.13; docs/internal-reviewer-drivers.md records the runs.
//
// agy has no read-only switch, and it runs the hooks, rules and skills it
// finds in the folders it works in. So the snapshot is never one of them:
// the session works in an empty folder openqodex makes, which holds only the
// definition of a reviewer agent whose one tool is read_file, and a single
// permission rule lets that tool read the snapshot by absolute path. The
// developer's own agy configuration still loads (moving HOME loses the
// login), so check() refuses to start when it holds hooks or MCP servers.
// The event stream shows each tool call by name and path but not the lines
// it delivered, so the driver says `traced: false`, as for Codex.
// The model that answered is not in the stream: its init event only repeats
// --model, and names none without it. agy names it on each model step of the
// conversation's transcript, which the driver reads after each answer.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import type { ReviewerUsage } from "@openqodex/core";
import { openqodexHome } from "@openqodex/scanners";
import { checkoutsDir } from "../checkouts.js";
import { DEPTH_ENV, TIMED_OUT, findOnPath, killGroup, spawnGroup, streamLog } from "./driver.js";
import type { Detected, ReviewerDriver, ReviewerSession, Turn } from "./driver.js";
import type { ToolCall } from "./trace.js";

const execFileAsync = promisify(execFile);

// The oldest version the command line was tested with.
export const AGY_TESTED = "1.5.13";
// The model the reviewer runs on, unless OPENQODEX_ANTIGRAVITY_MODEL names
// another one `agy models` lists.
export const AGY_MODEL = "gemini-4-neon-high";
export const AGY_MODEL_ENV = "OPENQODEX_ANTIGRAVITY_MODEL";
// The reviewer agent openqodex defines in the session's folder.
export const AGY_AGENT = "openqodex-reviewer";
// The one tool the agent is given, and the only tool name a step may carry.
const TOOL = "read_file";

export function agyModel(env: NodeJS.ProcessEnv = process.env): string {
  const m = env[AGY_MODEL_ENV];
  return m !== undefined && /^[a-z0-9][a-z0-9.-]{0,79}$/.test(m) ? m : AGY_MODEL;
}

// The agent definition: Markdown with YAML front matter, the body its system
// prompt. `tools` is an allowlist: the model gets read_file and nothing to
// write, run, browse or delegate with.
export const AGENT_FILE = [
  "---",
  `name: ${AGY_AGENT}`,
  "description: Reviews one frozen copy of a change for openqodex. Reading files only.",
  `tools: [${TOOL}]`,
  "mainAgent: true",
  "subagent: false",
  "model: inherit",
  "commandExecutionPolicy: off",
  "---",
  "You review code for openqodex. Your one tool reads files by absolute path. Answer exactly as the message asks.",
  "",
].join("\n");

// Settings for this session only, never saved. The snapshot is outside the
// session's folder, and allowNonWorkspaceAccess is off, so the one allow
// rule is the only place read_file reaches; any other read asks, and with no
// one to ask it is refused. The deny rules hold whatever tools the agent has.
export function agySettings(snapshotDir: string): Record<string, unknown> {
  return {
    toolPermission: "request-review",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    artifactReviewPolicy: "asks-for-review",
    disableSlashCommands: true,
    trustedWorkspaces: [],
    permissions: {
      allow: [`read_file(${snapshotDir})`],
      deny: ["write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"],
    },
  };
}

export function agyArgs(snapshotDir: string, model: string): string[] {
  return [
    // Headless; the prompts come on standard input. `-p` needs a value, so
    // it is given an empty one.
    "--print=",
    // One JSON event per line out, user messages as JSON lines in: the
    // session stays open between answers, so a correction round goes to
    // the same session.
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--model",
    model,
    "--agent",
    AGY_AGENT,
    // Any command the agent could start runs in the OS sandbox.
    "--sandbox",
    // A message is never read as a slash command or a skill.
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(agySettings(snapshotDir)),
  ];
}

// The reviewer's environment, from an allowlist: what agy needs to run and
// to find its login (HOME, USER for the keychain) and nothing else, so no
// token of the developer's (GITHUB_TOKEN, a GEMINI_API_KEY meant for other
// tools) and nothing that ties it to a running agy session (ANTIGRAVITY_*)
// reaches it. Auto-update is off, so the tested version stays the one run.
const ALWAYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM", "TZ", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE"];

export function agyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (ALWAYS.includes(k) || k.startsWith("LC_"))) out[k] = v;
  }
  // Only absolute PATH entries: a relative one would resolve inside the
  // session's folder or wherever agy runs a command.
  if (out.PATH !== undefined) out.PATH = out.PATH.split(":").filter((d) => d.startsWith("/")).join(":");
  out.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  out[DEPTH_ENV] = "1";
  return out;
}

export function agyVersion(stdout: string): string | null {
  return /\b(\d+\.\d+\.\d+)\b/.exec(stdout)?.[1] ?? null;
}

// True when `version` is older than AGY_TESTED.
export function agyOlderThanTested(version: string): boolean {
  const a = version.split(".").map((n) => Number.parseInt(n, 10));
  const b = AGY_TESTED.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const x = Number.isFinite(a[i]) ? (a[i] as number) : 0;
    const y = b[i] as number;
    if (x !== y) return x < y;
  }
  return false;
}

const DETECT_TIMEOUT_MS = 20_000;

async function detect(repoRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<Detected> {
  const bin = findOnPath("agy", [repoRoot, checkoutsDir()], env.PATH ?? "");
  if (bin === null) return { ok: false, missing: "Antigravity (agy) is not on PATH", fix: "install the Antigravity CLI and sign in, then review again" };
  const childEnv = agyEnv(env);
  let version: string | null;
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], { env: childEnv, timeout: DETECT_TIMEOUT_MS });
    version = agyVersion(stdout);
  } catch (error) {
    return { ok: false, missing: `agy --version failed: ${String((error as Error).message).split("\n")[0]}`, fix: "reinstall the Antigravity CLI" };
  }
  if (version === null) return { ok: false, missing: "agy --version printed no version number, so openqodex cannot tell whether it was tested", fix: "install a released Antigravity CLI, then review again" };
  if (agyOlderThanTested(version)) return { ok: false, missing: `Antigravity ${version} is older than ${AGY_TESTED}, the oldest version tested as a reviewer`, fix: "update the Antigravity CLI, then review again" };
  // `agy models` lists the models and exits 0 when signed in; signed out it
  // prints "Please sign in" and exits 1. It costs no model call.
  try {
    await execFileAsync(bin, ["models"], { env: childEnv, timeout: DETECT_TIMEOUT_MS });
  } catch {
    return { ok: false, missing: `Antigravity ${version} is not signed in`, fix: "run agy once and sign in, then review again" };
  }
  return { ok: true, version, bin };
}

// Where the developer's agy configuration lives: ~/.gemini/config, with
// installed plugins in its plugins/ folder.
export function agyConfigDir(home: string = homedir()): string {
  return join(home, ".gemini", "config");
}

// Where the session folders go: one fresh folder per session, removed at close.
function sessionsDir(oqHome: string = openqodexHome()): string {
  return join(oqHome, "antigravity");
}

// What `openqodex init --agent antigravity` writes in user scope, as
// packages/cli writes it: in ~/.gemini/config/hooks.json the hook named
// `openqodex`, one PreToolUse group from templates/antigravity/hooks.json
// with the launcher in its command (launcherRunner: bare when the path needs
// no shell quoting, else single-quoted); in ~/.gemini/config/mcp_config.json
// the server `openqodex` that starts the launcher's code graph server. The
// launcher is <openqodex home>/bin/openqodex (launcherPath). These are the
// only entries the check lets through, and only when they are exactly this.
export function initEntries(oqHome: string = openqodexHome()): { hook: unknown; server: unknown } {
  const launcher = join(oqHome, "bin", "openqodex");
  const runner = /^[A-Za-z0-9_./@+-]+$/.test(launcher) ? launcher : `'${launcher.replace(/'/g, "'\\''")}'`;
  return {
    hook: { matcher: "run_command", hooks: [{ type: "command", command: `${runner} hook check --agent antigravity` }] },
    server: { command: launcher, args: ["mcp"] },
  };
}

// The file's JSON, null when it is missing or blank, or "unreadable" when it
// does not parse: agy may still read it, so that counts as foreign.
function readJson(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return "unreadable";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// True when `file` holds a hook other than `own` (init's group, under the
// name `openqodex`, once or more); with `own` null, any hook at all.
function foreignHooks(file: string, own: unknown): boolean {
  const data = readJson(file);
  if (data === null) return false;
  if (!isObject(data)) return true;
  for (const [name, spec] of Object.entries(data)) {
    if (own === null || name !== "openqodex" || !isObject(spec)) return true;
    for (const [event, groups] of Object.entries(spec)) {
      if (event !== "PreToolUse" || !Array.isArray(groups) || groups.length === 0) return true;
      if (!groups.every((g) => isDeepStrictEqual(g, own))) return true;
    }
  }
  return false;
}

// True when `file` names an MCP server other than `own` (init's server,
// under the name `openqodex`); with `own` null, any server at all.
function foreignServers(file: string, own: unknown): boolean {
  const data = readJson(file);
  if (data === null) return false;
  if (!isObject(data)) return true;
  const servers = data.mcpServers;
  if (servers === undefined) return false;
  if (!isObject(servers)) return true;
  return Object.entries(servers).some(([name, entry]) => own === null || name !== "openqodex" || !isDeepStrictEqual(entry, own));
}

// The first folder at or above `dir` that holds `.git`, or null.
function enclosingRepo(dir: string): string | null {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

// Run once before the session starts: a reason in one line when the
// boundary described at the top cannot hold for this run, else null.
//  - A path agy's permission rule cannot carry: the rule is
//    `read_file(<path>)`, so a parenthesis or a `*` would change it.
//  - The session folder inside a git repository: agy loads rules, skills
//    and hooks from every folder up to the repository root.
//  - Hooks or MCP servers in the developer's agy configuration: they load
//    in every session and no flag turns them off. The two entries `init`
//    writes there pass when they are exactly what it writes: the hook only
//    runs before run_command, which the reviewer does not have, and the
//    server is OpenQodex's own code graph server. Nothing in a plugin passes.
export function agyCheck(snapshotDir: string, home: string = homedir(), oqHome: string = openqodexHome()): string | null {
  if (/[()*\n\r]/.test(snapshotDir)) return `the review copy's path holds a character agy's permission rules cannot carry (${snapshotDir}); the review did not start`;
  const sessions = sessionsDir(oqHome);
  const repo = enclosingRepo(sessions);
  if (repo !== null) return `the reviewer's folder ${sessions} is inside the git repository ${repo}, so agy would load that repository's rules and hooks; the review did not start`;
  const config = agyConfigDir(home);
  const own = initEntries(oqHome);
  const places: { dir: string; own: { hook: unknown; server: unknown } | null }[] = [{ dir: config, own }];
  try {
    for (const p of readdirSync(join(config, "plugins"))) places.push({ dir: join(config, "plugins", p), own: null });
  } catch {
    // no plugins folder
  }
  for (const place of places) {
    const hooks = join(place.dir, "hooks.json");
    const mcp = join(place.dir, "mcp_config.json");
    if (foreignHooks(hooks, place.own?.hook ?? null)) return `agy would run the hooks in ${hooks} inside the reviewer session; the review did not start`;
    if (foreignServers(mcp, place.own?.server ?? null)) return `agy would start the MCP servers in ${mcp} inside the reviewer session; the review did not start`;
  }
  return null;
}

// The note that goes before the brief: the brief speaks of the current
// folder, and agy's current folder is the empty session folder.
export function locationNote(snapshotDir: string): string {
  return [
    `Note for this session: the frozen copy described below is the folder \`${snapshotDir}\`, not your current folder.`,
    `Read its files with read_file by absolute path under \`${snapshotDir}\`. In your answer, name each file by its path relative to that folder, as this message does.`,
  ].join(" ");
}

// The transcript agy writes for a conversation, one JSON line per step,
// complete by the time the turn's result event arrives.
export function agyTranscriptPath(home: string, conversationId: string): string {
  return join(home, ".gemini", "antigravity-cli", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
}

// The models the transcript names on model steps after step `after`, in
// order and once each, and the last step index read; none when the file is
// missing or the id is not one agy would make.
export function agyTranscriptModels(home: string, conversationId: string | null, after = -1): { models: string[]; last: number } {
  const models: string[] = [];
  let last = after;
  if (conversationId === null || !/^[A-Za-z0-9-]{1,80}$/.test(conversationId)) return { models, last };
  let text: string;
  try {
    text = readFileSync(agyTranscriptPath(home, conversationId), "utf8");
  } catch {
    return { models, last };
  }
  for (const line of text.split("\n")) {
    let s: Record<string, unknown>;
    try {
      s = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const index = num(s.step_index);
    if (index === null || index <= after) continue;
    last = Math.max(last, index);
    const model = s.source === "MODEL" ? str(s.model) : null;
    if (model !== null && !models.includes(model)) models.push(model);
  }
  return { models, last };
}

// Bounds on what the stream reader holds, the same as the other drivers.
const MAX_EVENT_LINE_CHARS = 16 * 1024 * 1024;
const MAX_TRACE_CHARS = 8 * 1024 * 1024;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

type Event = Record<string, unknown> & { event?: string };

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// `path` is absolute and `root` or below it, as written or through the
// root's real path: the snapshot itself holds no links. A relative path is
// read from the session folder, so it never counts as inside.
function under(roots: string[], path: string): boolean {
  if (!isAbsolute(path)) return false;
  const p = resolve(path);
  return roots.some((root) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep));
}

// What one answer gave, read from the event lines as they arrive. `line`
// returns a failure as soon as one is seen, so the caller can stop the
// process; `result` is set when the turn's result event came.
export function agyStream(snapshotDir: string) {
  const roots = [resolve(snapshotDir)];
  try {
    roots.push(realpathSync(snapshotDir));
  } catch {
    // compared as written
  }
  let sessionId: string | null = null;
  let usage: ReviewerUsage = { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null };
  let calls: ToolCall[] = [];
  const steps = new Map<number, ToolCall>();
  let traceChars = 0;
  const onEvent = (e: Event): { failure: string } | { answer: string } | null => {
    if (e.event === "init") {
      sessionId = str(e.conversation_id);
      const init = (e.init ?? {}) as Record<string, unknown>;
      // A session that did not start as the read-only agent has every tool.
      if (init.agent !== AGY_AGENT) return { failure: `the reviewer did not start as the read-only agent ${AGY_AGENT} (it started as ${str(init.agent) ?? "the default agent"})` };
      return null;
    }
    if (e.event === "step_update") {
      const s = (e.step_update ?? {}) as Record<string, unknown>;
      if (s.subagent_info !== undefined) return { failure: "the reviewer started a subagent; the reviewer is not isolated" };
      if (s.step_type !== "tool") return null;
      const info = (s.tool_info ?? {}) as Record<string, unknown>;
      const name = str(s.tool_name) ?? str(info.name) ?? "unnamed";
      const index = num(s.step_index) ?? -1;
      let call = steps.get(index);
      if (call === undefined) {
        const input = info.parameters ?? {};
        traceChars += JSON.stringify(input).length;
        if (traceChars > MAX_TRACE_CHARS) return { failure: `the reviewer stopped: its trace over ${MAX_TRACE_CHARS / 1024 / 1024} MB of tool input in one answer` };
        call = { tool: name, input, ok: false, read: null };
        steps.set(index, call);
        calls.push(call);
      }
      if (name !== TOOL) return { failure: `the reviewer called a tool it must not have: ${name}` };
      const path = (info.parameters as Record<string, unknown> | undefined)?.Path;
      if (typeof path !== "string" || !under(roots, path)) return { failure: `the reviewer tried to read outside the review copy (${typeof path === "string" ? path : "no path"})` };
      if (s.state === "DONE") call.ok = info.error === undefined;
      else if (s.state === "ERROR") call.ok = false;
      return null;
    }
    if (e.event === "result") {
      const r = (e.result ?? {}) as Record<string, unknown>;
      const u = (r.usage ?? {}) as Record<string, unknown>;
      // The counters are the session's totals so far, as ReviewerUsage keeps
      // them. thinking_tokens are part of output_tokens (output is never below
      // thinking, and total_tokens is input plus output). agy's input_tokens
      // leaves out its cache_read_tokens: a model step's cache read is the
      // step before's input plus cache read, and a cached prompt's input drops
      // by its cache read. So input_tokens here adds them back, as
      // ReviewerUsage counts every input token.
      const input = num(u.input_tokens);
      const cacheRead = num(u.cache_read_tokens);
      usage = { turns: num(r.num_turns) ?? usage.turns + 1, input_tokens: input === null ? null : input + (cacheRead ?? 0), output_tokens: num(u.output_tokens), cost_usd: null, thinking_tokens: num(u.thinking_tokens), cache_read_tokens: cacheRead };
      const denied = Array.isArray(r.denied_actions) ? r.denied_actions.map((d) => str((d as Record<string, unknown>).action) ?? "unnamed") : [];
      // A refused action ends the turn in headless mode: agy prints no answer.
      if (denied.length > 0) return { failure: `the reviewer was refused ${denied.join(", ")} and gave no answer` };
      // agy's own error line, which names a quota and when it resets.
      const said = str(r.error)?.split("\n")[0]?.slice(0, 200) ?? null;
      if (r.status !== "SUCCESS") return { failure: `the reviewer stopped with status ${str(r.status) ?? "unknown"}${said ? ` (${said})` : ""}` };
      const answer = typeof r.response === "string" ? r.response : "";
      if (Buffer.byteLength(answer, "utf8") > MAX_ANSWER_BYTES) return { failure: `the reviewer stopped: its answer over ${MAX_ANSWER_BYTES / 1024 / 1024} MB` };
      if (answer.trim() === "") return { failure: "the reviewer finished its turn with no answer" };
      return { answer };
    }
    return null;
  };
  return {
    line(text: string): { failure: string } | { answer: string } | null {
      if (text.length > MAX_EVENT_LINE_CHARS) return { failure: `the reviewer stopped: an event line over ${MAX_EVENT_LINE_CHARS / 1024 / 1024} MB` };
      let e: Event;
      try {
        e = JSON.parse(text) as Event;
      } catch {
        return null;
      }
      return onEvent(e);
    },
    // The calls of the answer just ended; the next answer starts a new list.
    take(): ToolCall[] {
      const out = calls;
      calls = [];
      steps.clear();
      traceChars = 0;
      return out;
    },
    get usage(): ReviewerUsage {
      return usage;
    },
    get sessionId(): string | null {
      return sessionId;
    },
  };
}

function start(opts: { snapshotDir: string; deadline: number; bin: string; web: boolean }): ReviewerSession {
  // The web is never given: agy's web tools would reach any address.
  const folder = join(sessionsDir(), `session-${randomBytes(8).toString("hex")}`);
  mkdirSync(join(folder, ".agents", "agents"), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, ".agents", "agents", `${AGY_AGENT}.md`), AGENT_FILE, { mode: 0o600 });
  const removeFolder = () => rmSync(folder, { recursive: true, force: true });
  const stream = agyStream(opts.snapshotDir);
  const env = agyEnv();
  const log = streamLog("antigravity");
  const child = spawnGroup(opts.bin, agyArgs(opts.snapshotDir, agyModel()), { cwd: folder, env });
  const home = env.HOME ?? homedir();
  let lastStep = -1;
  let failure: string | null = null;
  let waiting: ((t: Turn) => void) | null = null;
  let exited = false;
  let sent = 0;

  const finish = (finalText: string, why: string | null): void => {
    const done = waiting;
    waiting = null;
    // The models agy's transcript names on this answer's steps.
    const read = agyTranscriptModels(home, stream.sessionId, lastStep);
    lastStep = read.last;
    // The transcripts as they stand after this answer, beside the stream.
    if (log !== null && stream.sessionId !== null && /^[A-Za-z0-9-]{1,80}$/.test(stream.sessionId)) {
      const logs = dirname(agyTranscriptPath(home, stream.sessionId));
      log.keep(join(logs, "transcript.jsonl"), "transcript.jsonl");
      log.keep(join(logs, "transcript_full.jsonl"), "transcript_full.jsonl");
    }
    done?.({ finalText, calls: stream.take(), usage: stream.usage, sessionId: stream.sessionId, failure: why, ...(read.models.length > 0 ? { models: read.models } : {}), own: null });
  };
  const fail = (why: string): void => {
    failure ??= why;
    killGroup(child);
    finish("", failure);
  };
  const timer = setTimeout(() => fail(TIMED_OUT), Math.max(0, opts.deadline - Date.now()));
  timer.unref();

  let buf = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (failure !== null) return;
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl !== -1 && failure === null; nl = buf.indexOf("\n")) {
      log?.got(buf.slice(0, nl));
      const got = stream.line(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (got !== null && "failure" in got) fail(got.failure);
      else if (got !== null) finish(got.answer, null);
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
      if (failure !== null || exited) return Promise.resolve({ finalText: "", calls: [], usage: stream.usage, sessionId: stream.sessionId, failure: failure ?? "the reviewer is no longer running" });
      const content = sent++ === 0 ? `${locationNote(opts.snapshotDir)}\n\n${text}` : text;
      return new Promise((done) => {
        waiting = done;
        const line = JSON.stringify({ event: "user", message: { content } });
        log?.sent(line);
        child.stdin?.write(`${line}\n`);
      });
    },
    kill(): void {
      clearTimeout(timer);
      killGroup(child);
      removeFolder();
    },
    async close(): Promise<void> {
      clearTimeout(timer);
      if (!exited) {
        child.stdin?.end();
        const gone = new Promise<void>((done) => child.once("exit", () => done()));
        const grace = new Promise<void>((done) => setTimeout(done, 3_000).unref());
        await Promise.race([gone, grace]);
      }
      killGroup(child);
      removeFolder();
    },
  };
}

export const antigravityDriver: ReviewerDriver = {
  name: "antigravity",
  traced: false,
  detect: (repoRoot) => detect(repoRoot),
  check: async ({ snapshotDir }) => agyCheck(snapshotDir),
  start,
};
export { detect as detectAntigravity };
