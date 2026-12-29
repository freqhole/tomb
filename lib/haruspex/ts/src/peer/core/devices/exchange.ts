import { DEVICE_OPS_KINDS, DEVICE_OPS_VERSION, type DeviceOpsMessage } from "../../../devices/messages.js";
import type { DeviceOptions } from "../../../devices/ops.js";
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
}, { ops }: DeviceOptions) {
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
    const frame = encodeMessageWithRegistry({
      kind: "core", message: { type: "haruspex:device-ops", v: DEVICE_OPS_VERSION, identity: ctx.key, ops },
    }, DEVICE_OPS_KINDS);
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
    async receive(device: PeerKey, sender: SenderResolution, message: DeviceOpsMessage) {
      const { identity, ops } = message;
      if (sender.kind === "own_sibling" || (sender.kind === "suspended" && sender.identity === ctx.key)) {
        if (identity !== ctx.key) return false;
        const learned = await ctx.devices?.learn(identity, ops, device);
        await ctx.freezeIfRetired();
        return learned;
      }
      if (identity === ctx.key || !isFriend(liveEdge(await ctx.readSender(identity), identity)?.status)) return false;
      if (sender.kind === "removed") return false;
      const authenticate = sender.kind === "friend" && sender.identity !== identity ? undefined : device;
      return ctx.devices?.learn(identity, ops, authenticate);
    },
    async refresh() {
      for (const [device, { peer }] of connected) {
        const sender = await ctx.devices?.resolve(device);
        if (sender?.kind === "friend" && sender.identity === peer) await announce(peer, device);
        else connected.delete(device);
      }
    },
    start(changed: (identity: PeerKey) => Promise<void>) {
      unsubscribe = ops.subscribe?.((identity) => ctx.track(changed(identity)));
    },
    close() {
      closed = true;
      unsubscribe?.();
      connected.clear();
    },
  };
}
