// one request, one outcome: the authority's pure rule for a request that may arrive directly,
// through a relay hub, shortened or in full, in any order and more than once; the twin of rust
// `relay::admission::ledger`. the caller keeps one entry per `ledgerKey` for the whole replay
// window, commits the entry together with the effect (grant, use or pending knock, and any
// receipt), and rechecks current authorization before handing back a saved outcome.

import { canonicalJson } from "../../record/canonical.js";
import { intentFingerprint, textCommitment } from "./request.js";
import type { Intent, Text } from "./schema.js";

/** what the dedupe is keyed on, as one string; the device that signed is not part of it. */
export const ledgerKey = ({ authority, app, applicant, op, id }: Intent): string =>
  new TextDecoder().decode(canonicalJson({ authority, app, applicant, op, id }));

/** the committed disposition of one request. */
export interface LedgerEntry<T> {
  /** `intentFingerprint` of the request first decided under this key. */
  readonly fingerprint: string;
  /** whether any copy so far carried the full text. */
  readonly full: boolean;
  readonly outcome: T;
}

/**
 * what the authority does with one arriving copy. `apply`: run the admission decision, then
 * commit an entry. `reuse`: answer with the saved outcome, no new effect or notice. `enrich`:
 * mark a request decided on a shortened copy full, keep the text and answer as `reuse`.
 * `conflict`: the same key with a different request, or full text off the commitment.
 * `expired`: past the signed deadline with nothing decided; never decide late.
 */
export type LedgerStep<T> =
  | { readonly kind: "apply"; readonly full: boolean }
  | { readonly kind: "reuse"; readonly outcome: T }
  | { readonly kind: "enrich"; readonly outcome: T }
  | { readonly kind: "conflict" }
  | { readonly kind: "expired" };

/** `shortened` and `text` come from a validated copy; a direct copy is never shortened. */
export function reconcile<T>(
  entry: LedgerEntry<T> | undefined, intent: Intent, shortened: boolean, text: Text, nowMs: number,
): LedgerStep<T> {
  if (!shortened && textCommitment(text) !== intent.commitment) return { kind: "conflict" };
  return decide(entry, intentFingerprint(intent), intent.deadlineMs, !shortened, nowMs);
}

/** the same rule over a stored entry, for a copy whose text was already checked. */
export function decide<T>(
  entry: LedgerEntry<T> | undefined, fingerprint: string, deadlineMs: number, full: boolean, nowMs: number,
): LedgerStep<T> {
  if (entry === undefined) return nowMs >= deadlineMs ? { kind: "expired" } : { kind: "apply", full };
  if (entry.fingerprint !== fingerprint) return { kind: "conflict" };
  if (!entry.full && full) return { kind: "enrich", outcome: entry.outcome };
  return { kind: "reuse", outcome: entry.outcome };
}

/** the ledger's view of one verified request; `full` says whether the copy carried the full text. */
export interface AdmissionClaim {
  readonly app: string;
  readonly applicant: string;
  readonly op: Intent["op"];
  readonly requestId: string;
  readonly fingerprint: string;
  readonly full: boolean;
  readonly deadlineMs: number;
}

export const claimOf = (intent: Intent, full: boolean): AdmissionClaim => ({
  app: intent.app, applicant: intent.applicant, op: intent.op, requestId: intent.id,
  fingerprint: intentFingerprint(intent), full, deadlineMs: intent.deadlineMs,
});

/** the host's saved dispositions, one per (app, applicant, op, request id). */
export interface AdmissionLedger<T> {
  entry(claim: AdmissionClaim): LedgerEntry<T> | undefined;
  /** inserts a new entry, or marks the same request full; never replaces a saved outcome. */
  record(claim: AdmissionClaim, outcome: T): void;
}

/** an in-memory ledger, the same rules as the rust `admission_ledger` table. */
export function createAdmissionLedger<T>(): AdmissionLedger<T> {
  const entries = new Map<string, LedgerEntry<T>>();
  const keyOf = ({ app, applicant, op, requestId }: AdmissionClaim) => JSON.stringify([app, applicant, op, requestId]);
  return {
    entry: (claim) => entries.get(keyOf(claim)),
    record(claim, outcome) {
      const key = keyOf(claim);
      const saved = entries.get(key);
      if (saved === undefined) entries.set(key, { fingerprint: claim.fingerprint, full: claim.full, outcome });
      else if (saved.fingerprint === claim.fingerprint && claim.full) entries.set(key, { ...saved, full: true });
    },
  };
}

/**
 * redeem under a signed request: a copy of a decided request gets its saved answer after a
 * current-access recheck, and a different request under the same key or a new request past its
 * deadline is unavailable. only a join is kept; a refusal is decided afresh next time.
 * `answer(true)` redeems, `answer(false)` only rechecks; the caller serializes calls per host.
 */
export async function redeemOnce<A>(
  ledger: AdmissionLedger<"joined">, claim: AdmissionClaim, nowMs: number,
  answer: (redeem: boolean) => Promise<A>, joined: (answer: A) => boolean, unavailable: A,
): Promise<A> {
  const step = decide(ledger.entry(claim), claim.fingerprint, claim.deadlineMs, claim.full, nowMs);
  if (step.kind === "conflict" || step.kind === "expired") return unavailable;
  const result = await answer(step.kind === "apply");
  if (!joined(result)) return step.kind === "apply" ? result : unavailable;
  if (step.kind !== "reuse") ledger.record(claim, "joined");
  return result;
}
