// The reviewer registry (REVIEWER_SPECS in src/reviewers.ts): each fact
// about a reviewer name (its label, whether a list may name it, the auto
// order, the agent it runs inside, its efforts, its model check, what init
// proposes) comes from that name's one row.
//
// Ways it could fail, written before the code:
//  1. A third listed name is checked as Codex: its model is held to Codex's
//     pattern, and the error names Codex.
//  2. A name added to the table is missing from the config schema, the
//     effort table or the auto order text, because one of them keeps its
//     own list.
//  3. A name with no row is treated as if it had one.
//  4. A label is missing and the raw name is not shown.
//  5. The real table changes what a person reads today: the names, their
//     order, a label, an effort, a model message, the config help.
//  6. A quoted reviewer name appears in a package source outside the files
//     allowed to hold one, so a name added to the table is missed there.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONFIG_KEYS, LISTED_REVIEWERS, REVIEWER_EFFORTS, REVIEWER_NAMES, REVIEWER_SPECS, autoOrderText, hostReviewer, parseConfig, reviewerEffortProblem, reviewerLabel, reviewerModelProblem } from "../src/index.js";
import type { ReviewerSpec } from "../src/index.js";

// A made-up reviewer, added in the one place a real one is added.
const tester: ReviewerSpec = {
  name: "tester",
  label: "Test Reviewer",
  listed: true,
  auto: true,
  hostEnv: { name: "TESTER_AGENT" },
  efforts: ["quick", "deep"],
  model: { pattern: /^t-[0-9]$/, hint: "a tester model such as t-1" },
  initEntry: { model: "t-1", effort: "deep" },
};
const specs: readonly ReviewerSpec[] = [...REVIEWER_SPECS, tester];

describe("a reviewer added to the table", () => {
  it("is checked by its own model rule, never Codex's (1)", () => {
    expect(reviewerModelProblem("tester", "t-1", specs)).toBeNull();
    // A Codex model id passes Codex's pattern; the tester refuses it in its own words.
    expect(reviewerModelProblem("tester", "gpt-5.5", specs)).toBe("must be a tester model such as t-1, not gpt-5.5");
  });

  it("takes its own efforts (2)", () => {
    expect(reviewerEffortProblem("tester", "deep", specs)).toBeNull();
    expect(reviewerEffortProblem("tester", "high", specs)).toBe("must be one of quick, deep for tester, not high");
  });

  it("joins the auto order text after the others (2)", () => {
    expect(autoOrderText(specs)).toBe("the agent you run the review from, then Claude Code, then Codex, then Test Reviewer");
  });

  it("is named by its label, and found from its agent's environment (2, 4)", () => {
    expect(reviewerLabel("tester", specs)).toBe("Test Reviewer");
    expect(hostReviewer({ TESTER_AGENT: "1" }, specs)).toBe("tester");
  });

  it("is accepted by the config schema, with its own model and effort checks (1, 2)", () => {
    const file = "review:\n  reviewers:\n    - tool: tester\n      model: t-1\n      effort: deep\n";
    expect(parseConfig(file, ".openqodex/config.yaml", { specs }).config.reviewers).toEqual([{ tool: "tester", model: "t-1", effort: "deep" }]);
    expect(() => parseConfig(file)).toThrow("review.reviewers[0].tool: Invalid option");
    expect(() => parseConfig("review:\n  reviewers:\n    - tool: tester\n      model: gpt-5.5\n", ".openqodex/config.yaml", { specs })).toThrow("must be a tester model such as t-1, not gpt-5.5");
  });
});

describe("a name with no row (3)", () => {
  it("takes no model and no effort, and is shown as written", () => {
    expect(reviewerModelProblem("gemini", "gpt-5.5")).toBe("no reviewer of that name");
    expect(reviewerEffortProblem("gemini", "high")).toBe("no reviewer of that name");
    expect(reviewerLabel("gemini")).toBe("gemini");
  });
});

describe("the real table, as a person reads it today (5)", () => {
  it("names three reviewers, two of which a list may name", () => {
    expect([...REVIEWER_NAMES]).toEqual(["claude", "codex", "cursor"]);
    expect([...LISTED_REVIEWERS]).toEqual(["claude", "codex"]);
    expect(REVIEWER_EFFORTS).toEqual({ claude: ["low", "medium", "high", "xhigh", "max"], codex: ["low", "medium", "high", "xhigh"] });
  });

  it("labels each", () => {
    expect(["claude", "codex", "cursor"].map((n) => reviewerLabel(n))).toEqual(["Claude Code", "Codex", "Cursor"]);
  });

  it("checks each model in its own words", () => {
    expect(reviewerModelProblem("claude", "sonnet[1m]")).toBeNull();
    expect(reviewerModelProblem("claude", "-x")).toBe("must be a Claude model such as opus, sonnet[1m] or claude-sonnet-5-5, not -x");
    expect(reviewerModelProblem("codex", "gpt-5.5")).toBeNull();
    expect(reviewerModelProblem("codex", "sonnet[1m]")).toBe("must be a Codex model id such as gpt-5.5, not sonnet[1m]");
    expect(reviewerModelProblem("cursor", "x")).toBe("cursor takes no model");
    expect(reviewerEffortProblem("cursor", "high")).toBe("cursor takes no effort");
  });

  it("orders auto and finds the host agent as before", () => {
    expect(autoOrderText()).toBe("the agent you run the review from, then Claude Code, then Codex");
    expect(hostReviewer({ CLAUDECODE: "1" })).toBe("claude");
    expect(hostReviewer({ CLAUDECODE: "0" })).toBeNull();
    expect(hostReviewer({ CODEX_THREAD_ID: "t" })).toBe("codex");
    expect(hostReviewer({ CODEX_THREAD_ID: "" })).toBeNull();
    expect(hostReviewer({ CURSOR_AGENT: "1" })).toBe("cursor");
    expect(hostReviewer({ CLAUDECODE: "1", CODEX_THREAD_ID: "t" })).toBe("claude");
    expect(hostReviewer({})).toBeNull();
  });

  it("refuses an unlisted tool in the config file, as before", () => {
    expect(() => parseConfig("review:\n  reviewers:\n    - tool: cursor\n")).toThrow(/expected one of "claude"\|"codex"/);
  });

  it("keeps the config help text", () => {
    expect(CONFIG_KEYS.find((k) => k.key === "review.reviewers")?.description).toBe(
      "The reviewers to try, top to bottom, each a `tool` (claude or codex) with an optional `model` and `effort`. One that cannot start here is passed over with its reason; one whose model hits a limit or cannot serve stops the review, which starts again on the next entry. Empty: the agent you run the review from, then Claude Code, then Codex. `openqodex guide config` lists the values each tool takes.",
    );
  });
});

describe("no package source keeps its own reviewer names (6)", () => {
  // The files that may quote a reviewer's name, and why.
  const ALLOWED: Record<string, string> = {
    "packages/core/src/reviewers.ts": "the table itself",
    "packages/review/src/agents/claude.ts": "the Claude Code driver names itself and its program",
    "packages/review/src/agents/codex.ts": "the Codex driver names itself and its program",
    "packages/review/src/agents/cursor.ts": "the Cursor driver names itself",
    "packages/cli/src/telemetry/events.ts": "the usage data allowlist, a privacy list that never grows by accident",
    "packages/cli/src/reviewers/settings.ts": "the retired personal keys, which reached Codex only",
    "packages/cli/src/commands/review.ts": "the retired --reviewer-model flag, which reached Codex only",
  };
  // The coding agents the installer writes to share three of these words.
  // They say where the skill goes, not who reviews.
  const INSTALLER = (file: string, line: string): boolean => file.startsWith("packages/cli/src/agents/") || (file === "packages/cli/src/commands/init.ts" && /\bagents\.includes\("(cursor|codex)"\)/.test(line));

  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
    });

  it("quotes claude, codex or cursor only in the allowed files", () => {
    const found: string[] = [];
    for (const pkg of readdirSync(join(root, "packages"))) {
      const src = join(root, "packages", pkg, "src");
      if (!statSync(src, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const path of sources(src)) {
        const file = relative(root, path).split("\\").join("/");
        if (file in ALLOWED) continue;
        readFileSync(path, "utf8")
          .split("\n")
          .forEach((line, i) => {
            if (/"(claude|codex|cursor)"/.test(line) && !INSTALLER(file, line)) found.push(`${file}:${i + 1}: ${line.trim()}`);
          });
      }
    }
    expect(found).toEqual([]);
  });
});
