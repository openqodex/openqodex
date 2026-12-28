// Failure cases: a verifier's verdict is used and then lost, so a true
// candidate the review dropped cannot be explained afterwards; a refuted
// finder candidate leaves no reason; a candidate no verifier answered
// leaves no row; the record changes what the developer is shown.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { demo, readJson, report, reportDir, run, stagedProviderEnv, writeConfig } from "./support.js";
import { fixDemoSecret } from "../golden/fixture-secret.mjs";
import { removeTempDirs } from "../temp-dirs.mjs";

afterAll(removeTempDirs);

type Row = { id: string; kind: string; raised_by: string[]; title: string; file_path: string; line_number: number; by: string | null; verdict: string | null; reason: string | null; duplicate_of: string | null; folded_into: string | null; outcome: string };

it("the saved run holds every verifier verdict with its reason, and what the review did with it", () => {
  const label = "stages-verdicts";
  const dir = demo(label);
  fixDemoSecret(dir);
  writeConfig(dir, "review:\n  stages: true\n");
  // A verifier checks several files per batch. The batch package-lock.json
  // opens holds neither the refuted claim nor the folded one, so it fails.
  const behavior = { OPENQODEX_STANDIN_REFUTE: "Planted pagination-off-by-one problem", OPENQODEX_STANDIN_FAIL_VERIFIER: "package-lock.json" };
  const result = run(label, dir, ["review", "--reviewer", "claude", "--skip", "semgrep,osv-scanner", "--no-color"], { timeout: 300_000, env: stagedProviderEnv("claude", behavior) });
  // The failed verifier leaves candidates unverified, so the review is incomplete.
  expect(result.status, result.stderr).toBe(2);
  const out = reportDir(dir);
  const rows = readJson<Row[]>(join(out, "verdicts.json"));
  expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);

  const refuted = rows.find((r) => r.title === "Planted pagination-off-by-one problem")!;
  expect(refuted).toMatchObject({ kind: "finder", file_path: "app/server.py", verdict: "refuted", outcome: "refuted", reason: "The value is checked on the line before, so this input never arrives." });
  expect(refuted.by).toMatch(/^verifier:/);
  expect(refuted.raised_by.length).toBeGreaterThan(0);
  // A claim that is not true breaks nothing, so the ledger names no effect of it.
  const said = readJson<{ events: { at: string; id?: string; verdict?: string }[] }>(join(out, "ledger.json")).events.find((e) => e.at === "verdict" && e.id === refuted.id);
  expect(said).toMatchObject({ verdict: "refuted" });
  expect(said).not.toHaveProperty("effect");

  // The stand-in marks a finder claim on a scanner's line as its duplicate:
  // the record names the scanner candidate it was folded into.
  const folded = rows.find((r) => r.title === "Planted problem number 1")!;
  const scanner = rows.find((r) => r.kind === "scanner" && r.file_path === "app/config.py" && r.line_number === folded.line_number)!;
  expect(folded).toMatchObject({ verdict: "confirmed", outcome: "duplicate", duplicate_of: scanner.id, folded_into: scanner.id });
  expect(scanner.outcome).toBe("finding");

  const unverified = rows.filter((r) => r.file_path === "package-lock.json");
  expect(unverified.length).toBeGreaterThan(0);
  for (const row of unverified) expect(row).toMatchObject({ verdict: null, by: null, outcome: "not_verified" });

  const r = report(dir);
  const shown = rows.filter((row) => row.outcome === "finding");
  expect(shown.length).toBeGreaterThan(0);
  for (const row of shown) expect(row.verdict).toBe("confirmed");
  // Each shown finding has its row: a scanner's by its id, a finder's in its file.
  for (const f of r.findings.filter((f) => f.origin === "agent")) expect(shown.some((row) => f.candidate ? row.id === f.candidate : row.kind === "finder" && row.file_path === f.file_path), f.title).toBe(true);

  // The developer is shown what they were shown before: the refuted claim
  // stays out of the report, and nothing the developer reads names the record.
  expect(r.findings.some((f) => f.title === "Planted pagination-off-by-one problem")).toBe(false);
  expect(readFileSync(join(out, "report.json"), "utf8")).not.toMatch(/verdicts\.json|"outcome"/);
  expect(`${result.stdout}${result.stderr}`).not.toMatch(/verdicts\.json/);
});
