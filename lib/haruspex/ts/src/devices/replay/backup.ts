// which recovery with a backup key stands (spec rule 4). backup keys are decided one at a time in
// replay order of their first arm; each decision reads only ops outside the key's own recovery
// lines, so nothing a line signs votes on its own recovery.

import type { BackupKeyEntry, DeviceEntry, IdentityRef } from "../ops.js";
import { concurrent, saw, understood, view, type Event, type Preview } from "./view.js";

const INTRODUCING = ["add_key", "recover_key"];
/** the kinds `reuse` reads; new members of other kinds leave every step as it was. */
const RULE_FOUR = ["add_backup_key", "recover_key", "remove_key", "identity_retired"];

/** keys all of whose introductions in `pool` are signed by keys already in the set, from `start`. */
function closure(pool: readonly Event[], start: Iterable<IdentityRef>): Set<IdentityRef> {
  const keys = new Set(start);
  if (!keys.size) return keys;
  const signers = new Map<IdentityRef, IdentityRef[]>();
  for (const { statement: { kind, key, by } } of pool) {
    if (INTRODUCING.includes(kind)) signers.set(key, [...signers.get(key) ?? [], by]);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const [key, by] of signers) {
      if (!keys.has(key) && by.every((signer) => keys.has(signer))) {
        keys.add(key);
        grew = true;
      }
    }
  }
  return keys;
}

const recoveriesBy = (pool: readonly Event[], backup: ReadonlySet<IdentityRef>) =>
  pool.filter(({ statement: { kind, by } }) => kind === "recover_key" && backup.has(by));

/** the recoveries by `backup` and every op signed by a key of their lines. */
function lineOps(pool: readonly Event[], backup: ReadonlySet<IdentityRef>): Set<Event> {
  const keys = closure(pool, recoveriesBy(pool, backup).map(({ statement }) => statement.key));
  return new Set(pool.filter(({ statement: { kind, by } }) => keys.has(by) || (kind === "recover_key" && backup.has(by))));
}

interface Step {
  readonly entry: BackupKeyEntry;
  readonly winner?: Event;
  readonly losers: readonly Event[];
}

/** the per-key decisions over a set of members, whose indexes `mask` holds. */
export interface Steps {
  readonly mask: Uint32Array;
  readonly steps: readonly Step[];
  readonly entries: ReadonlyMap<IdentityRef, BackupKeyEntry>;
  readonly forced: ReadonlySet<Event>;
  /** keys of recovery lines that don't stand; listed as suspended `unvouched_add`, never restorable. */
  readonly dead: ReadonlySet<IdentityRef>;
  /** members minus losing recoveries and ops by dead keys. */
  readonly counted: readonly Event[];
  /** the last key's view when it read every counted member: then it is the final view too. */
  readonly final?: ReturnType<typeof view>;
}

export interface Decision extends Steps {
  readonly statuses: Map<IdentityRef, Pick<DeviceEntry, "status" | "reason">>;
  readonly standing: Set<Event>;
}

function judge(
  root: IdentityRef, pool: readonly Event[], armed: readonly Event[], later: ReadonlySet<IdentityRef>,
  forced: ReadonlySet<Event>, preview?: Preview,
): Step & { whole?: ReturnType<typeof view> } {
  const { key, by: addedBy, at: addedAt } = armed[0].statement;
  const own = lineOps(pool, new Set([key]));
  const others = lineOps(pool, later);
  const seen = view(root, pool.filter((event) => !own.has(event) && !others.has(event)), preview, forced);
  const { standing } = seen;
  const armStands = armed.some((arm) => standing.has(arm));
  const ends = [...standing].filter(({ statement: { kind, key: target }, index: at }) =>
    (kind === "remove_key" && target === key) ||
    (kind === "add_backup_key" && target !== key && !armed.some(({ past }) => saw(past, at))));
  const retirements = [...standing].filter(({ statement }) => statement.kind === "identity_retired");
  const recoveries = recoveriesBy(pool, new Set([key]));
  const winner = armStands ? lowest(recoveries
    .filter((recovery) => ![...ends, ...retirements].some((end) => concurrent(end, recovery)))) : undefined;
  return {
    winner, losers: recoveries.filter((recovery) => recovery !== winner),
    entry: { key, addedBy, addedAt, ...winner ? { status: "used", recovered: winner.statement.key }
      : !armStands || ends.length || recoveries.length ? { status: "removed" } : { status: "armed" } },
    ...own.size || others.size ? {} : { whole: seen },
  };
}

const lowest = (events: readonly Event[]) =>
  events.reduce<Event | undefined>((low, next) => low === undefined || next.id < low.id ? next : low, undefined);

/**
 * the new members when every one of them saw all of `prior`'s members. then nothing new is
 * concurrent with an old member, so old standing holds and an old step stays right unless `reuse`
 * says otherwise; this is the cache along the replay order that keeps rule 4 near one view per op.
 */
function extension(prior: Steps | undefined, members: readonly Event[], mask: Uint32Array): Event[] | undefined {
  if (!prior || prior.mask.some((word, at) => (word & ~(mask[at] ?? 0)) !== 0)) return;
  const fresh = members.filter(({ index }) => !saw(prior.mask, index));
  return fresh.every(({ past }) => prior.mask.every((word, at) => (word & ~past[at]) === 0)) ? fresh : undefined;
}

function reuse(old: Step, fresh: readonly Event[]): Step | undefined {
  const { key } = old.entry;
  const recoveries = recoveriesBy(fresh, new Set([key]));
  const touched = fresh.some(({ statement: s }) => s.kind === "add_backup_key" && s.key === key);
  if (old.entry.status !== "armed") return touched || recoveries.length ? undefined : old;
  if (fresh.some(({ statement: s }) => s.kind === "identity_retired" || s.kind === "add_backup_key" ||
      (s.kind === "remove_key" && s.key === key))) return;
  const winner = lowest(recoveries);
  return winner ? {
    winner, losers: recoveries.filter((recovery) => recovery !== winner),
    entry: { ...old.entry, status: "used", recovered: winner.statement.key },
  } : old;
}

/** decides every backup key; `prior` (an earlier `steps` result) lets unchanged keys skip their view. */
export function steps(root: IdentityRef, members: readonly Event[], preview?: Preview, prior?: Steps): Steps {
  members = members.filter((event) => understood(event.statement, preview));
  const mask = new Uint32Array(members[0]?.past.length ?? 0);
  for (const { index } of members) mask[index >>> 5] |= 1 << (index & 31);
  const fresh = extension(prior, members, mask);
  if (fresh?.length === 0) return prior!;
  if (fresh && !prior!.dead.size && !fresh.some(({ statement: { kind } }) => RULE_FOUR.includes(kind))) {
    return { ...prior!, mask, counted: members, final: undefined };
  }
  const arms = members.filter(({ statement }) => statement.kind === "add_backup_key");
  const order = [...new Set(arms.map(({ statement }) => statement.key))];
  const cached = new Map(fresh ? prior!.steps.map((step) => [step.entry.key, step]) : []);
  const excluded = new Set<Event>();
  const forced = new Set<Event>();
  const dead = new Set<IdentityRef>();
  const decided: Step[] = [];
  let final: Steps["final"];
  order.forEach((key, index) => {
    const pool = excluded.size ? members.filter((event) => !excluded.has(event)) : members;
    const old = cached.get(key);
    let step = old && reuse(old, fresh!);
    if (!step) {
      const { whole, ...judged } = judge(root, pool,
        arms.filter(({ statement }) => statement.key === key), new Set(order.slice(index + 1)), forced, preview);
      if (index === order.length - 1) final = whole;
      step = judged;
    }
    decided.push(step);
    if (step.winner) forced.add(step.winner);
    if (!step.losers.length) return;
    const lost = closure(pool, step.losers.map(({ statement }) => statement.key));
    for (const keyOf of lost) dead.add(keyOf);
    for (const event of pool) if (step.losers.includes(event) || lost.has(event.statement.by)) excluded.add(event);
  });
  const entries = new Map(decided.map(({ entry }) => [entry.key, entry]));
  const counted = excluded.size ? members.filter((event) => !excluded.has(event)) : members;
  return { mask, steps: decided, entries, forced, dead, counted, final };
}

export function decide(root: IdentityRef, members: readonly Event[], preview?: Preview, prior?: Steps): Decision {
  const decided = steps(root, members, preview, prior);
  const { statuses, standing } = decided.final ?? view(root, decided.counted, preview, decided.forced);
  // a shared final view already holds the same dead keys, so adding them again changes nothing
  for (const key of decided.dead) if (!statuses.has(key)) statuses.set(key, { status: "suspended", reason: "unvouched_add" });
  return { ...decided, statuses, standing };
}
