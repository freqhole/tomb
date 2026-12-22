import { parsePeerKey } from "../identity/foundation/peer-key.js";
import type { VerifySignature } from "../identity/signing.js";
import { verifySignature } from "../identity/verify-signature.js";
import { CanonicalJsonError } from "../record/canonical.js";
import type { DeviceEntry, DeviceOp, DeviceOpStatement, DeviceSet, IdentityRef, OpRejection } from "./ops.js";
import { ReadyIds } from "./order.js";
import { deviceOpId, deviceOpStatementBytes, validDeviceOpStatement } from "./statement.js";

interface Candidate {
  readonly statement?: DeviceOpStatement;
  readonly reason?: OpRejection;
}

async function inspect({ id, statement, signature, accepted }: DeviceOp, verify: VerifySignature): Promise<Candidate> {
  if (!validDeviceOpStatement(statement)) return { reason: "malformed" };
  let bytes: Uint8Array;
  try {
    bytes = deviceOpStatementBytes(statement);
  } catch (error) {
    if (error instanceof CanonicalJsonError) return { reason: "malformed" };
    throw error;
  }
  if (deviceOpId(bytes) !== id) return { reason: "malformed" };
  if (statement.kind !== "add_key" && accepted !== undefined) return { reason: "malformed" };
  if (!await verify(statement.by, bytes, signature)) return { statement, reason: "bad_signature" };
  if (statement.kind === "add_key" && (!accepted || !await verify(statement.key, bytes, accepted))) {
    return { statement, reason: "bad_acceptance" };
  }
  return { statement };
}

// the id binds the statement, not its witnesses. prefer a complete proof over any duplicate.
const rank = ({ reason }: Candidate) => reason === undefined ? 3 :
  reason === "bad_acceptance" ? 2 : reason === "bad_signature" ? 1 : 0;

/** derives a set from all known operations. with no genesis, the identity is only a claim. */
export async function deriveDeviceSet(
  ops: readonly DeviceOp[], verify: VerifySignature = verifySignature,
): Promise<DeviceSet> {
  const candidates = new Map<string, Candidate>();
  let claimed: IdentityRef | undefined;
  for (const op of ops) {
    const { identity } = op.statement;
    if ((claimed === undefined || identity < claimed) && parsePeerKey(identity).ok) claimed = identity;
    const next = await inspect(op, verify);
    const previous = candidates.get(op.id);
    if (previous === undefined || rank(next) > rank(previous)) candidates.set(op.id, next);
  }
  const ids = [...candidates.keys()].sort();
  const genesis = ids.find((id) => {
    const candidate = candidates.get(id);
    return candidate?.reason === undefined && candidate?.statement?.kind === "genesis";
  });
  const identity = genesis === undefined ? claimed : candidates.get(genesis)?.statement?.identity;
  if (identity === undefined) throw new Error("device operations do not name an identity");

  const ready = new ReadyIds();
  const following = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  for (const [id, { statement }] of candidates) {
    let count = 0;
    for (const dep of statement?.deps ?? []) {
      if (!candidates.has(dep)) continue;
      const children = following.get(dep);
      if (children) children.push(id);
      else following.set(dep, [id]);
      count++;
    }
    remaining.set(id, count);
    if (count === 0) ready.push(id);
  }

  const devices = new Map<IdentityRef, DeviceEntry>();
  const heads = new Set<string>();
  const rejected = new Map<string, OpRejection>();
  let active = 0;

  function apply(id: string, { statement, reason }: Candidate): OpRejection | undefined {
    if (statement === undefined) return "malformed";
    if (statement.deps.some((dep) => !candidates.has(dep))) return "unknown_dependency";
    if (reason === "bad_signature") return reason;
    const { kind, key, by, deps, at, label } = statement;
    if (statement.identity !== identity || (kind === "genesis" && id !== genesis)) return "wrong_identity";
    if (kind !== "genesis" && devices.get(by)?.status !== "active") return "signer_not_active";
    const entry = devices.get(key);
    switch (kind) {
      case "genesis":
      case "add_key":
        if (reason) return reason;
        if (entry) return "key_already_known";
        devices.set(key, {
          key, status: "active", label: label ?? null, addedBy: kind === "genesis" ? null : by,
          addedAt: at, removedBy: null, removedAt: null,
        });
        active++;
        break;
      case "remove_key":
        if (entry?.status !== "active") return "malformed";
        if (active === 1) return "would_leave_no_devices";
        devices.set(key, { ...entry, status: "removed", removedBy: by, removedAt: at });
        active--;
        break;
      default:
        return "malformed";
    }
    for (const dep of deps) heads.delete(dep);
    heads.add(id);
    return undefined;
  }

  for (let id = ready.pop(); id !== undefined; id = ready.pop()) {
    const failure = apply(id, candidates.get(id)!);
    if (failure) rejected.set(id, failure);
    remaining.delete(id);
    for (const child of following.get(id) ?? []) {
      const count = remaining.get(child)! - 1;
      remaining.set(child, count);
      if (count === 0) ready.push(child);
    }
  }
  return {
    identity,
    devices: [...devices.values()],
    heads: [...heads].sort(),
    rejected: ids.flatMap((id) => {
      const reason = remaining.has(id) ? "malformed" : rejected.get(id);
      return reason ? [{ id, reason }] : [];
    }),
  };
}
