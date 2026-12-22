// removal disputes: which removals suspend keys instead of removing them, and which ops only a resolver can
// overrule. pure and static over the valid ops; replay applies the result. see the rules in ops.ts.

import type { DeviceOpStatement, IdentityRef, OpRejection } from "./ops.js";

export interface DisputeOp {
  readonly id: string;
  readonly statement: DeviceOpStatement;
  /** every op reachable through deps. */
  readonly past: ReadonlySet<string>;
}

/** choices a replay proved wrong; the analysis is rerun without them. */
export interface Refused {
  /** resolvers that did not apply. */
  readonly resolvers: ReadonlySet<string>;
  /** groups (sorted member ids joined by ",") with a signer whose key never existed. */
  readonly groups: ReadonlySet<string>;
}

export interface Disputes {
  /** static voids; none of them voids an op that depends on it. */
  readonly voided: ReadonlyMap<string, OpRejection>;
  /** void ops that still suspend their target where they replay: dispute members and freezes. */
  readonly suspending: ReadonlySet<string>;
  /** ops counted as resolvers; each must apply in the replay. */
  readonly resolvers: ReadonlySet<string>;
  readonly groups: readonly (readonly DisputeOp[])[];
  /** keys whose add a suspended key signed outside its cutoff; they never exist and their removals freeze. */
  readonly tainted: ReadonlySet<IdentityRef>;
}

export const groupKey = (group: readonly DisputeOp[]): string => group.map(({ id }) => id).sort().join(",");

const concurrent = (x: DisputeOp, y: DisputeOp) => !x.past.has(y.id) && !y.past.has(x.id);

/**
 * minimal cyclic groups among candidate removals; edge r -> o when o, concurrently, hits r's signer: removes it or a
 * key it derives its authority from through adds o had not seen. two removals of the same key are redundant, not rivals.
 */
function cycles(
  candidates: readonly DisputeOp[], hits: ReadonlyMap<string, ReadonlySet<IdentityRef>>, refused: ReadonlySet<string>,
): DisputeOp[][] {
  const next = new Map(candidates.map((r) => [r.id, candidates.filter((o) => o !== r &&
    o.statement.key !== r.statement.key && hits.get(o.id)!.has(r.statement.by) && concurrent(r, o))]));
  const reach = (from: DisputeOp) => {
    const seen = new Set<string>();
    const pending = [from];
    while (pending.length > 0) {
      for (const o of next.get(pending.pop()!.id)!) {
        if (!seen.has(o.id)) {
          seen.add(o.id);
          pending.push(o);
        }
      }
    }
    return seen;
  };
  const reaches = new Map(candidates.map((r) => [r.id, reach(r)]));
  const found = new Map<string, DisputeOp[]>();
  for (const r of candidates) {
    const group = candidates.filter((o) => reaches.get(r.id)!.has(o.id) && reaches.get(o.id)!.has(r.id));
    if (group.length > 1 && !refused.has(groupKey(group))) found.set(groupKey(group), group);
  }
  const groups = [...found.values()];
  const minimal = groups.filter((group) => !group.some(({ past }) =>
    groups.some((other) => other !== group && other.some(({ id }) => past.has(id)))));
  return minimal.length > 0 ? minimal : groups;
}

/** ops in replay order; introduced: ops that apply when removals take no effect. */
export function findDisputes(ops: readonly DisputeOp[], introduced: ReadonlySet<string>, refused: Refused): Disputes {
  const removals = ops.filter(({ id, statement }) => statement.kind === "remove_key" && introduced.has(id));
  const adds = ops.filter(({ id, statement }) => statement.kind === "add_key" && introduced.has(id));
  const aimed = new Map<IdentityRef, DisputeOp[]>();
  for (const op of ops) {
    const { kind, key } = op.statement;
    if (kind === "remove_key" || kind === "restore_key") aimed.set(key, [...aimed.get(key) ?? [], op]);
  }
  // the keys a removal takes authority from: its target and keys added from it through adds it had not seen.
  const hits = new Map(removals.map((o) => {
    const keys = new Set([o.statement.key]);
    for (let grew = true; grew;) {
      grew = false;
      for (const { id, statement: { by, key } } of adds) {
        if (keys.has(by) && !keys.has(key) && !o.past.has(id)) {
          keys.add(key);
          grew = true;
        }
      }
    }
    return [o.id, keys];
  }));
  // a removal whose signer it already knew to be hit is that key acting after its removal, not a dispute.
  const late = new Set(removals.filter((r) => removals.some((o) => r.past.has(o.id) && hits.get(o.id)!.has(r.statement.by)))
    .map(({ id }) => id));
  const groups: DisputeOp[][] = [];
  const members = new Set<string>();
  const freezes: DisputeOp[] = [];
  const tainted = new Map<IdentityRef, IdentityRef>();

  function judge() {
    const targeting = new Map<IdentityRef, DisputeOp[]>();
    const required = new Map<IdentityRef, Set<string>>();
    const target = (key: IdentityRef, op: DisputeOp, ids: readonly string[]) => {
      targeting.set(key, [...targeting.get(key) ?? [], op]);
      required.set(key, new Set([...required.get(key) ?? [], ...ids]));
    };
    for (const group of groups) for (const op of group) target(op.statement.key, op, group.map(({ id }) => id));
    for (const op of freezes) target(op.statement.key, op, [op.id]);
    const frozen = new Set(freezes.map(({ id }) => id));
    const settled = new Map<string, boolean>();

    const within = (op: DisputeOp, key: IdentityRef) => targeting.get(key)!.every(({ past }) => past.has(op.id));
    const restored = (op: DisputeOp, key: IdentityRef) => (aimed.get(key) ?? []).some((q) =>
      q.statement.kind === "restore_key" && op.past.has(q.id) && resolver(q));
    const outside = (op: DisputeOp): boolean => {
      const { by } = op.statement;
      return tainted.has(by) || (targeting.has(by) && !within(op, by) && !restored(op, by));
    };
    const complete = (q: DisputeOp) => [...required.get(q.statement.key) ?? []].every((id) => q.past.has(id));
    const candidate = (q: DisputeOp) => (q.statement.kind === "remove_key" || q.statement.kind === "restore_key") &&
      targeting.has(q.statement.key) && !members.has(q.id) && !frozen.has(q.id);
    function resolver(q: DisputeOp): boolean {
      let valid = settled.get(q.id);
      if (valid === undefined) {
        valid = candidate(q) && !refused.resolvers.has(q.id) && complete(q) && !outside(q);
        settled.set(q.id, valid);
      }
      return valid;
    }
    const root = (key: IdentityRef) => tainted.get(key) ?? key;
    // the keys whose dispute a resolver of a key settles: every target of the groups and freezes aimed at it.
    const involved = new Map<IdentityRef, Set<IdentityRef>>();
    for (const ops of [...groups, ...freezes.map((op) => [op])]) {
      const keys = ops.map(({ statement }) => statement.key);
      for (const key of keys) involved.set(key, new Set([...involved.get(key) ?? [], ...keys]));
    }
    // a resolver of the signer's dispute that did not see the removal overrules it.
    const overruled = (r: DisputeOp) => [...involved].some(([key, keys]) => keys.has(root(r.statement.by)) &&
      (aimed.get(key) ?? []).some((q) => !q.past.has(r.id) && resolver(q)));
    return { targeting, frozen, candidate, complete, resolver, root, overruled, out: outside };
  }

  for (;;) {
    const view = judge();
    const taint = adds.filter((op) => !tainted.has(op.statement.key) && view.out(op));
    for (const op of taint) tainted.set(op.statement.key, view.root(op.statement.by));
    if (taint.length > 0) continue;
    const frozen = removals.filter((r) => !members.has(r.id) && !view.frozen.has(r.id) && view.out(r) && !view.overruled(r));
    freezes.push(...frozen);
    if (frozen.length > 0) continue;
    const found = cycles(removals.filter((r) => !members.has(r.id) && !view.frozen.has(r.id) && !late.has(r.id) &&
      !view.out(r)), hits, refused.groups);
    if (found.length === 0) break;
    for (const group of found) {
      groups.push(group);
      for (const { id } of group) members.add(id);
    }
  }

  const view = judge();
  const voided = new Map<string, OpRejection>();
  const resolvers = new Set<string>();
  for (const op of ops) {
    const reason = members.has(op.id) ? "signer_not_active" : view.frozen.has(op.id) || view.out(op) ? "signer_suspended" :
      view.candidate(op) && !view.complete(op) &&
      !view.targeting.get(op.statement.key)!.some(({ past }) => past.has(op.id)) ? "resolver_incomplete" : undefined;
    if (reason) voided.set(op.id, reason);
    else if (view.resolver(op)) resolvers.add(op.id);
  }
  return { voided, suspending: new Set([...members, ...view.frozen]), resolvers, groups, tainted: new Set(tainted.keys()) };
}
