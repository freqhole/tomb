import { parsePeerKey } from "../identity/foundation/peer-key.js";
import type { VerifySignature } from "../identity/signing.js";
import { verifySignature } from "../identity/verify-signature.js";
import { CanonicalJsonError } from "../record/canonical.js";
import { type Disputes, findDisputes, groupKey } from "./dispute.js";
import type { DeviceEntry, DeviceOp, DeviceOpStatement, DeviceSet, IdentityRef, OpRejection } from "./ops.js";
import { ReadyIds } from "./order.js";
import { deviceOpId, deviceOpStatementBytes, validDeviceOpStatement } from "./statement.js";

/** the replay rules version this code implements. */
export const DEVICE_RULES = 1;

/** an active or suspended key signed an op that needs newer replay rules: the replica treats the identity as frozen. */
export class DeviceRulesTooNew extends Error {
  constructor(readonly identity: IdentityRef, readonly rules: number) {
    super(`identity ${identity} uses device rules ${rules}, newer than ${DEVICE_RULES}`);
    this.name = "DeviceRulesTooNew";
  }
}

interface Candidate {
  readonly statement?: DeviceOpStatement;
  readonly reason?: OpRejection;
  /** a proven op that needs newer replay rules; never applied. */
  readonly newer?: number;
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
  return statement.rules === undefined ? { statement } : { statement, newer: statement.rules };
}

/** the op is signed as it claims; true also for ops that need newer rules, so replicas keep them. */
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
    return candidate?.reason === undefined && candidate?.newer === undefined && candidate?.statement?.kind === "genesis";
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

  const past = new Map<string, ReadonlySet<string>>();
  for (const id of order) {
    const seen = new Set<string>();
    for (const dep of candidates.get(id)!.statement?.deps ?? []) {
      if (!past.has(dep)) continue;
      seen.add(dep);
      for (const ancestor of past.get(dep)!) seen.add(ancestor);
    }
    past.set(id, seen);
  }

  function play(
    voided: ReadonlyMap<string, OpRejection>, suspending: ReadonlySet<string>,
    inactive: ReadonlyMap<string, OpRejection>, probe = false,
  ) {
    const devices = new Map<IdentityRef, DeviceEntry>();
    const heads = new Set<string>();
    const rejected = new Map<string, OpRejection>();
    const applied = new Set<string>();
    // devices not removed; suspension never changes it, so where a dispute lands in the order cannot matter.
    let live = 0;

    function apply(id: string, { statement, reason, newer }: Candidate): OpRejection | undefined {
      if (statement === undefined) return "malformed";
      if (statement.deps.some((dep) => !candidates.has(dep))) return "unknown_dependency";
      if (reason === "bad_signature") return reason;
      if (newer !== undefined) return "malformed";
      const { kind, key, by, at, label } = statement;
      if (statement.identity !== identity || (kind === "genesis" && id !== genesis)) return "wrong_identity";
      const entry = devices.get(key);
      const blocked = voided.get(id) ?? inactive.get(id);
      if (blocked) {
        if (suspending.has(id) && entry?.status === "active") devices.set(key, { ...entry, status: "suspended" });
        return blocked;
      }
      if (kind !== "genesis" && devices.get(by)?.status !== "active") return "signer_not_active";
      switch (kind) {
        case "genesis":
        case "add_key":
          if (reason) return reason;
          if (entry) return "key_already_known";
          devices.set(key, {
            key, status: "active", label: label ?? null, addedBy: kind === "genesis" ? null : by,
            addedAt: at, removedBy: null, removedAt: null,
          });
          live++;
          break;
        case "remove_key":
          if (entry === undefined || entry.status === "removed") return "malformed";
          if (live === 1) return "would_leave_no_devices";
          if (!probe) {
            devices.set(key, { ...entry, status: "removed", removedBy: by, removedAt: at });
            live--;
          }
          break;
        case "restore_key":
          if (entry?.status !== "suspended") return "malformed";
          devices.set(key, { ...entry, status: "active" });
          break;
      }
    }

    for (const id of order) {
      const candidate = candidates.get(id)!;
      const failure = apply(id, candidate);
      if (failure) rejected.set(id, failure);
      if (!failure || suspending.has(id)) {
        for (const dep of candidate.statement!.deps) heads.delete(dep);
        heads.add(id);
      }
      if (!failure) applied.add(id);
    }
    return { devices, heads, rejected, applied };
  }

  const { applied: introduced } = play(new Map(), new Set(), new Map(), true);
  const statements = order.flatMap((id) => {
    const { statement, reason, newer } = candidates.get(id)!;
    return statement && !reason && newer === undefined && statement.identity === identity &&
      statement.deps.every((dep) => candidates.has(dep)) ? [{ id, statement, past: past.get(id)! }] : [];
  });
  const removals = statements.filter(({ id, statement }) => statement.kind === "remove_key" && introduced.has(id));

  // inert voids (dispute members, freezes and incomplete resolvers) do not void their dependents, and neither a removal
  // nor a resolver is voided through its deps, so no honest recovery can be voided by what it had seen. an op void
  // because its suspended signer acted outside its cutoff cascades like a rule (b) void.
  function cascade(voided: Map<string, OpRejection>, { voided: dispute, suspending, resolvers }: Disputes) {
    const inert = (id: string) => suspending.has(id) || (dispute.has(id) && dispute.get(id) !== "signer_suspended");
    const keys = new Set<IdentityRef>();
    for (;;) {
      const size = voided.size + keys.size;
      for (const { id, statement: { key, by, kind, deps } } of statements) {
        const add = kind === "add_key";
        if (!voided.has(id) && (keys.has(by) || (add && keys.has(key)) || (kind !== "remove_key" && !resolvers.has(id) &&
          deps.some((dep) => voided.has(dep) && !inert(dep))))) voided.set(id, "signer_removed");
        if (add && voided.has(id) && introduced.has(id)) keys.add(key);
      }
      if (size === voided.size + keys.size) return;
    }
  }

  function settle(disputes: Disputes) {
    const { voided: inert, suspending } = disputes;
    const inactive = new Map<string, OpRejection>();
    const base = new Map(inert);
    cascade(base, disputes);
    let result = play(base, suspending, inactive);
    for (;;) {
      const applied = removals.filter(({ id }) => result.applied.has(id));
      // a removal that failed only because its target was already removed is redundant, not void: it keeps its voids,
      // and another removal of the same key never voids it.
      const redundant = removals.filter(({ id, statement: { key, by } }) => !result.applied.has(id) &&
        !inactive.has(id) && result.devices.get(key)?.status === "removed" &&
        (result.rejected.get(id) === "malformed" || (result.rejected.get(id) === "signer_not_active" && by === key)));
      const voided = new Map(base);
      for (const removal of [...applied, ...redundant]) {
        for (const { id, statement } of statements) {
          if (id !== removal.id && statement.by === removal.statement.key && !removal.past.has(id) && !voided.has(id) &&
            !(statement.kind === "remove_key" && statement.key === removal.statement.key)) {
            voided.set(id, "signer_removed");
          }
        }
      }
      cascade(voided, disputes);
      const next = play(voided, suspending, inactive);
      const invalidated = applied.filter(({ id }) => !next.applied.has(id));
      if (invalidated.length === 0) {
        const stable = removals.every(({ id }) => result.applied.has(id) === next.applied.has(id));
        result = next;
        if (stable) return result;
        continue;
      }
      // discard the effects of removals that could not apply after the cascade.
      for (const { id } of invalidated) inactive.set(id, next.rejected.get(id)!);
      result = play(base, suspending, inactive);
    }
  }

  // a resolver that does not apply, or a group with a signer that never existed for reasons outside the disputes,
  // must not shape the outcome.
  const refused = { resolvers: new Set<string>(), groups: new Set<string>() };
  let result: ReturnType<typeof play>;
  for (;;) {
    const disputes = findDisputes(statements, introduced, refused);
    result = settle(disputes);
    const { devices, applied } = result;
    const failed = [...disputes.resolvers].filter((id) => !applied.has(id));
    const absent = disputes.groups.filter((group) => group.some(({ statement: { by } }) =>
      !devices.has(by) && !disputes.tainted.has(by)));
    if (failed.length === 0 && absent.length === 0) break;
    for (const id of failed) refused.resolvers.add(id);
    for (const group of absent) refused.groups.add(groupKey(group));
  }

  const { devices, heads, rejected } = result;
  let newest = 0;
  for (const { statement, newer } of candidates.values()) {
    const status = statement && devices.get(statement.by)?.status;
    if (newer !== undefined && statement!.identity === identity && status !== undefined && status !== "removed") {
      newest = Math.max(newest, newer);
    }
  }
  if (newest > 0) throw new DeviceRulesTooNew(identity, newest);
  return {
    identity,
    rules: DEVICE_RULES,
    devices: [...devices.values()],
    heads: [...heads].sort(),
    rejected: ids.flatMap((id) => {
      const reason = remaining.has(id) ? "malformed" : rejected.get(id);
      return reason ? [{ id, reason }] : [];
    }),
  };
}
