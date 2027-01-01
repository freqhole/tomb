// a peer that runs elsewhere (the rust PeerBridge behind tauri, electron or a socket), reached
// over a two-function channel. the json contract is documented once, on rust/src/peer/bridge.rs.
// the bridge answers raw records and this side projects them, so the view-models are built once.

import { z } from "zod";
import { logger } from "../log.js";
import type { ExistingDeviceState } from "../devices/link/machine.js";
import { friendEdgeSchema } from "../record/friend-edge.js";
import { outboundRequestFromWire, pendingRequestFromWire } from "../social/core/model/codec.js";
import { resolveLimits, type LimitReached } from "../social/core/limits.js";
import type { ProfileStatus } from "../social/profile/profile.js";
import { parsePresenceAudience } from "../social/profile/presence.js";
import { parseReachability } from "../social/profile/reachability.js";
import type { InboxCounts } from "../inbox/read-model/contracts.js";
import type { AppConsent, AppDataPeer, AppResult, ScopedResult } from "./apps.js";
import type { CoreSnapshot } from "./core/core.js";
import type { GroupResult } from "./groups.js";
import type { OutboxCounts, OutboxResult } from "./outbox.js";
import type { ShareCounts } from "./shares.js";
import type {
  EraseNotice, LocalPeer, Peer, PeerCapability, PeerDeviceLink, PeerFailure, PeerResult, PeerSnapshot, PeerStorage,
} from "./api.js";
const log = logger("peer.remote");
import type { BridgeReply, Cancel, Channel } from "./ports.js";
import { listRequestOutbox, projectSnapshot } from "./snapshot.js";
import { createRemoteChat } from "./chat-remote.js";
import { createRemoteNotifications } from "./notifications-remote.js";
import { createRemoteAccess } from "./access-remote.js";
import { createRemoteInvites } from "./invites.js";
import { createRemoteAppData } from "./app-data-remote.js";
import { createRemoteAdmin } from "./admin-remote.js";
import { createRemoteBackup } from "./backup-remote.js";
import { createRemoteStorage } from "./storage-remote.js";
import {
  appFailureSchema, bridgeAppSchema, bridgeDone, bridgeSuccess, bridgePeerKey as peerKey,
  deviceFailureSchema, deviceLinkViewSchema, eraseReportSchema, groupErrorSchema,
  limitReachedSchema, outboxFailureSchema, outboxItemSchema, outboxPageSchema,
  peerProfileSchema, peerSettingsSchema, profileErrorSchema,
  queuedInviteSchema, settingNameSchema, snapshotBaseSchema, snapshotSchema,
} from "./schema.js";
import type { SettingsPatch } from "./core/settings/rules.js";

export type { BridgeEvent, BridgeReply, BridgeRequest, Channel } from "./ports.js";

export type RemotePeer = Pick<Peer,
  "subscribe" | "addFriend" | "respondToRequest" | "manageFriend" | "unblock" |
  "setReachability" | "setPresenceAudience" | "profile" | "devices" | "groups" | "chat" | "capabilities"> &
  Pick<LocalPeer, "outbox" | "inbox" | "shares" | "backup" | "notifications" | "subscribeEvents" | "access" | "invites" | "admin" | "administeredResources"> & {
    /** live inventory from one explicitly selected active sibling; null means unavailable. */
    linkedHostedApps: ReturnType<typeof createRemoteAdmin>["linkedHostedApps"];
    /** what the host's haruspex data takes in its selected local stores: stored data, not disk size. */
    readonly storage: PeerStorage;
    readonly apps: Peer["apps"] & AppConsent;
    readonly settings: Peer["settings"] & { update(patch: Omit<SettingsPatch, "knocks"> & { knocks?: "friends" | "off" }): Promise<PeerResult> };
    snapshot(): Promise<PeerSnapshot & { readonly outbox: OutboxCounts; readonly inbox: InboxCounts; readonly shares: ShareCounts }>;
    /** call an attached app directly as the bridge's active local identity. */
    callLocalApp(app: string, body: Record<string, unknown>): Promise<BridgeReply>;
    /** direct app data for `app`; scoped reads are not on the bridge. */
    /** host-bound app identity; consent is checked for this id and the root peer stays host-only. */
    as(app: string): AppDataPeer & { setStatus(status: ProfileStatus | null): Promise<ScopedResult> };
  };

const wireAppDone = z.union([z.null().transform(() => ({ ok: true as const })), bridgeDone, appFailureSchema]);
const unsupportedAppVisibility = { ok: false, reason: "failed", detail: "app visibility is not supported by the bridge" } as const;
const wireAppList = z.union([bridgeSuccess(z.array(bridgeAppSchema)), appFailureSchema]);

const wireAppCapabilities = snapshotBaseSchema.pick({ appVisibility: true });

function snapshotIssue(issue: z.core.$ZodIssue, parent: readonly PropertyKey[] = []): string {
  const path = [...parent, ...issue.path];
  if (issue.code === "invalid_union" && issue.errors[0]?.[0]) {
    return snapshotIssue(issue.errors[0][0], path);
  }
  return `${path.map(String).join(".") || "snapshot"}: ${issue.message}`;
}

/** a `limit_reached` reply as the typed failure, or undefined for any other reply or a malformed one. */
function limitReached({ code, message, ...fields }: Extract<BridgeReply, { ok: false }>["error"]): LimitReached | undefined {
  const parsed = code === "limit_reached" ? limitReachedSchema.safeParse(fields) : undefined;
  return parsed?.success ? { ok: false, reason: "limit_reached", ...parsed.data, detail: message } : undefined;
}

function failure(reply: Extract<BridgeReply, { ok: false }>): PeerFailure {
  const { code, message, capability } = reply.error;
  const limited = limitReached(reply.error);
  if (limited) return limited;
  if (code === "not_implemented" && capability !== undefined) {
    return { ok: false, reason: "not_implemented", capability: capability as PeerCapability };
  }
  if (code === "invalid_profile") {
    const parsed = profileErrorSchema.safeParse(reply.error.profileError);
    return parsed.success
      ? { ok: false, reason: "invalid_profile", error: parsed.data, detail: message }
      : { ok: false, reason: "failed", detail: `the bridge sent an invalid profile error: ${message}` };
  }
  if (code === "locked") {
    const setting = settingNameSchema.safeParse(reply.error.setting);
    return setting.success
      ? { ok: false, reason: "locked", setting: setting.data, detail: message }
      : { ok: false, reason: "failed", detail: `the bridge sent an invalid setting error: ${message}` };
  }
  const parsed = deviceFailureSchema.safeParse(code);
  return { ok: false, reason: parsed.success ? parsed.data : "failed", detail: message };
}

// controls are bound to an offer, so a stale tab cannot confirm the next ceremony.
const linkView = deviceLinkViewSchema;

function remoteLink(channel: Channel, initial: unknown): PeerDeviceLink {
  let view = linkView.parse(initial);
  const params = { id: view.id };
  const listeners = new Set<(state: ExistingDeviceState) => void>();
  let tail = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    tail = tail.then(work).catch(() => { log.error("device-link-bridge", "device link bridge call failed"); });
  };
  const call = async (method: string, extra?: Record<string, unknown>) => {
    const reply = await channel.call({ method, params: extra === undefined ? params : { ...params, ...extra } });
    if (!reply.ok) throw new Error(`${method} failed: ${reply.error.code}: ${reply.error.message}`);
    return reply.value;
  };
  const refresh = async () => {
    view = linkView.parse(await call("deviceLinkRead"));
    for (const listener of listeners) listener(view.state);
  };
  let stop: Cancel | undefined;
  const control = (method: string, extra?: Record<string, unknown>) => enqueue(async () => {
    await call(method, extra);
    await refresh();
  });
  return {
    state: () => view.state,
    words: () => view.words ?? undefined,
    idle: () => tail,
    confirm: (ok) => control("deviceLinkConfirm", { ok }),
    cancel: () => control("deviceLinkCancel"),
    subscribe(listener) {
      listeners.add(listener);
      stop ??= channel.onEvent(({ type }) => { if (type === "changed") enqueue(refresh); });
      enqueue(refresh);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) { stop?.(); stop = undefined; }
      };
    },
  };
}

export function createRemotePeer(channel: Channel): RemotePeer {
  const { access, consent, setStatus } = createRemoteAccess(channel);
  const forwarding = new Map<unknown, Promise<void>>();
  const appData = createRemoteAppData({
    onEvent: listener => channel.onEvent(listener),
    call(request) {
      if (request.method === "app_send") return channel.call(request);
      // a delayed unsubscribe must not turn off forwarding for the next selected wall.
      const app = request.params.app;
      const pending = forwarding.get(app);
      const reply = pending ? pending.then(() => channel.call(request)) : channel.call(request);
      const done = reply.then(() => {}, () => {});
      forwarding.set(app, done);
      void done.then(() => { if (forwarding.get(app) === done) forwarding.delete(app); });
      return reply;
    },
  });
  let supportsProfiles: boolean | undefined;
  let supportsOutbox = false;
  let supportsAppVisibility: boolean | undefined;
  let supportsReactions = false;
  let supportsDeviceOps = false;
  let supportsDeviceLink = false;
  let supportsWipe = false;
  let supportsAppAccess = false;

  async function read(method: "snapshot" | "profileGet" | "settings_get" | "outboxList", params = {}): Promise<unknown> {
    const reply = await channel.call({ method, params });
    if (!reply.ok) throw new Error(`${method} failed: ${reply.error.code}: ${reply.error.message}`);
    return reply.value;
  }

  async function command(method: string, params: Record<string, unknown>): Promise<PeerResult> {
    try {
      const reply = await channel.call({ method, params });
      return reply.ok ? { ok: true } : failure(reply);
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async function settingsCall<T>(
    method: string, params: Record<string, unknown>, schema: z.ZodType<T>,
  ): Promise<{ ok: true; value: T } | PeerFailure> {
    try {
      const reply = await channel.call({ method, params });
      if (reply.ok) return { ok: true, value: schema.parse(reply.value) };
      if (reply.error.code === "not_available" || reply.error.code === "unknown_method") {
        return { ok: false, reason: "not_available", detail: reply.error.message };
      }
      return failure(reply);
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  // the bridge returns the report only; progress replays it.
  async function erase(method: "eraseDevice" | "destroyIdentity" | "wipeLocal", progress?: (notice: EraseNotice) => void) {
    const result = await settingsCall(method, {}, eraseReportSchema);
    if (result.ok) result.value.notified.forEach(notice => progress?.(notice));
    return result;
  }

  async function appCommand<T>(
    method: string, params: Record<string, unknown>, schema: z.ZodType<AppResult<T>>,
  ): Promise<AppResult<T>> {
    try {
      const reply = await channel.call({ method, params });
      return reply.ok ? schema.parse(reply.value) : {
        ok: false,
        reason: "failed",
        detail: reply.error.code === "unknown_method" ? "app relay use is not supported by the bridge" : reply.error.message,
      };
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async function writeApp(method: "registerApp" | "updateApp", params: Record<string, unknown>, hasVisibility: boolean) {
    if (hasVisibility) {
      // older bridges silently ignore the field; confirm support before sending a write.
      if (supportsAppVisibility === undefined) {
        try {
          supportsAppVisibility = wireAppCapabilities.parse(await read("snapshot")).appVisibility === true;
        } catch {
          return unsupportedAppVisibility;
        }
      }
      if (!supportsAppVisibility) return unsupportedAppVisibility;
    }
    return appCommand<void>(method, params, wireAppDone);
  }

  async function outboxCommand(
    method: "outboxEnqueue" | "outboxRetry" | "outboxCancel", params: Record<string, unknown>,
  ): Promise<OutboxResult> {
    try {
      const reply = await channel.call({ method, params });
      if (reply.ok) return { ok: true, value: outboxItemSchema.parse(reply.value) };
      const limited = limitReached(reply.error);
      if (limited) return limited;
      const parsed = outboxFailureSchema.safeParse(reply.error.code);
      return { ok: false, reason: parsed.success ? parsed.data : "failed", detail: reply.error.message };
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async function groupCommand<T>(
    method: string,
    params: Record<string, unknown>,
    hasValue = false,
  ): Promise<GroupResult<T>> {
    try {
      const reply = await channel.call({ method, params });
      if (reply.ok) {
        if (method === "groupInvite" && typeof reply.value !== "string") {
          const queued = queuedInviteSchema.parse(reply.value);
          return { ok: true, ...queued } as GroupResult<T>;
        }
        return (hasValue ? { ok: true, value: reply.value as T } : { ok: true }) as GroupResult<T>;
      }
      const limited = limitReached(reply.error);
      if (limited) return limited;
      const reason = groupErrorSchema.safeParse(reply.error.code);
      return reason.success
        ? { ok: false, reason: reason.data, detail: reply.error.message }
        : { ok: false, reason: "failed", detail: reply.error.message };
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  const remote: RemotePeer = {
    ...createRemoteNotifications(channel, limitReached),
    ...createRemoteAdmin(channel),
    backup: createRemoteBackup(channel),
    storage: createRemoteStorage(channel),
    access,
    async snapshot() {
      const parsed = snapshotSchema.safeParse(await read("snapshot"));
      if (!parsed.success) throw new Error(`invalid peer snapshot at ${snapshotIssue(parsed.error.issues[0])}`);
      const wire = parsed.data;
      supportsAppVisibility = wire.appVisibility === true;
      supportsReactions = wire.reactions === true;
      supportsDeviceOps = wire.deviceOps === true;
      supportsDeviceLink = wire.deviceLink === true;
      supportsWipe = wire.wipe === true;
      supportsAppAccess = wire.access !== undefined && wire.registeredApps !== undefined;
      const key = peerKey(wire.key);
      const edge = friendEdgeSchema();
      const outboundRequests = wire.outboundRequests.map((record) => outboundRequestFromWire(record));
      // only pending requests show how far they got; a bridge that cannot list its outbox still gets a snapshot.
      const requestOutbox = wire.outbox === undefined || !outboundRequests.some((request) => request.status === "pending")
        ? [] : await listRequestOutbox(remote.outbox).catch((_error: unknown) => {
          log.warn("request-outbox", "request outbox unavailable");
          return [];
        });
      const snapshot = projectSnapshot({
        snapshot: {
          edges: wire.edges.map((record) => edge.parse(record)),
          pendingRequests: wire.pendingRequests.map((record) => pendingRequestFromWire(record)),
          outboundRequests,
        },
        groups: (wire.groups ?? { owned: [], memberOf: [], invites: [] }) as CoreSnapshot["groups"],
        groupAvatars: new Map(Object.entries(wire.groupAvatars ?? {})),
        chat: wire.chat,
        sealStatus: wire.sealStatus,
        sealed: wire.sealed,
        registeredApps: wire.registeredApps,
        avatars: new Map(Object.entries(wire.avatars ?? {}).map(([key, avatar]) => [peerKey(key), avatar])),
        profiles: {
          own: wire.profile ?? { name: wire.name, bio: null, avatar: null, accent: null, ext: {}, status: null },
          friends: new Map(Object.entries(wire.friendProfileExt ?? {}).map(([key, ext]) => [peerKey(key), ext])),
          hostedApps: wire.friendHostedApps ?? undefined,
          statuses: new Map(Object.entries(wire.friendStatus ?? {}).map(([key, status]) => [peerKey(key), status])),
        },
        identity: { key },
        connection: wire.connection ?? "online",
        online: new Set(wire.online.map(peerKey)),
        audience: parsePresenceAudience(wire.audience),
        reachability: parseReachability(wire.reachability),
        settings: wire.settings ?? {
          presence: parsePresenceAudience(wire.audience),
          requests: "allowed",
          reachability: parseReachability(wire.reachability),
          relay_use: {},
          locks: {},
        },
        limits: resolveLimits(wire.limits),
        findings: wire.findings,
        versionNotices: wire.versionNotices ?? {},
        devices: wire.devices ?? { currentKey: wire.deviceKey === undefined ? key : peerKey(wire.deviceKey), now: 0 },
        requestOutbox,
        mutualFriends: new Map(Object.entries(wire.mutualFriends ?? {}).map(([id, friends]) => [id, friends.map(peerKey)])),
        ...(wire.waiting ? { waiting: { friends: wire.waiting.friends.map(peerKey), apps: wire.waiting.apps } } : {}),
      });
      supportsProfiles = wire.profile !== undefined;
      supportsOutbox = wire.outbox !== undefined;
      return {
        ...snapshot,
        ...(wire.access === undefined ? {} : { access: wire.access }),
        ...(wire.localAppHosts == null ? {} : { localAppHosts: wire.localAppHosts }),
        outbox: wire.outbox ?? { pending: 0, failed: 0 },
        inbox: wire.inbox ?? { unread: 0, actionable: 0, byKind: {} },
        shares: wire.shares ?? { total: 0, unread: 0 },
      };
    },
    subscribe(listener) {
      return channel.onEvent((event) => {
        if (event.type === "changed") listener();
      });
    },
    callLocalApp: (app, body) => channel.call({ method: "local_app_call", params: { app, body } }),
    addFriend: (to, introduction) => command("addFriend", { to, introduction }),
    invites: createRemoteInvites(channel),
    respondToRequest: (requestId, action) => command("respondToRequest", { requestId, action }),
    manageFriend: (personId, action, value) => command("manageFriend", { personId, action, value }),
    unblock: (personId) => command("unblock", { personId }),
    outbox: {
      list: async ({ limit, ...filter } = {}) => outboxPageSchema.parse(await read("outboxList", {
        ...filter,
        ...(limit !== undefined && Number.isFinite(limit) ? { limit: Math.max(1, Math.min(100, Math.trunc(limit))) } : {}),
      })),
      enqueue: (draft) => outboxCommand("outboxEnqueue", { ...draft }),
      retry: (id) => outboxCommand("outboxRetry", { id }),
      cancel: (id) => outboxCommand("outboxCancel", { id }),
      subscribe: (listener) => channel.onEvent((event) => {
        if (event.type !== "outbox.changed") return;
        const parsed = outboxItemSchema.safeParse(event.item);
        if (parsed.success) listener({ type: "outbox.changed", item: parsed.data });
      }),
    },
    groups: {
      create: (name, options) => groupCommand("groupCreate", {
        name, ...(options === undefined ? {} : { options }),
      }, true),
      rename: (groupId, name) => groupCommand("groupRename", { groupId, name }),
      setAvatar: (groupId, picture) => groupCommand("groupSetAvatar", { groupId, picture }),
      invite: (groupId, friend) => groupCommand("groupInvite", { groupId, friend }, true),
      removeMember: (groupId, friend) => groupCommand("groupRemoveMember", { groupId, friend }),
      delete: (groupId) => groupCommand("groupDelete", { groupId }),
      respondToInvite: (inviteId, answer) => groupCommand("groupRespondToInvite", { inviteId, answer }),
      leave: (groupId) => groupCommand("groupLeave", { groupId }),
    },
    setReachability: (reachability) => command("setReachability", { reachability }),
    chat: createRemoteChat(channel, limitReached),
    as: (app) => ({
      ...appData(app),
      setStatus: (status) => setStatus(app, status),
    }),
    setPresenceAudience: (audience) => command("setPresenceAudience", { audience }),
    settings: {
      get: async () => peerSettingsSchema.parse(await read("settings_get")),
      update: (patch) => command("settings_update", { patch }),
    },
    apps: {
      ...consent,
      register: (app) => writeApp("registerApp", { app }, app.visibility !== undefined),
      list: () => appCommand("listApps", {}, wireAppList),
      update: (id, patch) => writeApp("updateApp", { id, patch }, patch.visibility !== undefined),
      remove: (id) => appCommand("removeApp", { id }, wireAppDone),
      setRelayUse: (app, use) => appCommand("apps_set_relay_use", { app, use }, wireAppDone),
    },
    profile: {
      get: async () => peerProfileSchema.parse(await read("profileGet")),
      update: (patch) => supportsProfiles === false
        ? Promise.resolve({ ok: false, reason: "not_implemented", capability: "setProfile" })
        : command("profileUpdate", { patch }),
    },
    devices: {
      openLinkOffer: async (options) => {
        const answer = await command("openLinkOffer", options === undefined ? {} : { options });
        return answer.ok ? { ok: false, reason: "failed", detail: "the bridge did not supply a link offer" } : answer;
      },
      async linkNewDevice(offerText, gate) {
        if (gate !== undefined) return { ok: false, reason: "not_implemented", capability: "deviceLink" };
        try {
          const reply = await channel.call({ method: "linkNewDevice", params: { offerText } });
          return reply.ok ? { ok: true, value: remoteLink(channel, reply.value) } : failure(reply);
        } catch (error) {
          return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
        }
      },
      removeDevice: (key) => command("removeDevice", { key }),
      restoreDevice: (key) => command("restoreDevice", { key }),
      renameDevice: (key, label) => command("renameDevice", { key, label }),
      editDeviceAppearance: (key, appearance) => command("editDeviceAppearance", { key, appearance }),
      eraseDevice: progress => erase("eraseDevice", progress),
      destroyIdentity: progress => erase("destroyIdentity", progress),
      wipeLocal: () => erase("wipeLocal"),
    },
    capabilities: () => new Set([
      "addFriend", "respondToRequest", "ignoreRequest", "requestInbox", "requestOutcomes", "friendDirectory",
      "friendManagement", "friendTags", "presence", "lastSeen", "profileDisclosure",
      "settings", "groups",
      ...(supportsDeviceOps ? ["devices", "deviceOps"] as const : []),
      ...(supportsDeviceLink ? ["deviceLink"] as const : []),
      ...(supportsWipe ? ["wipe"] as const : []),
      ...(supportsAppAccess ? ["appConsent", "accessRequests"] as const : []),
      "relayUse",
      ...(supportsReactions ? ["reactions"] as const : []),
      ...(supportsOutbox ? ["retry"] as const : []),
      ...(supportsProfiles ? ["avatarBlob", "setProfile", "versionPolicy"] as const : []),
    ]),
  };
  return remote;
}
