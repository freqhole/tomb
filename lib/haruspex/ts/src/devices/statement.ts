import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { parsePeerKey } from "../identity/foundation/peer-key.js";
import type { PeerKey } from "../identity/foundation/types.js";
import type { Signature, Signer } from "../identity/signing.js";
import { canonicalJson } from "../record/canonical.js";
import { UnixMillisSchema, type UnixMillis } from "../social/core/primitives.js";
import type { DeviceOp, DeviceOpStatement, IdentityRef } from "./ops.js";

const KNOWN_KINDS: readonly string[] = ["genesis", "add_key", "remove_key", "restore_key", "identity_retired", "rename_key"];
const SIGNED_FIELDS = new Set(["domain", "identity", "kind", "key", "by", "deps", "at", "label", "rules"]);
const MAX_DEVICE_OP_EXTENSION_BYTES = 4096;

function extensions(statement: DeviceOpStatement): Record<string, unknown> {
  const { identity: _i, kind: _k, key: _key, by: _b, deps: _d, at: _a, label: _l, rules: _r, ...rest } = statement;
  return rest;
}

/** false when a newer kind or field is present: the op is kept but never stands. */
export function understoodDeviceOp(statement: DeviceOpStatement): boolean {
  return KNOWN_KINDS.includes(statement.kind) && Object.keys(extensions(statement)).length === 0;
}

export function deviceOpStatementBytes(statement: DeviceOpStatement): Uint8Array {
  const { identity, kind, key, by, deps, at, label, rules } = statement;
  return canonicalJson({
    ...extensions(statement),
    domain: "haruspex/device-op/v1",
    identity, kind, key, by, deps: [...deps].sort(), at,
    ...(label === undefined ? {} : { label }),
    ...(rules === undefined ? {} : { rules }),
  });
}

export function deviceOpId(bytes: Uint8Array): string {
  return bytesToHex(blake3(bytes));
}

export function validDeviceOpStatement(statement: DeviceOpStatement): boolean {
  const { identity, kind, key, by, deps, at, label, rules } = statement;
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
      (label !== undefined && ((known && kind !== "add_key" && kind !== "rename_key") ||
        typeof label !== "string" || [...label].length > 64)) ||
      extra.some((name) => SIGNED_FIELDS.has(name)) ||
      (extra.length > 0 && !withinExtensionBytes(extensions(statement)))) return false;
  switch (kind) {
    case "genesis":
      return identity === key && key === by && deps.length === 0 && extra.length === 0;
    case "identity_retired":
      return key === identity && deps.length > 0;
    case "rename_key":
      return deps.length > 0 && !!label;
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
  identity: IdentityRef, by: PeerKey, key: PeerKey, deps: readonly string[], at: UnixMillis, label?: string,
): DeviceOpStatement {
  return { identity, kind: "add_key", key, by, deps, at, ...(label === undefined ? {} : { label }) };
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
  identity: IdentityRef, by: PeerKey, signer: Signer, deps: readonly string[], at: UnixMillis, label?: string,
): Promise<Signature> {
  return signer.sign(signingBytes(addStatement(identity, by, signer.key, deps, at, label)));
}

/** genesis has a fixed clock value so a key has a canonical starting point. */
export function createGenesis(signer: Signer): Promise<DeviceOp> {
  return sign(signer, {
    identity: signer.key, kind: "genesis", key: signer.key, by: signer.key, deps: [], at: UnixMillisSchema.parse(0),
  });
}

export function createAddKey(
  identity: IdentityRef, signer: Signer, newDevice: NewDevice,
  deps: readonly string[], at: UnixMillis, label?: string,
): Promise<DeviceOp> {
  return sign(signer, addStatement(identity, signer.key, newDevice.key, deps, at, label), newDevice);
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

/** sets the label of an active device of the identity; any active device may sign it. */
export function createRenameKey(
  identity: IdentityRef, signer: Signer, key: PeerKey, deps: readonly string[], at: UnixMillis, label: string,
): Promise<DeviceOp> {
  return sign(signer, { identity, kind: "rename_key", key, by: signer.key, deps, at, label });
}

export function createIdentityRetired(
  identity: IdentityRef, signer: Signer, deps: readonly string[], at: UnixMillis,
): Promise<DeviceOp> {
  return sign(signer, { identity, kind: "identity_retired", key: identity, by: signer.key, deps, at });
}
