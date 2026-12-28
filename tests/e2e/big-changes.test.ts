// 1. A large code file keeps one finder session and leaves its last lines unseen.
// 2. Repetitive hand-written code loses unsampled defects to a summary.
// 3. A finder that had to read two parts to keep the time is not reported.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { hunkRows } from "../../packages/core/src/index.js";
import type { Change, ReviewUnit } from "@openqodex/core";
import { demo, readJson, report, reportDir, run, stagedProviderEnv, writeConfig } from "./support.js";
import { removeTempDirs } from "../temp-dirs.mjs";
import { fixDemoSecret } from "../golden/fixture-secret.mjs";

afterAll(removeTempDirs);

// A source file is cut into parts of at most 14 KB of rendered diff. Every
// line here is 24 characters, 26 bytes with its "+" and line end, so a part
// holds 546 of them. 9,000 lines are 17 parts, more finder sessions than the
// ten minutes of a large change hold, so a finder reads two of them: the first
// finder ends at line 1,092, the second starts at the next.
const BOUNDARY = 1093;

for (const repetitive of [false, true]) {
  it(repetitive ? "reviews repetitive hand-written code in parts and finds an unsampled defect" : "reviews every part of 9000 lines, each in the brief of one fresh finder", () => {
    const dir = demo(`big-code-${repetitive}`);
    fixDemoSecret(dir);
    const path = "big.ts";
    const rows = Array.from({ length: 9000 }, (_, i) => repetitive ? `results = unsafe(${10001 + i});` : `export let d${10001 + i}=${10001 + i};`);
    rows[BOUNDARY - 2] = "if (requestAmount < 0) {";
    rows[BOUNDARY - 1] = "  deny(requestAmount); }";
    writeFileSync(join(dir, path), rows.join("\n") + "\n");
    writeConfig(dir, "review:\n  stages: true\n");
    // The boundary defect spans the last line of the first finder and the
    // first of the second, so no brief holds both halves: a finder raises it
    // only after it reads the other half with its tool, and the verifier
    // confirms it only after its own read. Both reads are asserted below.
    const plants = [[`${40}`, "First part defect"], [`${8900}`, "Last part defect"], [`${BOUNDARY - 1}-${BOUNDARY}`, "Boundary defect"]] as const;
    const result = run(`big-parts-${repetitive}`, dir, ["review", "--reviewer", "claude", "--skip", "semgrep,osv-scanner", "--no-color"], { env: stagedProviderEnv("claude", { OPENQODEX_STANDIN_PLANT: plants.map(([lines, title]) => `${path}:${lines}:${title}`).join(";") }) });
    expect(result.status, result.stderr).toBe(0);
    const saved = report(dir);
    expect(saved.completion!.status, JSON.stringify(saved.completion!.missing)).toBe("complete");
    for (const [, title] of plants) expect(saved.findings.some((f) => f.title === title)).toBe(true);
    const out = reportDir(dir);
    const units = readJson<ReviewUnit[]>(join(out, "units.json"));
    const refs = units.flatMap((u) => u.hunks).filter((h) => h.path === path);
    const ends = units.flatMap((u) => u.hunks.filter((h) => h.path === path).slice(-1)).map((h) => h.end);
    expect(ends.length).toBeGreaterThanOrEqual(3);
    expect(ends[0]).toBe(BOUNDARY - 1);
    expect(saved.notes?.join("\n")).toContain(path);
    const change = { files: [], diffs: [{ path, text: "@@ -0,0 +1,9000 @@\n" + rows.map((r) => `+${r}`).join("\n") + "\n" }], deletionPoints: new Map() } as Change;
    for (const h of refs) {
      const rendered = hunkRows(change, h);
      expect(Buffer.byteLength(rendered.join("\n"))).toBeLessThanOrEqual(14 * 1024);
      expect(saved.completion!.coverage.given).toContainEqual(expect.objectContaining({ path, start: h.start, end: h.end, by: "brief" }));
    }
    const sessions = saved.completion!.contract === "openqodex-review-2" ? saved.completion!.reviewer!.sessions! : [];
    for (const unit of units.filter((u) => u.files.includes(path))) expect(sessions.filter((s) => s.unit === unit.id)).toHaveLength(1);
    const briefs = readdirSync(join(out, "briefs")).filter((name) => name.startsWith("finder-")).map((name) => readFileSync(join(out, "briefs", name), "utf8"));
    for (const h of refs) {
      const own = briefs.filter((text) => text.includes(`### ${h.id} ${path} ${h.start}-${h.end}`));
      expect(own).toHaveLength(1);
      for (const text of own) {
        expect(text).toContain(`+${rows[h.start - 1]}`);
        if (ends.includes(h.end) && h.end < rows.length) expect(text).not.toContain(`+${rows[h.end]}\n`);
        expect(text).not.toContain("structural summary");
      }
    }
    // Each of the two finders that hold one half of the boundary defect reads
    // the other half, and the verifier reads it again.
    const straddling = readJson<import("@openqodex/core").TraceEntry[]>(join(out, "trace.json")).filter((t) => t.tool === "Read" && t.path === path && t.range && t.range[0] < BOUNDARY && t.range[1] >= BOUNDARY);
    // Each boundary unit has one finder session, and each holds one half, so
    // both must read across the edge.
    const boundaryUnits = units.filter((u) => u.hunks.some((h) => h.path === path && h.start <= BOUNDARY && h.end >= BOUNDARY - 1));
    expect(boundaryUnits).toHaveLength(2);
    const expectedFinders = boundaryUnits.map((u) => `finder:${u.id}:all`);
    expect(straddling.filter((t) => t.session?.startsWith("finder")).map((t) => t.session).sort()).toEqual(expectedFinders.sort());
    expect(straddling.filter((t) => t.session?.startsWith("verifier")).length).toBeGreaterThanOrEqual(1);
    // The two other plants sit inside their briefs, so no finder reads for them
    // (the stand-in verifier still reads near a part edge, as a real one may).
    const elsewhere = readJson<import("@openqodex/core").TraceEntry[]>(join(out, "trace.json")).filter((t) => t.tool === "Read" && t.path === path && t.session?.startsWith("finder") && t.range && (t.range[1] < BOUNDARY - 1 || t.range[0] > BOUNDARY));
    expect(elsewhere, JSON.stringify(elsewhere)).toEqual([]);
    expect(readJson<{ delivered: { path: string }[] }[]>(join(out, "rounds.json")).flatMap((r) => r.delivered).filter((h) => h.path === path)).toEqual([]);
  });
}
