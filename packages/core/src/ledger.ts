import { createHash } from "node:crypto";
import { posix } from "node:path";

// The run ledger: every decision a staged review takes about a candidate, one
// event each, in order, from the finder or scanner that raised it to its
// place in the report. Later steps read a decision here instead of guessing
// it back from the finished report. Plain JSON; the CLI writes ledger.json.
export const LEDGER_SCHEMA_VERSION = 1;

export type LedgerEvent =
  // The units the change was split into, and "deep" when the config asks for
  // deep reviews, else "standard".
  | { v: 1; seq: number; at: "plan"; units: { id: string; files: string[]; hunks: number; diffBytes: number }[]; mode: string }
  // A candidate as it was raised, before anyone checked it. `unit` is null
  // when no unit holds its line, `pass` and `session` are null for a scanner.
  | {
      v: 1; seq: number; at: "raised"; id: string; mark: string; kind: "finder" | "scanner"; unit: string | null; pass: string | null; session: string | null;
      file_path: string; line_number: number; line_end?: number; category?: string; title: string; severity?: string; confidence?: number;
    }
  // The end of a candidate that failed a check of the tool's own, so no
  // verifier read it.
  | { v: 1; seq: number; at: "rejected"; id: string; stage: "finder_evidence" | "verify_evidence" | "scope"; reason: string; detail?: string }
  // A candidate found to be the same problem as another. Not an end: the
  // candidate is still placed, folded into the one that is shown.
  | { v: 1; seq: number; at: "merged"; id: string; into: string; by: "prefold" | "verify" | "reconcile" | "assemble"; reason?: string }
  // An accepted verifier answer. A later one for the same candidate replaces
  // it, along with the merge that came from it.
  | {
      v: 1; seq: number; at: "verdict"; id: string; session: string | null; verdict: "confirmed" | "refuted" | "unresolved";
      severity: string | null; confidence: number | null; tier: string | null; duplicate_of: string | null; reason: string | null;
    }
  // Where the candidate ended up, and the rule that put it there. This is the
  // last word: a candidate that is "not_verified" has no verdict that counts.
  | { v: 1; seq: number; at: "placed"; id: string; group: "finding" | "possible" | "observation" | "low_confidence" | "hidden" | "not_verified"; rule: string; folded_into?: string | null };

export type LedgerRecord = { version: typeof LEDGER_SCHEMA_VERSION; events: LedgerEvent[] };

type Of<At extends LedgerEvent["at"]> = Extract<LedgerEvent, { at: At }>;

/**
 * A fingerprint that recognises the same problem in another run: the file, the
 * category and the code on the line, so it survives lines added above. A blank
 * or unknown line falls back to its number. Never the order a candidate came in.
 */
export function candidateMark(input: { file_path: string; line_number: number; category?: string | null; anchor_line?: string | null }): string {
  const path = posix.normalize(input.file_path.replaceAll("\\", "/"));
  const category = (input.category ?? "").trim().toLowerCase();
  const code = (input.anchor_line ?? "").replace(/\s+/g, " ").trim();
  const anchor = code === "" ? ["line", input.line_number] : ["text", code];
  return `m:${createHash("sha256").update(JSON.stringify([path, category, ...anchor]), "utf8").digest("hex").slice(0, 16)}`;
}

/**
 * The rules every ledger keeps. The numbers run 1, 2, 3 with none left out: a
 * gap is a lost event. Every id is raised once, before any other event names
 * it, and ends exactly once, rejected or placed.
 */
export function validateLedger(events: readonly LedgerEvent[]): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const raised = new Set<string>();
  const ended = new Map<string, "rejected" | "placed">();
  for (const [i, event] of events.entries()) {
    const where = `event ${i + 1}`;
    if (event.seq !== i + 1) errors.push(`${where}: seq is ${event.seq}, expected ${i + 1}`);
    if (event.at === "plan") continue;
    if (event.at === "raised") {
      if (raised.has(event.id)) errors.push(`${where}: ${event.id} is raised twice`);
      raised.add(event.id);
      continue;
    }
    if (!raised.has(event.id)) errors.push(`${where}: ${event.at} names ${event.id}, which no earlier event raised`);
    const [verb, into] = event.at === "merged" ? ["merged", event.into] : ["folded", event.at === "placed" ? event.folded_into ?? null : null];
    if (into === event.id) errors.push(`${where}: ${event.id} is ${verb} into itself`);
    else if (into !== null && !raised.has(into)) errors.push(`${where}: ${event.id} is ${verb} into ${into}, which no earlier event raised`);
    if (event.at !== "rejected" && event.at !== "placed") continue;
    const before = ended.get(event.id);
    if (before !== undefined) errors.push(`${where}: ${event.id} is ${event.at}, but it was already ${before}`);
    ended.set(event.id, event.at);
  }
  for (const id of raised) if (!ended.has(id)) errors.push(`${id} never ends: it is neither rejected nor placed`);
  return { ok: errors.length === 0, errors };
}

export type LedgerSummary = {
  raised: { total: number; byKind: Record<Of<"raised">["kind"], number>; byPass: Record<string, number> };
  rejected: number;
  merged: Record<Of<"merged">["by"], number>;
  verdicts: Record<Of<"verdict">["verdict"], number>;
  placed: Record<Of<"placed">["group"], Record<string, number>>;
};

/** The counts of a ledger. A replaced verdict, and the merge that came with it, do not count. */
export function summarizeLedger(events: readonly LedgerEvent[]): LedgerSummary {
  const summary: LedgerSummary = {
    raised: { total: 0, byKind: { finder: 0, scanner: 0 }, byPass: {} },
    rejected: 0,
    merged: { prefold: 0, verify: 0, reconcile: 0, assemble: 0 },
    verdicts: { confirmed: 0, refuted: 0, unresolved: 0 },
    placed: { finding: {}, possible: {}, observation: {}, low_confidence: {}, hidden: {}, not_verified: {} },
  };
  const count = (counts: Record<string, number>, key: string): void => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  const verdicts = new Map<string, Of<"verdict">["verdict"]>();
  const merges = new Map<string, Of<"merged">["by"][]>();
  for (const event of events) {
    if (event.at === "raised") {
      summary.raised.total += 1;
      count(summary.raised.byKind, event.kind);
      if (event.pass !== null) count(summary.raised.byPass, event.pass);
    } else if (event.at === "rejected") summary.rejected += 1;
    else if (event.at === "merged") merges.set(event.id, [...(merges.get(event.id) ?? []), event.by]);
    else if (event.at === "verdict") {
      verdicts.set(event.id, event.verdict);
      merges.delete(event.id);
    } else if (event.at === "placed") {
      count(summary.placed[event.group], event.rule);
      if (event.group === "not_verified") {
        verdicts.delete(event.id);
        merges.delete(event.id);
      }
    }
  }
  for (const verdict of verdicts.values()) count(summary.verdicts, verdict);
  for (const by of [...merges.values()].flat()) count(summary.merged, by);
  return summary;
}
