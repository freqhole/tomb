import type { UnixMillis } from "../social/core/primitives.js";
import {
  boundLocator, checkBinding, checkRelayPut, heldExpiry, oldestFirst, replaces, tallyRelayHeld,
} from "./policy.js";
import type {
  RelayItem, RelayPolicy, RelayPutResult, RelayRefusal, RelaySlotBinding, RelayStore, RelayTarget,
} from "./ports.js";

const itemKey = (target: RelayTarget, id: string) => `${target} ${id}`;
const slotKey = (kind: string, locator: string) => `${kind} ${locator}`;

/** a relay store in a map; for tests and peers that keep nothing across restarts. */
export function createMemoryRelayStore(): RelayStore {
  const items = new Map<string, RelayItem>();
  const slots = new Map<string, RelaySlotBinding>();

  function put(item: RelayItem, policy: RelayPolicy, proof: RelayRefusal | undefined, anySender: boolean) {
    const result = checkRelayPut(item, policy, tallyRelayHeld(items.values(), item, anySender), proof);
    if (result.kind === "stored") {
      for (const [key, held] of items) if (replaces(item, held, anySender)) items.delete(key);
      items.set(itemKey(item.target, item.id), { ...item, expiresAt: heldExpiry(item, policy) });
    }
    return result;
  }

  /** deletes the matching items, then every binding whose last item went with them. */
  function remove(gone: (held: RelayItem) => boolean): RelayItem[] {
    const removed: RelayItem[] = [];
    for (const [key, held] of items) {
      if (gone(held)) {
        items.delete(key);
        removed.push(held);
      }
    }
    for (const [key, { kind, locator }] of slots) {
      if (![...items.values()].some((held) => held.kind === kind && held.target === locator)) slots.delete(key);
    }
    return removed;
  }

  const heldFor = (target: RelayTarget) =>
    [...items.values()].filter((held) => held.target === target).sort(oldestFirst);
  const sweep = (now: UnixMillis) => remove((held) => held.expiresAt <= now).map(({ id }) => id);

  return {
    put: async (item, policy) => put(item, policy, undefined, false),
    forTarget: async (target, limit) => heldFor(target).slice(0, Math.max(limit, 0)),
    get: async (target, ids) => heldFor(target).filter((held) => ids.includes(held.id)),
    async list(target, after, limit) {
      const held = heldFor(target);
      const start = held.findIndex((item) => item.id === after) + 1;
      return held.slice(start, start + Math.max(limit, 0));
    },
    async remove(target, ids) {
      remove((held) => held.target === target && ids.includes(held.id));
    },
    retract: async (handedBy, ids) => remove((held) => held.handedBy === handedBy && ids.includes(held.id)).length,
    purge: async ({ target, handedBy }) =>
      remove((held) => held.target === target && (handedBy === undefined || held.handedBy === handedBy)).length,
    expire: async (now) => sweep(now).length,
    expireIds: async (now) => sweep(now),
    async bindAndPut(item, proof, policy): Promise<RelayPutResult> {
      const locator = boundLocator(item);
      const key = slotKey(item.kind, locator);
      const binding = checkBinding(slots.get(key), proof, item, policy);
      const result = put(item, policy, "refused" in binding ? binding.refused : undefined, true);
      if (result.kind === "stored" && "writePub" in binding) {
        slots.set(key, { kind: item.kind, locator, writePub: binding.writePub, seq: proof.seq, updatedAt: item.receivedAt });
      }
      return result;
    },
    slot: async (kind, locator) => slots.get(slotKey(kind, locator)),
  };
}
