import type { PeerKey } from "../../identity/index.js";
import { createMemoryAvatarStore } from "../../avatar/memory.js";
import { createAvatarExchange } from "./avatar/index.js";
import type { SocialSnapshot } from "../../social/core/contracts.js";
import type { SocialLimits } from "../../social/core/limits.js";
import { parsePresenceAudience, type PresenceAudience } from "../../social/profile/presence.js";
import { DEFAULT_REACHABILITY, parseReachability, type Reachability } from "../../social/profile/reachability.js";
import type { TraceFeed } from "../trace.js";
import type { Stream, TransportStatus } from "../../transport/ports.js";
import { CoreContext, type CoreContextOptions, type EmergentItem } from "./context.js";
import type { createDeviceDirectory } from "./devices/directory.js";
import { handleStream } from "./inbound.js";
import { runCommand, type CoreCommand, type CommandResult } from "./outbound.js";
import { createPresence } from "./presence/presence.js";
import { loadSettings, storedRequests } from "./presence/settings.js";
import { readProfiles } from "./profile/index.js";
import { readSettings } from "./settings/index.js";
import type { PeerSettings } from "./settings/rules.js";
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
import { groupFailure, type GroupResult, type PeerGroups } from "../groups.js";
import { createGroups } from "./groups/service.js";

// how often an open device refreshes its own activity entry, besides at start and at close.
const ACTIVITY_INTERVAL_MS = 10 * 60_000;

export interface CoreSnapshot extends Pick<CoreContextOptions, "identity"> {
  readonly connection: TransportStatus;
  readonly snapshot: SocialSnapshot;
  readonly avatars: Awaited<ReturnType<CoreContext["avatars"]["read"]>>;
  readonly groups: Awaited<ReturnType<CoreContext["groups"]["read"]>>;
  /** the group pictures by hash: the data once held, or pending while it is fetched. */
  readonly groupAvatars: Awaited<ReturnType<CoreContext["avatars"]["readGroups"]>>;
  readonly profiles: Awaited<ReturnType<typeof readProfiles>>;
  readonly online: ReadonlySet<PeerKey>;
  readonly audience: PresenceAudience;
  readonly reachability: Reachability;
  /** the privacy answers in effect, with the app's locks. */
  readonly settings: PeerSettings;
  /** the limits in effect: the defaults with the app's `limits`, clamped to the policy bounds. */
  readonly limits: SocialLimits;
  readonly findings: readonly EmergentItem[];
  /** the version notice for each peer whose reported release needs one, by peer key. */
  readonly versionNotices: ReturnType<CoreContext["versions"]["notices"]>;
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
  readonly groups: PeerGroups;
  run(command: CoreCommand): Promise<CommandResult>;
  read(): Promise<CoreSnapshot>;
  refresh(): Promise<void>;
  restart(): Promise<void>;
  close(): Promise<void>;
  idle(): Promise<void>;
  trace: TraceFeed;
  setSyncProfile(change: Partial<Omit<SenderProfile, "avatar">>): Promise<void>;
  writeOwnAvatar(data: string): Promise<void>;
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
  const avatarStore = options.avatarStore ?? createMemoryAvatarStore();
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
  let connection: TransportStatus = "online";
  let commandTail = Promise.resolve();

  function open(): Promise<void> {
    connection = options.transport.status?.() ?? "online";
    const current = new CoreContext(settings, trace);
    ctx = current;
    current.avatars = createAvatarExchange(current, avatarStore);
    current.groups = createGroups(current);
    current.send = send.bind(null, current);
    current.timers = createTimers(current);
    current.presence = createPresence(current, options.presence);
    current.relay = createRelay(current);
    links = current.links = createLinks(current);
    const loaded = loadSettings(current).then(async (saved) => {
      current.storeSettings({
        reachability: parseReachability(Object.hasOwn(saved, "reachability")
          ? saved.reachability : options.reachability ?? DEFAULT_REACHABILITY),
        ...(Object.hasOwn(saved, "audience") ? { presence: parsePresenceAudience(saved.audience) } : {}),
        requests: storedRequests(saved) ?? options.settings?.requests,
      });
      await current.loadSyncView();
      await current.projectAnswers();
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
    const unsubscribeStatus = options.transport.subscribeStatus?.((status) => {
      if (connection === status) return;
      connection = status;
      options.onChange?.();
    });
    const unsubscribe = options.transport.onStream((from, stream) => {
      streams.add(stream);
      return current.track(loaded.then(() => handleStream(current, from, stream), () => {
        stream.close();
      }).finally(() => { streams.delete(stream); }));
    });
    stop = () => {
      stopped = true;
      unsubscribe();
      unsubscribeStatus?.();
      cancelActivity();
      for (const stream of streams) stream.close();
    };
    const startup = (async () => {
      await current.loadPeers();
      await current.timers.reconcile();
      await loaded;
      current.track(current.avatars.cleanup());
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

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = commandTail.then(work);
    commandTail = next.then(() => undefined, () => undefined);
    return next;
  }

  function groupCommand<T>(work: (groups: Required<PeerGroups>) => Promise<GroupResult<T>>): Promise<GroupResult<T>> {
    return enqueue(async () => {
      try {
        await ready;
        return await work(ctx.groups.api);
      } catch (error) {
        return groupFailure("failed", error instanceof Error ? error.message : String(error));
      }
    });
  }

  return {
    key: options.identity.key,
    trace: trace.subscribe,
    groups: {
      create: (...args) => groupCommand<string>((groups) => groups.create(...args)),
      invite: (...args) => groupCommand<string>((groups) => groups.invite(...args)),
      rename: (...args) => groupCommand<void>((groups) => groups.rename(...args)),
      setAvatar: (...args) => groupCommand<void>((groups) => groups.setAvatar(...args)),
      removeMember: (...args) => groupCommand<void>((groups) => groups.removeMember(...args)),
      delete: (...args) => groupCommand<void>((groups) => groups.delete(...args)),
      respondToInvite: (...args) => groupCommand<void>((groups) => groups.respondToInvite(...args)),
      leave: (...args) => groupCommand<void>((groups) => groups.leave(...args)),
    },
    run(command) {
      return enqueue(async () => {
        const current = await quiet();
        const result = await runCommand(current, command);
        if (result.ok && (command.kind === "block" || command.kind === "remove" ||
            (command.kind === "respondToRequest" && command.action === "block"))) await current.avatars.cleanup();
        await current.settled();
        return result;
      });
    },
    async read() {
      const current = await quiet();
      const snapshot = await current.read();
      if (current.devices) {
        for (const peer of current.presence.online()) await current.presence.prune(peer);
      }
      return {
        connection,
        snapshot, avatars: await current.avatars.read(snapshot), profiles: await readProfiles(current, snapshot),
        groups: await current.groups.read(), groupAvatars: await current.avatars.readGroups(),
        identity: options.identity, online: current.presence.online(),
        audience: current.audience, reachability: current.reachability,
        settings: readSettings(current, snapshot.policy),
        limits: current.limits,
        devices: {
          currentKey: options.transport.self, now: current.clock.now(), history: await current.devices?.readOwn(),
          activity: current.sync && await current.syncStore.activity(),
        },
        findings: [...findings, ...current.inboundBudget.summary()],
        versionNotices: current.versions.notices(),
        ...(current.sync ? { sync: {
          profile: { ...current.profile }, notices: await current.syncStore.notices(),
          lastSync: current.sync.lastSync(), wall: current.syncStore.wall(),
        } } : {}),
      };
    },
    async refresh() {
      await ready;
      await ctx.avatars.cleanup();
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
        ctx.avatars.close();
        await ctx.settled();
      }
    },
    idle: async () => { await quiet(); },
    async setSyncProfile(change) {
      await ready;
      if (!ctx.sync) throw new Error("device sync is not configured");
      if (Object.hasOwn(change, "avatar")) throw new Error("write the avatar picture before its reference");
      await ctx.writeSyncFields("own_profile", change);
    },
    async writeOwnAvatar(data) {
      await ready;
      await ctx.avatars.writeOwn(data);
    },
    async setSyncRelayPolicy(policy) {
      await ready;
      if (!ctx.sync) throw new Error("device sync is not configured");
      await ctx.writeSyncFields("peer_settings", { relay_policy: policy });
    },
    async listSyncNotices() {
      await ready;
      if (!ctx.sync) throw new Error("device sync is not configured");
      return ctx.syncStore.notices();
    },
    async undoSyncNotice(id) {
      await ready;
      if (!ctx.sync) throw new Error("device sync is not configured");
      const next = await ctx.avatars.undo(id);
      if (next) {
        await ctx.applySyncView([next]);
        await ctx.avatars.cleanup();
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
