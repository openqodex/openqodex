// The forecast unit of the two diagnostic judges (lib/diagnostic-judge.mjs
// calibrationUnit). Failures guarded, written before the code:
// D1. A form calibration (calibrate.mjs --form) or a failed one sets the
//     forecast: neither is ever used in a comparison, so neither sets the
//     unit, even when it is the newest record whose pins match.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { benchRoot } from "../lib/cases.mjs";
import { boardFingerprint } from "../lib/comparison.mjs";
import { calibrationUnit } from "../lib/diagnostic-judge.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

it("D1: a form or failed calibration never sets the forecast unit, even when it is the newest whose pins match", () => {
  const root = tempDir("oq-diagnostic-unit-");
  const pin = boardFingerprint("greptile", { root: benchRoot });
  const base = read(join(benchRoot, "index/calibration/greptile-2026-10-27.json"));
  const { form: _form, status: _status, ...plain } = base;
  write(join(root, "index/calibration/a-complete.json"), { ...plain, status: "complete", costUsd: 0.5, counts: { ...base.counts, total: 50 }, endedAt: "2026-10-27T00:00:00Z" });
  write(join(root, "index/calibration/b-form.json"), { ...plain, form: "flat", status: "complete", costUsd: 50, counts: { ...base.counts, total: 50 }, endedAt: "2026-11-01T00:00:00Z" });
  write(join(root, "index/calibration/c-failed.json"), { ...plain, status: "failed", costUsd: 0, counts: { ...base.counts, total: 50 }, endedAt: "2026-11-02T00:00:00Z" });
  expect(calibrationUnit(pin, { root }), "a form or failed calibration set the unit").toBe(0.01);
});
