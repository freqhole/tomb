import { replayAuthority } from "../../../devices/authority.js";
import type { DeviceOp, DeviceOptions, DeviceSet, IdentityRef } from "../../../devices/ops.js";
import { resolveSender } from "../../../devices/resolve.js";
import type { PeerKey } from "../../../identity/index.js";
import type { SocialSnapshot } from "../../../social/core/contracts.js";
import { liveEdge } from "../../../social/friend/edge.js";

export function isFriend(status: string | undefined): boolean {
  return status === "accepted" || status === "allowed";
}

export function createDeviceDirectory(view: { read(peers: readonly PeerKey[]): Promise<SocialSnapshot> }, options: DeviceOptions) {
  const { identity, ops } = options;
  const index = new Map<IdentityRef, { ids: ReadonlySet<string>; set: DeviceSet }>();
  const pending = new Map<IdentityRef, Promise<unknown>>();

  async function serialize<T>(ref: IdentityRef, work: () => Promise<T>): Promise<T> {
    const next = (pending.get(ref) ?? Promise.resolve()).then(work, work);
    pending.set(ref, next);
    try {
      return await next;
    } finally {
      if (pending.get(ref) === next) pending.delete(ref);
    }
  }

  async function replayHeld(ref: IdentityRef, held: readonly DeviceOp[]): Promise<DeviceSet | undefined> {
    if (!held.length) return;
    const cached = index.get(ref);
    if (cached?.ids.size === held.length && held.every(({ id }) => cached.ids.has(id))) return cached.set;
    const replayed = await replayAuthority(ref, held, [], options);
    if (!replayed) throw new Error("stored device history does not prove its identity");
    index.set(ref, { ids: new Set(held.map(({ id }) => id)), set: replayed.set });
    return replayed.set;
  }

  const setFor = async (ref: IdentityRef) => replayHeld(ref, await ops.list(ref));

  return {
    setFor,
    async active(ref: IdentityRef): Promise<readonly PeerKey[]> {
      const set = await setFor(ref);
      if (set === undefined) return [ref];
      const keys = set.devices.filter(({ status }) => status === "active").map(({ key }) => key);
      return keys.includes(ref) ? [ref, ...keys.filter((key) => key !== ref)] : keys;
    },
    async ownHistory() {
      const held = await ops.list(identity);
      const set = await replayHeld(identity, held);
      const rejected = new Set(set?.rejected.map(({ id }) => id));
      return { set, ops: held.filter(({ id }) => !rejected.has(id)) };
    },
    async resolve(device: PeerKey) {
      const refs = (await ops.identities()).filter((ref) => ref !== identity);
      const snapshot = await view.read([...refs, device]);
      const sets = await Promise.all(refs.filter((ref) => isFriend(liveEdge(snapshot, ref)?.status)).map(setFor));
      const known = sets.filter((set) => set !== undefined);
      const result = resolveSender(device, identity, await setFor(identity), known);
      if (result.kind !== "unknown") return result;
      return isFriend(liveEdge(snapshot, device)?.status) &&
        !known.some((set) => set.identity === device || set.devices.some(({ key }) => key === device))
        ? { kind: "friend", identity: device } as const : result;
    },
    serialize,
    learn: (ref: IdentityRef, carried: readonly DeviceOp[], authenticate?: PeerKey) => serialize(ref, async () => {
      if (!carried.length) return false;
      const held = await ops.list(ref);
      const before = await replayHeld(ref, held);
      const status = before?.devices.find(({ key }) => key === authenticate)?.status;
      if (status === "removed") return false;
      const replayed = await replayAuthority(ref, held, carried, options);
      if (!replayed || (authenticate !== undefined && status !== "active" &&
          !replayed.set.devices.some(({ key, status }) => key === authenticate && status === "active"))) return false;
      if (replayed.proved.length) await ops.put(ref, replayed.proved);
      return true;
    }),
  };
}
