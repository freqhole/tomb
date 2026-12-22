import type { DeviceOp, DeviceOpStore } from "./ops.js";
import { checkDeviceOpBatch } from "./store.js";

export function createMemoryDeviceOpStore(): DeviceOpStore {
  const held = new Map<string, DeviceOp>();
  return {
    async put(identity, ops) {
      checkDeviceOpBatch(identity, ops);
      for (const op of ops) {
        if (!held.has(op.id)) held.set(op.id, structuredClone(op));
      }
    },
    async list(identity) {
      return [...held.values()].filter((op) => op.statement.identity === identity)
        .sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id)).map((op) => structuredClone(op));
    },
    async identities() {
      return [...new Set(Array.from(held.values(), (op) => op.statement.identity))].sort();
    },
  };
}
