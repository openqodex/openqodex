// The user-scope agent files are what an update leaves in place: init
// writes them, and only the next init refreshes them. So they hold no
// procedure and name no version, and they change only with a new
// agentContract, the number that keeps the background update from crossing
// the change (src/contract.ts).
//
// Ways it could fail, written before the code:
//  1. A user-scope file names a version, a review command or who reviews,
//     so after an update it contradicts the procedure `guide skill` prints.
//  2. A user-scope file, hook or permission rule changes under the same
//     agentContract (a template edit, such as templates/instructions-section.md),
//     so the background update crosses a change only `init` brings to the
//     files already written.
//  3. The copy checked in for a contract is rewritten in place instead of a
//     new contract, or a new revision of it, being added with its own copy.
//
// A revision (folder `<n>.<k>`) is a change under the same contract that a
// file an older init wrote still works with beside the new binary: the
// background update may cross it, and the line after the update counts the
// files `init` refreshes (agents/stale.ts). 3.1 made every trigger ask for a
// review only in a repository with an OpenQodex settings file: an older
// file asks in more repositories, and the review still runs there. 3.2
// dropped statusMessage from Codex's PreToolUse hook so non-push commands
// show no OpenQodex status text. 3.3 stopped writing global instruction
// sections into ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md and ~/.config/goose/.goosehints
// on fresh installs while leaving existing ones in place for uninstall.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENTS } from "../src/agents/detect.js";
import { targetsFor } from "../src/agents/targets.js";
import { runningContract } from "../src/contract.js";

const COPIES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "agent-contract");
const LAUNCHER = "/home/dev/.openqodex/bin/openqodex";
const VERSION = "9.9.9";

// The sha256 of each checked-in copy (copyHash). A copy's files are never
// changed: a new contract, or a revision of one (above), adds a folder and
// a line here. The one exception
// is an agent new in the running contract, whose files are added to its
// copy, since no machine holds them yet (Goose, added under contract 3).
const COPIES: Record<string, string> = {
  "1": "6baaa371d9d814b0ca225ff82705403d607f4d0f02c137834050b8d7c2566ecc",
  "2": "f34091e753bd8c0a0dce42cd5f7312d7e5609497e9dc941aff72048f4fce87a3",
  "3": "ed9e38f9c3f0be5bdfc1d5f3b049776a8eaf5820899e737238911889644dcb45",
  "3.1": "a5f5ad7bda82693b228e9c7de64a334c781992b550383f18896ad53c3f2f2060",
  "3.2": "9471b4ba4707015545eedd0f75774d40d4e0503cc3089ce1ff393bb2decd0913",
  "3.3": "d8e084f33736fe15d7f19ad69ae741d41a23957dc56ba9a0ace0a2609eaffb17",
};

// The newest revision of contract `n`: its folder name.
function newest(n: number): string | undefined {
  const revision = (k: string): number => Number(k.split(".")[1] ?? 0);
  return Object.keys(COPIES)
    .filter((k) => k.split(".")[0] === String(n))
    .sort((a, b) => revision(a) - revision(b))
    .pop();
}

// Every file, hook and rule a user-scope init writes for every agent, for a
// fixed launcher, by a name that says which.
function rendered(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const agent of AGENTS) {
    for (const t of targetsFor({ agent, scope: "user", home: "/home/dev", repoRoot: "/home/dev/repo", version: VERSION, runner: LAUNCHER, launcher: LAUNCHER, clineCli: true }).targets) {
      if (t.kind === "file") out[`${agent}-${basename(t.path)}`] = t.content;
      else if (t.kind === "md-section") out[`${agent}-section.md`] = `${t.section}\n`;
      else if (t.kind === "hook-json") out[`${agent}-hook.json`] = `${JSON.stringify(t.group, null, 2)}\n`;
      else if (t.kind === "mcp-json") out[`${agent}-mcp.json`] = `${JSON.stringify(t.entry, null, 2)}\n`;
      else if (t.kind === "mcp-toml") out[`${agent}-mcp.toml`] = `${t.block}\n`;
      else out[`${agent}-allow-rules.json`] = `${JSON.stringify(t.rules, null, 2)}\n`;
    }
  }
  return out;
}

function copy(name: string): Record<string, string> {
  const dir = join(COPIES_DIR, name);
  return Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
}

function copyHash(files: Record<string, string>): string {
  const h = createHash("sha256");
  for (const name of Object.keys(files).sort()) h.update(`${name}\0${files[name]}\0`);
  return h.digest("hex");
}

describe("the user-scope agent files", () => {
  it("name no version, no review command and no reviewer, only the launcher's guide (failure 1)", () => {
    for (const [name, text] of Object.entries(rendered())) {
      if (name.endsWith("allow-rules.json")) continue;
      expect(text, name).not.toContain(VERSION);
      expect(text, name).not.toMatch(/npx -y openqodex@/);
      expect(text, name).not.toMatch(/openqodex (review|scan|trust|report)\b/);
      expect(text, name).not.toMatch(/subagent|reviewer process|who reviews/i);
    }
    for (const name of ["claude-code-SKILL.md", "cursor-openqodex.mdc", "cline-openqodex.md", "goose-SKILL.md"]) expect(rendered()[name], name).toContain(`${LAUNCHER} guide skill`);
  });

  it("are the copy checked in for the running agentContract: changing one needs a new contract and a new copy (failure 2)", () => {
    const n = runningContract().agent;
    const name = newest(n);
    expect(name, `add test/fixtures/agent-contract/${n}/ and its hash for agentContract ${n}`).toBeDefined();
    expect(rendered()).toEqual(copy(name!));
  });

  it("each checked-in copy is pinned by its hash, so none is rewritten under its number (failure 3)", () => {
    const dirs = readdirSync(COPIES_DIR).sort();
    expect(dirs).toEqual(Object.keys(COPIES).sort());
    for (const name of dirs) expect(copyHash(copy(name)), `copy ${name}`).toBe(COPIES[name]);
  });
});
