import type { DeviceEntry, DeviceOpStatement, IdentityRef } from "../ops.js";
import { understoodDeviceOp } from "../statement.js";

export interface Event {
  readonly id: string;
  readonly index: number;
  readonly statement: DeviceOpStatement;
  readonly past: Uint32Array;
}

export const saw = (past: Uint32Array, index: number): boolean =>
  (past[index >>> 5] & (1 << (index & 31))) !== 0;

const concurrent = (a: Event, b: Event): boolean =>
  a !== b && !saw(a.past, b.index) && !saw(b.past, a.index);

function group(map: Map<IdentityRef, Event[]>, key: IdentityRef, event: Event) {
  const events = map.get(key);
  if (events) events.push(event);
  else map.set(key, [event]);
}

/** members are valid events in causal order; standing must be recomputed for each view. */
export function view(root: IdentityRef, members: readonly Event[]) {
  members = members.filter((event) => understoodDeviceOp(event.statement));
  const adds = new Map<IdentityRef, Event[]>();
  const removals = new Map<IdentityRef, Event[]>();
  const vouchers = new Map<IdentityRef, Event[]>();
  for (const event of members) {
    const { kind, key } = event.statement;
    if (kind === "remove_key") group(removals, key, event);
    if (kind === "genesis" || kind === "add_key") group(adds, key, event);
  }

  const standing = new Set<Event>();
  for (const event of members) {
    const { kind, by, key } = event.statement;
    if (by !== root && !vouchers.get(by)?.some((q) => saw(event.past, q.index))) continue;
    if (!(kind === "remove_key" && by === key) && removals.get(by)?.some((r) => concurrent(r, event))) continue;
    standing.add(event);
    if (kind === "add_key" || kind === "restore_key") group(vouchers, key, event);
  }

  const statuses = new Map<IdentityRef, Pick<DeviceEntry, "status" | "reason">>();
  const effective: Event[] = [];
  for (const [key, introductions] of adds) {
    const hits = removals.get(key) ?? [];
    const effectiveHits = hits.filter((r) => standing.has(r));
    if (effectiveHits.length) {
      effective.push(...effectiveHits);
      statuses.set(key, { status: "removed" });
      continue;
    }

    const unvouched = key !== root && !introductions.some((a) => standing.has(a));
    const causes = [...hits];
    if (unvouched) {
      for (const a of introductions) {
        causes.push(a);
        for (const r of removals.get(a.statement.by) ?? []) if (concurrent(r, a)) causes.push(r);
      }
    }
    const resolved = causes.length === 0 || vouchers.get(key)?.some((q) =>
      q.statement.kind === "restore_key" && causes.every((c) => saw(q.past, c.index)));
    statuses.set(key, resolved ? { status: "active" } :
      { status: "suspended", reason: unvouched && !hits.length ? "unvouched_add" : "dispute" });
  }

  if (statuses.size && [...statuses.values()].every(({ status }) => status === "removed")) {
    for (const r of effective) {
      if (!effective.some((q) => saw(q.past, r.index))) statuses.set(r.statement.key, { status: "suspended", reason: "dispute" });
    }
  }
  return { statuses, standing };
}
