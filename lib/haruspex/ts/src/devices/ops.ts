// the device set of one identity: a set of signed operations that merge in any order. types only.
// an identity is named by its genesis key (the first device's peer key), which stays the
// identity's name even if that device is later removed, so every record that names a person by
// peer key keeps working. a device is a key that may speak for the identity. state is never
// stored as truth: it is derived from the operations by a pure function, so two replicas that
// hold the same operations always agree, whatever order they arrived in.

import type { PeerKey } from "../identity/index.js";
import type { Signature } from "../identity/signing.js";
import type { UnixMillis } from "../social/core/primitives.js";

/** the identity's name: the genesis device's peer key. never changes. */
export type IdentityRef = PeerKey;

export type DeviceOpKind = "genesis" | "add_key" | "remove_key";

/** what is signed (RFC 8785 canonical json, domain-tagged `haruspex/device-op/v1`). */
export interface DeviceOpStatement {
  readonly identity: IdentityRef;
  readonly kind: DeviceOpKind;
  /** genesis: the first device key (equals identity). add_key: the new device. remove_key: the device removed. */
  readonly key: PeerKey;
  /** the active device that signs. genesis: equals key. */
  readonly by: PeerKey;
  /** ids of the operations the signer had seen and wants to follow (its heads); empty only for genesis. */
  readonly deps: readonly string[];
  /** the signer's clock; informational, never used to decide validity. */
  readonly at: UnixMillis;
  /** a human name for an added device (at most 64 characters); never authoritative. */
  readonly label?: string;
}

export interface DeviceOp {
  /** hash of the canonical statement bytes; the genesis id also identifies the identity's history. */
  readonly id: string;
  readonly statement: DeviceOpStatement;
  /** by `statement.by`. */
  readonly signature: Signature;
  /** add_key only: by the new device over the same statement, proving it holds the key and consents. */
  readonly accepted?: Signature;
}

export type DeviceStatus = "active" | "removed";

export interface DeviceEntry {
  readonly key: PeerKey;
  readonly status: DeviceStatus;
  readonly label: string | null;
  readonly addedBy: PeerKey | null;
  readonly addedAt: UnixMillis;
  readonly removedBy: PeerKey | null;
  readonly removedAt: UnixMillis | null;
}

export type OpRejection =
  | "bad_signature"
  | "bad_acceptance"
  | "unknown_dependency"
  | "signer_not_active"
  | "wrong_identity"
  | "key_already_known"
  | "would_leave_no_devices"
  | "malformed";

/** the result of replaying a set of operations; a pure function of the set. */
export interface DeviceSet {
  readonly identity: IdentityRef;
  /** every key ever added, with its status; a removed key is never active again (a new device gets a new key). */
  readonly devices: readonly DeviceEntry[];
  /** op ids no other valid op depends on: what a new op should list as `deps`. */
  readonly heads: readonly string[];
  /** ops that did not apply, with why; kept so a replica can show or retry them, never trusted. */
  readonly rejected: readonly { readonly id: string; readonly reason: OpRejection }[];
}

/**
 * replay rules (implementation must follow exactly):
 * - verify signatures with the injected VerifySignature; an unknown suite or bad signature rejects the op.
 * - apply valid ops in one deterministic order: topological by `deps`, ties broken by op id (text order).
 * - genesis: `by === key === identity`, no deps; exactly one genesis defines the set; others are `wrong_identity`.
 * - add_key: `by` must be active in the state at that point; `accepted` must verify under the new key
 *   over the same statement bytes; the key must be new (`key_already_known` otherwise, so a removed key never returns).
 * - remove_key: `by` must be active; the target may be any active device including `by` itself; removal is final;
 *   a removal that would leave no active device is `would_leave_no_devices`.
 * - an op whose `by` is not active at its turn (for example already removed by an earlier op in the order) is
 *   `signer_not_active`: concurrent mutual removal therefore resolves the same way on every replica.
 * - every dep must be an op id present in the input; a dep outside the input is `unknown_dependency`
 *   until it arrives (the op is retried when the set grows).
 */
export type DeriveDeviceSet = (ops: readonly DeviceOp[]) => Promise<DeviceSet> | DeviceSet;

/** persistence for operations (idempotent by id); adapters: memory, idb, sqlite. */
export interface DeviceOpStore {
  put(identity: IdentityRef, ops: readonly DeviceOp[]): Promise<void>;
  list(identity: IdentityRef): Promise<readonly DeviceOp[]>;
  /** identities this store holds operations for (own and friends'). */
  identities(): Promise<readonly IdentityRef[]>;
}
