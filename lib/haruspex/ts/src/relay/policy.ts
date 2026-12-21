// the store's half of the put rules, shared by every adapter. who may hand items over
// ("not_a_friend", "policy_off") is the caller's check, not this one.

import type { UnixMillis } from "../social/core/primitives.js";
import type { RelayItem, RelayPolicy, RelayPutResult } from "./ports.js";

/** what the store already holds, counted over every held item (an unswept expired one too). */
export interface RelayHeld {
  readonly duplicate: boolean;
  readonly total: number;
  readonly fromPeer: number;
  readonly forTarget: number;
}

/** the deadline a stored item gets: its signed one, clamped to the policy's maximum life. */
export function heldExpiry(item: RelayItem, policy: RelayPolicy): UnixMillis {
  return Math.min(item.expiresAt, item.receivedAt + policy.maxTtlMs) as UnixMillis;
}

/** refusals in a fixed order: size, expiry, duplicate, then the capacity caps. */
export function checkRelayPut(item: RelayItem, policy: RelayPolicy, held: RelayHeld): RelayPutResult {
  if (item.payload.length > policy.maxPayloadBytes) return { kind: "refused", reason: "too_large" };
  if (heldExpiry(item, policy) <= item.receivedAt) return { kind: "refused", reason: "expired" };
  if (held.duplicate) return { kind: "duplicate" };
  if (held.total >= policy.maxItems) return { kind: "refused", reason: "full" };
  if (held.fromPeer >= policy.maxPerPeer) return { kind: "refused", reason: "too_many_from_peer" };
  if (held.forTarget >= policy.maxPerTarget) return { kind: "refused", reason: "too_many_for_target" };
  return { kind: "stored" };
}
