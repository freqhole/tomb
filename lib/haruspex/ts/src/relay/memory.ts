import type { PeerKey } from "../identity/index.js";
import type { UnixMillis } from "../social/core/primitives.js";
import {
  boundLocator, checkAdmission, checkBinding, checkRelayPut, heldExpiry, oldestFirst, replaces, tallyRelayHeld,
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
  const slotExpiries = new Map<string, UnixMillis>();
  const gone = new Set<PeerKey>();
  const admission = new Map<string, { readonly app: string; readonly applicant: PeerKey }>();

  function expireSlot(key: string, now: UnixMillis) {
    const expiresAt = slotExpiries.get(key);
    if (expiresAt !== undefined && expiresAt <= now) {
      slots.delete(key);
      slotExpiries.delete(key);
    }
  }

  function put(item: RelayItem, policy: RelayPolicy, proof: RelayRefusal | undefined, anySender: boolean) {
    const result = checkRelayPut(item, policy, tallyRelayHeld(items.values(), item, anySender), proof);
    if (result.kind === "stored") {
      for (const [key, held] of items) if (replaces(item, held, anySender)) items.delete(key);
      items.set(itemKey(item.target, item.id), { ...item, expiresAt: heldExpiry(item, policy) });
    }
    return result;
  }

  /** deletes matching items without removing their retained bindings. */
  function remove(gone: (held: RelayItem) => boolean): RelayItem[] {
    const removed: RelayItem[] = [];
    for (const [key, held] of items) {
      if (gone(held)) {
        items.delete(key);
        removed.push(held);
      }
    }
    return removed;
  }

  const heldFor = (target: RelayTarget) =>
    [...items.values()].filter((held) => held.target === target).sort(oldestFirst);
  const sweep = (now: UnixMillis) => {
    for (const key of slotExpiries.keys()) expireSlot(key, now);
    return remove((held) => held.expiresAt <= now).map(({ id }) => id);
  };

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
    ofKinds: async (kinds, limit) =>
      [...items.values()].filter((held) => kinds.includes(held.kind)).sort(oldestFirst).slice(0, Math.max(limit, 0)),
    retract: async (handedBy, ids) => remove((held) => held.handedBy === handedBy && ids.includes(held.id)).length,
    purge: async ({ target, handedBy }) =>
      remove((held) => held.target === target && (handedBy === undefined || held.handedBy === handedBy)).length,
    async forget(device, kinds, _app) {
      gone.add(device);
      return remove((held) => held.target === device && kinds.includes(held.kind)).length;
    },
    forgotten: async (device) => gone.has(device),
    expire: async (now) => sweep(now).length,
    expireIds: async (now) => sweep(now),
    async bindAndPut(item, proof, policy): Promise<RelayPutResult> {
      const locator = boundLocator(item);
      const key = slotKey(item.kind, locator);
      expireSlot(key, item.receivedAt);
      const binding = checkBinding(slots.get(key), proof, item, policy);
      const result = put(item, policy, "refused" in binding ? binding.refused : undefined, true);
      if (result.kind === "stored" && "writePub" in binding) {
        slots.set(key, { kind: item.kind, locator, writePub: binding.writePub, seq: proof.seq, updatedAt: item.receivedAt });
        slotExpiries.set(key, heldExpiry(item, policy));
      }
      return result;
    },
    async retractSlot(kind, locator, slot, expectedWritePub, seq, now) {
      const key = slotKey(kind, locator);
      expireSlot(key, now);
      const bound = slots.get(key);
      if (bound === undefined || bound.writePub !== expectedWritePub || seq <= bound.seq) return 0;
      slots.set(key, { ...bound, seq });
      return remove((held) => held.kind === kind && held.target === locator && held.slot === slot).length;
    },
    slot: async (kind, locator) => slots.get(slotKey(kind, locator)),
    async putAdmission(item, policy, app, applicant) {
      for (const key of admission.keys()) if (!items.has(key)) admission.delete(key);
      const held = [...admission].flatMap(([key, entry]) => {
        const stored = items.get(key);
        return stored === undefined ? [] : [{ ...entry, target: stored.target, id: stored.id, expiresAt: stored.expiresAt }];
      });
      const checked = checkAdmission(held, item, app, applicant);
      if (checked !== undefined) return checked;
      const result = put(item, policy, undefined, false);
      if (result.kind === "stored") admission.set(itemKey(item.target, item.id), { app, applicant });
      return result;
    },
  };
}
