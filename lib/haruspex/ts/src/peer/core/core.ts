import type { PeerKey } from "../../identity/index.js";
import type { SocialSnapshot } from "../../social/core/contracts.js";
import { parsePresenceAudience, type PresenceAudience } from "../../social/profile/presence.js";
import { DEFAULT_REACHABILITY, parseReachability, type Reachability } from "../../social/profile/reachability.js";
import type { TraceFeed } from "../trace.js";
import type { Stream } from "../../transport/ports.js";
import { CoreContext, type CoreContextOptions, type EmergentItem } from "./context.js";
import type { createDeviceDirectory } from "./devices/directory.js";
import { handleStream } from "./inbound.js";
import { runCommand, type CoreCommand, type CommandResult } from "./outbound.js";
import { createPresence } from "./presence/presence.js";
import { loadSettings } from "./presence/settings.js";
import { createLinks, type LinkOfferOptions, type OpenLinkOffer } from "./devices/link.js";
import { createRelay } from "./relay/relay.js";
import { send } from "./send.js";
import { createTimers } from "./timers.js";
import { createTrace } from "./trace.js";
import type { SyncNotice } from "../../sync/notices.js";
import type { SenderProfile } from "../../social/request/wire.js";
import type { RelayPolicy } from "../../relay/ports.js";
import type { ExistingDeviceLink, LinkApprovalGate } from "../../devices/link/existing.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { DeviceActivity } from "../../sync/records.js";
import type { Cancel } from "../ports.js";

// how often an open device refreshes its own activity entry, besides at start and at close.
const ACTIVITY_INTERVAL_MS = 10 * 60_000;

export interface CoreSnapshot extends Pick<CoreContextOptions, "identity"> {
  readonly snapshot: SocialSnapshot;
  readonly online: ReadonlySet<PeerKey>;
  readonly audience: PresenceAudience;
  readonly reachability: Reachability;
  readonly findings: readonly EmergentItem[];
  readonly devices: {
    readonly currentKey: PeerKey;
    readonly now: number;
    readonly history?: Awaited<ReturnType<ReturnType<typeof createDeviceDirectory>["readOwn"]>>;
    /** each device's own activity entry, by device key, as synced between siblings. */
    readonly activity?: ReadonlyMap<string, DeviceActivity>;
  };
  readonly sync?: {
    readonly profile: SenderProfile;
    readonly notices: readonly SyncNotice[];
    readonly lastSync: number | null;
    readonly wall: number;
  };
}

export interface PeerCore {
  readonly key: PeerKey;
  run(command: CoreCommand): Promise<CommandResult>;
  read(): Promise<CoreSnapshot>;
  refresh(): Promise<void>;
  restart(): Promise<void>;
  close(): Promise<void>;
  idle(): Promise<void>;
  trace: TraceFeed;
  setSyncProfile(change: Partial<SenderProfile>): Promise<void>;
  setSyncRelayPolicy(policy: RelayPolicy): Promise<void>;
  listSyncNotices(): Promise<readonly SyncNotice[]>;
  undoSyncNotice(id: string): Promise<void>;
  /** the new device: an offer to show as qr and text; one open offer or active link at a time. */
  openLinkOffer(options?: LinkOfferOptions): Promise<OpenLinkOffer>;
  /** the existing device: dials the offer and, once both users confirm and the gate allows, adds it. */
  linkNewDevice(offerText: string, gate?: LinkApprovalGate): Promise<ExistingDeviceLink>;
}

export function createPeerCore(options: CoreContextOptions): PeerCore {
  const trace = createTrace(options.clock);
  const findings: EmergentItem[] = [];
  const settings: CoreContextOptions = {
    ...options,
    onEmergent: (item) => {
      findings.push(item);
      options.onChange?.();
      options.onEmergent?.(item);
    },
  };
  let ctx: CoreContext;
  let links: ReturnType<typeof createLinks>;
  let stop: () => void = () => undefined;
  let commandTail = Promise.resolve();

  function open(): Promise<void> {
    const current = new CoreContext(settings, trace);
    ctx = current;
    current.send = send.bind(null, current);
    current.timers = createTimers(current);
    current.presence = createPresence(current, options.presence);
    current.relay = createRelay(current);
    links = current.links = createLinks(current);
    const loaded = loadSettings(current).then(async (saved) => {
      current.reachability = parseReachability(Object.hasOwn(saved, "reachability")
        ? saved.reachability : options.reachability ?? DEFAULT_REACHABILITY);
      if (Object.hasOwn(saved, "audience")) current.audience = parsePresenceAudience(saved.audience);
      await current.loadSyncView();
    });
    const streams = new Set<Stream>();
    let stopped = false;
    let cancelActivity: Cancel = () => undefined;
    // the next write is armed once the last one settles, so a clock jump costs one write, not one per missed interval.
    const arm = () => {
      if (stopped) return;
      cancelActivity = current.clock.schedule(UnixMillisSchema.parse(current.clock.now() + ACTIVITY_INTERVAL_MS),
        () => { current.track(current.writeActivity().finally(arm)); });
    };
    const unsubscribe = options.transport.onStream((from, stream) => {
      streams.add(stream);
      return current.track(loaded.then(() => handleStream(current, from, stream), () => {
        stream.close();
      }).finally(() => { streams.delete(stream); }));
    });
    stop = () => {
      stopped = true;
      unsubscribe();
      cancelActivity();
      for (const stream of streams) stream.close();
    };
    const startup = (async () => {
      await current.loadPeers();
      await current.timers.reconcile();
      await loaded;
      if (current.sync) {
        await current.writeActivity().catch((error: unknown) => {
          current.emergent("startup_error", error instanceof Error ? error.message : String(error));
        });
        arm();
      }
      current.deviceExchange?.start(async (identity) => {
        if (identity === current.key) {
          current.options.onChange?.();
          if (current.sync) current.track(current.sync.refresh());
          await current.deviceExchange?.refresh();
        } else await current.presence.prune(identity);
      });
      current.presence.start();
      current.relay.start();
      if (current.sync) current.track(current.sync.refresh());
    })();
    void startup.catch((error: unknown) => {
      current.emergent("startup_error", error instanceof Error ? error.message : String(error));
    });
    return startup;
  }
  let ready = open();

  async function quiet(): Promise<CoreContext> {
    await ready;
    await ctx.settled();
    return ctx;
  }

  return {
    key: options.identity.key,
    trace: trace.subscribe,
    run(command) {
      const work = commandTail.then(async () => {
        const current = await quiet();
        const result = await runCommand(current, command);
        await current.settled();
        return result;
      });
      commandTail = work.then(() => undefined, () => undefined);
      return work;
    },
    async read() {
      const current = await quiet();
      const snapshot = await current.read();
      if (current.devices) {
        for (const peer of current.presence.online()) await current.presence.prune(peer);
      }
      return {
        snapshot, identity: options.identity, online: current.presence.online(),
        audience: current.audience, reachability: current.reachability,
        devices: {
          currentKey: options.transport.self, now: current.clock.now(), history: await current.devices?.readOwn(),
          activity: await current.syncStore?.activity(),
        },
        findings: [...findings, ...current.inboundBudget.summary()],
        ...(current.syncStore && current.sync ? { sync: {
          profile: { ...current.profile }, notices: await current.syncStore.notices(),
          lastSync: current.sync.lastSync(), wall: current.syncStore.wall(),
        } } : {}),
      };
    },
    async refresh() {
      await ready;
      await ctx.relay.refresh();
      await ctx.sync?.refresh();
      await ctx.deviceExchange?.refresh();
    },
    async restart() {
      await this.close();
      ready = open();
      await ready;
    },
    async close() {
      await commandTail;
      try {
        await ready;
        // the last activity write is best effort: a sibling that is away learns it on the next sync.
        await ctx.writeActivity().catch(() => undefined);
      } finally {
        stop();
        links.close();
        ctx.timers.close();
        ctx.presence.close();
        ctx.relay.close();
        ctx.deviceExchange?.close();
        ctx.sync?.close();
        await ctx.settled();
      }
    },
    idle: async () => { await quiet(); },
    async setSyncProfile(change) {
      await ready;
      await ctx.writeSyncFields("own_profile", change);
    },
    async setSyncRelayPolicy(policy) {
      await ready;
      await ctx.writeSyncFields("peer_settings", { relay_policy: policy });
    },
    async listSyncNotices() {
      await ready;
      if (!ctx.syncStore) throw new Error("device sync is not configured");
      return ctx.syncStore.notices();
    },
    async undoSyncNotice(id) {
      await ready;
      if (!ctx.syncStore || !ctx.sync) throw new Error("device sync is not configured");
      const next = await ctx.syncStore.undo(id);
      if (next) {
        await ctx.applySyncView([next]);
        ctx.track(ctx.sync.push([next]));
      }
    },
    async openLinkOffer(options) {
      await ready;
      return links.openOffer(options);
    },
    async linkNewDevice(offerText, gate) {
      await ready;
      return links.link(offerText, gate);
    },
  };
}
