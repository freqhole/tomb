// reference model of the group log rules (GROUP-LOG-SPEC). not production code.
// ops are abstract (no crypto). the group's state is a pure function of the set of ops.

export const NONE = 0, MEMBER = 1, ADMIN = 2, OWNER = 3;
export const ROLE = ["-", "member", "admin", "owner"] as const;

export interface Op {
  readonly kind: "create" | "add" | "role" | "remove" | "leave";
  readonly by: number;
  readonly on: number;
  /** for `role`. */
  readonly role?: number;
  /** indexes of earlier ops. */
  readonly deps: readonly number[];
}

export interface Rank { readonly role: number; readonly depth: number }

export interface Variant {
  /** who may change whom: a strictly higher rank, or any admin for any admin ("flat"). */
  readonly flat?: "both-apply" | "senior-wins";
}

const nobody: Rank = { role: NONE, depth: 0 };
export const outranks = (a: Rank, b: Rank) => a.role > b.role || (a.role === b.role && a.depth < b.depth);
/** whether an actor may remove or change a target: higher rank, and only owners touch admins and owners. */
export const mayActOn = (actor: Rank, target: Rank) => outranks(actor, target) && (target.role <= MEMBER || actor.role === OWNER);
const self = (o: Op) => o.kind === "leave" || (o.kind === "role" && o.by === o.on);

export interface Resolved {
  readonly state: readonly Rank[];
  /** indexes of the ops that count. */
  readonly effective: ReadonlySet<number>;
}

export class Log {
  readonly ops: readonly Op[];
  readonly people: number;
  readonly variant: Variant;
  readonly past: number[] = [];
  readonly depth: number[] = [];
  private readonly memo = new Map<number, Resolved>();

  constructor(ops: readonly Op[], people: number, variant: Variant = {}) {
    this.ops = ops;
    this.people = people;
    this.variant = variant;
    ops.forEach((o, i) => {
      this.past[i] = o.deps.reduce((set, d) => set | this.past[d] | (1 << d), 0);
      this.depth[i] = o.deps.reduce((max, d) => Math.max(max, this.depth[d] + 1), 0);
    });
  }

  concurrent(a: number, b: number) {
    return a !== b && !(this.past[a] & (1 << b)) && !(this.past[b] & (1 << a));
  }

  /** the role the actor needs for this op, against the target as it was seen. */
  private need(o: Op, target: Rank) {
    if (self(o)) return MEMBER;
    if (o.kind === "role") return this.variant.flat ? ADMIN : OWNER;
    return o.kind === "remove" && target.role > MEMBER && !this.variant.flat ? OWNER : ADMIN;
  }

  /** what an actor could do with what it had seen. */
  permitted(seen: readonly Rank[], i: number): boolean {
    const o = this.ops[i];
    const actor = seen[o.by];
    const target = seen[o.on];
    if (o.kind === "create") return true;
    if (actor.role < this.need(o, target)) return false;
    if (o.kind === "add") return target.role === NONE;
    if (target.role === NONE) return false;
    const lastOwner = actor.role === OWNER && seen.filter((r) => r.role === OWNER).length === 1;
    if (o.kind === "leave") return !lastOwner;
    if (self(o)) return o.role! < actor.role && !lastOwner;
    if (this.variant.flat) return o.kind === "remove" || o.role !== target.role;
    if (!outranks(actor, target)) return false;
    return o.kind === "remove" || (o.role !== target.role && outranks(actor, { role: o.role!, depth: this.depth[i] }));
  }

  private after(i: number): number {
    const o = this.ops[i];
    return o.kind === "remove" || o.kind === "leave" ? NONE : o.kind === "role" ? o.role! : o.kind === "add" ? MEMBER : OWNER;
  }

  /**
   * per person: the highest grant, after applying to each grant every removal and demotion it did
   * not come after. a removal caps at none, a demotion at its new role; nothing else is state.
   */
  private stateOf(set: readonly number[]): Rank[] {
    return Array.from({ length: this.people }, (_, p) => {
      const mine = set.filter((i) => this.ops[i].on === p);
      const caps = mine.filter((i) => this.lowers(i));
      let best = nobody;
      for (const i of mine) {
        if (caps.includes(i)) continue;
        const role = caps.reduce((low, c) => (this.past[i] & (1 << c) ? low : Math.min(low, this.after(c))), this.after(i));
        const next = { role, depth: this.depth[i] };
        if (role > NONE && outranks(next, best)) best = next;
      }
      return best;
    });
  }

  /** whether op `j` removes its target or gives it a lower role than it had when `j` was signed. */
  private lowers(j: number): boolean {
    const o = this.ops[j];
    if (o.kind === "remove" || o.kind === "leave") return true;
    return o.kind === "role" && o.role! < this.resolve(this.past[j]).state[o.on].role;
  }

  /** whether op `i` counts, given the ops already known to count. */
  counts(i: number, effective: readonly number[]): boolean {
    const o = this.ops[i];
    if (o.kind === "create" || self(o)) return true;
    const held = this.stateOf(effective.filter((j) => this.past[i] & (1 << j)));
    if (held[o.by].role < this.need(o, held[o.on])) return false;
    const actor = held[o.by];
    // the rank over the target must hold among the ops that count, not only as the author saw it
    if (!this.variant.flat && o.kind !== "add" && !mayActOn(actor, held[o.on])) return false;
    for (const j of effective) {
      if (!this.concurrent(i, j)) continue;
      const other = this.ops[j];
      // nothing signed without having seen your own removal or demotion counts
      if (other.on === o.by && this.lowers(j)) return false;
      // nobody acts on someone raised to their own level meanwhile
      if (!this.variant.flat && o.kind !== "add" && other.on === o.on && (other.kind === "role" || other.kind === "add") &&
          !mayActOn(actor, { role: this.after(j), depth: this.depth[j] })) return false;
    }
    return true;
  }

  /** the state of a causally closed set of ops, as a bit mask over the op indexes. */
  resolve(mask: number): Resolved {
    let found = this.memo.get(mask);
    if (found) return found;
    const valid: { i: number; actor: Rank }[] = [];
    this.ops.forEach((o, i) => {
      if (!(mask & (1 << i))) return;
      if (o.kind === "create") return void valid.push({ i, actor: { role: OWNER + 1, depth: 0 } });
      const seen = this.resolve(this.past[i]);
      if (this.permitted(seen.state, i)) valid.push({ i, actor: seen.state[o.by] });
    });
    let effective = valid.filter(({ i }) => self(this.ops[i])).map(({ i }) => i);
    const rest = valid.filter(({ i }) => !self(this.ops[i]));
    if (!this.variant.flat) {
      // highest first, by the rank the counted ops give the actor: nobody lower can touch anybody
      // higher, so a rank is final by the time it is the highest left
      const waiting = new Set(rest.map(({ i }) => i));
      while (waiting.size) {
        let next = -1;
        let top = nobody;
        for (const i of waiting) {
          const by = this.ops[i].by;
          const held = this.ops[i].kind === "create" ? { role: OWNER + 1, depth: 0 }
            : this.stateOf(effective.filter((j) => this.past[i] & (1 << j)))[by];
          if (next < 0 || outranks(held, top)) [next, top] = [i, held];
        }
        waiting.delete(next);
        if (this.counts(next, effective)) effective.push(next);
      }
    } else {
      rest.sort((a, b) => b.actor.role - a.actor.role || a.actor.depth - b.actor.depth);
      effective = this.flat(effective, rest);
    }
    found = { state: this.stateOf(effective), effective: new Set(effective) };
    this.memo.set(mask, found);
    return found;
  }

  /**
   * the two flat alternatives, for comparison: any admin changes any admin. `both-apply`: a
   * concurrent removal never voids a removal. `senior-wins`: seniors are decided first.
   */
  private flat(start: number[], rest: readonly { i: number; actor: Rank }[]): number[] {
    const effective = [...start];
    for (const { i } of rest) {
      const o = this.ops[i];
      const removal = o.kind === "remove";
      const held = this.stateOf(effective.filter((j) => this.past[i] & (1 << j)));
      if (held[o.by].role < ADMIN && o.kind !== "create") continue;
      const hit = effective.some((j) => this.concurrent(i, j) && this.ops[j].on === o.by && this.after(j) < ADMIN &&
        !(this.variant.flat === "both-apply" && removal));
      if (!hit) effective.push(i);
    }
    return effective;
  }
}
