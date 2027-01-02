// Cloud host detection, switched reviewer rendering and push-gate acceptance.
//
// Ways it could fail, written before the code:
//  1. cloudHost switches when not inside the host agent, or when the cloud
//     variable is absent or false, or for a reviewer without cloudEnv.
//  2. switchedLine drops an assigned reviewer, or says "reviewed the change"
//     when the switched review is incomplete.
//  3. Any renderer (receipt, renderReview terminal/markdown, renderTerminal,
//     renderMarkdown, renderHtml hero, renderJson, renderSarif) omits the
//     switch flag, puts it after the change line, or relies on report.notes.
//  4. gateReceipt hashes a switched review as unlisted so checkPush refuses
//     it, or checkPush omits the switch from a pass, block, or incomplete line.
//  5. renderUnavailableHtml drops the B1 offer or puts reasons before it.
import { describe, expect, it } from "vitest";
import {
  checkPush,
  cloudHost,
  completionRecord,
  finalizeReview,
  gateReceipt,
  readCoverage,
  renderHtml,
  renderJson,
  renderMarkdown,
  renderReceipt,
  renderReview,
  renderSarif,
  renderTerminal,
  renderUnavailableHtml,
  switchedLine,
} from "../src/index.js";
import type { Report, SwitchedReviewer } from "../src/index.js";
import { makeChange, makeConfig, makeManifest, makeScan, makeSubmission } from "../src/test-fixtures.js";

const SWITCHED: SwitchedReviewer = {
  from: [{ tool: "codex" }],
  to: "claude",
  reasons: ["Codex (codex) is not on PATH; install Codex and log in"],
};

function makeSwitchedReport(opts: { incomplete?: boolean; blockOn?: "critical" | null; findings?: boolean } = {}): Report {
  const change = makeChange();
  const reviewer = {
    driver: "claude",
    version: "2.1.358",
    pid: null,
    started_at: "2027-01-01T00:00:00.000Z",
    ended_at: "2027-01-01T00:00:05.000Z",
    duration_ms: 5000,
    rounds: 1,
    usage: { turns: 1, input_tokens: 100, output_tokens: 50, cost_usd: null },
    switched: SWITCHED,
  };
  const completion = completionRecord({
    change,
    reviewer,
    coverage: readCoverage({ change, obligations: [], trace: [] }),
    snapshot: { tree: null, before: "same", after: "same" },
    candidates: { total: 0, disposed: 0 },
    trace: [],
    submissionErrors: [],
    wholeRepo: false,
    ...(opts.incomplete ? { failure: "the reviewer timed out and was stopped" } : {}),
  });
  const base = finalizeReview({
    change,
    manifest: makeManifest(change),
    submission: opts.findings === false
      ? makeSubmission({ findings: [], dropped: [] })
      : makeSubmission({ findings: makeSubmission().findings.map((f) => ({ ...f, source: null, candidate: null })), dropped: [] }),
    scan: makeScan({ candidates: [], scanners: [] }),
    config: makeConfig({ blockOnSeverity: opts.blockOn ?? null }),
  });
  return {
    ...base,
    ...(opts.incomplete ? { verdict: "incomplete" as const, findings: [] } : {}),
    completion,
    switched: SWITCHED,
  };
}

describe("cloudHost (1)", () => {
  it("returns claude only when inside Claude Code with CLAUDE_CODE_REMOTE=true", () => {
    expect(cloudHost({ CLAUDECODE: "1", CLAUDE_CODE_REMOTE: "true" })).toBe("claude");
    expect(cloudHost({ CLAUDECODE: "1" })).toBeNull();
    expect(cloudHost({ CLAUDECODE: "1", CLAUDE_CODE_REMOTE: "false" })).toBeNull();
    expect(cloudHost({ CLAUDE_CODE_REMOTE: "true" })).toBeNull();
    expect(cloudHost({ CODEX_THREAD_ID: "t", CLAUDE_CODE_REMOTE: "true" })).toBeNull();
  });
});

describe("switchedLine (2)", () => {
  it("formats single and multiple assigned entries for complete, incomplete and starting states", () => {
    expect(switchedLine(SWITCHED, "complete")).toBe(
      "Codex was assigned to review this project, but it is unavailable here. Claude Code reviewed the change instead. Reason: Codex (codex) is not on PATH; install Codex and log in.",
    );
    expect(switchedLine(SWITCHED, "incomplete")).toBe(
      "Codex was assigned to review this project, but it is unavailable here. Claude Code was started instead, and its review is incomplete. Reason: Codex (codex) is not on PATH; install Codex and log in.",
    );
    expect(switchedLine(SWITCHED, "incomplete")).not.toContain("reviewed the change");
    expect(switchedLine(SWITCHED, "starting")).toBe(
      "Codex was assigned to review this project, but it is unavailable here. Claude Code is reviewing the change instead. Reason: Codex (codex) is not on PATH; install Codex and log in.",
    );
    expect(switchedLine(SWITCHED, "ready")).toBe(
      "Codex was assigned to review this project, but it is unavailable here. Claude Code will review the change instead. Reason: Codex (codex) is not on PATH; install Codex and log in.",
    );

    const multi: SwitchedReviewer = {
      from: [{ tool: "codex" }, { tool: "antigravity" }],
      to: "claude",
      reasons: ["codex: missing", "antigravity: macOS only"],
    };
    expect(switchedLine(multi, "complete")).toBe(
      "Codex and Antigravity were assigned to review this project, but they are unavailable here. Claude Code reviewed the change instead. Reason: codex: missing; antigravity: macOS only.",
    );

    const sameModelEffort: SwitchedReviewer = {
      from: [
        { tool: "codex", model: "gpt-5.5", effort: "high" },
        { tool: "codex", model: "gpt-5.5", effort: "low" },
      ],
      to: "claude",
      reasons: ["codex: missing"],
    };
    expect(switchedLine(sameModelEffort, "complete")).toContain("Codex (gpt-5.5, effort high) and Codex (gpt-5.5, effort low) were assigned");

    const sameToolEffort: SwitchedReviewer = {
      from: [
        { tool: "codex", effort: "high" },
        { tool: "codex", effort: "low" },
      ],
      to: "claude",
      reasons: ["codex: missing"],
    };
    expect(switchedLine(sameToolEffort, "complete")).toContain("Codex (effort high) and Codex (effort low) were assigned");
  });
});

describe("renderers flag a switched review directly from report.switched (3)", () => {
  it("places the flag first after the verdict in receipt, renderReview, terminal, markdown, HTML hero, JSON and SARIF", () => {
    const report = makeSwitchedReport({ findings: false });
    expect(report.notes).toBeUndefined();
    const expected = switchedLine(SWITCHED, "complete");

    const receiptLines = renderReceipt(report, { html: "/r/report.html", md: "/r/report.md" }).split("\n");
    expect(receiptLines[1]).toBe(expected);

    const termReviewLines = renderReview(report, { format: "terminal" }).split("\n");
    expect(termReviewLines[1]).toBe(expected);

    const mdReviewLines = renderReview(report, { format: "markdown" }).split("\n").filter((l) => l.trim() !== "");
    expect(mdReviewLines[1]).toContain("Codex was assigned to review this project");
    expect(mdReviewLines[1]).toContain("Claude Code reviewed the change instead.");

    const termLines = renderTerminal(report, { color: false }).split("\n");
    expect(termLines[1]).toBe(expected);

    const mdLines = renderMarkdown(report).split("\n").filter((l) => l.trim() !== "");
    expect(mdLines[2]).toContain("Codex was assigned to review this project");

    const html = renderHtml({ report, display: null });
    const hero = html.slice(html.indexOf('<section class="hero">'), html.indexOf("</section>"));
    expect(hero).toContain("Codex was assigned to review this project");
    expect(hero).toContain("Claude Code reviewed the change instead.");

    const parsedJson = JSON.parse(renderJson(report)) as Report;
    expect(parsedJson.switched).toEqual(SWITCHED);

    const sarif = JSON.parse(renderSarif(report)) as { runs: { properties?: { notes?: string[]; switched?: SwitchedReviewer } }[] };
    expect(sarif.runs[0]?.properties?.switched).toEqual(SWITCHED);
    expect(sarif.runs[0]?.properties?.notes).toContain(expected);
  });

  it("uses the incomplete wording when the switched review did not finish", () => {
    const report = makeSwitchedReport({ incomplete: true, findings: false });
    const expected = switchedLine(SWITCHED, "incomplete");
    expect(renderReceipt(report, { html: "/r/report.html", md: "/r/report.md" })).toContain(expected);
    expect(renderReceipt(report, { html: "/r/report.html", md: "/r/report.md" })).not.toContain("reviewed the change");
    expect(renderReview(report, { format: "markdown" })).toContain("Claude Code was started instead, and its review is incomplete.");
    expect(renderHtml({ report, display: null })).toContain("Claude Code was started instead, and its review is incomplete.");
  });
});

describe("push gate accepts a switched review and names the switch (4)", () => {
  it("keeps the project's reviewer policy for a switched review and names the switch in every checkPush outcome", () => {
    const config = makeConfig({ reviewers: [{ tool: "codex" }], blockOnSeverity: "critical" });
    const cleanReport = makeSwitchedReport({ findings: false, blockOn: "critical" });
    const cleanReceipt = gateReceipt(cleanReport, "complete", ".openqodex/reviews/x", "/abs/report.html", config);
    expect(cleanReceipt.switched).toEqual(SWITCHED);

    const passed = checkPush({ currentChangeId: cleanReport.change_id, receipt: cleanReceipt, config });
    expect(passed.decision).toBe("abstain");
    expect(passed.reason).toBe("reviewed");
    expect(passed.message).toContain("Codex was assigned");
    expect(passed.message).toContain("Claude Code reviewed the change instead");

    const blockedReport = makeSwitchedReport({ findings: true, blockOn: "critical" });
    const blockedReceipt = gateReceipt(blockedReport, "complete", ".openqodex/reviews/x", "/abs/report.html", config);
    const blocked = checkPush({ currentChangeId: blockedReport.change_id, receipt: blockedReceipt, config });
    expect(blocked.decision).toBe("deny");
    expect(blocked.reason).toBe("blocked_findings");
    expect(blocked.message).toContain("Codex was assigned");
    expect(blocked.message).toContain("Claude Code reviewed the change instead");

    const incReport = makeSwitchedReport({ incomplete: true, findings: false, blockOn: "critical" });
    const incReceipt = gateReceipt(incReport, "incomplete", ".openqodex/reviews/x", "/abs/report.html", config);
    const inc = checkPush({ currentChangeId: incReport.change_id, receipt: incReceipt, config });
    expect(inc.decision).toBe("abstain");
    expect(inc.reason).toBe("incomplete");
    expect(inc.message).toContain("Claude Code was started instead, and its review is incomplete");
  });
});

describe("renderUnavailableHtml with B1 offer and fallback note (5)", () => {
  it("renders the B1 offer before the fallback and before reasons", () => {
    const html = renderUnavailableHtml({
      changeId: "abcdef123456",
      reasons: ["codex skipped: not installed"],
      candidatesPath: "/tmp/unchecked.json",
      fallback: "openqodex review --agent",
      fallbackNote: "It also covers your uncommitted edits.",
      offer: {
        label: "Claude Code",
        command: "openqodex review --reviewer claude --committed",
        note: "That review does not count for the push check.",
      },
      version: "0.32.0",
    });
    const offerAt = html.indexOf("openqodex review --reviewer claude --committed");
    const fallbackAt = html.indexOf("openqodex review --agent");
    const reasonsAt = html.indexOf("codex skipped: not installed");
    expect(offerAt).toBeGreaterThan(-1);
    expect(fallbackAt).toBeGreaterThan(offerAt);
    expect(reasonsAt).toBeGreaterThan(fallbackAt);
    expect(html).toContain("It also covers your uncommitted edits.");
    expect(html).toContain("That review does not count for the push check.");
  });
});
