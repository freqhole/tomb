// the relay port: holding signed items for a peer that is offline, and handing them over when it
// reconnects. types only. a relay is any peer that agreed to hold items; it does not vouch for
// them: the target verifies the author's signature inside the payload, never the relay.
// one store serves every offline delivery (friend requests and outcomes now; inbox items and
// messages later), so a kind is only a string the target knows how to decode.

import type { PeerKey } from "../identity/index.js";
import type { UnixMillis } from "../social/core/primitives.js";

/** namespaced like the other haruspex kinds. */
export type RelayKind = "haruspex:friend-request" | "haruspex:friend-outcome" | (string & {});

/** a backup locator, `locator:` and the lowercase hex of 32 bytes: a secret capability, never a key. */
export type RelayLocator = `locator:${string}`;
/** who an item is held for: a peer key (a device or an identity, the kind's row says which) or a locator. */
export type RelayTarget = PeerKey | RelayLocator;

export interface RelayItem {
  /** hash of kind and payload, so the same signed statement is held once per target however many times it is handed over. */
  readonly id: string;
  readonly kind: RelayKind;
  /** who the item is for: only this peer (or a locator's holder) is ever given it. */
  readonly target: RelayTarget;
  /** the author named inside the signed payload; informational for the relay. */
  readonly from: PeerKey;
  /** the signed statement exactly as the author made it; opaque to the relay. */
  readonly payload: Uint8Array;
  /** the signed deadline, or receipt plus the put's relative ttl; clamped to the relay's own maximum. */
  readonly expiresAt: UnixMillis;
  /** the authenticated peer that handed it to this relay (not necessarily the author). */
  readonly handedBy: PeerKey;
  readonly receivedAt: UnixMillis;
  /** the seal suite the header names; `none` for a version 1 item. */
  readonly suite: string;
  /** replace-the-latest key: a put with the same target, kind, slot and handing peer replaces the held item. */
  readonly slot?: string;
  /** the person a linked device's put counts against: the per-peer caps tally by this, or by
   * `handedBy` when absent. */
  readonly chargedTo?: PeerKey;
}

export type RelayRefusal =
  | "policy_off"
  | "too_large"
  | "expired"
  | "full"
  | "too_many_from_peer"
  | "too_many_for_target"
  /** a byte cap (relay total, per handing peer or per target) would be exceeded. */
  | "quota_bytes"
  /** a slot's write key is missing at the first put, or differs from the bound one. */
  | "bad_proof"
  /** the proof's seq is not above the slot's bound one. */
  | "slot_conflict"
  /** a bound slot was replaced less than RelayPolicy.slotFloorMs ago. */
  | "rate_limited";

export type RelayPutResult =
  | { readonly kind: "stored" | "duplicate" }
  | { readonly kind: "refused"; readonly reason: RelayRefusal };

/** a backup slot bound to a write key until retention ends; later puts and retracts need a higher seq. */
export interface RelaySlotBinding {
  readonly kind: RelayKind;
  readonly locator: RelayLocator;
  readonly writePub: PeerKey;
  readonly seq: number;
  readonly updatedAt: UnixMillis;
}

/** the fields of a write-key proof whose signature the caller already checked. */
export interface RelayVerifiedProof {
  /** present at the first put, to bind the slot; optional after it. */
  readonly writePub?: PeerKey;
  readonly seq: number;
}

/** what relay-purge deletes: everything held for a target, or what one peer handed for it. */
export interface RelayPurgeScope {
  readonly target: RelayTarget;
  readonly handedBy?: PeerKey;
}

/**
 * every item is keyed by (target, id). the store enforces the numeric caps, expiry and slot rules;
 * whether the handing peer may hand items over at all, and whether a proof's signature checks, are
 * the caller's checks.
 */
export interface RelayStore {
  /**
   * applies the caps in RelayPolicy atomically; never stores an expired item. an item with a slot
   * replaces the one held for the same target, kind, slot and handing peer, freeing its count and bytes.
   */
  put(item: RelayItem, policy: RelayPolicy): Promise<RelayPutResult>;
  /** oldest first; the items stay until `remove` (a delivery that failed halfway is retried). */
  forTarget(target: RelayTarget, limit: number): Promise<readonly RelayItem[]>;
  /** the held items among `ids` for `target`, oldest first; unknown ids are skipped. */
  get(target: RelayTarget, ids: readonly string[]): Promise<readonly RelayItem[]>;
  /** a page in (receivedAt, id) order after the item `after`; when it is no longer held the page starts at the beginning. */
  list(target: RelayTarget, after: string | undefined, limit: number): Promise<readonly RelayItem[]>;
  remove(target: RelayTarget, ids: readonly string[]): Promise<void>;
  /** the held items of any of `kinds`, for every target, oldest first (ties by id); a hub walks these to retry delivery. */
  ofKinds(kinds: readonly RelayKind[], limit: number): Promise<readonly RelayItem[]>;
  /** deletes the items among `ids` that `handedBy` handed over, for any target; returns how many. */
  retract(handedBy: PeerKey, ids: readonly string[]): Promise<number>;
  purge(scope: RelayPurgeScope): Promise<number>;
  /**
   * marks `device` gone for good and deletes what is held for it among `kinds` (the
   * device-addressed kinds); returns how many. whether the device signed it is the caller's check.
   */
  forget(device: PeerKey, kinds: readonly RelayKind[], app?: string): Promise<number>;
  forgotten(device: PeerKey): Promise<boolean>;
  /** deletes items whose expiresAt has passed; returns how many. */
  expire(now: UnixMillis): Promise<number>;
  expireIds?(now: UnixMillis): Promise<readonly string[]>;
  /**
   * a slotted put to a locator under a verified write-key proof: binds the slot at the first put,
   * then requires the bound key and a higher seq, and replaces the slot whoever hands it over.
   */
  bindAndPut(item: RelayItem, proof: RelayVerifiedProof, policy: RelayPolicy): Promise<RelayPutResult>;
  /** atomically consumes a verified seq and removes the slot item; stale or mismatched bindings remove nothing. */
  retractSlot(kind: RelayKind, locator: RelayLocator, slot: string, expectedWritePub: PeerKey, seq: number, now: UnixMillis): Promise<number>;
  slot(kind: RelayKind, locator: RelayLocator): Promise<RelaySlotBinding | undefined>;
  /**
   * a held request copy for `app` from `applicant` (the depositing device): refuses past 200 live
   * copies for the target and app (`too_many_for_target`) or 4 from the applicant
   * (`too_many_from_peer`), and a held id for another applicant or app (`bad_proof`), then applies
   * `policy` like `put`, all at once. a duplicate keeps its expiry.
   */
  putAdmission(item: RelayItem, policy: RelayPolicy, app: string, applicant: PeerKey): Promise<RelayPutResult>;
}

/** local policy, owned by the user or the app; none of these are protocol constants. */
export interface RelayPolicy {
  readonly maxItems: number;
  readonly maxPerPeer: number;
  readonly maxPerTarget: number;
  readonly maxPayloadBytes: number;
  /** a held item never outlives this, whatever its signed deadline says. */
  readonly maxTtlMs: number;
  /** byte caps over payload length; absent leaves only the item caps. */
  readonly maxBytes?: number;
  readonly maxBytesPerPeer?: number;
  readonly maxBytesPerTarget?: number;
  /** the least time between two accepted puts to one bound slot; absent sets no floor. */
  readonly slotFloorMs?: number;
}

export const DEFAULT_RELAY_POLICY: RelayPolicy = {
  maxItems: 1000,
  maxPerPeer: 50,
  maxPerTarget: 20,
  maxPayloadBytes: 16 * 1024,
  maxTtlMs: 60 * 24 * 60 * 60 * 1000,
};
