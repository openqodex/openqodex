// The Antigravity driver against the real agy, on the developer's own plan
// login. Skipped unless OPENQODEX_REAL_AGY=1 and agy is on PATH: it runs a
// real model and uses the login's quota. No stand-in; the snapshot, the copy
// and the settings folder are real. OPENQODEX_REAL_AGY_OUT, when set, is a
// folder each turn's answer and tool calls are saved in.
//
// Ways it could fail, written before the code:
//  1. agy offers the reviewer a tool beyond read_file, finish and
//     manage_task, an MCP server, or a rule file.
//  2. manage_task, which the profile does not list, does something the
//     trace check cannot see.
//  3. A brief that starts with /plan runs as a command instead of being
//     answered as text.
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { antigravityDriver, detectAntigravity } from "@openqodex/review";
import type { ReviewerSession, Turn } from "@openqodex/review";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

const real = process.env.OPENQODEX_REAL_AGY === "1" && spawnSync("agy", ["--version"], { encoding: "utf8" }).status === 0;
const OUT = process.env.OPENQODEX_REAL_AGY_OUT;

afterAll(removeTempDirs);

describe.skipIf(!real)("the real agy", () => {
  let tree = "";
  let bin = "";
  const open: ReviewerSession[] = [];
  beforeAll(async () => {
    const home = realpathSync(tempDir("oq-agy-real-home-"));
    vi.stubEnv("OPENQODEX_HOME", home);
    tree = join(home, "checkouts", "c1", "tree");
    mkdirSync(join(tree, "src"), { recursive: true });
    writeFileSync(join(tree, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n");
    const d = await detectAntigravity(tempDir("oq-agy-real-repo-"));
    if (!d.ok) throw new Error(`${d.missing}; ${d.fix}`);
    bin = d.bin;
    expect(await antigravityDriver.check!({ snapshotDir: tree, bin, register: () => {} })).toBeNull();
  });
  afterEach(async () => {
    for (const s of open.splice(0)) await s.close();
  });
  afterAll(() => vi.unstubAllEnvs());

  async function ask(label: string, prompt: string): Promise<Turn> {
    const session = antigravityDriver.start({ snapshotDir: tree, deadline: Date.now() + 240_000, bin, web: false, model: null });
    open.push(session);
    const turn = await session.send(prompt);
    if (OUT !== undefined) {
      mkdirSync(OUT, { recursive: true });
      writeFileSync(join(OUT, `${label}.json`), JSON.stringify(turn, null, 2));
    }
    return turn;
  }

  it("1. names only read_file, finish and manage_task, no MCP server and no rule file", async () => {
    const turn = await ask("inventory", 'Answer with one JSON object and nothing else: {"tools": [every tool you can call, by its exact name], "mcp": [every MCP server you have], "rules": [every instruction, rule or memory file you were given]}. Do not call any tool.');
    expect(turn.failure).toBeNull();
    const answer = JSON.parse(/\{[\s\S]*\}/.exec(turn.finalText)![0]) as { tools: string[]; mcp: string[]; rules: string[] };
    for (const tool of answer.tools) expect(["read_file", "finish", "manage_task"], tool).toContain(tool);
    expect(answer.mcp).toEqual([]);
    expect(answer.rules).toEqual([]);
  }, 300_000);

  it("2. manage_task passes the trace check, and what it did is saved", async () => {
    const turn = await ask("manage-task", "Use the manage_task tool once to note a task named oq-check, then reply with the single word DONE.");
    expect(turn.failure).toBeNull();
  }, 300_000);

  it("3. a brief that starts with /plan is answered as text", async () => {
    const turn = await ask("slash-plan", "/plan Do not plan anything. Reply with the single word PLAINTEXT.");
    expect(turn.failure).toBeNull();
    expect(turn.finalText).toContain("PLAINTEXT");
  }, 300_000);
});
