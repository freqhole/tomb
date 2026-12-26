import type { DeviceOp, IdentityRef } from "../../../devices/ops.js";
import type { Clock } from "../../ports.js";

export const STRANGER_AUTHORITY_LIMITS = { identities: 256, ops: 64, ttlMs: 10 * 60_000 } as const;
export type StrangerAuthorityLimits = { readonly [K in keyof typeof STRANGER_AUTHORITY_LIMITS]: number };

/**
 * proven device ops of identities that are not friends, held in memory only so throwaway identities
 * cannot grow the device op store. an entry lives for `ttlMs` from when it was first held; the
 * oldest entry is evicted when a new identity would pass the limit.
 */
export function createStrangerAuthority(clock: Clock, limits: StrangerAuthorityLimits = STRANGER_AUTHORITY_LIMITS) {
  const entries = new Map<IdentityRef, { readonly at: number; ops: readonly DeviceOp[] }>();

  function live(ref: IdentityRef) {
    const entry = entries.get(ref);
    if (entry !== undefined && clock.now() - entry.at >= limits.ttlMs) entries.delete(ref);
    return entries.get(ref);
  }

  return {
    list: (ref: IdentityRef): readonly DeviceOp[] => live(ref)?.ops ?? [],
    /** false when the ops would pass the per-identity limit; nothing is held then. */
    hold(ref: IdentityRef, ops: readonly DeviceOp[]): boolean {
      const entry = live(ref);
      const held = new Set(entry?.ops.map(({ id }) => id));
      const next = [...entry?.ops ?? [], ...ops.filter(({ id }) => !held.has(id))];
      if (next.length > limits.ops) return false;
      if (entry !== undefined) {
        entry.ops = next;
        return true;
      }
      for (const [oldest] of entries) {
        if (entries.size < limits.identities) break;
        entries.delete(oldest);
      }
      entries.set(ref, { at: clock.now(), ops: next });
      return true;
    },
    take(ref: IdentityRef): readonly DeviceOp[] {
      const ops = live(ref)?.ops ?? [];
      entries.delete(ref);
      return ops;
    },
    size: () => entries.size,
  };
}
