import type { DeviceOp, DeviceOptions, DeviceSet, IdentityRef } from "./ops.js";
import { deriveDeviceSet, hasDeviceOpProof, MAX_DEVICE_HISTORY } from "./replay/index.js";
import { admitDeviceOps, DeviceOpsOverQuota } from "./store.js";

/** stored evidence participates in replay even if the sender leaves it out. */
export async function replayAuthority(
  identity: IdentityRef,
  stored: readonly DeviceOp[],
  carried: readonly DeviceOp[],
  { verify, limits, derive = (ref, history) => deriveDeviceSet(ref, history, verify) }: Pick<DeviceOptions, "verify" | "derive" | "limits"> = {},
): Promise<{ set: DeviceSet; proved: readonly DeviceOp[] } | null> {
  const proved = [];
  const known = new Set(stored.map(({ id }) => id));
  for (const op of carried) {
    if (op.statement.identity !== identity || !await hasDeviceOpProof(op, verify)) return null;
    if (!known.has(op.id)) proved.push(op);
    known.add(op.id);
  }
  if (!stored.length && !proved.length) return null;
  if (proved.length && stored.length <= MAX_DEVICE_HISTORY && known.size > MAX_DEVICE_HISTORY) {
    const { refused } = await admitDeviceOps(identity, stored, proved, limits, verify);
    throw new DeviceOpsOverQuota(refused);
  }
  const set = await derive(identity, [...stored, ...proved]);
  const rejected = new Set(set.rejected.map(({ id }) => id));
  if (set.identity !== identity || !set.devices.length || carried.some(({ id }) => rejected.has(id))) return null;
  return { set, proved };
}
