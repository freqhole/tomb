// a relay's hub policy (plan 3.14), as rust's `relay::hub`: whether it answers as a friend relay
// or a hub, the floor between two replacements of one backup slot, and the class table a
// write-key kind is held under. policy data only, applied when the relay can name the storing
// identity's class; the class comes from the app's `classify` hook, never from the wire.

import type { PeerKey } from "../identity/index.js";
import type { RelayKindRow } from "../seal/kinds.js";
import type { RelayPolicy } from "./ports.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1000 * 1000;

/** one class row: how many payload bytes one identity may have held, and how long an item it stores lives without a newer put. */
export interface RelayClassRule {
  readonly name: string;
  /** absent: no byte cap. */
  readonly maxBytes?: number;
  readonly retentionMs: number;
}

export interface RelayHubPolicy {
  /** friend: holds only for live friends, each under the `friend` class; hub: holds write-key kinds for anyone. */
  readonly mode: "friend" | "hub";
  /** the least time between two accepted puts to one bound slot. */
  readonly slotFloorMs: number;
  /** a class missing here (`unknown` among them) holds nothing. */
  readonly classes: readonly RelayClassRule[];
}

// assumption (CHAT): the owner's class defaults (admin unlimited for a year, member 250 MB for a
// year, visitor 25 MB for 30 days, a friend relay 250 MB for 3 months, unknown none) override the
// plan card's numbers; the floor is the plan's 10 minutes.
export const DEFAULT_RELAY_HUB_POLICY: RelayHubPolicy = {
  mode: "friend",
  slotFloorMs: 10 * 60 * 1000,
  classes: [
    { name: "admin", retentionMs: 365 * DAY_MS },
    { name: "member", maxBytes: 250 * MB, retentionMs: 365 * DAY_MS },
    { name: "visitor", maxBytes: 25 * MB, retentionMs: 30 * DAY_MS },
    { name: "friend", maxBytes: 250 * MB, retentionMs: 90 * DAY_MS },
  ],
};

/** a relay's hub policy and the hook naming a storing identity's class (undefined: it does not know). */
export interface RelayHub {
  readonly policy?: Partial<RelayHubPolicy>;
  readonly classify?: (peer: PeerKey) => string | undefined;
}

/** the hub policy with the app's overrides over the defaults. */
export const hubPolicy = (hub: RelayHub | undefined): RelayHubPolicy => ({ ...DEFAULT_RELAY_HUB_POLICY, ...hub?.policy });

export const relayClass = (policy: RelayHubPolicy, name: string): RelayClassRule | undefined =>
  policy.classes.find((rule) => rule.name === name);

/**
 * the store policy for a kind held under its registry row alone.
 * assumption (CHAT): the relay policy is shaped for the friend kinds and has no per-kind
 * overrides yet, so a sealed kind is held under its row's caps; the store counts per peer and per
 * target over every kind, so the per-kind counts are the caller's and the store's are lifted.
 */
export const rowPolicy = (policy: RelayPolicy, row: RelayKindRow): RelayPolicy => ({
  ...policy,
  maxPerPeer: row.caps.maxItemsPerPeer ?? Number.POSITIVE_INFINITY,
  maxPerTarget: Number.POSITIVE_INFINITY,
  maxPayloadBytes: row.caps.maxPayloadBytes,
  maxTtlMs: row.caps.maxTtlMs,
  maxBytesPerTarget: undefined,
});

/**
 * the store policy a write-key kind is held under: the class's bytes over everything that identity
 * handed over and its retention as the longest life when a class applies, the row's caps alone
 * when none does, and the floor either way.
 */
export function classPolicy(
  hub: RelayHubPolicy, policy: RelayPolicy, row: RelayKindRow, rule: RelayClassRule | undefined,
): RelayPolicy {
  const base = rowPolicy(policy, row);
  return {
    ...base,
    ...(rule !== undefined && { maxBytesPerPeer: rule.maxBytes, maxTtlMs: Math.min(base.maxTtlMs, rule.retentionMs) }),
    slotFloorMs: hub.slotFloorMs,
  };
}
