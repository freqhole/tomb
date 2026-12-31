import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { parsePeerKey } from "../identity/foundation/peer-key.js";
import type { PeerKey } from "../identity/foundation/types.js";
import type { Signature, Signer } from "../identity/signing.js";
import { canonicalJson } from "../record/canonical.js";
import { UnixMillisSchema, type UnixMillis } from "../social/core/primitives.js";
import type { DeviceOp, DeviceOpStatement, IdentityRef } from "./ops.js";

const KNOWN_KINDS: readonly string[] = [
  "genesis", "add_key", "remove_key", "restore_key", "identity_retired", "add_backup_key", "recover_key",
];
/** the kinds whose new key signs the same bytes (`accepted`). */
export const ACCEPTING_KINDS: readonly string[] = ["add_key", "add_backup_key", "recover_key"];
const MAX_DEVICE_OP_EXTENSION_BYTES = 4096;

function extensions(statement: DeviceOpStatement): Record<string, unknown> {
  const { identity: _i, kind: _k, key: _key, by: _b, deps: _d, at: _a, rules: _r, ...rest } = statement;
  return rest;
}

export const knownDeviceOpKind = (kind: string): boolean => KNOWN_KINDS.includes(kind);

const understoodMemo = new WeakMap<DeviceOpStatement, boolean>();

/** false when a newer kind or field is present: the op is kept but never stands. */
export function understoodDeviceOp(statement: DeviceOpStatement): boolean {
  let understood = understoodMemo.get(statement);
  if (understood === undefined) {
    understood = KNOWN_KINDS.includes(statement.kind) && Object.keys(extensions(statement)).length === 0;
    understoodMemo.set(statement, understood);
  }
  return understood;
}

export function hasPrivateDeviceAppearance(statement: DeviceOpStatement): boolean {
  return statement.kind === "rename_key" || "label" in statement || "icon" in statement;
}

export function deviceOpStatementBytes(statement: DeviceOpStatement): Uint8Array {
  const { identity, kind, key, by, deps, at, rules } = statement;
  return canonicalJson({
    ...extensions(statement),
    domain: "haruspex/device-op/v1",
    identity, kind, key, by, deps: [...deps].sort(), at,
    ...(rules === undefined ? {} : { rules }),
  });
}

export function deviceOpId(bytes: Uint8Array): string {
  return bytesToHex(blake3(bytes));
}

export function validDeviceOpStatement(statement: DeviceOpStatement): boolean {
  const { identity, kind, key, by, deps, at, rules } = statement;
  const extra = Object.keys(extensions(statement));
  const known = KNOWN_KINDS.includes(kind);
  if (![identity, key, by].every(text => {
    const parsed = parsePeerKey(text);
    return parsed.ok && parsed.peer_key === text;
  }) ||
      !Number.isSafeInteger(at) || at < 0 ||
      (rules !== undefined && (!Number.isSafeInteger(rules) || rules < 2 || rules > 1000)) ||
      !Array.isArray(deps) || [...deps].some((dep) => typeof dep !== "string") ||
      (!known && !/^[a-z0-9_]{1,64}$/.test(kind)) ||
      hasPrivateDeviceAppearance(statement) || extra.includes("domain") ||
      (extra.length > 0 && !withinExtensionBytes(extensions(statement)))) return false;
  switch (kind) {
    case "genesis":
      return identity === key && key === by && deps.length === 0 && extra.length === 0;
    case "identity_retired":
      return key === identity && deps.length > 0;
    case "add_backup_key":
    case "recover_key":
      return rules === undefined && key !== by && key !== identity && deps.length > 0;
    default:
      return deps.length > 0;
  }
}

function withinExtensionBytes(extra: Record<string, unknown>): boolean {
  try {
    return canonicalJson(extra).length <= MAX_DEVICE_OP_EXTENSION_BYTES;
  } catch {
    return false;
  }
}

function addStatement(
  identity: IdentityRef, by: PeerKey, key: PeerKey, deps: readonly string[], at: UnixMillis,
): DeviceOpStatement {
  return { identity, kind: "add_key", key, by, deps, at };
}

function signingBytes(statement: DeviceOpStatement): Uint8Array {
  if (!validDeviceOpStatement(statement)) throw new Error(`invalid ${statement.kind} statement`);
  return deviceOpStatementBytes(statement);
}

type NewDevice = Signer | { readonly key: PeerKey; readonly accepted: Signature };

async function sign(signer: Signer, statement: DeviceOpStatement, device?: NewDevice): Promise<DeviceOp> {
  statement = { ...statement, deps: [...statement.deps].sort() };
  const bytes = signingBytes(statement);
  const id = deviceOpId(bytes);
  const accepted = device && ("sign" in device ? await device.sign(bytes) : device.accepted);
  const signature = await signer.sign(bytes);
  return { id, statement, signature, ...(accepted === undefined ? {} : { accepted }) };
}

/** the new device signs the proposed add without handing out its private key. */
export async function acceptAddKey(
  identity: IdentityRef, by: PeerKey, signer: Signer, deps: readonly string[], at: UnixMillis,
): Promise<Signature> {
  return signer.sign(signingBytes(addStatement(identity, by, signer.key, deps, at)));
}

/** genesis has a fixed clock value so a key has a canonical starting point. */
export function createGenesis(signer: Signer): Promise<DeviceOp> {
  return sign(signer, {
    identity: signer.key, kind: "genesis", key: signer.key, by: signer.key, deps: [], at: UnixMillisSchema.parse(0),
  });
}

export function createAddKey(
  identity: IdentityRef, signer: Signer, newDevice: NewDevice,
  deps: readonly string[], at: UnixMillis,
): Promise<DeviceOp> {
  return sign(signer, addStatement(identity, signer.key, newDevice.key, deps, at), newDevice);
}

export function createRemoveKey(
  identity: IdentityRef, signer: Signer, key: PeerKey, deps: readonly string[], at: UnixMillis,
): Promise<DeviceOp> {
  return sign(signer, { identity, kind: "remove_key", key, by: signer.key, deps, at });
}

/** restores a suspended key; `deps` must reach every cause of its suspension. */
export function createRestoreKey(
  identity: IdentityRef, signer: Signer, key: PeerKey, deps: readonly string[], at: UnixMillis,
): Promise<DeviceOp> {
  return sign(signer, { identity, kind: "restore_key", key, by: signer.key, deps, at });
}

/** arms backup key `backup`, which accepts; it can later sign one recovery and nothing else. */
export function createAddBackupKey(
  identity: IdentityRef, signer: Signer, backup: NewDevice, deps: readonly string[], at: UnixMillis,
): Promise<DeviceOp> {
  return sign(signer, { identity, kind: "add_backup_key", key: backup.key, by: signer.key, deps, at }, backup);
}

/** the armed backup key brings in the fresh device key, which accepts. */
export function createRecoverKey(
  identity: IdentityRef, backup: Signer, fresh: NewDevice, deps: readonly string[], at: UnixMillis,
): Promise<DeviceOp> {
  return sign(backup, { identity, kind: "recover_key", key: fresh.key, by: backup.key, deps, at }, fresh);
}

export function createIdentityRetired(
  identity: IdentityRef, signer: Signer, deps: readonly string[], at: UnixMillis,
): Promise<DeviceOp> {
  return sign(signer, { identity, kind: "identity_retired", key: identity, by: signer.key, deps, at });
}
