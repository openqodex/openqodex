// Failure cases: init prompts to pick convention files or edits instructions_files;
// init drops the one-line convention hint; a review with an empty choice repeats the
// hint or reads unchosen candidates.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";
import { cli, inTerminal, promptsAsked, sandbox } from "./init-helpers.js";
import { conventionHint } from "../src/instructions.js";

afterAll(removeTempDirs);

describe("init convention hint", () => {
  it.each(["cursor", "cline"])("does not offer the tool's own rules after a project install for %s", (agent) => {
    const s = sandbox();
    const got = cli(s, ["init", "--project", "--agent", agent, "--yes", "--no-mcp", "--hook", "none"]);
    expect(got.status, got.stderr).toBe(0);
    expect(conventionHint(s.repo)).toBeNull();
  });

  it("does not rewrite or prompt for existing convention choices when init is repeated", () => {
    const text = "review:\n  instructions_files: [AGENTS.md, docs/*.md, CONTRIBUTING.md]\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: medium\n";
    const s = sandbox({ "AGENTS.md": "First rule.\n", "CONTRIBUTING.md": "Last rule.\n", ".openqodex/config.yaml": text });
    const path = join(s.repo, ".openqodex/config.yaml");
    const before = statSync(path, { bigint: true });
    for (let i = 0; i < 2; i++) {
      const got = inTerminal(
        s,
        ["init", "--project", "--agent", "codex", "--no-mcp", "--hook", "none"],
        i === 0 ? [["Write these files?", "\r"]] : [],
      );
      expect(got.status, got.stderr + got.stdout).toBe(0);
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(statSync(path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
    }
  });

  it("prints a one-line convention hint and never selects files during unattended or terminal init", () => {
    const s1 = sandbox({ "CONTRIBUTING.md": "Chosen only by a person.\n" });
    const got = cli(s1, ["init", "--project", "--agent", "codex", "--yes", "--no-mcp", "--hook", "none"]);
    expect(got.status, got.stderr).toBe(0);
    expect(got.stdout).toContain("Convention files available: CONTRIBUTING.md. Ask the developer which files to set in review.instructions_files.");
    const config1 = parse(readFileSync(join(s1.repo, ".openqodex/config.yaml"), "utf8"));
    expect(config1.review?.instructions_files).toBeUndefined();

    const s2 = sandbox({ "CONTRIBUTING.md": "Rule.\n", "AGENTS.md": "Other rule.\n" });
    const term = inTerminal(s2, ["init", "--project", "--agent", "codex", "--no-mcp", "--hook", "none"], [
      ["Write these files?", "\r"],
    ]);
    expect(term.status, term.stderr + term.stdout).toBe(0);
    expect(promptsAsked(term.stdout)).toEqual(["Write these files?"]);
    expect(term.stdout).toContain("Convention files available: CONTRIBUTING.md, AGENTS.md. Ask the developer which files to set in review.instructions_files.");
    const config2 = parse(readFileSync(join(s2.repo, ".openqodex/config.yaml"), "utf8"));
    expect(config2.review?.instructions_files).toBeUndefined();
  });

  it("prints one hint without supplying unchosen candidate contents", () => {
    const s = sandbox({ "CONTRIBUTING.md": "UNCHOSEN-CANARY\n", "readme.txt": "Before\n" });
    writeFileSync(join(s.repo, "readme.txt"), "After\n");
    const got = cli(s, ["review", "--agent", "--offline", "--only", "sqllint", "--no-graph"]);
    expect(got.status, got.stderr).toBe(0);
    expect(got.stderr.match(/Convention files available:/g)).toHaveLength(1);
    const latest = JSON.parse(readFileSync(join(s.repo, ".openqodex/latest.json"), "utf8"));
    const brief = readFileSync(join(s.repo, latest.dir, "brief.md"), "utf8");
    expect(brief).not.toContain("UNCHOSEN-CANARY");
    expect(brief).not.toContain("## Conventions chosen");
  });
});
