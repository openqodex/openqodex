// What the two diagnostic judges share: the tune-side Greptile diagnostic
// (outside/boards/greptile-run.mjs --tune-diagnostic) and the planted text
// judge (planted-judge.mjs). Both send reviews to the Greptile board's own
// judge, with no comparison record, so neither result is ever a board
// number. Failure cases are listed in test/greptile-run.test.mjs (T1 to T5)
// and test/planted-judge.test.mjs (P1 to P8) before this code.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { relayClient } from "./calibration-relay.mjs";
import { costOfUsage } from "./calibration.mjs";
import { openWave, reserve, settle } from "./wave.mjs";

/** The label every diagnostic result carries, so nobody reads it as a board or comparison number. */
export const diagnosticLabel = (kind, extra = {}) => ({ kind, ...extra, publishable: false, why: "judged with no signed comparison record: a diagnostic, never published, never attached to a comparison" });

/**
 * The output folder, refused inside the run: the board and the comparison
 * read the run folder, and its file list is hashed. Refused when it exists,
 * so a result is never written over.
 */
export function diagnosticOut(out, folder) {
  if (typeof out !== "string" || out === "") throw new Error("--out <folder> is required: a diagnostic is written only outside the run");
  const run = realpathSync(folder);
  let parent = resolve(out);
  while (!existsSync(parent)) parent = dirname(parent);
  const real = join(realpathSync(parent), resolve(out).slice(parent.length));
  if (real === run || real.startsWith(`${run}${sep}`)) throw new Error(`--out ${out} is inside the run ${run}; a diagnostic is written only outside the run`);
  if (existsSync(real)) throw new Error(`--out ${out} exists already; a diagnostic never writes over one`);
  return real;
}

/**
 * The newest Greptile calibration whose board pin matches `pin`: its cost
 * per judged case is the forecast's unit. A form or failed calibration is
 * never used in a comparison, so it never sets the unit either. Refused
 * when none matches.
 */
export function calibrationUnit(pin, { root }) {
  const dir = join(root, "index/calibration");
  const found = (existsSync(dir) ? readdirSync(dir) : []).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
    .filter((c) => c.board?.name === "greptile" && c.board.promptHash === pin.promptHash && c.board.judgeModel === pin.judgeModel && !Object.hasOwn(c, "form") && c.status !== "failed" && Number.isFinite(c.costUsd) && c.counts?.total > 0)
    .sort((a, b) => String(b.endedAt ?? "").localeCompare(String(a.endedAt ?? "")));
  if (found.length === 0) throw new Error(`no Greptile calibration under ${dir} matches the board's judge and prompt, so there is no forecast`);
  return found[0].costUsd / found[0].counts.total;
}

/** The run id a priced pass names its wave reservation by; never a folder path, which would put this machine's path in the committed journal. */
export function waveRunId(manifest) {
  if (typeof manifest?.runId !== "string" || manifest.runId.trim() === "") throw new Error("the run's manifest names no runId, so its spend has no name in the wave journal");
  return manifest.runId;
}

/**
 * Checks a priced pass's cap against its forecast, reserves the cap in the
 * wave before any call, runs `work(relay)` and settles with the relay's
 * measured spend. The relay has no per-call stop, so the reservation is the
 * cap, never the forecast. A pass with no call settles at 0 and starts no relay.
 */
export async function spendOnJudge({ wave: waveId, maxUsd, forecast, id, path, calls, root }, work) {
  if (maxUsd === null || maxUsd === undefined) throw new Error("--max-usd is required for a priced run");
  if (forecast > maxUsd) throw new Error(`forecast USD ${forecast.toFixed(6)} exceeds --max-usd ${maxUsd}`);
  if (!waveId) throw new Error("--wave <id> is required for a priced run: its forecast is reserved in the wave's journal before any judge call");
  const wave = openWave(waveId, { root });
  reserve(wave, { id, path, forecastUsd: maxUsd });
  let relay;
  try {
    if (calls > 0) relay = await relayClient({});
    return await work(relay);
  } finally {
    // Settled with the relay's usage; left standing when the relay cannot say.
    if (!relay) settle(wave, id, 0);
    else {
      const usage = await relay.counts().then((c) => c.usage, () => null);
      let spent = null;
      try { spent = costOfUsage(usage, relay.model); } catch { spent = null; }
      if (spent !== null) settle(wave, id, spent);
      await relay.close();
    }
  }
}
