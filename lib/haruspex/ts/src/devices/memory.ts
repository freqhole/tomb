import type { DeviceOp, DeviceOpStore } from "./ops.js";
import { admitDeviceOps, DeviceOpsOverQuota } from "./store.js";

export function createMemoryDeviceOpStore(): DeviceOpStore {
  const held = new Map<string, DeviceOp>();
  const listeners = new Set<Parameters<NonNullable<DeviceOpStore["subscribe"]>>[0]>();
  let pending = Promise.resolve();
  const store: DeviceOpStore = {
    add(identity, ops, limits, verify) {
      const work = pending.then(async () => {
        const result = await admitDeviceOps(identity, await store.list(identity), ops, limits, verify);
        const before = held.size;
        for (const op of result.accepted) {
          if (!held.has(op.id)) held.set(op.id, structuredClone(op));
        }
        if (before !== held.size) for (const listener of listeners) listener(identity);
        return result;
      });
      pending = work.then(() => undefined, () => undefined);
      return work;
    },
    async put(identity, ops) {
      const { refused, invalid } = await store.add(identity, ops);
      if (refused.length) throw new DeviceOpsOverQuota(refused);
      if (invalid.length) throw new Error(`${invalid.length} invalid device operations`);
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
  return store;
}
