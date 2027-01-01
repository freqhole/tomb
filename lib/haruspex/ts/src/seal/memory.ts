import type { SealStore } from "./store.js";

/** a seal store in a map; for tests and peers that keep nothing across restarts. */
export function createMemorySealStore(): SealStore {
  const states = new Map<string, Uint8Array>();
  return {
    load: async (device) => states.get(device)?.slice(),
    save: async (device, state) => void states.set(device, state.slice()),
    delete: async (device) => void states.delete(device),
  };
}
