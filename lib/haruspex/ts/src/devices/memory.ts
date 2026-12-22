import type { DeviceOp, DeviceOpStore } from "./ops.js";
import { checkDeviceOpBatch } from "./store.js";

export function createMemoryDeviceOpStore(): DeviceOpStore {
  const held = new Map<string, DeviceOp>();
  const listeners = new Set<Parameters<NonNullable<DeviceOpStore["subscribe"]>>[0]>();
  return {
    async put(identity, ops) {
      checkDeviceOpBatch(identity, ops);
      const before = held.size;
      for (const op of ops) {
        if (!held.has(op.id)) held.set(op.id, structuredClone(op));
      }
      if (before !== held.size) for (const listener of listeners) listener(identity);
    },
    async list(identity) {
      return [...held.values()].filter((op) => op.statement.identity === identity)
        .sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id)).map((op) => structuredClone(op));
    },
    async identities() {
      return [...new Set(Array.from(held.values(), (op) => op.statement.identity))].sort();
    },
    subscribe(changed) {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
  };
}
