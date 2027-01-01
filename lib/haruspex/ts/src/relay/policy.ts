// the store's half of the put rules, shared by every adapter. who may hand items over
// ("not_a_friend", "policy_off") and whether a write-key proof's signature checks are the
// caller's checks, not these.

import type { PeerKey } from "../identity/index.js";
import type { UnixMillis } from "../social/core/primitives.js";
import { MAX_HELD_PER_APP, MAX_HELD_PER_APPLICANT } from "./admission/holding.js";
import type {
  RelayItem, RelayLocator, RelayPolicy, RelayPutResult, RelayRefusal, RelaySlotBinding, RelayVerifiedProof,
} from "./ports.js";

/** what the store already holds, counted over every held item (an unswept expired one too) except the one the put replaces. */
export interface RelayHeld {
  readonly duplicate: boolean;
  readonly total: number;
  readonly fromPeer: number;
  readonly forTarget: number;
  /** payload bytes only. */
  readonly bytes: number;
  readonly bytesFromPeer: number;
  readonly bytesForTarget: number;
}

// assumption: contract 2.1 says "(target, slot)"; this also keys a plain slot put by the
// handing peer too, and contract 2.5 replaces a bound slot whoever hands it over (`anySender`).
/** whether storing `item` replaces `held`: the same target, kind and slot, and (unless anySender) handing peer. */
export const replaces = (item: RelayItem, held: RelayItem, anySender: boolean): boolean =>
  item.slot !== undefined && held.slot === item.slot && held.target === item.target
  && held.kind === item.kind && (anySender || held.handedBy === item.handedBy);

export function tallyRelayHeld(held: Iterable<RelayItem>, item: RelayItem, anySender: boolean): RelayHeld {
  let duplicate = false;
  let total = 0, fromPeer = 0, forTarget = 0, bytes = 0, bytesFromPeer = 0, bytesForTarget = 0;
  for (const other of held) {
    duplicate ||= other.target === item.target && other.id === item.id;
    if (replaces(item, other, anySender)) continue;
    const size = other.payload.length;
    total += 1;
    bytes += size;
    if ((other.chargedTo ?? other.handedBy) === (item.chargedTo ?? item.handedBy)) {
      fromPeer += 1;
      bytesFromPeer += size;
    }
    if (other.target === item.target) {
      forTarget += 1;
      bytesForTarget += size;
    }
  }
  return { duplicate, total, fromPeer, forTarget, bytes, bytesFromPeer, bytesForTarget };
}

/** how long until a put at `now` clears `floorMs` since the slot's last accepted put; zero once it has. */
export function slotRetryAfterMs(bound: RelaySlotBinding, floorMs: number, now: UnixMillis): number {
  return Math.max(0, bound.updatedAt + floorMs - now);
}

/**
 * steps 1 to 3 of the slot binding (key, seq, then the floor since the last accepted put): the key
 * the slot is bound to once the put is stored.
 */
export function checkBinding(
  bound: RelaySlotBinding | undefined, proof: RelayVerifiedProof, item: RelayItem, policy: RelayPolicy,
): { readonly writePub: PeerKey } | { readonly refused: RelayRefusal } {
  if (bound === undefined) return proof.writePub === undefined ? { refused: "bad_proof" } : { writePub: proof.writePub };
  if (proof.writePub !== undefined && proof.writePub !== bound.writePub) return { refused: "bad_proof" };
  if (proof.seq <= bound.seq) return { refused: "slot_conflict" };
  if (policy.slotFloorMs !== undefined && slotRetryAfterMs(bound, policy.slotFloorMs, item.receivedAt) > 0) {
    return { refused: "rate_limited" };
  }
  return { writePub: bound.writePub };
}

/** the deadline a stored item gets: its signed one, clamped to the policy's maximum life. */
export function heldExpiry(item: RelayItem, policy: RelayPolicy): UnixMillis {
  return Math.min(item.expiresAt, item.receivedAt + policy.maxTtlMs) as UnixMillis;
}

/** oldest first, ties by id, as the idb target index orders them. */
export const oldestFirst = (a: RelayItem, b: RelayItem): number =>
  a.receivedAt - b.receivedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** a held request copy as the admission caps count it: the app it is for and who deposited it. */
export interface HeldAdmission {
  readonly target: RelayItem["target"];
  readonly id: string;
  readonly expiresAt: UnixMillis;
  readonly app: string;
  readonly applicant: PeerKey;
}

/** the hub's caps on held request copies, given the live copies for the app and those from the applicant. */
export function admissionRefusal(forApp: number, fromApplicant: number): RelayRefusal | undefined {
  if (forApp >= MAX_HELD_PER_APP) return "too_many_for_target";
  if (fromApplicant >= MAX_HELD_PER_APPLICANT) return "too_many_from_peer";
  return undefined;
}

/**
 * the admission rules a store applies before its normal put: a live held id is a duplicate for
 * the same app and applicant, `bad_proof` otherwise; then the per-app and per-applicant caps.
 * undefined: go on with the normal put.
 */
export function checkAdmission(
  held: Iterable<HeldAdmission>, item: RelayItem, app: string, applicant: PeerKey,
): RelayPutResult | undefined {
  let forApp = 0;
  let fromApplicant = 0;
  for (const other of held) {
    if (other.target !== item.target || other.expiresAt <= item.receivedAt) continue;
    if (other.id === item.id) {
      return other.app === app && other.applicant === applicant
        ? { kind: "duplicate" } : { kind: "refused", reason: "bad_proof" };
    }
    if (other.app !== app) continue;
    forApp += 1;
    if (other.applicant === applicant) fromApplicant += 1;
  }
  const reason = admissionRefusal(forApp, fromApplicant);
  return reason === undefined ? undefined : { kind: "refused", reason };
}

/** a bound slot names a locator; any other target is a caller bug, not a refusal. */
export function boundLocator(item: RelayItem): RelayLocator {
  if (!item.target.startsWith("locator:")) throw new Error("a write-key slot needs a locator target");
  return item.target as RelayLocator;
}

/**
 * refusals in a fixed order: size, expiry, the slot proof, duplicate, then the capacity caps (items,
 * then bytes). `proof` is the refusal of checkBinding, if any.
 */
export function checkRelayPut(
  item: RelayItem, policy: RelayPolicy, held: RelayHeld, proof?: RelayRefusal,
): RelayPutResult {
  const size = item.payload.length;
  const over = (cap: number | undefined, counted: number) => cap !== undefined && counted + size > cap;
  if (size > policy.maxPayloadBytes) return { kind: "refused", reason: "too_large" };
  if (heldExpiry(item, policy) <= item.receivedAt) return { kind: "refused", reason: "expired" };
  if (proof !== undefined) return { kind: "refused", reason: proof };
  if (held.duplicate) return { kind: "duplicate" };
  if (held.total >= policy.maxItems) return { kind: "refused", reason: "full" };
  if (held.fromPeer >= policy.maxPerPeer) return { kind: "refused", reason: "too_many_from_peer" };
  if (held.forTarget >= policy.maxPerTarget) return { kind: "refused", reason: "too_many_for_target" };
  if (over(policy.maxBytes, held.bytes) || over(policy.maxBytesPerPeer, held.bytesFromPeer)
    || over(policy.maxBytesPerTarget, held.bytesForTarget)) return { kind: "refused", reason: "quota_bytes" };
  return { kind: "stored" };
}
