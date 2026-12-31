// the device set of one identity: a set of signed operations that merge in any order. types only.
// an identity is named by its genesis key (the first device's peer key), which stays the
// identity's name even if that device is later removed, so every record that names a person by
// peer key keeps working. a device is a key that may speak for the identity. state is never
// stored as truth: it is derived from the operations by a pure function, so two replicas that
// hold the same operations always agree, whatever order they arrived in.

import type { PeerKey } from "../identity/foundation/types.js";
import type { Signature, VerifySignature } from "../identity/signing.js";
import type { UnixMillis } from "../social/core/primitives.js";

/** the identity's name: the genesis device's peer key. never changes. */
export type IdentityRef = PeerKey;

export type DeviceOpKind =
  | "genesis" | "add_key" | "remove_key" | "restore_key" | "identity_retired" | "add_backup_key" | "recover_key";

/**
 * what is signed (RFC 8785 canonical json, domain-tagged `haruspex/device-op/v1`). a kind or field from
 * newer rules is kept in the signed bytes: critical only with `rules`, otherwise kept with no effect.
 */
export interface DeviceOpStatement {
  readonly identity: IdentityRef;
  readonly kind: DeviceOpKind | (string & {});
  /**
   * genesis: the first device key (equals identity). add_key: the new device. remove_key: the device removed.
   * restore_key: the suspended device made active again. identity_retired: the identity key.
   */
  readonly key: PeerKey;
  /** the active device that signs. genesis: equals key. */
  readonly by: PeerKey;
  /** ids of the operations the signer had seen and wants to follow (its heads); empty only for genesis. */
  readonly deps: readonly string[];
  /** the signer's clock; informational, never used to decide validity. */
  readonly at: UnixMillis;
  /** the replay rules version the op needs, an integer from 2 to 1000; omitted for version 1. */
  readonly rules?: number;
  /** signed fields from newer rules, kept so the bytes and id round-trip. */
  readonly [field: string]: unknown;
}

export interface DeviceOp {
  /** hash of the canonical statement bytes; the genesis id also identifies the identity's history. */
  readonly id: string;
  readonly statement: DeviceOpStatement;
  /** by `statement.by`. */
  readonly signature: Signature;
  /** add_key, add_backup_key and recover_key only: by the new key over the same statement, proving it holds the key and consents. */
  readonly accepted?: Signature;
}

/** suspended devices cannot speak for the identity. */
export type DeviceStatus = "active" | "suspended" | "removed";

export interface DeviceEntry {
  readonly key: PeerKey;
  readonly status: DeviceStatus;
  readonly addedBy: PeerKey | null;
  readonly addedAt: UnixMillis;
  readonly removedBy: PeerKey | null;
  readonly removedAt: UnixMillis | null;
  readonly reason?: "dispute" | "unvouched_add";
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

/**
 * a recovery-only backup key: never a device, never in `devices`. armed until a revoke or a newer
 * arm stands (`removed`) or a recovery with it stands (`used`, `recovered` = the fresh device key).
 */
export interface BackupKeyEntry {
  readonly key: PeerKey;
  readonly status: "armed" | "removed" | "used";
  readonly addedBy: PeerKey;
  readonly addedAt: UnixMillis;
  readonly recovered?: PeerKey;
}

/** the result of replaying a set of operations; a pure function of the set. */
export interface DeviceSet {
  readonly identity: IdentityRef;
  /** the replay rules version that derived this set. */
  readonly rules: number;
  readonly retired: boolean;
  /** every key ever added, with its status; a removed key is never active again (a new device gets a new key). */
  readonly devices: readonly DeviceEntry[];
  /** backup keys sorted by key; replay always fills it, sets from older sources may leave it out. */
  readonly backup?: readonly BackupKeyEntry[];
  /** op ids no other valid op depends on: what a new op should list as `deps`. */
  readonly heads: readonly string[];
  /** valid operations without standing, including degraded heads. */
  readonly degraded: readonly string[];
  /** ops that did not apply, with why; kept so a replica can show or retry them, never trusted. */
  readonly rejected: readonly { readonly id: string; readonly reason: OpRejection }[];
}

/**
 * past is the transitive closure of deps; concurrent ops are not in each other's past.
 * a view derives statuses from just the op's past. validity requires proof and an active signer in that view:
 * add an unknown key, remove a live key while another is active, or restore a suspended key.
 * genesis names and is signed by the identity key and has no deps.
 * standing requires the genesis signer or a standing add or restore of the signer in the past,
 * and no concurrent valid removal of the signer (except for self-removals).
 * a standing removal removes; other removals and unvouched adds suspend. a standing restore must see all
 * suspension causes. if every key would be removed, suspend the targets of the last removals instead.
 * newer rules and their dependents are held back. if a live key signed a newer op, the identity is frozen.
 */
export type DeriveDeviceSet = (identity: IdentityRef, ops: readonly DeviceOp[]) => Promise<DeviceSet> | DeviceSet;

export interface DeviceLimits {
  readonly opsPerSigner: number;
  readonly addsPerSigner: number;
  readonly opsPerIdentity: number;
  readonly keysPerIdentity: number;
}

export type DeviceQuota = keyof DeviceLimits;
export interface DeviceAdmission {
  readonly accepted: readonly DeviceOp[];
  readonly refused: readonly { readonly id: string; readonly reason: "device_ops_over_quota"; readonly limit: DeviceQuota }[];
  readonly invalid: readonly string[];
}

/** persistence for operations (idempotent by id); adapters: memory, idb, sqlite. */
export interface DeviceOpStore {
  add(identity: IdentityRef, ops: readonly DeviceOp[], limits?: DeviceLimits, verify?: VerifySignature): Promise<DeviceAdmission>;
  put(identity: IdentityRef, ops: readonly DeviceOp[]): Promise<void>;
  list(identity: IdentityRef): Promise<readonly DeviceOp[]>;
  /** identities this store holds operations for (own and friends'). */
  identities(): Promise<readonly IdentityRef[]>;
  /** reports histories changed by writes through this store instance. */
  subscribe?(changed: (identity: IdentityRef) => void): () => void;
}

export interface DeviceOptions {
  readonly identity: IdentityRef;
  readonly ops: DeviceOpStore;
  readonly verify?: VerifySignature;
  readonly derive?: DeriveDeviceSet;
  readonly limits?: DeviceLimits;
}
