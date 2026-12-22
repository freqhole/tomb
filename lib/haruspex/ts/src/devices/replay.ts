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

export async function hasDeviceOpProof(op: DeviceOp, verify: VerifySignature = verifySignature): Promise<boolean> {
  return (await inspect(op, verify)).reason === undefined;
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

  const order: string[] = [];
  for (let id = ready.pop(); id !== undefined; id = ready.pop()) {
    order.push(id);
    remaining.delete(id);
    for (const child of following.get(id) ?? []) {
      const count = remaining.get(child)! - 1;
      remaining.set(child, count);
      if (count === 0) ready.push(child);
    }
  }

  const inactiveRemovals = new Map<string, OpRejection>();
  function play(voided: ReadonlyMap<string, OpRejection>, probe = false) {
    const devices = new Map<IdentityRef, DeviceEntry>();
    const heads = new Set<string>();
    const rejected = new Map<string, OpRejection>();
    const applied = new Set<string>();
    let active = 0;

    function apply(id: string, { statement, reason }: Candidate): OpRejection | undefined {
      if (statement === undefined) return "malformed";
      if (statement.deps.some((dep) => !candidates.has(dep))) return "unknown_dependency";
      if (reason === "bad_signature") return reason;
      const { kind, key, by, at, label } = statement;
      if (statement.identity !== identity || (kind === "genesis" && id !== genesis)) return "wrong_identity";
      const blocked = voided.get(id) ?? inactiveRemovals.get(id);
      if (blocked) return blocked;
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
          if (!probe) {
            devices.set(key, { ...entry, status: "removed", removedBy: by, removedAt: at });
            active--;
          }
          break;
        default:
          return "malformed";
      }
    }

    for (const id of order) {
      const candidate = candidates.get(id)!;
      const failure = apply(id, candidate);
      if (failure) rejected.set(id, failure);
      else {
        for (const dep of candidate.statement!.deps) heads.delete(dep);
        heads.add(id);
        applied.add(id);
      }
    }
    return { devices, heads, rejected, applied };
  }

  // do not let id order hide either side of a potential standoff.
  const { applied: introduced } = play(new Map(), true);
  const statements = order.flatMap((id) => {
    const { statement, reason } = candidates.get(id)!;
    return statement && !reason && statement.identity === identity &&
      statement.deps.every((dep) => candidates.has(dep)) ? [{ id, statement }] : [];
  });
  const removals = statements.filter(({ id, statement }) => statement.kind === "remove_key" && introduced.has(id))
    .map((op) => {
      const past = new Set<string>();
      const pending = [...op.statement.deps];
      while (pending.length > 0) {
        const dep = pending.pop()!;
        if (past.has(dep)) continue;
        past.add(dep);
        for (const parent of candidates.get(dep)?.statement?.deps ?? []) pending.push(parent);
      }
      return { ...op, past };
    });
  const conflicts = new Map<string, OpRejection>();
  for (const op of removals) {
    if (removals.some((other) => other.id !== op.id && other.statement.key === op.statement.by &&
      !other.past.has(op.id) && !op.past.has(other.id))) conflicts.set(op.id, "signer_not_active");
  }

  function cascade(voided: Map<string, OpRejection>) {
    const keys = new Set<IdentityRef>();
    for (;;) {
      const size = voided.size + keys.size;
      for (const { id, statement: { key, by, kind, deps } } of statements) {
        const add = kind === "add_key";
        if (!voided.has(id) && (keys.has(by) || (add && keys.has(key)) ||
          deps.some((dep) => voided.has(dep)))) voided.set(id, "signer_removed");
        if (add && voided.has(id) && introduced.has(id)) keys.add(key);
      }
      if (size === voided.size + keys.size) return;
    }
  }
  cascade(conflicts);
  let result = play(conflicts);
  for (;;) {
    const effective = removals.filter(({ id }) => result.applied.has(id));
    const voided = new Map(conflicts);
    for (const removal of effective) {
      for (const { id, statement } of statements) {
        if (id !== removal.id && statement.by === removal.statement.key && !removal.past.has(id) && !voided.has(id)) {
          voided.set(id, "signer_removed");
        }
      }
    }
    cascade(voided);
    const next = play(voided);
    const invalidated = effective.filter(({ id }) => !next.applied.has(id));
    if (invalidated.length === 0) {
      const stable = removals.every(({ id }) => result.applied.has(id) === next.applied.has(id));
      result = next;
      if (stable) break;
      continue;
    }
    // discard the effects of removals that could not apply after the cascade.
    for (const { id } of invalidated) inactiveRemovals.set(id, next.rejected.get(id)!);
    result = play(conflicts);
  }
  const { devices, heads, rejected } = result;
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
