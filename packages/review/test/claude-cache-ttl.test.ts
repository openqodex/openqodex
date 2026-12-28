// How long Claude Code keeps the reviewer's prompt cache
// (CLAUDE_CODE_PROMPT_CACHE_TTL). A review's sessions follow each other within
// minutes, and an hour's cache costs more to write. The program is a stand-in
// that saves the environment it was started with; the driver and the process
// are real.
//
// Failures guarded, written before the code:
//  1. The reviewer starts without a lifetime, so a subscription writes its
//     cache for an hour.
//  2. The lifetime the person chose is replaced or dropped, also under another
//     case on Windows, where one name in two cases is one variable.
//  3. Another variable of a running Claude Code session gets through with it.
import { chmodSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { claudeDriver, reviewerEnv } from "../src/agents/claude.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

const TTL = "CLAUDE_CODE_PROMPT_CACHE_TTL";
afterEach(() => vi.unstubAllEnvs());
afterAll(removeTempDirs);

// The Claude Code variables a reviewer is started with.
async function startedWith(): Promise<Record<string, string>> {
  const dir = realpathSync(tempDir("oq-claude-ttl-"));
  const bin = join(dir, "claude");
  const events = [
    { type: "system", subtype: "init", session_id: "ttl-session", tools: ["Glob", "Grep", "Read"], mcp_servers: [] },
    { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "{}", total_cost_usd: 0, modelUsage: {} },
  ];
  writeFileSync(bin, [
    `#!${process.execPath}`,
    "require('node:fs').writeFileSync(__filename + '.env', JSON.stringify(process.env));",
    `process.stdin.once('data', () => process.stdout.write(${JSON.stringify(events.map((e) => `${JSON.stringify(e)}\n`).join(""))}));`,
    "process.stdin.on('end', () => process.exit(0));",
    "",
  ].join("\n"));
  chmodSync(bin, 0o755);
  const session = claudeDriver.start({ snapshotDir: dir, deadline: Date.now() + 20_000, bin, web: false });
  try {
    expect((await session.send("Review this.")).failure).toBeNull();
  } finally {
    await session.close();
  }
  const env = JSON.parse(readFileSync(`${bin}.env`, "utf8")) as Record<string, string>;
  return Object.fromEntries(Object.entries(env).filter(([name]) => /CLAUDE_CODE|PROMPT_CACHING/.test(name)));
}

it("1, 3. starts the reviewer with a five minute cache when the person chose none", async () => {
  vi.stubEnv(TTL, undefined);
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", "outer");
  vi.stubEnv("ENABLE_PROMPT_CACHING_1H", "1");
  expect(await startedWith()).toEqual({ [TTL]: "5m" });
});

it("2. keeps the lifetime the person chose", async () => {
  vi.stubEnv(TTL, "1h");
  expect(await startedWith()).toEqual({ [TTL]: "1h" });
});

it("2. keeps it under any case on Windows, and never sets it twice", () => {
  const named = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => Object.entries(reviewerEnv(env, platform)).filter(([name]) => name.toUpperCase() === TTL);
  expect(named({ Claude_Code_Prompt_Cache_Ttl: "1h" }, "win32")).toEqual([["Claude_Code_Prompt_Cache_Ttl", "1h"]]);
  // Elsewhere the two are different names, and Claude Code reads the first only.
  expect(named({ Claude_Code_Prompt_Cache_Ttl: "1h" }, "linux")).toEqual([[TTL, "5m"]]);
});
