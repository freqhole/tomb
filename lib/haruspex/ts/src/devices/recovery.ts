// what a peer says back to a recovery it refuses, and what the recovered device shows after
// (docs/haruspex-backup-file-spec.md, recovering steps 5 and 6). the twin of rust's devices/recovery.rs.

import type { PeerKey } from "../identity/index.js";
import type { VerifySignature } from "../identity/signing.js";
import type { DeviceOp, DeviceSet, IdentityRef } from "./ops.js";
import { deriveDeviceSet, hasDeviceOpProof } from "./replay/index.js";

/** the recovered device's line: no one has agreed yet, or a refusal made this code unusable. */
export type RecoveryStatus = "waiting" | "already_used" | "no_longer_works";

/** `op` after the ops of `history` it depends on, in history order. */
export function dependencyClosure(history: readonly DeviceOp[], op: DeviceOp): DeviceOp[] {
  const byId = new Map(history.map((held) => [held.id, held]));
  const seen = new Set<string>();
  const pending = [op.id];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(byId.get(id)?.statement.deps ?? []));
  }
  return [...history.filter(({ id }) => id !== op.id && seen.has(id)), op];
}

/**
 * the held ops that defeat the carried recovery (its last op) and their closure, minus what was
 * carried; empty when the recovery stands, isn't proved or its backup key was never armed here.
 */
export async function refusalReply(
  identity: IdentityRef, held: readonly DeviceOp[], carried: readonly DeviceOp[], verify?: VerifySignature,
): Promise<DeviceOp[]> {
  const recovery = carried.at(-1);
  if (recovery?.statement.kind !== "recover_key") return [];
  const backup = recovery.statement.by;
  const armed = ({ statement }: DeviceOp) => statement.kind === "add_backup_key" && statement.key === backup;
  const heldIds = new Set(held.map(({ id }) => id));
  const stands = await deriveDeviceSet(identity, [...held, ...carried.filter(({ id }) => !heldIds.has(id))], verify).then(
    (set) => set.devices.some(({ key, status }) => key === recovery.statement.key && status === "active"),
    () => false,
  );
  if (stands || !held.some(armed)) return [];
  for (const op of carried) {
    if (op.statement.identity !== identity || !await hasDeviceOpProof(op, verify)) return [];
  }
  const before = new Set(held.filter(armed).flatMap((arm) => dependencyClosure(held, arm)).map(({ id }) => id));
  const needed = new Set(held.filter(({ id, statement: { kind, key, by } }) =>
    kind === "remove_key" ? key === backup
      : kind === "add_backup_key" ? key !== backup && !before.has(id)
        : kind === "recover_key" ? by === backup && id !== recovery.id
          : kind === "identity_retired",
  ).flatMap((op) => dependencyClosure(held, op)).map(({ id }) => id));
  const sent = new Set(carried.map(({ id }) => id));
  return held.filter(({ id }) => needed.has(id) && !sent.has(id));
}

/** the line for `current` after its recovery; `agreed` is null when there is no witness to ask. */
export function recoveryStatus(
  set: DeviceSet, ops: readonly DeviceOp[], current: PeerKey, agreed: boolean | null,
): RecoveryStatus | undefined {
  const recovery = ops.find(({ statement }) => statement.kind === "recover_key" && statement.key === current);
  if (!recovery) return undefined;
  if (!set.retired && set.devices.some(({ key, status }) => key === current && status === "active")) {
    return agreed === false ? "waiting" : undefined;
  }
  const entry = set.backup?.find(({ key }) => key === recovery.statement.by);
  if (entry?.status === "used" && entry.recovered !== current) return "already_used";
  return entry?.status === "removed" ? "no_longer_works" : undefined;
}
