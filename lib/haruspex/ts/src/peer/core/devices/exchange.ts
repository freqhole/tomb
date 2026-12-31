import { DEVICE_OPS_KINDS, DEVICE_OPS_VERSION, type DeviceOpsMessage } from "../../../devices/messages.js";
import type { DeviceOp, DeviceOptions } from "../../../devices/ops.js";
import { dependencyClosure, refusalReply } from "../../../devices/recovery.js";
import type { SenderResolution } from "../../../devices/resolve.js";
import { MAX_DEVICE_OPS } from "../../../devices/schema.js";
import type { PeerKey } from "../../../identity/index.js";
import { encodeMessageWithRegistry } from "../../../protocol/codec.js";
import type { SocialSnapshot } from "../../../social/core/contracts.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { mayReceivePresence, type PresenceAudience } from "../../../social/profile/presence.js";
import type { Reachability } from "../../../social/profile/reachability.js";
import type { DialResult, Stream, Transport } from "../../../transport/ports.js";
import { isFriend, type createDeviceDirectory } from "./directory.js";

export const encodeOps = (identity: PeerKey, ops: DeviceOp[]) => encodeMessageWithRegistry({
  kind: "core", message: { type: "haruspex:device-ops", v: DEVICE_OPS_VERSION, identity, ops },
}, DEVICE_OPS_KINDS);

export const removalEvidence = dependencyClosure;

/** a removal, recovery or backup-key arm that ends its own dependency closure; its sender gets the echo back. */
export function removalProof(message: DeviceOpsMessage) {
  const op = message.ops.at(-1);
  return (op?.statement.kind === "remove_key" || op?.statement.kind === "recover_key" || op?.statement.kind === "add_backup_key") &&
    removalEvidence(message.ops, op).length === message.ops.length ? op : undefined;
}

/** echo only the signed removal on the same authenticated stream, after storing it; also sends a refusal reply. */
export async function acknowledgeRemoval(stream: Stream, identity: PeerKey, ...ops: DeviceOp[]) {
  try { await stream.send(encodeOps(identity, ops)); } catch { /* already stored */ }
}

export function createDeviceExchange(ctx: {
  readonly key: PeerKey;
  readonly options: { readonly transport: Transport };
  dial(device: PeerKey, identity: PeerKey): Promise<DialResult>;
  freezeIfRetired(): Promise<boolean>;
  readonly devices?: ReturnType<typeof createDeviceDirectory>;
  readonly audience: PresenceAudience;
  readonly reachability: Reachability;
  readSender(peer: PeerKey): Promise<SocialSnapshot>;
  emergent(code: string, detail: string, peer?: PeerKey): void;
  track(work: Promise<unknown>): Promise<void>;
}, { ops: store, verify }: DeviceOptions) {
  const connected = new Map<PeerKey, { peer: PeerKey; history?: string }>();
  let unsubscribe: (() => void) | undefined;
  let closed = false;
  const sharing = () => !closed && ctx.reachability !== "nobody";

  async function announce(peer: PeerKey, device: PeerKey, stream?: Stream) {
    if (closed || peer === ctx.key) return;
    let entry = connected.get(device);
    if (entry?.peer !== peer) {
      entry = { peer };
      connected.set(device, entry);
    }
    const edge = liveEdge(await ctx.readSender(peer), peer);
    if (!sharing() || !isFriend(edge?.status) || !mayReceivePresence(ctx.audience, edge)) return;
    const historyView = await ctx.devices?.ownHistory();
    if (historyView?.set?.retired || !historyView?.set?.devices.some(({ key, status }) =>
      key === ctx.options.transport.self && status === "active")) return;
    const { ops } = historyView;
    const history = ops.map(({ id }) => id).sort().join(",");
    if (closed || entry.history === history || !ops.length) return;
    entry.history = history;
    if (ops.length > MAX_DEVICE_OPS) {
      ctx.emergent("device_ops_too_large", "device history is too large to announce", peer);
      return;
    }
    const frame = encodeOps(ctx.key, ops);
    let opened: Stream | undefined;
    try {
      if (stream === undefined) {
        const dialed = await ctx.dial(device, peer);
        if (!dialed.ok) {
          if (entry.history === history) delete entry.history;
          return;
        }
        opened = stream = dialed.stream;
      }
      const current = liveEdge(await ctx.readSender(peer), peer);
      if (sharing() && isFriend(current?.status) && mayReceivePresence(ctx.audience, current)) {
        await stream.send(frame);
      } else if (entry.history === history) delete entry.history;
    } catch (error) {
      if (entry.history === history) delete entry.history;
      ctx.emergent("device_ops_send_failed", error instanceof Error ? error.message : String(error), peer);
    } finally {
      opened?.close();
    }
  }

  return {
    announce,
    /** `opening`: the stream's first message, the only one a refused recovery is answered on. */
    async receive(device: PeerKey, sender: SenderResolution, message: DeviceOpsMessage, stream?: Stream, opening = false) {
      const { identity, ops } = message;
      const receipt = ops.length === 1 ? stream : undefined;
      if (sender.kind === "own_sibling" || (sender.kind === "suspended" && sender.identity === ctx.key)) {
        if (identity !== ctx.key) return false;
        const learned = await ctx.devices?.learn(identity, ops, device);
        await ctx.freezeIfRetired();
        return learned;
      }
      if (identity === ctx.key || !isFriend(liveEdge(await ctx.readSender(identity), identity)?.status)) return false;
      if (sender.kind === "removed") return false;
      const authenticate = sender.kind === "friend" && sender.identity !== identity ? undefined : device;
      if (!await ctx.devices?.learn(identity, ops, authenticate)) {
        const reply = opening && stream && ops.at(-1)?.statement.kind === "recover_key"
          ? await refusalReply(identity, await store.list(identity), ops, verify) : [];
        if (stream && reply.length && reply.length <= MAX_DEVICE_OPS) await acknowledgeRemoval(stream, identity, ...reply);
        return false;
      }
      const removal = receipt && removalProof(message);
      if (receipt && removal) await acknowledgeRemoval(receipt, identity, removal);
      return true;
    },
    async refresh() {
      for (const [device, { peer }] of connected) {
        const sender = await ctx.devices?.resolve(device);
        if (sender?.kind === "friend" && sender.identity === peer) await announce(peer, device);
        else connected.delete(device);
      }
    },
    start(changed: (identity: PeerKey) => Promise<void>) {
      unsubscribe = store.subscribe?.((identity) => ctx.track(changed(identity)));
    },
    close() {
      closed = true;
      unsubscribe?.();
      connected.clear();
    },
  };
}
