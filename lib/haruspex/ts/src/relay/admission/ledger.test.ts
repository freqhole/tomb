// one request, one outcome, whichever copy arrives first.

import { describe, expect, it } from "vitest";

import { ed25519Signer } from "../../identity/ed25519.js";
import {
  claimOf, createAdmissionLedger, ledgerKey, reconcile, redeemOnce, type AdmissionClaim, type LedgerEntry, type LedgerStep,
} from "./ledger.js";
import { intentFingerprint, textCommitment } from "./request.js";
import type { Intent, Text } from "./schema.js";

const NOW = 100;
const DEADLINE = 200;
const key = (seed: number) => ed25519Signer(new Uint8Array(32).fill(seed)).key;
const full: Text = { card: null, message: "hi, it is fritzi. may i paint on the wall?" };
const shortened: Text = { card: null, message: "hi, it is fritzi." };
const intent: Intent = {
  v: 1, id: "outbox-1", authority: key(1), app: "necropolis", op: "knock", role: "member",
  applicant: key(41), device: key(41), deadlineMs: DEADLINE, commitment: textCommitment(full),
};
const saved = (outcome: string): LedgerEntry<string> => ({ fingerprint: intentFingerprint(intent), full: true, outcome });

/** runs copies in order against one ledger entry; returns each step. */
function deliver(copies: [boolean, Text][], now: number): LedgerStep<string>[] {
  let entry: LedgerEntry<string> | undefined;
  return copies.map(([short, text]) => {
    const step = reconcile(entry, intent, short, text, now);
    if (step.kind === "apply") entry = { fingerprint: intentFingerprint(intent), full: step.full, outcome: "pending" };
    if (step.kind === "enrich") entry = { ...entry!, full: true };
    return step;
  });
}

describe("admission ledger", () => {
  it("gives shortened and full copies one outcome in either order", () => {
    expect(deliver([[true, shortened], [false, full], [true, shortened]], NOW)).toStrictEqual([
      { kind: "apply", full: false },
      { kind: "enrich", outcome: "pending" },
      { kind: "reuse", outcome: "pending" },
    ]);
    expect(deliver([[false, full], [true, shortened], [false, full]], NOW)).toStrictEqual([
      { kind: "apply", full: true },
      { kind: "reuse", outcome: "pending" },
      { kind: "reuse", outcome: "pending" },
    ]);
  });

  it("refuses a changed request under the same id or text off the commitment", () => {
    const changed = (change: Partial<Intent>) => reconcile(saved("pending"), { ...intent, ...change }, true, shortened, NOW);
    expect(changed({ deadlineMs: DEADLINE + 1 })).toStrictEqual({ kind: "conflict" });
    expect(changed({ role: "admin" })).toStrictEqual({ kind: "conflict" });
    expect(changed({ commitment: textCommitment(shortened) })).toStrictEqual({ kind: "conflict" });
    // another linked device resending the same request is the same request.
    expect(ledgerKey({ ...intent, device: key(60) })).toBe(ledgerKey(intent));
    expect(intentFingerprint({ ...intent, device: key(60) })).toBe(intentFingerprint(intent));
    expect(changed({ device: key(60) })).toStrictEqual({ kind: "reuse", outcome: "pending" });
    expect(reconcile(saved("pending"), intent, false, shortened, NOW)).toStrictEqual({ kind: "conflict" });
    expect(reconcile(undefined, intent, false, shortened, NOW)).toStrictEqual({ kind: "conflict" });
  });

  it("decides nothing at or after the deadline but keeps a saved outcome", () => {
    expect(deliver([[true, shortened]], DEADLINE)).toStrictEqual([{ kind: "expired" }]);
    expect(reconcile(saved("joined"), intent, false, full, DEADLINE)).toStrictEqual({ kind: "reuse", outcome: "joined" });
  });

  it("keeps one outcome per signed redeem", async () => {
    // a host with one single-use code; `holds` is whether the applicant still has the grant.
    let uses = 0;
    let holds = false;
    const ledger = createAdmissionLedger<"joined">();
    const live = { ...claimOf({ ...intent, op: "redeem", role: undefined, code: "c".repeat(16) }, true), deadlineMs: DEADLINE };
    const redeem = (claim: AdmissionClaim, code: string, now = NOW) => redeemOnce(ledger, claim, now, async (fresh) => {
      if (!fresh) return holds ? "joined" : "unavailable";
      if (code !== "right" || uses > 0) return "unavailable";
      uses += 1;
      holds = true;
      return "joined";
    }, (answer) => answer === "joined", "unavailable");
    // a refusal is not kept: the same request is decided afresh once the code is right.
    expect(await redeem(live, "wrong")).toBe("unavailable");
    expect(await redeem(live, "right")).toBe("joined");
    // a resend of the same request reuses the outcome, even after the deadline.
    expect(await redeem(live, "right", DEADLINE)).toBe("joined");
    // a changed request under a known id, or a new one past its deadline, is refused.
    expect(await redeem({ ...live, fingerprint: "b" }, "right")).toBe("unavailable");
    expect(await redeem({ ...live, requestId: "r2", fingerprint: "c" }, "right", DEADLINE)).toBe("unavailable");
    expect(uses).toBe(1);
    // a saved join is handed back only while the applicant still holds it.
    holds = false;
    expect(await redeem(live, "right")).toBe("unavailable");
  });

  it("marks a saved request full but never replaces it", () => {
    const ledger = createAdmissionLedger<string>();
    const claim = claimOf(intent, false);
    ledger.record(claim, "pending");
    ledger.record({ ...claim, fingerprint: "other", full: true }, "joined");
    expect(ledger.entry(claim)).toStrictEqual({ fingerprint: claim.fingerprint, full: false, outcome: "pending" });
    ledger.record({ ...claim, full: true }, "joined");
    expect(ledger.entry(claim)).toStrictEqual({ fingerprint: claim.fingerprint, full: true, outcome: "pending" });
  });
});
