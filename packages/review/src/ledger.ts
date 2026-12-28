// Records the decisions of a staged review for its run ledger. What each event
// means is in packages/core/src/ledger.ts; the staged review only says what
// happened, and this file turns it into events.
import { LEDGER_SCHEMA_VERSION, candidateMark, redactByFingerprint, redactSecrets, scannerCategory } from "@openqodex/core";
import type { Candidate, LedgerEvent, LedgerRecord, ReviewUnit, SecretFingerprint, StagedAssemblyResult, VerifyAnswer } from "@openqodex/core";
import type { FragmentRead } from "./line-fragments.js";
import type { DroppedCandidate, FoldedCandidateGroup, ReconcileMerge } from "./stages.js";

// An event before it has its number.
type Entry = LedgerEvent extends infer E ? (E extends LedgerEvent ? Omit<E, "v" | "seq"> : never) : never;
type Raised = Extract<Entry, { at: "raised" }>;

function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) for (const inner of Object.values(value)) frozen(inner);
  return Object.freeze(value);
}

export type RunLedger = ReturnType<typeof createRunLedger>;

// Sessions run side by side and finish in any order. What they bring is
// recorded when it happens and waits with its planned `order` until settle(),
// so the same review always writes the same ledger.
export function createRunLedger(args: { read: FragmentRead; secrets: string[]; fingerprints: SecretFingerprint[] }) {
  const events: Entry[] = [];
  const waiting: { order: readonly number[]; entries: Entry[] }[] = [];
  // What each candidate's last verdict said.
  const said = new Map<string, string>();
  let reconcilerMerges: readonly ReconcileMerge[] = [];

  const clean = (text: string): string => redactByFingerprint(redactSecrets(text, args.secrets), args.fingerprints);

  const raise = (id: string, from: Pick<Raised, "kind" | "unit" | "pass" | "session">, c: Omit<DroppedCandidate, "reason" | "confidence"> & { confidence?: number; rule?: string }): Raised => {
    const file_path = clean(c.file_path);
    // Finding the end of a line over 2,000 bytes would scan all of it, so such
    // a line is known by its number. The rest is redacted before it is hashed.
    const long = (args.read.longLines?.(c.file_path, c.line_number, c.line_number) ?? []).length > 0;
    const line = long ? null : args.read.readLines?.(c.file_path, c.line_number, c.line_number);
    const mark = candidateMark({ file_path, line_number: c.line_number, category: c.category, anchor_line: line ? clean(line) : null, rule: c.rule });
    return { at: "raised", id, mark, ...from, file_path, line_number: c.line_number, line_end: c.line_end, category: c.category, title: clean(c.title), severity: c.severity, confidence: c.confidence };
  };

  return {
    plan(units: readonly ReviewUnit[], mode: string, coarse: readonly string[]): void {
      events.push({ at: "plan", units: units.map((u) => ({ id: u.id, files: u.files.map(clean), hunks: u.hunks.length, diffBytes: u.diffBytes })), mode, ...(coarse.length > 0 ? { coarse: coarse.map(clean) } : {}) });
    },

    scannerRaised(c: Candidate, unit: string | null): void {
      events.push(raise(c.id, { kind: "scanner", unit, pass: null, session: null }, { file_path: c.filePath, line_number: c.lineStart, line_end: c.lineEnd, category: scannerCategory(c.source), title: c.message, severity: c.reviewSeverity, rule: c.token }));
    },

    // What the passes of one unit raised: each candidate that goes on, those
    // folded into it (with the ids verdicts.json gives them), then those the
    // evidence check dropped.
    unitRaised(unit: string, order: readonly number[], groups: readonly (FoldedCandidateGroup & { id: string })[], passes: readonly { passRole: string; run: { role: string; dropped?: readonly DroppedCandidate[] } }[]): void {
      const entries: Entry[] = [];
      const by = (passRole: string, session?: string) => ({ kind: "finder" as const, unit, pass: passRole.split(":").at(-1)!, session: session ?? passes.find((p) => p.passRole === passRole)!.run.role });
      for (const group of groups) {
        entries.push(raise(group.id, by(group.primaryFoundBy[0]!, group.primarySession), group.candidate));
        for (const [i, folded] of group.folded.entries()) {
          const id = `${group.id}:folded${i + 1}`;
          entries.push(raise(id, by(folded.foundBy[0]!, folded.session), folded.candidate), { at: "merged", id, into: group.id, by: "prefold" });
        }
      }
      for (const [i, { passRole, c }] of passes.flatMap((p) => (p.run.dropped ?? []).map((c) => ({ passRole: p.passRole, c }))).entries()) {
        const id = `drop:${unit}:${i + 1}`;
        entries.push(raise(id, by(passRole, c.session), c), { at: "rejected", id, stage: "finder_evidence", reason: clean(c.reason) });
      }
      waiting.push({ order, entries });
    },

    // An accepted answer, or one read again after corrections: a verdict that
    // says what it said before is not repeated.
    verdicts(answer: VerifyAnswer, session: string, order?: readonly number[]): void {
      const entries: Entry[] = [];
      for (const v of answer.verdicts) {
        // The staged review writes the reconciler's merges into the verdicts.
        const own = v.duplicate_of && !reconcilerMerges.some((m) => m.drop === v.id && m.keep === v.duplicate_of) ? v.duplicate_of : null;
        const verdict = { verdict: v.verdict, severity: v.severity, confidence: v.confidence, tier: v.tier, duplicate_of: own, reason: clean(v.reason), ...(v.cause ? { cause: v.cause } : {}), ...(v.effect ? { effect: v.effect } : {}) };
        const fingerprint = JSON.stringify({ ...verdict, category: v.category, title: v.title, problem: v.problem, consequence: v.consequence, fix: v.fix, suggested_change: v.suggested_change, file_path: v.file_path, line_number: v.line_number, line_end: v.line_end, rule: v.rule, relied_on: v.relied_on, cause_evidence: v.cause_evidence });
        if (said.get(v.id) === fingerprint) continue;
        said.set(v.id, fingerprint);
        entries.push({ at: "verdict", id: v.id, session, ...verdict });
        if (own !== null) entries.push({ at: "merged", id: v.id, into: own, by: "verify" });
      }
      if (order === undefined) events.push(...entries);
      else waiting.push({ order, entries });
    },

    // The reconciler's merges. They become events once the report is settled
    // (placed), since a later correction can undo one.
    reconciled(merges: readonly ReconcileMerge[]): void {
      reconcilerMerges = merges;
    },

    // Every session of the shared pool is done.
    settle(): void {
      waiting.sort((a, b) => a.order.map((n, i) => n - b.order[i]!).find((n) => n !== 0) ?? 0);
      events.push(...waiting.splice(0).flatMap((w) => w.entries));
    },

    // The end of every candidate, as the report was assembled.
    placed({ verdicts, merges, placements }: Pick<Extract<StagedAssemblyResult, { ok: true }>, "verdicts" | "merges" | "placements">): void {
      const rowOf = new Map(verdicts.map((row) => [row.id, row]));
      for (const { drop, keep, reason } of reconcilerMerges) {
        const row = rowOf.get(drop);
        if (row?.verdict === "confirmed" && row.duplicate_of === keep) events.push({ at: "merged", id: drop, into: keep, by: "reconcile", reason: clean(reason) });
      }
      for (const merge of merges) events.push({ at: "merged", ...merge, by: "assemble" });
      for (const place of placements) events.push({ at: "placed", ...place });
    },

    record(): LedgerRecord {
      return frozen({ version: LEDGER_SCHEMA_VERSION, events: events.map((event, i) => ({ v: LEDGER_SCHEMA_VERSION, seq: i + 1, ...event })) });
    },
  };
}
