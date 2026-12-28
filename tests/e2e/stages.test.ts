// Failure cases: stages silently fall back to one session, traces lose their
// sessions, concurrent calls collide, the snapshot changes, finder failures
// erase successful work, a finder loses every candidate to bad evidence
// but its unit still passes, one bad quote hides a separate deep finding,
// and unresolved scanners receive no correction.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { findingSource } from "../../packages/core/src/index.js";
import type { CompletionRecord, ReviewerSessionRecord, ReviewUnit } from "@openqodex/core";
import { baseline, demo, readJson, report, reportDir, root, run, stagedProviderEnv, writeConfig } from "./support.js";
import { fixDemoSecret } from "../golden/fixture-secret.mjs";
import { removeTempDirs } from "../temp-dirs.mjs";

afterAll(removeTempDirs);
function review(label: string, config = "review:\n  stages: true\n", extraEnv: NodeJS.ProcessEnv = {}, extraUnit = false, driver: "claude" | "codex" = "claude") {
  const dir = demo(label);
  fixDemoSecret(dir);
  if (extraUnit) {
    const file = join(dir, "app/server.py");
    writeFileSync(file, readFileSync(file, "utf8") + "\n" + "# additional context\n".repeat(1800));
  }
  writeConfig(dir, config);
  const result = run(label, dir, ["review", "--reviewer", driver, "--skip", "semgrep,osv-scanner", "--no-color"], { timeout: 300_000, env: { ...stagedProviderEnv(driver, extraEnv), ...extraEnv } });
  const out = reportDir(dir);
  return { result, report: report(dir), out, reviewer: readJson<{ sessions?: ReviewerSessionRecord[] }>(join(out, "reviewer.json")) };
}
for (const driver of ["claude", "codex"] as const) {
  it(`${driver}: reviews planted candidates with fresh sessions, unique usage and an unchanged snapshot`, () => {
    const r = review(`stages-${driver}`, "review:\n  stages: true\n  block_on_severity: major\n", {}, false, driver);
    expect(r.result.status, r.result.stderr).toBe(1);
    const completion = r.report.completion as CompletionRecord;
    expect(completion.status).toBe("complete");
    expect(completion.snapshot.after).toBe(completion.snapshot.before);
    expect(completion.reviewer!.sessions!.length).toBeGreaterThanOrEqual(4);
    const roles = completion.reviewer!.sessions!.map((s) => s.role);
    expect(new Set(roles).size).toBe(roles.length);
    expect(r.reviewer.sessions).toEqual(completion.reviewer!.sessions);
    const trace = readJson<{ session?: string }[]>(join(r.out, "trace.json"));
    expect(trace.length).toBeGreaterThan(0);
    expect(trace.every((t) => t.session && roles.includes(t.session))).toBe(true);
    const usage = readJson<{ calls: { callId: string }[]; totals: { attempts: number } }>(join(r.out, "usage.json"));
    expect(new Set(usage.calls.map((c) => c.callId)).size).toBe(usage.calls.length);
    expect(usage.totals.attempts).toBe(usage.calls.length);
    expect(existsSync(join(r.out, "briefs/finder-u1-all.md"))).toBe(true);
    const expected = readJson<{ bugs: { id: string; file: string; lines: [number, number] }[] }>(join(root, "examples/demo-repo/expected.json"));
    for (const bug of expected.bugs) expect(r.report.findings.some((f) => f.file_path === bug.file && f.line_number <= bug.lines[1] && f.line_end >= bug.lines[0]), bug.id).toBe(true);
    expect(r.report.findings.some((f) => f.file_path === "app/config.py")).toBe(true);
    expect(r.report.not_reviewed).toEqual([]);
  });
}
it("stages false preserves a single session", () => {
  const r = review("stages-off", "review:\n  stages: false\n");
  expect(r.result.status, r.result.stderr).toBe(0);
  const completion = r.report.completion as CompletionRecord;
  expect(completion.status).toBe("complete");
  expect(completion.reviewer!.rounds).toBe(1);
  expect(completion.reviewer!.sessions).toBeUndefined();
  expect(readJson<{ calls: unknown[] }>(join(r.out, "usage.json")).calls).toHaveLength(1);
});
it("a finder failing twice names its hunks and pass and keeps other findings", () => {
  const r = review("stages-finder-failure", "review:\n  stages: true\n", { OPENQODEX_STANDIN_FAIL_FINDER: "u1:all" }, true);
  expect(r.result.status).toBe(2);
  expect(r.report.completion!.status).toBe("incomplete");
  expect(r.report.completion!.missing.join(" ")).toMatch(/hunk h\d+ of .+ was not examined by the all pass/);
  expect((r.report.completion as CompletionRecord).reviewer!.sessions!.filter((s) => s.role.startsWith("finder:u1:all"))).toHaveLength(2);
  // Each unit has one finder, so u1's files have no finder of their own left.
  // The other unit's finder findings must survive the failure.
  const others = readJson<ReviewUnit[]>(join(r.out, "units.json")).filter((u) => u.id !== "u1").flatMap((u) => u.files);
  expect(others.length).toBeGreaterThan(0);
  expect(r.report.findings.some((f) => findingSource(f) === "agent" && others.includes(f.file_path))).toBe(true);
});
it("leaves a unit incomplete when its finder never supplies valid evidence for what it raised", () => {
  const r = review("stages-bad-evidence", "review:\n  stages: true\n", { OPENQODEX_STANDIN_BAD_EVIDENCE: "u1:all" });
  expect(r.result.status, r.result.stderr).toBe(2);
  expect(r.report.completion!.status).toBe("incomplete");
  expect(r.report.completion!.missing.join(" ")).toContain("unit u1 was not examined by all");
  const rounds = readJson<{ by: string; errors: string[] }[]>(join(r.out, "rounds.json"));
  expect(rounds.some((round) => round.by.startsWith("finder:u1:all") && round.errors.some((e) => e.startsWith("every candidate raised on ")))).toBe(true);
});
it("blocks on a deep finding even when another change keeps failing its evidence check", () => {
  const dir = baseline();
  writeFileSync(join(dir, "sum.ts"), "export const sum = (a: number, b: number) => a - b;\n");
  writeFileSync(join(dir, "product.ts"), "export const product = (a: number, b: number) => a + b;\n");
  writeConfig(dir, "review:\n  stages: true\n  deep: true\n  block_on_severity: major\n");
  const env = stagedProviderEnv("claude", {
    OPENQODEX_STANDIN_PLANT: "sum.ts:1:Sum subtracts;product.ts:1:Product adds",
    OPENQODEX_STANDIN_BAD_EVIDENCE: "u1:deep",
  });
  const result = run("stages-deep-evidence", dir, ["review", "--reviewer", "claude", "--skip", "semgrep,osv-scanner", "--no-color"], { env });
  const saved = report(dir);
  const rounds = readJson<{ by: string; errors: string[] }[]>(join(reportDir(dir), "rounds.json"));
  expect(rounds.filter((r) => r.by === "finder:u1:deep" && r.errors.some((e) => e.startsWith("every candidate raised on ")))).toHaveLength(2);
  expect(result.status, result.stderr).toBe(1);
  expect(saved.verdict).toBe("blocked");
  expect(saved.findings.map((f) => f.title)).toEqual(["Sum subtracts"]);
  expect(saved.low_confidence).toContainEqual(expect.objectContaining({ title: "Product adds", reason: "evidence not found" }));
});
it("an unresolved scanner gets a correction and is accepted on the second answer", () => {
  const r = review("stages-unresolved", "review:\n  stages: true\n", { OPENQODEX_STANDIN_UNRESOLVED_SCANNER: "1" });
  expect(r.result.status, r.result.stderr).toBe(0);
  expect(r.report.completion!.status).toBe("complete");
  const rounds = readJson<{ by: string; errors: string[] }[]>(join(r.out, "rounds.json"));
  expect(rounds.some((r) => r.by.startsWith("verifier:") && r.errors.some((e) => e.includes("a scanner candidate is confirmed or refuted")))).toBe(true);
  expect(r.report.not_reviewed).toEqual([]);
  expect(readFileSync(join(r.out, "submission.json"), "utf8")).toContain('"version": 2');
});
