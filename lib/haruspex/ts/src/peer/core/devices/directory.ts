import { replayAuthority } from "../../../devices/authority.js";
import type { DeviceOp, DeviceOptions, DeviceSet, IdentityRef } from "../../../devices/ops.js";
import { DeviceRulesTooNew, deriveDeviceSet } from "../../../devices/replay/index.js";
import { resolveSender } from "../../../devices/resolve.js";
import { createAddBackupKey, createIdentityRetired, createRemoveKey, createRestoreKey } from "../../../devices/statement.js";
import { admitDeviceOps } from "../../../devices/store.js";
import type { PeerKey } from "../../../identity/index.js";
import type { Signer } from "../../../identity/signing.js";
import type { SocialSnapshot } from "../../../social/core/contracts.js";
import { liveEdge } from "../../../social/friend/edge.js";
import type { Clock } from "../../ports.js";
import { isFriend } from "../../projections.js";
import { createStrangerAuthority } from "./stranger.js";

export { isFriend };

export type DeviceChangeResult = { readonly ok: true } | {
  readonly ok: false;
  readonly reason: "not_active" | "would_leave_no_devices" | "refused";
  readonly detail: string;
};

/** the device op store holds the own identity and friends; a stranger's proven ops wait in memory until it becomes one. */
export function createDeviceDirectory(view: {
  readonly clock: Clock;
  read(peers: readonly PeerKey[]): Promise<SocialSnapshot>;
  readSender(peer: PeerKey): Promise<SocialSnapshot>;
  emergent(code: string, detail: string, peer: PeerKey): void;
}, options: DeviceOptions) {
  const { identity, ops } = options;
  const derive = options.derive ?? ((ref: IdentityRef, history: readonly DeviceOp[]) => deriveDeviceSet(ref, history, options.verify));
  const frozen = (set: DeviceSet) => set.devices.every(({ status }) => status !== "active");
  const index = new Map<IdentityRef, { ids: ReadonlySet<string>; set: DeviceSet }>();
  const pending = new Map<IdentityRef, Promise<unknown>>();
  const strangers = createStrangerAuthority(view.clock);
  const stores = async (ref: IdentityRef) =>
    ref === identity || isFriend(liveEdge(await view.readSender(ref), ref)?.status);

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
    if (frozen(replayed.set)) {
      view.emergent("device_conflict", "a device conflict suspended all active devices", ref);
    }
    return replayed.set;
  }

  const setFor = async (ref: IdentityRef) => replayHeld(ref, await ops.list(ref));

  async function ownHistory() {
    const held = await ops.list(identity);
    const set = await replayHeld(identity, held);
    const rejected = new Set(set?.rejected.map(({ id }) => id));
    return { set, ops: held.filter(({ id }) => !rejected.has(id)) };
  }

  async function add(ref: IdentityRef, proved: readonly DeviceOp[]) {
    const result = await ops.add(ref, proved, options.limits, options.verify);
    if (result.refused.length) {
      view.emergent("device_ops_over_quota", `${result.refused.length} device operations were over quota`, ref);
    }
    return result.refused.length === 0 && result.invalid.length === 0;
  }

  return {
    setFor,
    ownHistory,
    async readOwn() {
      try {
        const history = await ownHistory();
        return { ...history, frozen: history.set !== undefined && (history.set.retired || frozen(history.set)), rulesTooNew: false };
      } catch (error) {
        if (!(error instanceof DeviceRulesTooNew)) throw error;
        return { set: undefined, ops: [], frozen: true, rulesTooNew: true };
      }
    },
    changeOwn(
      kind: "removeDevice" | "restoreDevice" | "destroyIdentity", key: PeerKey, signer: Signer,
    ): Promise<DeviceChangeResult & { removal?: DeviceOp }> {
      return serialize(identity, async () => {
        const held = await ops.list(identity);
        let set;
        try {
          set = await replayHeld(identity, held);
        } catch (error) {
          if (!(error instanceof DeviceRulesTooNew)) throw error;
          return { ok: false, reason: "not_active", detail: error.message };
        }
        if (set?.retired || !set?.devices.some((entry) => entry.key === signer.key && entry.status === "active")) {
          return { ok: false, reason: "not_active", detail: "this device is not active" };
        }
        if (kind === "destroyIdentity") {
          let heads = set.heads;
          const batch: DeviceOp[] = [];
          for (const entry of set.devices) {
            if (entry.key === signer.key || entry.status === "removed") continue;
            const op = await createRemoveKey(identity, signer, entry.key, heads, view.clock.now());
            batch.push(op);
            heads = [op.id];
          }
          batch.push(await createIdentityRetired(identity, signer, heads, view.clock.now()));
          const next = await derive(identity, [...held, ...batch]);
          const admission = await admitDeviceOps(identity, held, batch, options.limits, options.verify);
          if (!next.retired || batch.some(({ id }) => next.rejected.some(entry => entry.id === id)) ||
              admission.refused.length || admission.invalid.length || !await add(identity, batch)) {
            return { ok: false, reason: "refused", detail: "device retirement was not admitted" };
          }
          return { ok: true };
        }
        const target = set.devices.find((entry) => entry.key === key);
        const remove = kind === "removeDevice";
        if (target?.status !== "suspended" && !(remove && target?.status === "active")) {
          return { ok: false, reason: "not_active", detail: remove ? "device is not removable" : "device is not suspended" };
        }
        const op = await (remove ? createRemoveKey : createRestoreKey)(identity, signer, key, set.heads, view.clock.now());
        const next = await derive(identity, [...held, op]);
        const rejection = next.rejected.find(({ id }) => id === op.id);
        if (rejection?.reason === "would_leave_no_devices") {
          return { ok: false, reason: rejection.reason, detail: "cannot remove the last active device" };
        }
        if (rejection) return { ok: false, reason: "refused", detail: `device operation rejected: ${rejection.reason}` };
        return await add(identity, [op])
          ? { ok: true, ...(op.statement.kind === "remove_key" && { removal: op }) }
          : { ok: false, reason: "refused", detail: "device operation was not admitted" };
      });
    },
    /** arms `change.arm` as the backup key, or revokes the armed `change.revoke`, as one signed op. */
    changeBackup(signer: Signer, change: { arm: Signer } | { revoke: PeerKey }): Promise<DeviceChangeResult & { op?: DeviceOp }> {
      return serialize(identity, async () => {
        const held = await ops.list(identity);
        let set;
        try {
          set = await replayHeld(identity, held);
        } catch (error) {
          if (!(error instanceof DeviceRulesTooNew)) throw error;
          return { ok: false, reason: "not_active", detail: error.message };
        }
        if (set === undefined || set.retired || !set.devices.some((entry) => entry.key === signer.key && entry.status === "active")) {
          return { ok: false, reason: "not_active", detail: "this device is not active" };
        }
        const op = "arm" in change
          ? await createAddBackupKey(identity, signer, change.arm, set.heads, view.clock.now())
          : await createRemoveKey(identity, signer, change.revoke, set.heads, view.clock.now());
        const rejection = (await derive(identity, [...held, op])).rejected.find(({ id }) => id === op.id);
        if (rejection) return { ok: false, reason: "refused", detail: `device operation rejected: ${rejection.reason}` };
        return await add(identity, [op]) ? { ok: true, op } : { ok: false, reason: "refused", detail: "device operation was not admitted" };
      });
    },
    async active(ref: IdentityRef): Promise<readonly PeerKey[]> {
      const set = await setFor(ref);
      if (set === undefined) return [ref];
      if (set.retired) return [];
      const keys = set.devices.filter(({ status }) => status === "active").map(({ key }) => key);
      return keys.includes(ref) ? [ref, ...keys.filter((key) => key !== ref)] : keys;
    },
    async resolve(device: PeerKey, registered = false) {
      const refs = (await ops.identities()).filter((ref) => ref !== identity);
      const snapshot = await view.read([...refs, device]);
      const friend = (ref: PeerKey) => isFriend(liveEdge(snapshot, ref)?.status);
      const sets = (refs: readonly PeerKey[]) => Promise.all(refs.map(setFor));
      const known = (await sets(refs.filter(friend))).filter((set) => set !== undefined);
      const result = resolveSender(device, identity, await setFor(identity), known);
      if (result.kind !== "unknown") return result;
      if (friend(device) && !known.some((set) => set.identity === device || set.devices.some(({ key }) => key === device))) {
        return { kind: "friend", identity: device } as const;
      }
      // app traffic can authenticate against stored non-friend history without adopting it.
      if (!registered) return result;
      const others = (await sets(refs.filter((ref) => !friend(ref)))).filter((set) => set !== undefined);
      return resolveSender(device, identity, undefined, [...known, ...others]);
    },
    serialize,
    strangers,
    /** stored plus cached ops: what admission replays a statement's authority against. */
    held: async (ref: IdentityRef) => [...await ops.list(ref), ...strangers.list(ref)],
    async keep(ref: IdentityRef, proved: readonly DeviceOp[]): Promise<"kept" | "cache_full" | "refused"> {
      if (!await stores(ref)) return strangers.hold(ref, proved) ? "kept" : "cache_full";
      return await add(ref, proved) ? "kept" : "refused";
    },
    /** moves a new friend's cached ops into the store. */
    async adopt(ref: IdentityRef): Promise<void> {
      if (!strangers.list(ref).length || !await stores(ref)) return;
      await serialize(ref, async () => {
        const taken = strangers.take(ref);
        if (taken.length) await add(ref, taken);
      });
    },
    learn: (ref: IdentityRef, carried: readonly DeviceOp[], authenticate?: PeerKey, registered = false) => serialize(ref, async () => {
      if (!carried.length) return false;
      const held = await ops.list(ref);
      if (registered && !held.length) return false;
      const before = await replayHeld(ref, held);
      const status = before?.devices.find(({ key }) => key === authenticate)?.status;
      if (status === "removed") return false;
      const replayed = await replayAuthority(ref, held, carried, options);
      if (!replayed || (authenticate !== undefined && status !== "active" &&
          !replayed.set.devices.some(({ key, status }) => key === authenticate && status === "active"))) return false;
      return !replayed.proved.length || await add(ref, replayed.proved);
    }),
  };
}
