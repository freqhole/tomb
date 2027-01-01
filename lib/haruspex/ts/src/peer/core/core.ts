import type { PeerKey } from "../../identity/index.js";
import { logger } from "../../log.js";
import { bindRoutedAdmin } from "../admin-remote.js";
import type { AdminResource, PeerAdmin } from "../admin.js";
import { RelayLimitsSchema } from "../../protocol/codegen/schema.js";
import type { AppEntry, InboxItemDelivery } from "../../inbox/model.js";
import { createMemoryAvatarStore } from "../../avatar/memory.js";
import { createAvatarExchange } from "./avatar/index.js";
import type { SocialSnapshot } from "../../social/core/contracts.js";
import type { SocialLimits } from "../../social/core/limits.js";
import { parsePresenceAudience, type PresenceAudience } from "../../social/profile/presence.js";
import { DEFAULT_REACHABILITY, parseReachability, type Reachability } from "../../social/profile/reachability.js";
import type { TraceFeed } from "../trace.js";
import type { Stream, TransportStatus } from "../../transport/ports.js";
import { CoreContext, type CoreContextOptions, type EmergentItem } from "./context.js";
import { handleStream } from "./inbound.js";
import { registerFriendOutbox, registerFriendRemoveOutbox, runCommand, type CoreCommand, type CommandResult } from "./outbound.js";
import { createOutbox } from "./outbox.js";
import { createPresence } from "./presence/presence.js";
import { loadSettings, storedRequests } from "./presence/settings.js";
import { closeProfileRequests, readProfiles, renewMutualsKey } from "./profile/index.js";
import { mutualFriends } from "./profile/mutuals.js";
import { readSettings } from "./settings/index.js";
import type { PeerSettings } from "./settings/rules.js";
import { createLinks, type LinkOfferOptions, type OpenLinkOffer } from "./devices/link.js";
import { dialDevice } from "./devices/dial.js";
import { recoveryAgreed, registerRemovalOutbox } from "./devices/removal.js";
import { recoveryStatus } from "../../devices/recovery.js";
import { createRelay } from "./relay/relay.js";
import { createSealed } from "./sealed/service.js";
import { send } from "./send.js";
import { createTimers } from "./timers.js";
import { createTrace } from "./trace.js";
import type { SyncNotice } from "../../sync/notices.js";
import { REQUEST_APPS_KEY, type SenderProfile } from "../../social/request/wire.js";
import type { ExistingDeviceLink, LinkApprovalGate } from "../../devices/link/existing.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { Cancel } from "../ports.js";
import { createPeerApps, type AppConsent, type PeerApps, type ScopedPeer } from "../apps.js";
import { createConsent } from "./consent.js";
import type { EraseNotice, EraseReport, LocalPeer, PeerAccessSnapshot, PeerResult } from "../api.js";
import { PEER_CORE_CALLER, scopeFor } from "./ids.js";
import { isFriend } from "../projections.js";
import { liveEdge } from "../../social/friend/edge.js";
import { settingsFields } from "../../sync/records.js";
import { createKnocks } from "./knocks.js";
import { exchangeInvite } from "./invites.js";
import { createAppAccess, leaveApp } from "./app-access.js";
import { readJoinedApps, writeJoinedApp } from "./joined-apps.js";
import type { PeerInvites } from "../invites.js";
import type { KnockResult, PeerAccess } from "../access.js";
import { groupFailure, type GroupResult, type PeerGroups } from "../groups.js";
import { createGroups } from "./groups/service.js";
import { CHAT_CONTENT_TYPE, type PeerChat, type SealedThread, type ThreadSummary } from "../chat.js";
import { createChat, readThreads } from "./chat/service.js";
import type { PeerBackup } from "../backup.js";
import { createBackup } from "./backup/service.js";
import { dropWaitingApp, reconcileWaitingPeople, waitingPeople, type WaitingPeople } from "./backup/people.js";
import { announceErase, eraseRecipients, forgetRelays } from "./devices/erase.js";
import type { OutboxChanged, OutboxCounts, OutboxKind, PeerOutbox } from "../outbox.js";
import type { InboxCounts, PeerEvent, PeerInbox, PeerNotifications } from "../../inbox/read-model/contracts.js";
import { createInboxService, type NotifyOptions } from "./notifications/service.js";
import { entry } from "./notifications/entry.js";
import { createShares, receiveShare } from "./shares.js";
import type { PeerShares, ShareCounts } from "../shares.js";
import { personView, type DeviceProjectionInput } from "../projections.js";

const log = logger("peer.core");

// how often an open device refreshes its own activity entry, besides at start and at close.
const ACTIVITY_INTERVAL_MS = 10 * 60_000;

export interface CoreSnapshot extends Pick<CoreContextOptions, "identity"> {
  readonly connection: TransportStatus;
  readonly snapshot: SocialSnapshot;
  readonly registeredApps: readonly AppEntry[];
  readonly access: PeerAccessSnapshot;
  readonly avatars: Awaited<ReturnType<CoreContext["avatars"]["read"]>>;
  readonly groups: Awaited<ReturnType<CoreContext["groups"]["read"]>>;
  readonly chat: readonly ThreadSummary[];
  /** restored friends and joined apps still waiting for their own confirmation; they grant nothing. */
  readonly waiting?: WaitingPeople;
  /** whether the seal port is ready, loading, or configured off. */
  readonly sealStatus: "ready" | "loading" | "unavailable";
  /** each friend's sealed thread, when chat is configured. */
  readonly sealed?: readonly SealedThread[];
  readonly outbox: OutboxCounts;
  readonly inbox: InboxCounts;
  readonly shares: ShareCounts;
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
  readonly devices: DeviceProjectionInput;
  /** each pending request's friends who said they know the requester, kept in memory. */
  readonly mutualFriends?: ReadonlyMap<string, readonly PeerKey[]>;
  readonly sync?: {
    readonly profile: SenderProfile;
    readonly notices: readonly SyncNotice[];
    readonly lastSync: number | null;
    readonly wall: number;
  };
}

export interface PeerCore {
  readonly key: PeerKey;
  readonly retired: boolean;
  readonly groups: PeerGroups;
  readonly chat: PeerChat;
  readonly backup: PeerBackup;
  readonly apps: PeerApps & AppConsent;
  readonly access: LocalPeer["access"];
  readonly invites: PeerInvites;
  adminVia(resource: AdminResource, authority: string): Promise<PeerAdmin>;
  as(app: string): ScopedPeer;
  readonly outbox: PeerOutbox;
  readonly inbox: PeerInbox;
  readonly shares: PeerShares;
  receiveShare(from: PeerKey, item: InboxItemDelivery): ReturnType<typeof receiveShare>;
  readonly notifications: PeerNotifications;
  subscribeEvents(listener: (event: PeerEvent) => void): Cancel;
  registerOutboxKind(kind: string, handler: OutboxKind): void;
  run(command: CoreCommand): Promise<CommandResult>;
  read(): Promise<CoreSnapshot>;
  refresh(): Promise<void>;
  /** testing: seals chat content the harness wrote and carries it like any item (rust's `send_content`). */
  sendSealedContent(to: PeerKey, body: Uint8Array): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  restart(): Promise<void>;
  /** removes this device, opts its backup out, announces, closes and wipes; see `PeerDevices`. */
  erase(
    action: "eraseDevice" | "destroyIdentity" | "wipeLocal",
    progress?: (notice: EraseNotice) => void,
  ): Promise<PeerResult<EraseReport>>;
  close(): Promise<void>;
  idle(): Promise<void>;
  trace: TraceFeed;
  setSyncProfile(change: Partial<Omit<SenderProfile, "avatar">>): Promise<void>;
  writeOwnAvatar(data: string): Promise<void>;
  listSyncNotices(): Promise<readonly SyncNotice[]>;
  undoSyncNotice(id: string): Promise<void>;
  /** the new device: an offer to show as qr and text; one open offer or active link at a time. */
  openLinkOffer(options?: LinkOfferOptions): Promise<OpenLinkOffer>;
  /** the existing device: dials the offer and, once both users confirm and the gate allows, adds it. */
  linkNewDevice(offerText: string, gate?: LinkApprovalGate): Promise<ExistingDeviceLink>;
}

export function createPeerCore(options: CoreContextOptions & NotifyOptions): PeerCore {
  RelayLimitsSchema.shape.apps.parse(options.relay?.hostedApps ?? "any");
  const trace = createTrace(options.clock);
  const findings: EmergentItem[] = [];
  let suppressed = 0;
  const avatarStore = options.avatarStore ?? createMemoryAvatarStore();
  const settings: CoreContextOptions = {
    ...options,
    onChange() {
      if (inboxContext) inbox.changed(inboxContext);
      options.onChange?.();
    },
    onInboxEntry(row) {
      if (inboxContext) inbox.add(row, inboxContext);
    },
    onChatSound(row) {
      if (inboxContext) inbox.sound(row, inboxContext);
    },
    onEmergent: (item) => {
      if (item.count !== undefined) suppressed += item.count;
      else findings.push(item);
      if (item.code.endsWith("limit_reached")) limitNotice(item.code);
      settings.onChange?.();
      options.onEmergent?.(item);
    },
  };
  let ctx: CoreContext;
  let inboxContext: CoreContext | undefined;
  let links: ReturnType<typeof createLinks>;
  let stop: () => void = () => undefined;
  let finishTransport: () => Promise<void>;
  let connection: TransportStatus = "online";
  let commandTail = Promise.resolve();
  const outboxKinds = new Map<string, OutboxKind>();
  const outboxListeners = new Set<(event: OutboxChanged) => void>();
  const chat = createChat(() => ready.then(() => ctx), (thread) => inbox.clearChatNotices(thread));
  const backup = createBackup(() => ready.then(() => ctx));
  const inbox = createInboxService(() => ready.then(() => ctx), () => ({
    groups: core.groups, outbox: core.outbox, access: core.access, chat: core.chat,
    respondToRequest: (requestId, action) => core.run({ kind: "respondToRequest", requestId, action }),
  }), options, () => consent.entries());

  function limitNotice(id: string) {
    if (!inboxContext) return;
    const now = inboxContext.clock.now();
    inbox.add(entry(`limit:${id}:${Math.floor(now / 60_000)}`, {
      kind: "system", createdAt: now, summary: { key: "inbox-notification-system" },
    }), inboxContext);
  }

  function open(): Promise<void> {
    connection = options.transport.status?.() ?? "online";
    const current = new CoreContext(settings, trace);
    ctx = current;
    current.appAccess = createAppAccess(current, (authority) => reconcileWaitingPeople(current, authority));
    current.avatars = createAvatarExchange(current, avatarStore);
    current.outbox = createOutbox({
      store: current.store, clock: current.clock, limits: current.limits, retry: settings.retry,
      track: (work) => current.track(work),
      friend: async (tx, peer) =>
        isFriend(liveEdge(await tx.load(scopeFor(current.key, [peer], ["friend_edge"])), peer)?.status),
      changed(event) {
        chat.outboxChanged(current, event.item);
        for (const listener of [...outboxListeners]) {
          try { listener(event); }
          catch { log.error("outbox-change-listener", "outbox change listener failed"); }
        }
        settings.onChange?.();
      },
      failed(entry) {
        try { options.onOutboxFailure?.(entry); }
        catch { log.error("outbox-failure-listener", "outbox failure listener failed"); }
      },
      attempted(item) {
        if (trace.active && item.kind === "friend-request") {
          trace.emit({ kind: "retried", item: item.id, to: item.target, attempt: item.attempts - 1 });
        }
      },
    });
    registerFriendOutbox(current);
    registerRemovalOutbox(current);
    registerFriendRemoveOutbox(current);
    chat.register(current);
    current.conversation = {
      end: (peer, remove, at) => chat.endConversation(current, peer, remove, at),
      line: (peer, text, at) => chat.friendshipLine(current, peer, text, at),
      clearUntil: (thread, until) => chat.clearUntil(current, thread, until),
      discard: (peer) => chat.discardQueued(current, peer),
    };
    current.groups = createGroups(current);
    current.knocksAccess = createKnocks(current);
    current.groups.registerOutbox();
    for (const [kind, handler] of outboxKinds) current.outbox.register(kind, handler);
    current.send = send.bind(null, current);
    current.timers = createTimers(current);
    current.presence = createPresence(current, options.presence);
    current.relay = createRelay(current);
    current.sealed = createSealed(current, (sealed) => chat.take(current, sealed), (output) => chat.settle(current, output));
    links = current.links = createLinks(current);
    const peersLoaded = current.loadPeers();
    const loaded = loadSettings(current).then(async (saved) => {
      const knocks = settingsFields.shape.knocks.safeParse(saved.knocks);
      current.storeSettings({
        reachability: parseReachability(Object.hasOwn(saved, "reachability")
          ? saved.reachability : options.reachability ?? DEFAULT_REACHABILITY),
        ...(Object.hasOwn(saved, "audience") ? { presence: parsePresenceAudience(saved.audience) } : {}),
        requests: storedRequests(saved) ?? options.settings?.requests,
        knocks: (knocks.success ? knocks.data : undefined) ?? options.settings?.knocks,
      });
      await current.loadSyncView();
      await current.projectAnswers();
      await current.timers.retainRequests();
      await peersLoaded;
      await inbox.initialize(current).catch(() => undefined);
      inboxContext = current;
    });
    const unsubscribeLinkTrace = trace.subscribe((event) => {
      if (event.kind !== "device-link") return;
      inbox.add(entry(`${event.peer}:${event.at}`, {
        kind: "device-link", from: personView(event.peer, undefined), createdAt: event.at,
        summary: { key: "inbox-notification-device-link" },
      }), current);
    });
    const streams = new Set<Stream>();
    let shutdown: Promise<void> | undefined;
    finishTransport = () => shutdown ??= Promise.resolve().then(() => options.transport.shutdown?.());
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
      if (status === "online") {
        current.track(loaded.then(() => current.outbox.reachable()));
        current.track(loaded.then(() => current.knocksAccess.arrived()));
        current.track(loaded.then(() => current.appAccess.arrived()));
      }
    });
    const unsubscribeReachable = options.transport.subscribeReachable?.((target) =>
      current.track(loaded.then(async () => {
        current.appAccess.arrived(target);
        await current.outbox.reachable(target);
        await current.knocksAccess.arrived(target);
        current.track(current.avatars.arrived(target, true));
      })));
    const unsubscribe = options.transport.onStream((from, stream) => {
      streams.add(stream);
      return current.track(loaded.then(async () => {
        if (await current.freezeIfRetired() || stopped) {
          stream.close();
          return;
        }
        await handleStream(current, from, stream);
      }, (error: unknown) => {
        stream.close();
        throw error;
      }).finally(() => {
        streams.delete(stream);
      }));
    });
    stop = () => {
      if (stopped) return;
      stopped = true;
      inboxContext = undefined;
      unsubscribeLinkTrace();
      unsubscribe();
      unsubscribeStatus?.();
      unsubscribeReachable?.();
      cancelActivity();
      backup.stop();
      for (const stream of streams) stream.close();
      consent.clear();
      links.close();
      current.timers.close();
      current.appAccess.close();
      current.outbox.close();
      current.presence.close();
      current.relay.close();
      current.deviceExchange?.close();
      current.sync?.close();
      closeProfileRequests(current);
      current.avatars.close();
      chat.close(current);
    };
    current.onRetired = () => {
      stop();
      connection = "offline";
      current.track(finishTransport().catch((error: unknown) => {
        current.emergent("transport_shutdown_failed", error instanceof Error ? error.message : String(error));
      }));
      options.onChange?.();
    };
    const startup = (async () => {
      await peersLoaded;
      await loaded;
      if (await current.freezeIfRetired()) return;
      await current.timers.reconcile();
      current.track(current.avatars.cleanup());
      if (current.sync) {
        await current.writeActivity().catch((error: unknown) => {
          current.emergent("startup_error", error instanceof Error ? error.message : String(error));
        });
        arm();
      }
      if (stopped) return;
      if (connection === "online") current.appAccess.arrived();
      current.deviceExchange?.start(async (identity) => {
        if (identity === current.key && await current.freezeIfRetired()) return;
        current.sealed?.startSync(identity);
        if (identity === current.key) {
          current.options.onChange?.();
          if (current.sync) current.track(current.sync.refresh());
          await current.deviceExchange?.refresh();
        } else await current.presence.prune(identity);
      });
      current.presence.start();
      current.relay.start();
      backup.start(current);
      current.track(current.outbox.start());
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
    await ctx.freezeIfRetired();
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
        const result = await work(ctx.groups.api);
        if (!result.ok && result.reason === "limit_reached") limitNotice(result.limit);
        return result;
      } catch (error) {
        return groupFailure("failed", error instanceof Error ? error.message : String(error));
      }
    });
  }

  function accessCommand<T>(work: (access: PeerAccess) => Promise<KnockResult<T>>): Promise<KnockResult<T>> {
    return enqueue(async () => {
      try {
        await ready;
        return await work(ctx.knocksAccess.api);
      } catch (error) {
        return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
      }
    });
  }

  const consent = createConsent(() => ready.then(() => ctx), options, enqueue);
  let wiping = false;
  let wiped = false;
  const core: PeerCore = {
    key: options.identity.key,
    get retired() { return ctx.retired; },
    trace: trace.subscribe,
    inbox: inbox.inbox,
    shares: createShares(() => ready.then(() => ctx), inbox.inbox, inbox.setShareState, limitNotice),
    receiveShare(from, item) {
      return enqueue(async () => {
        await ready;
        return receiveShare(ctx, from, item);
      });
    },
    notifications: inbox.notifications,
    subscribeEvents: inbox.subscribeEvents,
    apps: {
      ...createPeerApps(() => ready.then(() => ctx.inbox), (app) => ctx.relayUse[app] ?? "use"),
      setRelayUse: (app, use) => enqueue(async () => {
        await ready;
        const result = await ctx.setRelayUse(app, use);
        return result.ok ? { ok: true } : result.reason === "not_found"
          ? { ok: false, reason: "not_found", detail: result.detail }
          : { ok: false, reason: "failed", detail: result.detail };
      }),
      ...consent.api,
    },
    as: consent.scoped,
    access: {
      knock: (...args) => accessCommand<string>((access) => access.knock(...args)),
      knockForApp: (...args) => accessCommand<string>((access) => access.knockForApp(...args)),
      respondToKnock: (...args) => accessCommand<void>((access) => access.respondToKnock(...args)),
      checkAppAccess: async (authority, app) => {
        await ready;
        return ctx.appAccess.check(authority, app);
      },
      leaveApp: (authority, app) => enqueue(async () => {
        await ready;
        return leaveApp(ctx, authority, app);
      }).catch(() => ({ ok: false, reason: "failed", detail: "could not leave app" })),
      removeJoinedApp: (authority, app) => enqueue(async () => {
        try {
          await ready;
          // a restored app still waiting for its host is dropped for good instead.
          await dropWaitingApp(ctx, authority as PeerKey, app);
          if (await writeJoinedApp(ctx, authority, app, false)) ctx.options.onChange?.();
          return { ok: true };
        } catch {
          return { ok: false, reason: "failed", detail: "could not remove joined app" };
        }
      }),
    },
    invites: {
      inspect: (input) => enqueue(async () => { await ready; return exchangeInvite(ctx, input, "inspect"); }),
      redeem: (input) => enqueue(async () => { await ready; return exchangeInvite(ctx, input, "redeem"); }),
    },
    async adminVia(resource, authority) {
      // the authority is the exact endpoint, not an interchangeable device set.
      return bindRoutedAdmin(resource, authority, () => ready.then(() => ctx),
        (current, device) => dialDevice(current, device, device));
    },
    chat: chat.api,
    backup: backup.api,
    outbox: {
      list: async (filter) => { await ready; return ctx.outbox.api.list(filter); },
      enqueue: (draft) => enqueue(async () => {
        await ready;
        const result = await ctx.outbox.api.enqueue(draft);
        if (!result.ok && result.reason === "limit_reached") limitNotice(result.limit);
        return result;
      }),
      retry: (id) => enqueue(async () => { await ready; return ctx.outbox.api.retry(id); }),
      cancel: (id) => enqueue(async () => { await ready; return ctx.outbox.api.cancel(id); }),
      subscribe(listener) {
        outboxListeners.add(listener);
        return () => { outboxListeners.delete(listener); };
      },
    },
    registerOutboxKind(kind, handler) {
      ctx.outbox.register(kind, handler);
      outboxKinds.set(kind, handler);
    },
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
        if (current.retired) return { ok: false, reason: "refused", detail: "this identity is retired" };
        const result = await runCommand(current, command);
        if (!result.ok && result.reason === "limit_reached") limitNotice(result.limit);
        if (result.ok && (command.kind === "block" || command.kind === "remove" ||
            (command.kind === "respondToRequest" && command.action === "block"))) {
          await current.avatars.cleanup();
          await renewMutualsKey(current);
        }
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
      const apps = snapshot.pendingRequests.some(({ extra }) => Object.hasOwn(extra, REQUEST_APPS_KEY))
        ? await current.inbox.listApps() : undefined;
      const knocks = await current.knocksAccess.records();
      const directory = await current.devices?.serialize(current.key, async () => {
        const history = await current.devices!.readOwn();
        const active = history.set?.retired === false && history.set.devices.some(
          ({ key, status }) => key === options.transport.self && status === "active");
        const recovery = history.set &&
          recoveryStatus(history.set, history.ops, options.transport.self, await recoveryAgreed(current, history.ops));
        return {
          history: { ...history, ...(recovery && { recovery }) },
          appearance: active ? await current.syncStore.appearances() : undefined,
        };
      });
      return {
        connection: current.retired ? "offline" : connection,
        snapshot, avatars: await current.avatars.read(snapshot), profiles: await readProfiles(current, snapshot),
        registeredApps: apps?.ok ? apps.value : [],
        access: {
          knocksIn: knocks.filter(({ direction }) => direction === "inbound"),
          knocksOut: knocks.filter(({ direction }) => direction === "outbound"),
          consent: consent.pending(),
          joinedApps: await readJoinedApps(current.store),
          appGrants: snapshot.appGrants.filter((row) => row.app !== PEER_CORE_CALLER.app && row.deleted_at === null)
            .sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? -1 : Number(a.id !== b.id))).slice(0, 256),
        },
        groups: await current.groups.read(), groupAvatars: await current.avatars.readGroups(),
        chat: await readThreads(current),
        waiting: await waitingPeople(current.store),
        sealStatus: options.chat?.seal.status?.() ?? "unavailable",
        sealed: await current.options.chat?.seal.threads?.() ?? [],
        outbox: await current.outbox.counts(),
        ...await inbox.counts(current),
        identity: options.identity, online: current.presence.online(),
        audience: current.audience, reachability: current.reachability,
        settings: readSettings(current, snapshot.policy),
        limits: current.limits,
        devices: {
          currentKey: options.transport.self, now: current.clock.now(), ...directory,
          activity: current.sync && await current.syncStore.activity(),
        },
        findings: [...findings, ...current.inboundBudget.summary(), ...suppressed ? [{
          code: "requests_suppressed" as const, count: suppressed,
          detail: `${suppressed} request${suppressed === 1 ? "" : "s"} suppressed`,
        }] : []],
        versionNotices: current.versions.notices(),
        mutualFriends: mutualFriends(current),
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
      inbox.changed(ctx);
    },
    async sendSealedContent(to, body) {
      await ready;
      return await ctx.sealed?.send(to, CHAT_CONTENT_TYPE, body) ?? { ok: false, reason: "chat is not configured" };
    },
    async restart() {
      await this.close();
      ready = open();
      await ready;
    },
    async erase(action, progress) {
      const wipe = options.wipe;
      if (!options.devices) return { ok: false, reason: "not_implemented", capability: "deviceOps" };
      if (!wipe) return { ok: false, reason: "not_implemented", capability: "wipe" };
      if (wiping) return { ok: false, reason: "refused", detail: "a wipe is in progress" };
      if (wiped) return action === "wipeLocal" ? { ok: true, value: { notified: [], backup: [], wiped } }
        : { ok: false, reason: "not_active", detail: "this device has been wiped" };
      wiping = true;
      try {
        const erased = await enqueue(async () => {
          const current = await quiet();
          if (!current.devices) return { ok: false as const, reason: "not_implemented" as const, capability: "deviceOps" as const };
          const me = current.options.signer.key;
          if (action === "wipeLocal") {
            const { set } = await current.devices.readOwn();
            if (!set?.retired && !set?.devices.some(entry => entry.key === me && entry.status === "removed")) {
              return { ok: false as const, reason: "not_active" as const, detail: "this device has not been removed" };
            }
            return { ok: true as const, notified: [], backup: [] };
          }
          const targets = await eraseRecipients(current);
          const { set } = await current.devices.readOwn();
          if (set?.retired || !set?.devices.some(entry => entry.key === me && entry.status === "active")) {
            return { ok: false as const, reason: "not_active" as const, detail: "this device is not active" };
          }
          if (action !== "destroyIdentity" && !set.devices.some(entry => entry.key !== me && entry.status === "active")) {
            return { ok: false as const, reason: "would_leave_no_devices" as const, detail: "cannot remove the last active device" };
          }
          // before the removal: a relay hub that learns of it, from here or from a sibling, no
          // longer serves this device, so the forgets and the backup retract go first.
          const forgotten = await forgetRelays(current, targets);
          const retracted = await backup.retractForErase(current, action === "destroyIdentity").catch((error: unknown) => {
            current.emergent("backup_retract_failed", String(error));
            return [];
          });
          current.announcingRetirement = action === "destroyIdentity";
          const removed = action === "destroyIdentity"
            ? await current.devices.changeOwn(action, current.key, current.options.signer)
            : await runCommand(current, { kind: "removeDevice", key: me });
          if (!removed.ok) return removed;
          if (current.announcingRetirement) await current.freezeIfRetired();
          const { ops } = await current.devices.ownHistory();
          return { ok: true as const, notified: await announceErase(current, targets, ops, forgotten, progress),
            backup: retracted.map(([hub, reason]) => ({ hub, outcome: reason?.code ?? "retracted" })) };
        });
        if (!erased.ok) return erased;
        await this.close();
        await finishTransport();
        try {
          await wipe();
          wiped = true;
        } catch (error) {
          ctx.emergent("wipe_failed", String(error));
        }
        return { ok: true, value: { notified: erased.notified, backup: erased.backup, wiped } };
      } finally {
        wiping = false;
        if (ctx.announcingRetirement) {
          ctx.announcingRetirement = false;
          if (!wiped && ctx.retired) ctx.onRetired?.();
          else if (!wiped) await ctx.freezeIfRetired();
        }
      }
    },
    async close() {
      try {
        await ready;
        ctx.outbox.close();
        await commandTail;
        // the last activity write is best effort: a sibling that is away learns it on the next sync.
        if (!ctx.retired && !wiping) await ctx.writeActivity().catch(() => undefined);
      } finally {
        stop();
        await ctx.appAccess.settled();
        await ctx.settled();
      }
    },
    async idle() {
      // unlike reads, idle also waits for background app access checks.
      while (await (await quiet()).appAccess.settled());
    },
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
      if ((await quiet()).retired) throw new Error("this identity is retired");
      return links.openOffer(options);
    },
    async linkNewDevice(offerText, gate) {
      if ((await quiet()).retired) throw new Error("this identity is retired");
      return links.link(offerText, gate);
    },
  };
  return core;
}
