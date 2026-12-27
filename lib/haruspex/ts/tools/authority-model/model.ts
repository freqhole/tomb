// reference model of the device authority rule v1 (AUTH-DESIGN). not production code, not exported.
// ops are abstract (no crypto): the model decides which ops count and what each key's status is.
//
// everything is defined by induction over the causal order. the only global notion is concurrency (neither op is
// an ancestor of the other); nothing is ever voided because of it, ops only lose standing.

export type Kind = "genesis" | "add" | "remove" | "restore" | "retire";
export type Status = "absent" | "active" | "suspended" | "removed";

export interface Op {
  readonly id: string;
  readonly kind: Kind;
  readonly by: number;
  readonly key: number;
  readonly deps: readonly string[];
  /** replay rules version the op needs; omitted for version 1. */
  readonly rules?: number;
}

export const RULES = 1;

/** an op needing newer rules was signed by a live key: the replica refuses to derive (frozen, read only). */
export class RulesTooNew extends Error {}

export interface Variant {
  /** if every key would end removed, the targets of the last removals are suspended instead (P4). */
  readonly emptyFallback: boolean;
}
export const V1: Variant = { emptyFallback: true };

export type Statuses = ReadonlyMap<number, Status>;

export interface Derived {
  readonly rules: number;
  readonly status: Statuses;
  readonly retired: boolean;
  /** ops that count: valid in their own causal view. */
  readonly valid: ReadonlySet<string>;
}

export const statusOf = (s: Statuses, key: number): Status => s.get(key) ?? "absent";

/** the device set as a pure function of an op set; input order, duplicates and ops with missing deps are irrelevant. */
export function derive(input: readonly Op[], variant: Variant = V1, identity = 0): Derived {
  const all = new Map<string, Op>();
  for (const op of input) if (!all.has(op.id)) all.set(op.id, op);

  // ops needing newer rules are held back with everything that depends on them.
  const held = [...all.values()].filter((op) => (op.rules ?? RULES) > RULES);
  // causal order (ancestors first); the tie order by id is only a visiting order, it never decides anything.
  const order: Op[] = [];
  const placed = new Set<string>();
  for (let progress = true; progress;) {
    progress = false;
    for (const id of [...all.keys()].sort()) {
      const op = all.get(id)!;
      if (placed.has(id) || (op.rules ?? RULES) > RULES || !op.deps.every((d) => placed.has(d))) continue;
      placed.add(id);
      order.push(op);
      progress = true;
    }
  }
  // the identity is an input (its name is the genesis key); a genesis op for it is any op that names that key. several
  // such ops are equivalent (same key, nothing but labels differ): none is "the" genesis, so ids decide nothing.
  const root = identity;
  if (!order.some((op) => op.kind === "genesis" && op.key === root)) return { rules: RULES, status: new Map(), valid: new Set(), retired: false };

  const past = new Map<string, Set<string>>(); // strict ancestors
  const view = new Map<string, Statuses>(); // what each op saw: statuses derived from its ancestors alone
  const valid = new Set<string>();
  const concurrent = (a: Op, b: Op) => a.id !== b.id && !past.get(a.id)!.has(b.id) && !past.get(b.id)!.has(a.id);

  /** statuses of a causally closed set of ops. */
  function replay(members: readonly Op[]) {
    const ops = members.filter((op) => valid.has(op.id));
    const removals = ops.filter((op) => op.kind === "remove");

    // standing: the signer is a legitimate device at the op (genesis, or added by an op that itself had standing,
    // or restored by one: a resolver vouches) and no removal of the signer is concurrent with the op. concurrent means
    // the op neither saw it nor was seen by it, so the signer cannot be told apart from a thief with stale deps.
    // one exception: a key removing itself needs no standing (every concurrent version of that op says the same).
    const standing = new Set<string>();
    for (const op of ops) {
      const selfRemoval = op.kind === "remove" && op.key === op.by;
      const hit = !selfRemoval && removals.some((r) => r.key === op.by && concurrent(r, op));
      const legit = op.by === root || ops.some((a) => (a.kind === "add" || a.kind === "restore") &&
        a.key === op.by && past.get(op.id)!.has(a.id) && standing.has(a.id));
      if (legit && !hit) standing.add(op.id);
    }

    const result = new Map<number, Status>();
    const keys = new Set(ops.filter((op) => op.kind === "add" || op.kind === "genesis").map((op) => op.key));
    for (const key of keys) {
      // a removal with standing removes. any other removal of the key, and an add without standing, only suspend.
      if (removals.some((r) => r.key === key && standing.has(r.id))) { result.set(key, "removed"); continue; }
      const causes = new Map<string, Op>();
      for (const r of removals) if (r.key === key) causes.set(r.id, r);
      const adds = ops.filter((op) => op.kind === "add" && op.key === key);
      if (key !== root && !adds.some((a) => standing.has(a.id))) {
        for (const a of adds) {
          causes.set(a.id, a);
          for (const r of removals) if (r.key === a.by && concurrent(r, a)) causes.set(r.id, r);
        }
      }
      // a restore with standing that has every cause in its own past (it saw the whole dispute) resolves it.
      const resolved = ops.some((q) => q.kind === "restore" && q.key === key && standing.has(q.id) &&
        [...causes.values()].every((c) => past.get(q.id)!.has(c.id)));
      result.set(key, causes.size === 0 || resolved ? "active" : "suspended");
    }

    if (variant.emptyFallback && ![...result.values()].some((s) => s === "active" || s === "suspended")) {
      // only concurrent removals can empty the set (each was valid alone): freeze their targets instead.
      const effective = removals.filter((r) => standing.has(r.id));
      for (const r of effective) {
        if (!effective.some((o) => past.get(o.id)!.has(r.id))) result.set(r.key, "suspended");
      }
    }
    return { status: result, retired: ops.some((op) => op.kind === "retire" && standing.has(op.id)) };
  }

  for (const op of order) {
    past.set(op.id, new Set(op.deps.flatMap((d) => [d, ...past.get(d)!])));
    const { status: seen } = replay(order.filter((o) => past.get(op.id)!.has(o.id)));
    view.set(op.id, seen);
    if (isValid(op, seen, root)) valid.add(op.id);
  }

  const { status, retired } = replay(order);
  for (const op of held) {
    const s = statusOf(status, op.by);
    if (s === "active" || s === "suspended") throw new RulesTooNew();
  }
  return { rules: RULES, status, valid, retired };
}

/** valid in its own view: who may sign what, never re-add a key, never remove the last active key. */
function isValid(op: Op, seen: Statuses, root: number): boolean {
  if (op.kind === "genesis") return op.deps.length === 0 && op.key === root && op.by === op.key;
  if (op.deps.length === 0 || statusOf(seen, op.by) !== "active") return false;
  const target = statusOf(seen, op.key);
  switch (op.kind) {
    case "retire": return op.key === root;
    case "add": return target === "absent";
    case "restore": return target === "suspended";
    case "remove":
      return (target === "active" || target === "suspended") &&
        [...seen].some(([key, s]) => s === "active" && key !== op.key);
  }
}

export function describe(d: Derived, keyCount = 3): string {
  return Array.from({ length: keyCount }, (_, k) => `${k}:${statusOf(d.status, k)}`).join(" ");
}
