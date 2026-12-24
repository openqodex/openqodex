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
//  6. The report names a reviewer by a label list of its own, so a name
//     added to the table shows as its raw name, or not at all.
//  7. A table with no name a list may name crashes the config parser
//     instead of refusing the list in plain words.
import { describe, expect, it } from "vitest";
import { CONFIG_KEYS, LISTED_REVIEWERS, OpenQodexError, REVIEWER_EFFORTS, REVIEWER_NAMES, REVIEWER_SPECS, autoOrderText, hostReviewer, parseConfig, reviewerEffortProblem, reviewerLabel, reviewerModelProblem } from "../src/index.js";
import type { ReviewerSpec } from "../src/index.js";
import { completionRecord, readCoverage } from "../src/completion.js";
import { finalizeReview } from "../src/finalize.js";
import { renderHtml } from "../src/render/html.js";
import { renderReview } from "../src/render/review.js";
import { makeChange, makeConfig, makeManifest, makeScan, makeSubmission } from "../src/test-fixtures.js";
import type { Report } from "../src/types.js";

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
  it("names four reviewers, three of which a list may name", () => {
    expect([...REVIEWER_NAMES]).toEqual(["claude", "codex", "antigravity", "cursor"]);
    expect([...LISTED_REVIEWERS]).toEqual(["claude", "codex", "antigravity"]);
    expect(REVIEWER_EFFORTS).toEqual({ claude: ["low", "medium", "high", "xhigh", "max"], codex: ["low", "medium", "high", "xhigh"], antigravity: [] });
  });

  it("labels each", () => {
    expect(["claude", "codex", "antigravity", "cursor"].map((n) => reviewerLabel(n))).toEqual(["Claude Code", "Codex", "Antigravity", "Cursor"]);
  });

  it("checks each model in its own words", () => {
    expect(reviewerModelProblem("claude", "sonnet[1m]")).toBeNull();
    expect(reviewerModelProblem("claude", "-x")).toBe("must be a Claude model such as opus, sonnet[1m] or claude-sonnet-5-5, not -x");
    expect(reviewerModelProblem("codex", "gpt-5.5")).toBeNull();
    expect(reviewerModelProblem("codex", "sonnet[1m]")).toBe("must be a Codex model id such as gpt-5.5, not sonnet[1m]");
    expect(reviewerModelProblem("cursor", "x")).toBe("cursor takes no model");
    expect(reviewerEffortProblem("cursor", "high")).toBe("cursor takes no effort");
    expect(reviewerModelProblem("antigravity", "gemini-4-neon-medium")).toBeNull();
    expect(reviewerModelProblem("antigravity", "gemini-4-neon-high")).toBeNull();
    expect(reviewerModelProblem("antigravity", "Gemini 4")).toBe("must be an Antigravity model id such as gemini-4-neon-medium, not Gemini 4");
    expect(reviewerEffortProblem("antigravity", "high")).toBe("antigravity takes no effort");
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
      "The reviewers to try, top to bottom, each a `tool` (claude, codex or antigravity) with an optional `model` and `effort`, or a keyed `provider` with a `model`. A provider reviews only when the developer set it up in their own ~/.openqodex/config.yaml; this file never holds its address or key. One that cannot start here is passed over with its reason; one whose model hits a limit or cannot serve stops the review, which starts again on the next entry. Empty: the agent you run the review from, then Claude Code, then Codex. `openqodex guide config` lists the values each tool takes.",
    );
  });
});

describe("the report (6)", () => {
  // A review the tester ran, whose reads it did not record.
  function untracedReport(): Report {
    const change = makeChange();
    const reviewer = { driver: "tester", version: "test", pid: null, started_at: "now", ended_at: "now", duration_ms: 0, rounds: 1, usage: { turns: 1, input_tokens: null, output_tokens: null, cost_usd: null } };
    const completion = completionRecord({ change, reviewer, coverage: readCoverage({ change, obligations: [], trace: [] }), snapshot: { tree: null, before: "same", after: "same" }, candidates: { total: 0, disposed: 0 }, trace: [], submissionErrors: [], wholeRepo: false });
    const base = finalizeReview({ change, manifest: makeManifest(change), submission: makeSubmission({ findings: [], dropped: [] }), scan: makeScan({ candidates: [], scanners: [] }), config: makeConfig() });
    return { ...base, completion: { ...completion, trace_complete: false } };
  }

  it("names a reviewer added to the table by its label, in Markdown and HTML", () => {
    const r = untracedReport();
    expect(renderReview(r, { format: "markdown", specs })).toContain("not recorded by Test Reviewer");
    expect(renderHtml({ report: r, display: null, specs })).toContain("not recorded by Test Reviewer");
  });

  it("names a reviewer with no row by its name", () => {
    const r = untracedReport();
    expect(renderReview(r, { format: "markdown" })).toContain("not recorded by tester");
    expect(renderHtml({ report: r, display: null })).toContain("not recorded by tester");
  });
});

describe("a table with no name a list may name (7)", () => {
  const unlisted: readonly ReviewerSpec[] = REVIEWER_SPECS.filter((s) => !s.listed);

  it("refuses a reviewer list in plain words", () => {
    const run = () => parseConfig("review:\n  reviewers:\n    - tool: claude\n", ".openqodex/config.yaml", { specs: unlisted });
    expect(run).toThrow(OpenQodexError);
    expect(run).toThrow(".openqodex/config.yaml: review.reviewers[0].tool: no reviewer may be named here");
  });

  it("still reads a file with no list", () => {
    expect(parseConfig("review:\n  severity_threshold: major\n", ".openqodex/config.yaml", { specs: unlisted }).config.reviewers).toBeUndefined();
  });
});
