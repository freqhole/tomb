import type { UnixMillis } from "../social/core/primitives.js";
import { checkRelayPut, heldExpiry } from "./policy.js";
import type { RelayItem, RelayStore } from "./ports.js";

/** a relay store in a map; for tests and peers that keep nothing across restarts. */
export function createMemoryRelayStore(): RelayStore {
  const items = new Map<string, RelayItem>();
  const count = (match: (held: RelayItem) => boolean) => [...items.values()].filter(match).length;
  function sweep(now: UnixMillis): string[] {
    const expired: string[] = [];
    for (const { id, expiresAt } of items.values()) {
      if (expiresAt <= now) {
        items.delete(id);
        expired.push(id);
      }
    }
    return expired;
  }

  return {
    async put(item, policy) {
      const result = checkRelayPut(item, policy, {
        duplicate: items.has(item.id),
        total: items.size,
        fromPeer: count((held) => held.handedBy === item.handedBy),
        forTarget: count((held) => held.target === item.target),
      });
      if (result.kind === "stored") items.set(item.id, { ...item, expiresAt: heldExpiry(item, policy) });
      return result;
    },
    async forTarget(target, limit) {
      // oldest first, ties by id, as the idb index orders them.
      return [...items.values()].filter((held) => held.target === target)
        .sort((a, b) => a.receivedAt - b.receivedAt || (a.id < b.id ? -1 : 1)).slice(0, limit);
    },
    async remove(ids) {
      for (const id of ids) items.delete(id);
    },
    expire: async (now) => sweep(now).length,
    expireIds: async (now) => sweep(now),
  };
}
