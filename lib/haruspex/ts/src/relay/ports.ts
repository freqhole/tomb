// the relay port: holding signed items for a peer that is offline, and handing them over when it
// reconnects. types only. a relay is any peer that agreed to hold items; it does not vouch for
// them: the target verifies the author's signature inside the payload, never the relay.
// one store serves every offline delivery (friend requests and outcomes now; inbox items and
// messages later), so a kind is only a string the target knows how to decode.

import type { PeerKey } from "../identity/index.js";
import type { UnixMillis } from "../social/core/primitives.js";

/** namespaced like the other haruspex kinds. */
export type RelayKind = "haruspex:friend-request" | "haruspex:friend-outcome" | (string & {});

export interface RelayItem {
  /** hash of kind and payload, so the same signed statement is held once however many times it is handed over. */
  readonly id: string;
  readonly kind: RelayKind;
  /** who the item is for: only this peer is ever given it. */
  readonly target: PeerKey;
  /** the author named inside the signed payload; informational for the relay. */
  readonly from: PeerKey;
  /** the signed statement exactly as the author made it; opaque to the relay. */
  readonly payload: Uint8Array;
  /** taken from the signed statement, then clamped to the relay's own maximum. */
  readonly expiresAt: UnixMillis;
  /** the authenticated peer that handed it to this relay (not necessarily the author). */
  readonly handedBy: PeerKey;
  readonly receivedAt: UnixMillis;
}

export type RelayRefusal =
  | "not_a_friend"
  | "policy_off"
  | "too_large"
  | "expired"
  | "full"
  | "too_many_from_peer"
  | "too_many_for_target";

export type RelayPutResult =
  | { readonly kind: "stored" | "duplicate" }
  | { readonly kind: "refused"; readonly reason: RelayRefusal };

export interface RelayStore {
  /** applies the caps in RelayPolicy atomically; never stores an expired item. */
  put(item: RelayItem, policy: RelayPolicy): Promise<RelayPutResult>;
  /** oldest first; the items stay until `remove` (a delivery that failed halfway is retried). */
  forTarget(target: PeerKey, limit: number): Promise<readonly RelayItem[]>;
  remove(ids: readonly string[]): Promise<void>;
  /** deletes items whose expiresAt has passed; returns how many. */
  expire(now: UnixMillis): Promise<number>;
  expireIds?(now: UnixMillis): Promise<readonly string[]>;
}

/** local policy, owned by the user or the app; none of these are protocol constants. */
export interface RelayPolicy {
  /** who may hand this peer items to hold: friends (default), or nobody (turns holding off). */
  readonly holdFor: "friends" | "nobody";
  readonly maxItems: number;
  readonly maxPerPeer: number;
  readonly maxPerTarget: number;
  readonly maxPayloadBytes: number;
  /** a held item never outlives this, whatever its signed deadline says. */
  readonly maxTtlMs: number;
}

export const DEFAULT_RELAY_POLICY: RelayPolicy = {
  holdFor: "friends",
  maxItems: 1000,
  maxPerPeer: 50,
  maxPerTarget: 20,
  maxPayloadBytes: 16 * 1024,
  maxTtlMs: 60 * 24 * 60 * 60 * 1000,
};
