// What the two diagnostic judges share: the tune-side Greptile diagnostic
// (outside/boards/greptile-run.mjs --tune-diagnostic) and the planted text
// judge (planted-judge.mjs). Both send reviews to the Greptile board's own
// judge, with no comparison record, so neither result is ever a board
// number. Failure cases are listed in test/greptile-run.test.mjs (T1 to T5)
// and test/planted-judge.test.mjs (P1 to P8) before this code.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { PROBE_MAX_OUTPUT_TOKENS, probeBody } from "./aacr-relay.mjs";
import { JUDGE_MAX_OUTPUT_TOKENS, judgeBody, relayClient } from "./calibration-relay.mjs";
import { costOfUsage } from "./calibration.mjs";
import { openWave, releaseLock, reserve, settle } from "./wave.mjs";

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
 * Claims `<out>.pending`, the folder a priced pass stages its result in,
 * by making it in one step before any spend: a second pass with the same
 * --out, on any wave, is refused while this one runs.
 */
export function claimPending(out) {
  const pending = `${out}.pending`;
  mkdirSync(dirname(pending), { recursive: true });
  try {
    mkdirSync(pending);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`${pending} exists already; move it aside first`);
    throw error;
  }
  return pending;
}

/** Gives back a claimed staging folder that holds nothing; one that holds a partial result stays. */
export function releasePending(pending) {
  if (existsSync(pending) && readdirSync(pending).length === 0) rmdirSync(pending);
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

const prices = () => JSON.parse(readFileSync(new URL("../outside/prices.json", import.meta.url), "utf8")).models;

/**
 * The most one request can cost: each byte of its body counted as an input
 * token (a token covers at least one byte, and the body's JSON holds more
 * bytes than the chat format adds), and every output token it may use.
 */
export const callCeilingUsd = (body, maxOutputTokens, price) => (Buffer.byteLength(body) * price.input + maxOutputTokens * price.output) / 1_000_000;

/**
 * Checks a priced pass's cap against its forecast, reserves the cap in the
 * wave before any call, runs `work(relay)` and settles with the relay's
 * measured spend. The relay has no per-call stop of its own, so the
 * reservation is the cap, never the forecast, and each paid request, the
 * connection probe included, is refused when what it could cost passes
 * what is left of the cap. A pass with no call settles at 0 and starts no
 * relay; so does one whose relay failed before it sent anything. Each
 * judge call has `callMs` (the relay's limit by default), and a pass whose
 * spend is unknown leaves its reservation standing and gives back the lock.
 */
export async function spendOnJudge({ wave: waveId, maxUsd, forecast, id, path, calls, root, model, callMs }, work) {
  if (maxUsd === null || maxUsd === undefined) throw new Error("--max-usd is required for a priced run");
  if (forecast > maxUsd) throw new Error(`forecast USD ${forecast.toFixed(6)} exceeds --max-usd ${maxUsd}`);
  if (!waveId) throw new Error("--wave <id> is required for a priced run: its forecast is reserved in the wave's journal before any judge call");
  if (calls > 0) {
    // The relay picks its model only once it starts, so the probe is bounded at the highest price on file.
    const probe = Math.max(...Object.values(prices()).map((price) => callCeilingUsd(probeBody(model), PROBE_MAX_OUTPUT_TOKENS, price)));
    if (probe > maxUsd) throw new Error(`refused, nothing spent: the relay's connection probe could cost up to USD ${probe.toFixed(6)}, above --max-usd ${maxUsd}`);
  }
  const wave = openWave(waveId, { root });
  reserve(wave, { id, path, forecastUsd: maxUsd });
  let relay;
  let sent = calls > 0;
  try {
    if (calls > 0) {
      try { relay = await relayClient(callMs === undefined ? {} : { callMs }); } catch (error) { sent = error.probed !== false; throw error; }
      if (relay.model !== model) throw new Error(`the judge relay model ${relay.model} differs from the board pin ${model}; nothing was judged`);
    }
    return await work(relay && guarded(relay, maxUsd));
  } finally {
    // Settled with the relay's usage; left standing when the relay cannot say.
    try {
      if (!relay) { if (!sent) settle(wave, id, 0); }
      else {
        const usage = await relay.counts().then((c) => c.usage, () => null);
        let spent = null;
        try { spent = costOfUsage(usage, relay.model); } catch { spent = null; }
        if (spent !== null) settle(wave, id, spent);
      }
    } finally {
      try { await relay?.close(); } finally { releaseLock(wave); }
    }
  }
}

/** The relay with each judge call refused when what it could cost passes what is left of `maxUsd` after the measured spend. */
function guarded(relay, maxUsd) {
  const price = prices()[relay.model];
  if (!price) throw new Error(`no price for ${relay.model}, so no judge call can be bounded`);
  return {
    ...relay,
    async complete(prompt, request) {
      const spent = costOfUsage((await relay.counts()).usage, relay.model);
      const ceiling = callCeilingUsd(judgeBody(relay.model, prompt, request), JUDGE_MAX_OUTPUT_TOKENS, price);
      if (spent + ceiling > maxUsd) throw new Error(`refused: the next judge call could cost up to USD ${ceiling.toFixed(6)}, and USD ${Math.max(0, maxUsd - spent).toFixed(6)} is left of --max-usd ${maxUsd}`);
      return relay.complete(prompt, request);
    },
  };
}
