// The units the planner gives a change the code graph knows nothing about, for
// the tests of what comes before the plan (the inventory, the digests) and
// after it (the sessions). `brief`: the finder brief its units are read in.
import { stagedDiffCache } from "@openqodex/core";
import type { Change, HunkRef, ReviewUnit } from "@openqodex/core";
import { fragmentSnapshotText } from "../src/line-fragments.js";
import { planReview } from "../src/plan.js";
import { REVIEW_SESSIONS_CONCURRENCY } from "../src/stages.js";
import type { StagedArgs } from "../src/stages.js";
import { obligations } from "../src/units.js";

export function unitsOf(change: Change, hunks: HunkRef[], brief?: (unit: ReviewUnit) => string): ReviewUnit[] {
  const fixedBytes = brief ? Buffer.byteLength(brief({ id: "u1", files: [], hunks: [], diffBytes: 0 }), "utf8") : 0;
  return planReview({ change, hunks, lanes: REVIEW_SESSIONS_CONCURRENCY, fixedBytes }).units;
}

// The same review with each file in a unit of its own, in the change's order:
// for the tests of what happens between units, whatever the plan does with
// files this small.
export function perFile(args: StagedArgs): StagedArgs {
  if (args.units) return args;
  const inventory = args.inventory ?? obligations(args.change, fragmentSnapshotText(args.snapshotDir), stagedDiffCache(args.change, args.secrets));
  const place = new Map(inventory.map((h, i) => [h, i]));
  const units = unitsOf(args.change, inventory)
    .flatMap((unit) => (unit.digest ? [unit] : unit.files.map((path) => {
      const hunks = unit.hunks.filter((h) => h.path === path);
      return { ...unit, files: [path], hunks, diffBytes: hunks.reduce((n, h) => n + (h.bytes ?? 0), 0) };
    })))
    .sort((a, b) => place.get(a.hunks[0]!)! - place.get(b.hunks[0]!)!);
  units.forEach((unit, i) => { unit.id = `u${i + 1}`; });
  return Object.assign(args, { inventory, units });
}
