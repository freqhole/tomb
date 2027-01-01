import type { DeviceEntry, DeviceOpStatement, IdentityRef } from "../ops.js";
import { understoodDeviceOp } from "../statement.js";
import { parsePeerKey } from "../../identity/foundation/peer-key.js";

export interface Preview {
  readonly id: string;
  readonly signers: readonly IdentityRef[];
}

/** recognized only by the format verifier; live replay treats both as unknown. */
export function successionAnchor(statement: DeviceOpStatement): { id: string; target?: IdentityRef } | undefined {
  const { kind } = statement;
  if (kind !== "succeeded_by" && kind !== "absorbs") return;
  const { identity, kind: _kind, key, by: _by, deps: _deps, at: _at, rules, succession: id, ...extra } = statement;
  if (typeof id !== "string" || id.length !== 64 || !/^[0-9a-f]{64}$/.test(id)) return;
  if (kind === "absorbs" && rules === undefined && key !== identity && Object.keys(extra).length === 0) return { id };
  if (kind === "succeeded_by" && rules === 2 && key === identity && Object.keys(extra).length === 1 &&
      typeof extra.target === "string") {
    const target = parsePeerKey(extra.target);
    if (target.ok && target.peer_key === extra.target && target.peer_key !== identity) return { id, target: target.peer_key };
  }
}

export const understood = (statement: DeviceOpStatement, preview?: Preview): boolean =>
  understoodDeviceOp(statement) || (preview !== undefined && successionAnchor(statement) !== undefined);

export interface Event {
  readonly id: string;
  readonly index: number;
  readonly statement: DeviceOpStatement;
  readonly past: Uint32Array;
}

export const saw = (past: Uint32Array, index: number): boolean =>
  (past[index >>> 5] & (1 << (index & 31))) !== 0;

export const concurrent = (a: Event, b: Event): boolean =>
  a !== b && !saw(a.past, b.index) && !saw(b.past, a.index);

export function group(map: Map<IdentityRef, Event[]>, key: IdentityRef, event: Event) {
  const events = map.get(key);
  if (events) events.push(event);
  else map.set(key, [event]);
}

/**
 * members are valid events in causal order; standing must be recomputed for each view. a recovery
 * stands only when `forced` holds it: which one stands is decided by `decide` in backup.ts.
 */
export function view(root: IdentityRef, members: readonly Event[], preview?: Preview, forced?: ReadonlySet<Event>) {
  members = members.filter((event) => understood(event.statement, preview));
  const adds = new Map<IdentityRef, Event[]>();
  const removals = new Map<IdentityRef, Event[]>();
  const vouchers = new Map<IdentityRef, Event[]>();
  for (const event of members) {
    const { kind, key } = event.statement;
    if (kind === "remove_key") group(removals, key, event);
    if (kind === "genesis" || kind === "add_key" || kind === "recover_key") group(adds, key, event);
  }

  const standing = new Set<Event>();
  for (const event of members) {
    const { kind, by, key } = event.statement;
    if (kind === "recover_key") {
      if (forced?.has(event)) {
        standing.add(event);
        group(vouchers, key, event);
      }
      continue;
    }
    if (by !== root && !vouchers.get(by)?.some((q) => saw(event.past, q.index))) continue;
    const removed = (signer: IdentityRef) => removals.get(signer)?.some((r) => concurrent(r, event));
    if (!(kind === "remove_key" && by === key) && removed(by)) continue;
    if (preview) {
      const anchor = successionAnchor(event.statement);
      if (anchor?.target && anchor.id === preview.id && preview.signers.some(removed)) continue;
    }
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
