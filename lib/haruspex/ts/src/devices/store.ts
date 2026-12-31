import type { VerifySignature } from "../identity/signing.js";
import type { DeviceAdmission, DeviceLimits, DeviceOp, DeviceQuota, IdentityRef } from "./ops.js";
import { MAX_DEVICE_HISTORY } from "./replay/index.js";
import { hasDeviceOpProof } from "./replay/proof.js";
import { ACCEPTING_KINDS } from "./statement.js";

export const DEFAULT_DEVICE_LIMITS: DeviceLimits = {
  opsPerSigner: 64, addsPerSigner: 16, opsPerIdentity: 512, keysPerIdentity: 128,
};

/** per-signer limits isolate one key's usage. identity-wide limits are first come, with no reserved capacity. */
export async function admitDeviceOps(
  identity: IdentityRef, stored: readonly DeviceOp[], incoming: readonly DeviceOp[],
  limits: DeviceLimits = DEFAULT_DEVICE_LIMITS, verify?: VerifySignature,
): Promise<DeviceAdmission> {
  if (incoming.some((op) => op.statement.identity !== identity)) {
    throw new Error("device operation does not belong to the store identity");
  }
  const { opsPerSigner, addsPerSigner, opsPerIdentity, keysPerIdentity } = limits;
  if ([opsPerSigner, addsPerSigner, opsPerIdentity, keysPerIdentity].some((value) => !Number.isSafeInteger(value) || value < 0) ||
      opsPerIdentity >= MAX_DEVICE_HISTORY) throw new RangeError("invalid device limits");
  const known = new Set(stored.filter((op) => op.statement.identity === identity).map(({ id }) => id));
  const keys = new Set<IdentityRef>();
  const signers = new Map<IdentityRef, { ops: number; adds: number }>();
  let total = 0;
  function count({ statement: { by, kind, key } }: DeviceOp) {
    const usage = signers.get(by) ?? { ops: 0, adds: 0 };
    usage.ops++;
    if (ACCEPTING_KINDS.includes(kind)) {
      usage.adds++;
      keys.add(key);
    }
    signers.set(by, usage);
    total++;
  }
  const counted = new Set<string>();
  for (const op of stored) {
    if (op.statement.identity !== identity || counted.has(op.id) || !await hasDeviceOpProof(op, verify)) continue;
    count(op);
    counted.add(op.id);
  }
  const accepted: DeviceOp[] = [];
  const refused: DeviceAdmission["refused"][number][] = [];
  const invalid: string[] = [];
  for (const op of incoming) {
    if (known.has(op.id)) {
      accepted.push(op);
      continue;
    }
    if (!await hasDeviceOpProof(op, verify)) {
      invalid.push(op.id);
      continue;
    }
    const { by, kind, key } = op.statement;
    const usage = signers.get(by);
    const adds = ACCEPTING_KINDS.includes(kind);
    let limit: DeviceQuota | undefined;
    if ((usage?.ops ?? 0) >= opsPerSigner) limit = "opsPerSigner";
    else if (adds && (usage?.adds ?? 0) >= addsPerSigner) limit = "addsPerSigner";
    else if (total >= opsPerIdentity || known.size >= MAX_DEVICE_HISTORY - 1) limit = "opsPerIdentity";
    else if (adds && !keys.has(key) && keys.size >= keysPerIdentity) limit = "keysPerIdentity";
    if (limit) refused.push({ id: op.id, reason: "device_ops_over_quota", limit });
    else {
      known.add(op.id);
      count(op);
      accepted.push(op);
    }
  }
  return { accepted, refused, invalid };
}

export class DeviceOpsOverQuota extends Error {
  constructor(readonly refused: DeviceAdmission["refused"]) {
    super(`${refused.length} device operations were over quota`);
    this.name = "DeviceOpsOverQuota";
  }
}
