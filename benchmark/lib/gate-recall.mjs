// Gate recall: whether the items that set a review's verdict, and so can
// block a push, name a truth item. Shown recall judges every item the
// developer is shown (board-reviews.mjs boardComments); gate recall sends
// the same board judge, with its prompt unchanged, only the counted items:
// the findings and the scanner candidates the reviewer left unchecked
// (report.json `findings` and `not_reviewed`), once at minor and above and
// once at major and above. The judge answers only match or not, so a second
// pass is the only way to score counted items apart.
//
// Failure list, written before the code:
// G1. A review whose counted items are the items it shows is judged again:
//     the shown verdict is reused, with no call.
// G2. One list of counted items is judged twice, at minor and at major:
//     the first verdict is reused.
// G3. A review with no counted item at a level reaches the judge: it
//     misses by script.
// G4. An observation, a possible issue or an item outside the change counts:
//     only `findings` and `not_reviewed` do, each at its own severity.
// G5. A counted finding is formatted otherwise than the board formats a
//     shown one, so equal lists look different and cost a call.
// G6. A native review (the plain Claude control) is cut: it has no verdict
//     of its own, so everything it says counts and its verdict is reused.
// G7. An unhealthy review's text reaches the judge: it counts nothing.
// G8. An incomplete review counts: the push gate never blocks on one, so
//     it counts nothing.
import { boardComments } from "./board-reviews.mjs";
import { normPath } from "./score.mjs";
import { martianBody } from "./martian-board.mjs";

export const GATE_LEVELS = ["minor", "major"];
const RANK = { info: 0, nitpick: 1, minor: 2, major: 3, critical: 4 };
const atOrAbove = (severity, level) => (RANK[severity] ?? -1) >= RANK[level];
const flat = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** The counted items of one board review (boardReview) at `level` and above, as the board's judge reads comments. */
export function countedComments(review, level) {
  if (review.native !== null) return boardComments(review);
  const usable = review.health === null || review.health?.ok === true;
  const report = usable && review.status !== "incomplete" ? review.first?.report ?? null : null;
  if (report === null) return [];
  const findings = (report.findings ?? []).filter((f) => atOrAbove(f.severity, level)).map((f) => ({ path: normPath(f.file_path) || null, line: Number.isInteger(f.line_number) ? f.line_number : null, body: martianBody(f) }));
  const unchecked = (report.not_reviewed ?? []).filter((c) => atOrAbove(c.reviewSeverity, level)).map((c) => ({ path: normPath(c.filePath) || null, line: Number.isInteger(c.lineStart) ? c.lineStart : null, body: `Unchecked scanner candidate ${c.source} ${c.ruleId}. ${flat(c.message)}` }));
  return boardComments({ native: null, comments: [...findings, ...unchecked] });
}

/** Every level's counted comments of one board review. */
export const countedByLevel = (review) => Object.fromEntries(GATE_LEVELS.map((level) => [level, countedComments(review, level)]));

const key = (texts) => JSON.stringify(texts);

/** How many judge calls gateVerdicts makes for one truth item: one per distinct, non-empty list that is not the shown one. */
export function gateCalls(shown, counted) {
  const seen = new Set([key(shown)]);
  let calls = 0;
  for (const level of GATE_LEVELS) {
    const texts = counted[level];
    if (texts.length === 0 || seen.has(key(texts))) continue;
    seen.add(key(texts));
    calls++;
  }
  return calls;
}

/**
 * The gate verdict at each level for one truth item: `shownLabel` where the
 * counted list is the shown one, a level's verdict where the list repeats,
 * the judge's (`judge(texts)` resolves to a label) otherwise, and `missed`
 * for an empty list.
 */
export async function gateVerdicts({ shown, shownLabel, counted, judge, missed = "missed" }) {
  const seen = new Map([[key(shown), shownLabel]]);
  const out = {};
  for (const level of GATE_LEVELS) {
    const texts = counted[level];
    if (texts.length === 0) { out[level] = missed; continue; }
    if (!seen.has(key(texts))) seen.set(key(texts), await judge(texts));
    out[level] = seen.get(key(texts));
  }
  return out;
}
