import type { AvatarStore } from "./ports.js";
import { isAvatarHash, validAvatarData } from "./value.js";

export function createMemoryAvatarStore(): AvatarStore {
  const avatars = new Map<string, string>();
  return {
    async get(hash) {
      if (!isAvatarHash(hash)) throw new Error("invalid avatar hash");
      return avatars.get(hash.toLowerCase());
    },
    async put(hash, data) {
      if (!validAvatarData(hash, data)) throw new Error("invalid avatar data");
      avatars.set(hash.toLowerCase(), data);
    },
    async delete(hash) {
      if (!isAvatarHash(hash)) throw new Error("invalid avatar hash");
      avatars.delete(hash.toLowerCase());
    },
    async keys() { return [...avatars.keys()]; },
  };
}
