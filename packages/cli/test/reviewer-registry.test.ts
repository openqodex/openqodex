// The commands read reviewers from the one registry: REVIEWER_SPECS in
// @openqodex/core for the facts, DRIVERS in @openqodex/review for the
// programs. A reviewer added there reaches the --reviewer flag, init's
// proposed list and doctor's readiness rows with no other edit. The
// reviewer is the one stand-in, a driver object.
//
// Ways it could fail, written before the code:
//  1. The flag parser keeps its own name list, so a name added to the table
//     is refused, or its model is checked as Codex's.
//  2. init proposes a new listed name as Codex: Codex's first model, held
//     to Codex's model rule, instead of what its own row says.
//  3. doctor's readiness rows leave the new name out or label it wrongly.
//  4. A driver has no row in the table, or a row has no driver.
//  5. Usage data sends a reviewer or host agent name it does not list.
//  6. `auto` starts a reviewer whose row keeps it out of the auto order, or
//     naming that reviewer does not start it.
//  7. init names a reviewer it never proposes, one with no init entry, in
//     the list it writes or in the line that says none can start.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REVIEWER_NAMES, REVIEWER_SPECS, hostReviewer } from "@openqodex/core";
import type { ReviewerSpec } from "@openqodex/core";
import { DRIVERS, antigravityDriver, claudeDriver, codexDriver, cursorDriver, driverFor, reviewerOrder } from "@openqodex/review";
import type { ReviewerDriver } from "@openqodex/review";
import { defaultReviewerList, listReadiness, noneCanStart, reviewerChoice } from "../src/reviewers/list.js";
import { commonProps, reviewProps, validate } from "../src/telemetry/events.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

afterAll(removeTempDirs);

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
// A reviewer whose init entry takes the first model its login lists, as Codex's does.
const lister: ReviewerSpec = { ...tester, name: "lister", label: "Lister", hostEnv: null, initEntry: { firstModel: true, effort: "deep" } };
// A reviewer a list may name that auto never starts and init never proposes.
const optin: ReviewerSpec = { ...tester, name: "optin", label: "Opt In", auto: false, hostEnv: null, initEntry: null };
const specs: readonly ReviewerSpec[] = [...REVIEWER_SPECS, tester, lister, optin];

function driver(name: string, top: string | null = null, ok = true): ReviewerDriver {
  return {
    name,
    traced: false,
    async detect() {
      return ok ? { ok: true as const, version: "1.0.0", bin: `/fake/${name}` } : { ok: false as const, missing: `${name} is not installed`, fix: `install ${name}` };
    },
    async models() {
      return top === null ? null : { models: [top], top };
    },
    start() {
      throw new Error("not started in these tests");
    },
  };
}

describe("the --reviewer flag (1)", () => {
  it("takes a name added to the table, with its own model and effort", () => {
    expect(reviewerChoice("tester:t-1", "deep", undefined, specs)).toEqual([{ tool: "tester", model: "t-1", effort: "deep" }]);
    expect(reviewerChoice("tester", undefined, undefined, specs)).toBe("tester");
    expect(() => reviewerChoice("tester:gpt-5.5", undefined, undefined, specs)).toThrow("--reviewer tester:gpt-5.5: the model must be a tester model such as t-1, not gpt-5.5");
  });

  it("refuses a name the real table lacks, naming the real ones", () => {
    expect(() => reviewerChoice("tester", undefined, undefined)).toThrow("--reviewer must be auto, one of claude, codex, antigravity, cursor, or <tool>:<model> such as claude:opus, not tester");
  });
});

describe("init's proposed list (2)", () => {
  it("writes a new listed name as its row says, not as Codex", async () => {
    const dir = tempDir("oq-registry-init-");
    const { entries } = await defaultReviewerList([driver("tester", "gpt-5.5")], dir, specs);
    expect(entries).toEqual([{ tool: "tester", model: "t-1", effort: "deep" }]);
  });

  it("takes the first model the login lists only when the row's own rule accepts it", async () => {
    const dir = tempDir("oq-registry-init-");
    expect((await defaultReviewerList([driver("lister", "t-2")], dir, specs)).entries).toEqual([{ tool: "lister", model: "t-2", effort: "deep" }]);
    // gpt-5.5 passes Codex's rule. The lister's rule refuses it, so its own default model is kept.
    expect((await defaultReviewerList([driver("lister", "gpt-5.5")], dir, specs)).entries).toEqual([{ tool: "lister", effort: "deep" }]);
  });
});

describe("the auto order (6)", () => {
  // Run from no agent, whatever runs these tests.
  beforeEach(() => {
    for (const name of ["CLAUDECODE", "CODEX_THREAD_ID", "CURSOR_AGENT"]) vi.stubEnv(name, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // What a review does with an order: the first driver whose detect() says
  // it can start, and the reason of each one passed by.
  async function pick(order: readonly ReviewerDriver[]): Promise<{ started: string | null; reasons: string[] }> {
    const reasons: string[] = [];
    for (const d of order) {
      const found = await d.detect(".");
      if (found.ok) return { started: d.name, reasons };
      reasons.push(`${d.name}: ${found.missing}; ${found.fix}`);
    }
    return { started: null, reasons };
  }

  it("never starts a reviewer kept out of it, even one that can start", async () => {
    expect((await pick(reviewerOrder("auto", [driver("optin"), driver("claude")], specs))).started).toBe("claude");
    expect((await pick(reviewerOrder("auto", [driver("optin"), driver("claude", null, false)], specs))).started).toBeNull();
  });

  it("starts that reviewer when it is named", async () => {
    expect((await pick(reviewerOrder("optin", [driver("claude"), driver("optin")], specs))).started).toBe("optin");
  });

  it("still names why Cursor cannot start, after the others", async () => {
    const { started, reasons } = await pick(reviewerOrder("auto", [driver("claude", null, false), driver("codex", null, false), cursorDriver]));
    expect(started).toBeNull();
    expect(reasons.map((r) => r.split(":")[0])).toEqual(["claude", "codex", "cursor"]);
    expect(reasons[2]).toMatch(/^cursor: not enabled/);
  });
});

describe("init and a reviewer with no init entry (7)", () => {
  it("leaves it out of the list it writes", async () => {
    const dir = tempDir("oq-registry-init-");
    const { entries } = await defaultReviewerList([driver("optin"), driver("tester")], dir, specs);
    expect(entries.map((e) => e.tool)).toEqual(["tester"]);
  });

  it("leaves it out of the line that says none can start", () => {
    expect(noneCanStart(specs)).toBe("none of Claude Code, Codex, Test Reviewer or Lister");
    expect(noneCanStart([...REVIEWER_SPECS, optin])).toBe("neither Claude Code nor Codex");
    expect(noneCanStart()).toBe("neither Claude Code nor Codex");
  });
});

describe("doctor's readiness rows (3)", () => {
  it("label and check an entry of the new name", async () => {
    const dir = tempDir("oq-registry-doctor-");
    const rows = await listReadiness([{ tool: "tester", model: "t-1" }], [driver("tester", "t-1")], dir);
    expect(rows.map((r) => [r.label, r.line])).toEqual([["tester, model t-1", "can start here (tester 1.0.0)"]]);
  });
});

describe("the drivers and the table (4)", () => {
  it("hold the same names in the same order", () => {
    expect(DRIVERS.map((d) => d.name)).toEqual([...REVIEWER_NAMES]);
    expect(DRIVERS).toEqual([claudeDriver, codexDriver, antigravityDriver, cursorDriver]);
  });

  it("find a driver by name, and none for a name with no row", () => {
    expect(driverFor("codex")).toBe(codexDriver);
    expect(driverFor("tester")).toBeUndefined();
  });
});

describe("usage data (5)", () => {
  const envelope = (properties: Record<string, unknown>) => validate({ uuid: "00000000-0000-4000-8000-000000000000", event: "review.completed", distinct_id: "0".repeat(64), timestamp: "2026-12-04T00:00:00.000Z", properties });
  const base = { mode: "reviewer", scope: "change", fromInit: false, ended: "finished", cleanupFailed: false, exitCode: 0 } as const;

  it("sends a reviewer the allowlist names as itself, and any other as other", () => {
    for (const name of specs.map((s) => s.name)) {
      const sent = envelope(reviewProps({ ...base, reviewer: name }))?.properties.reviewer;
      expect(sent, name).toBe(["claude", "codex", "cursor", "antigravity"].includes(name) ? name : "other");
    }
  });

  it("never sends a host agent the allowlist does not name", () => {
    const sent = (env: NodeJS.ProcessEnv) => envelope(commonProps({ hostAgent: hostReviewer(env, specs), launcher: false, env }))?.properties.hostAgent;
    expect(sent({ CLAUDECODE: "1" })).toBe("claude");
    expect(sent({ CODEX_THREAD_ID: "t" })).toBe("codex");
    expect(sent({ CURSOR_AGENT: "1" })).toBe("cursor");
    expect(sent({ ANTIGRAVITY_AGENT: "1" })).toBe("antigravity");
    expect(sent({})).toBe("none");
    expect(sent({ TESTER_AGENT: "1" })).toBeUndefined();
  });
});
