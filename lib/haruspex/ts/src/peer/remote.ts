// a peer that runs elsewhere (the rust PeerBridge behind tauri, electron or a socket), reached
// over a two-function channel. the json contract is documented once, on rust/src/peer/bridge.rs.
// the bridge answers raw records and this side projects them, so the view-models are built once.

import { z } from "zod";
import { isAvatarData, isAvatarHash } from "../avatar/value.js";
import { DeviceOpWireSchema } from "../devices/wire.js";
import type { ExistingDeviceState } from "../devices/link/machine.js";
import { parsePeerKey, type PeerKey } from "../identity/index.js";
import { ProfileExtSchema } from "../protocol/shared.js";
import { friendEdgeSchema } from "../record/friend-edge.js";
import { outboundRequestFromWire, pendingRequestFromWire } from "../social/core/model/codec.js";
import { DEFAULT_SOCIAL_LIMITS, resolveLimits, type LimitReached, type SocialLimitName } from "../social/core/limits.js";
import { ContactProfileSchema } from "../social/profile/contact-profile.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import { validateStatus, type ProfileStatus } from "../social/profile/profile.js";
import { parsePresenceAudience } from "../social/profile/presence.js";
import { parseReachability } from "../social/profile/reachability.js";
import { parseSemver } from "../version/semver.js";
import { GroupCardSchema } from "../protocol/codegen/schema.js";
import { settingsFields } from "../sync/records.js";
import type { InboxCounts } from "../inbox/read-model/contracts.js";
import type { AppConsent, AppDataPeer, AppResult, ScopedResult } from "./apps.js";
import type { CoreSnapshot } from "./core/core.js";
import type { GroupResult } from "./groups.js";
import type { OutboxCounts, OutboxResult } from "./outbox.js";
import type { ShareCounts } from "./shares.js";
import type {
  EraseNotice, LocalPeer, Peer, PeerCapability, PeerDeviceLink, PeerFailure, PeerFinding, PeerResult, PeerSnapshot, ProfileUpdateError,
} from "./api.js";
import type { BridgeReply, Cancel, Channel } from "./ports.js";
import { listRequestOutbox, projectSnapshot } from "./snapshot.js";
import { createRemoteChat, wireChatThread } from "./chat-remote.js";
import { createRemoteNotifications, wireInboxCounts, wireShareCounts } from "./notifications-remote.js";
import { createRemoteAccess, wireAccess } from "./access-remote.js";
import { createRemoteAppData } from "./app-data-remote.js";
import { createRemoteAdmin } from "./admin-remote.js";
import { createRemoteBackup } from "./backup-remote.js";
import type { SettingsPatch } from "./core/settings/rules.js";

export type { BridgeEvent, BridgeReply, BridgeRequest, Channel } from "./ports.js";

export type RemotePeer = Pick<Peer,
  "subscribe" | "addFriend" | "respondToRequest" | "manageFriend" | "unblock" |
  "setReachability" | "setPresenceAudience" | "profile" | "devices" | "groups" | "chat" | "capabilities"> &
  Pick<LocalPeer, "outbox" | "inbox" | "shares" | "backup" | "notifications" | "subscribeEvents" | "access" | "admin" | "administeredResources"> & {
    readonly apps: Peer["apps"] & AppConsent;
    readonly settings: Peer["settings"] & { update(patch: Omit<SettingsPatch, "knocks"> & { knocks?: "friends" | "off" }): Promise<PeerResult> };
    snapshot(): Promise<PeerSnapshot & { readonly outbox: OutboxCounts; readonly inbox: InboxCounts; readonly shares: ShareCounts }>;
    /** direct app data for `app`; scoped reads are not on the bridge. */
    /** host-bound app identity; consent is checked for this id and the root peer stays host-only. */
    as(app: string): AppDataPeer & { setStatus(status: ProfileStatus | null): Promise<ScopedResult> };
  };

const wireOutboxItem = z.object({
  id: z.string(), kind: z.string(), payloadRef: z.string(),
  target: z.string().transform((text, ctx) => {
    const parsed = parsePeerKey(text);
    if (parsed.ok) return parsed.peer_key;
    ctx.addIssue({ code: "custom", message: "invalid outbox target" });
    return z.NEVER;
  }),
  firstSentAt: z.int().nonnegative(), attempts: z.int().nonnegative(), maxAttempts: z.int().positive(),
  nextAttemptAt: z.int().nonnegative().nullable(), lastError: z.string().optional(),
  expiresAt: z.int().nonnegative(), status: z.enum(["pending", "waiting", "delivered", "failed", "cancelled"]),
});
const wireOutboxPage = z.object({ items: z.array(wireOutboxItem), next: z.string().nullable() });
const wireOutboxCounts = z.object({ pending: z.int().nonnegative(), failed: z.int().nonnegative() });
const wireOutboxError = z.enum(["not_found", "invalid", "expired", "failed"]);
const queuedInvite = z.object({ value: z.string(), queued: z.literal(true) });

const wireAppFailure = z.union([
  z.object({ ok: z.literal(false), reason: z.literal("invalid_app"), detail: z.string(), error: z.enum([
    "invalid-entry", "description-too-long", "description-control-character",
    "icon-not-data-url", "icon-mime-not-allowed", "icon-too-large",
  ]) }),
  z.object({ ok: z.literal(false), reason: z.enum(["not_found", "failed"]), detail: z.string() }),
]);
const wireAppDone = z.union([z.object({ ok: z.literal(true) }), wireAppFailure]);
const unsupportedAppVisibility = { ok: false, reason: "failed", detail: "app visibility is not supported by the bridge" } as const;
const wireAppVisibility = z.enum(["public", "invite_only"]).optional();
const wireAppList = z.union([
  z.object({ ok: z.literal(true), value: z.array(z.object({
    id: z.string(), name: z.string(), description: z.string().optional(), icon: z.string().optional(),
    visibility: wireAppVisibility,
    relay: z.object({ key: z.string().transform(peerKey), provides: z.boolean(), checkedAt: z.int().nonnegative().optional() }).optional(),
  })) }),
  wireAppFailure,
]);

const version = z.number().int().positive();
const wireStatus = z.custom<ProfileStatus>((value) => validateStatus(value).ok);
const wireProfile = ContactProfileSchema.extend({
  avatar: z.string().refine(isAvatarHash).nullable(),
  ext: ProfileExtSchema.pipe(z.record(z.string(), z.object({ v: version }).catchall(z.json()))),
  // a bridge from before the status sends none.
  status: wireStatus.nullable().default(null),
});
const profileError = z.enum({
  display_name_too_long: "display_name_too_long",
  display_name_forbidden_character: "display_name_forbidden_character",
  bio_too_long: "bio_too_long",
  bio_too_many_lines: "bio_too_many_lines",
  bio_forbidden_character: "bio_forbidden_character",
  avatar_too_large: "avatar_too_large",
  avatar_invalid: "avatar_invalid",
  handle_invalid: "handle_invalid",
  accent_invalid: "accent_invalid",
  ext_invalid: "ext_invalid",
  ext_too_large: "ext_too_large",
  status_too_long: "status_too_long",
  status_forbidden_character: "status_forbidden_character",
  status_emoji_invalid: "status_emoji_invalid",
  status_clear_at_invalid: "status_clear_at_invalid",
  status_invalid: "status_invalid",
} satisfies { [Code in ProfileUpdateError]: Code });

const wireAvatar = z.union([
  z.object({ avatar: z.string().refine(isAvatarData) }),
  z.object({ avatarPending: z.literal(true) }),
]);

const settingNames = z.enum(["presence", "requests", "reachability", "knocks"]);
const knockAudience = z.enum(["friends", "off"]);
const wireSettings = z.object({
  presence: z.enum(["everyone", "friends", "nobody"]),
  requests: z.enum(["allowed", "not_allowed"]),
  reachability: z.enum(["open", "friends", "nobody"]),
  knocks: knockAudience.optional(),
  locks: z.object({
    presence: z.object({
      value: z.enum(["everyone", "friends", "nobody"]), reason: z.string(),
    }).optional(),
    requests: z.object({
      value: z.enum(["allowed", "not_allowed"]), reason: z.string(),
    }).optional(),
    reachability: z.object({
      value: z.enum(["open", "friends", "nobody"]), reason: z.string(),
    }).optional(),
    knocks: z.object({ value: knockAudience, reason: z.string() }).optional(),
  }),
});

const wireRelayConnections = z.object({
  relays: z.array(z.object({ key: z.string().transform(peerKey), policy: z.enum(["use", "off"]) })),
  holding: settingsFields.shape.relay_policy.unwrap().extend({
    maxBytes: z.int().nonnegative().optional(),
    maxBytesPerPeer: z.int().nonnegative().optional(),
    maxBytesPerTarget: z.int().nonnegative().optional(),
    slotFloorMs: z.int().nonnegative().optional(),
  }),
});
const wireBackup = z.array(z.int().min(0).max(255)).transform(bytes => Uint8Array.from(bytes));
const eraseKey = z.string().transform(peerKey);
const wireErase = z.object({
  notified: z.array(z.object({
    peer: eraseKey, to: z.enum(["device", "relay", "friend"]),
    outcome: z.enum(["sent", "unreachable", "timed_out", "failed"]),
  })),
  backup: z.array(z.object({ hub: eraseKey, outcome: z.string() })),
  wiped: z.boolean(),
});
const wireDeviceSet = z.object({
  identity: z.string().transform(peerKey),
  rules: z.number().int().nonnegative(),
  retired: z.boolean(),
  devices: z.array(z.object({
    key: z.string().transform(peerKey),
    status: z.enum(["active", "suspended", "removed"]),
    label: z.string().nullable(),
    addedBy: z.string().transform(peerKey).nullable(),
    addedAt: UnixMillisSchema,
    removedBy: z.string().transform(peerKey).nullable(),
    removedAt: UnixMillisSchema.nullable(),
    conflict: z.boolean().optional(),
    reason: z.enum(["dispute", "unvouched_add"]).optional(),
  })),
  heads: z.array(z.string()),
  rejected: z.array(z.object({
    id: z.string(), reason: z.enum([
      "bad_signature", "bad_acceptance", "unknown_dependency", "signer_not_active",
      "wrong_identity", "key_already_known", "would_leave_no_devices", "malformed",
    ]),
  })),
  degraded: z.array(z.string()),
});
const wireDeviceHistory = z.object({
  set: wireDeviceSet.nullable().optional(),
  ops: z.array(DeviceOpWireSchema),
  frozen: z.boolean(),
  rulesTooNew: z.boolean(),
}).transform(({ set, ...history }) => ({ ...history, set: set ?? undefined }));
const wireDevices = z.object({
  currentKey: z.string().transform(peerKey),
  now: z.number().int().nonnegative(),
  history: wireDeviceHistory.optional(),
});

const baseSnapshot = z.object({
  key: z.string(),
  deviceKey: z.string().optional(),
  connection: z.enum(["online", "connecting", "offline"]).optional(),
  name: z.string(),
  edges: z.array(z.unknown()),
  pendingRequests: z.array(z.unknown()),
  outboundRequests: z.array(z.unknown()),
  online: z.array(z.string()),
  audience: z.unknown(),
  reachability: z.unknown(),
  settings: wireSettings.optional(),
  access: wireAccess.optional(),
  limits: z.record(z.string(), z.number()).optional(),
  outbox: wireOutboxCounts.optional(),
  inbox: wireInboxCounts.optional(),
  shares: wireShareCounts.optional(),
  findings: z.array(z.object({ code: z.string(), detail: z.string(), count: z.int().positive().optional() })
    .transform(({ code, detail, count }): PeerFinding =>
      code === "requests_suppressed" && count !== undefined ? { code, detail, count } : { code, detail })),
  groups: z.object({
    owned: z.array(z.object({
      row: z.unknown(),
      body: z.object({
        groupId: z.string(),
        card: GroupCardSchema,
        members: z.array(z.string()),
        pending: z.array(z.object({ id: z.string(), peer: z.string() })),
      }),
    })),
    memberOf: z.array(z.object({
      row: z.unknown(),
      body: z.object({
        groupId: z.string(),
        inviteId: z.string(),
        owner: z.string(),
        card: GroupCardSchema,
        status: z.enum(["pending", "member"]),
        expiresAt: z.number().optional(),
      }),
    })),
    invites: z.array(z.object({
      row: z.unknown(),
      body: z.object({
        groupId: z.string(),
        inviteId: z.string(),
        owner: z.string(),
        card: GroupCardSchema,
        status: z.enum(["pending", "member"]),
        expiresAt: z.number().optional(),
      }),
    })),
  }).optional(),
  /** chat threads; absent from bridges without chat. */
  chat: z.array(wireChatThread).optional(),
  sealStatus: z.enum(["ready", "loading", "unavailable"]).optional(),
  sealed: z.array(z.object({
    peer: z.string().transform(peerKey),
    state: z.enum(["ready", "waiting_for_device", "catching_up", "removed", "unsupported_suite"]),
    devices: z.array(z.string()), suite: z.string(), classicalOnly: z.boolean(),
  })).optional(),
  /** group pictures by hash; absent from bridges that do not serve them yet. */
  groupAvatars: z.record(z.string(), z.union([
    z.object({ avatar: z.string() }).strict(), z.object({ avatarPending: z.literal(true) }).strict(),
  ])).optional(),
  appVisibility: z.boolean().optional(),
  relaySettings: z.boolean().optional(),
  reactions: z.boolean().optional(),
  deviceOps: z.boolean().optional(),
  deviceLink: z.boolean().optional(),
  wipe: z.boolean().optional(),
  devices: wireDevices.optional(),
  registeredApps: z.array(z.object({
    app: z.string(), name: z.string(), icon: z.string().optional(), visibility: wireAppVisibility,
  })).optional(),
});
const wireAppCapabilities = baseSnapshot.pick({ appVisibility: true });

const deviceError = z.enum(["refused", "busy", "bad_offer", "expired", "not_active", "would_leave_no_devices"]);
const groupError = z.enum([
  "already_invited", "already_member", "failed", "invalid_answer", "invalid_card",
  "not_a_friend", "not_active", "not_found", "unreachable", "unsupported",
]);
const wireSnapshot = z.union([
  baseSnapshot.extend({
    profile: wireProfile,
    avatars: z.record(z.string(), wireAvatar),
    friendProfileExt: z.record(z.string(), z.record(z.string(), version)),
    friendStatus: z.record(z.string(), wireStatus).optional(),
    versionNotices: z.record(z.string(), z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("deprecated") }),
      z.object({ kind: z.literal("update-required"), min: z.string().refine((value) => parseSemver(value).ok) }),
    ])),
  }),
  baseSnapshot.extend({
    profile: z.never().optional(),
    avatars: z.never().optional(),
    friendProfileExt: z.never().optional(),
    friendStatus: z.never().optional(),
    versionNotices: z.never().optional(),
  }),
]);

function snapshotIssue(issue: z.core.$ZodIssue, parent: readonly PropertyKey[] = []): string {
  const path = [...parent, ...issue.path];
  if (issue.code === "invalid_union" && issue.errors[0]?.[0]) {
    return snapshotIssue(issue.errors[0][0], path);
  }
  return `${path.map(String).join(".") || "snapshot"}: ${issue.message}`;
}

function peerKey(text: string): PeerKey {
  const parsed = parsePeerKey(text);
  if (!parsed.ok) throw new Error(`the bridge sent an invalid peer key: ${text}`);
  return parsed.peer_key;
}

const wireLimitReached = z.object({
  limit: z.enum(Object.keys(DEFAULT_SOCIAL_LIMITS) as [SocialLimitName, ...SocialLimitName[]]),
  max: z.number().int().nonnegative(),
  current: z.number().int().nonnegative(),
});

/** a `limit_reached` reply as the typed failure, or undefined for any other reply or a malformed one. */
function limitReached({ code, message, ...fields }: Extract<BridgeReply, { ok: false }>["error"]): LimitReached | undefined {
  const parsed = code === "limit_reached" ? wireLimitReached.safeParse(fields) : undefined;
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
    const parsed = profileError.safeParse(reply.error.profileError);
    return parsed.success
      ? { ok: false, reason: "invalid_profile", error: parsed.data, detail: message }
      : { ok: false, reason: "failed", detail: `the bridge sent an invalid profile error: ${message}` };
  }
  if (code === "locked") {
    const setting = settingNames.safeParse(reply.error.setting);
    return setting.success
      ? { ok: false, reason: "locked", setting: setting.data, detail: message }
      : { ok: false, reason: "failed", detail: `the bridge sent an invalid setting error: ${message}` };
  }
  const parsed = deviceError.safeParse(code);
  return { ok: false, reason: parsed.success ? parsed.data : "failed", detail: message };
}

// controls are bound to an offer, so a stale tab cannot confirm the next ceremony.
const linkView = z.object({
  id: z.string().min(1),
  state: z.custom<ExistingDeviceState>((state) =>
    z.object({ phase: z.string(), offer: z.object({ nonce: z.string().length(22) }) }).safeParse(state).success),
  words: z.array(z.string()).length(4).nullable(),
});

function remoteLink(channel: Channel, initial: unknown): PeerDeviceLink {
  let view = linkView.parse(initial);
  const params = { id: view.id };
  const listeners = new Set<(state: ExistingDeviceState) => void>();
  let tail = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    tail = tail.then(work).catch((error) => { console.error("device link bridge call failed", error); });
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
  let supportsProfiles: boolean | undefined;
  let supportsOutbox = false;
  let supportsAppVisibility: boolean | undefined;
  let supportsRelaySettings = false;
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

  async function relayCommand(method: string, params: Record<string, unknown>): Promise<PeerResult> {
    const result = await settingsCall(method, params, z.null());
    return result.ok ? { ok: true } : result;
  }

  // the bridge returns the report only; progress replays it.
  async function erase(method: "eraseDevice" | "destroyIdentity" | "wipeLocal", progress?: (notice: EraseNotice) => void) {
    const result = await settingsCall(method, {}, wireErase);
    if (result.ok) result.value.notified.forEach(notice => progress?.(notice));
    return result;
  }

  async function appCommand<T>(
    method: string, params: Record<string, unknown>, schema: z.ZodType<AppResult<T>>,
  ): Promise<AppResult<T>> {
    try {
      const reply = await channel.call({ method, params });
      return reply.ok ? schema.parse(reply.value) : { ok: false, reason: "failed", detail: reply.error.message };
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
      if (reply.ok) return { ok: true, value: wireOutboxItem.parse(reply.value) };
      const limited = limitReached(reply.error);
      if (limited) return limited;
      const parsed = wireOutboxError.safeParse(reply.error.code);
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
          const queued = queuedInvite.parse(reply.value);
          return { ok: true, ...queued } as GroupResult<T>;
        }
        return (hasValue ? { ok: true, value: reply.value as T } : { ok: true }) as GroupResult<T>;
      }
      const limited = limitReached(reply.error);
      if (limited) return limited;
      const reason = groupError.safeParse(reply.error.code);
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
    access,
    async snapshot() {
      const parsed = wireSnapshot.safeParse(await read("snapshot"));
      if (!parsed.success) throw new Error(`invalid peer snapshot at ${snapshotIssue(parsed.error.issues[0])}`);
      const wire = parsed.data;
      supportsAppVisibility = wire.appVisibility === true;
      supportsRelaySettings = wire.relaySettings === true;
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
        ? [] : await listRequestOutbox(remote.outbox).catch((error: unknown) => {
          console.warn("request outbox unavailable", error);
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
          locks: {},
        },
        limits: resolveLimits(wire.limits),
        findings: wire.findings,
        versionNotices: wire.versionNotices ?? {},
        devices: wire.devices ?? { currentKey: wire.deviceKey === undefined ? key : peerKey(wire.deviceKey), now: 0 },
        requestOutbox,
      });
      supportsProfiles = wire.profile !== undefined;
      supportsOutbox = wire.outbox !== undefined;
      return {
        ...snapshot,
        ...(wire.access === undefined ? {} : { access: wire.access }),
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
    addFriend: (to, introduction) => command("addFriend", { to, introduction }),
    respondToRequest: (requestId, action) => command("respondToRequest", { requestId, action }),
    manageFriend: (personId, action, value) => command("manageFriend", { personId, action, value }),
    unblock: (personId) => command("unblock", { personId }),
    outbox: {
      list: async ({ limit, ...filter } = {}) => wireOutboxPage.parse(await read("outboxList", {
        ...filter,
        ...(limit !== undefined && Number.isFinite(limit) ? { limit: Math.max(1, Math.min(100, Math.trunc(limit))) } : {}),
      })),
      enqueue: (draft) => outboxCommand("outboxEnqueue", { ...draft }),
      retry: (id) => outboxCommand("outboxRetry", { id }),
      cancel: (id) => outboxCommand("outboxCancel", { id }),
      subscribe: (listener) => channel.onEvent((event) => {
        if (event.type !== "outbox.changed") return;
        const parsed = wireOutboxItem.safeParse(event.item);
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
      ...createRemoteAppData(channel)(app),
      setStatus: (status) => setStatus(app, status),
    }),
    setPresenceAudience: (audience) => command("setPresenceAudience", { audience }),
    settings: {
      get: async () => wireSettings.parse(await read("settings_get")),
      update: (patch) => command("settings_update", { patch }),
      connections: () => settingsCall("settings_connections", {}, wireRelayConnections),
      addRelay: (key) => relayCommand("settings_add_relay", { key }),
      removeRelay: (key) => relayCommand("settings_remove_relay", { key }),
      setRelayPolicy: (key, policy) => relayCommand("settings_set_relay_policy", { key, policy }),
      setRelayHolding: (holdFor) => relayCommand("settings_set_relay_holding", { holdFor }),
      exportBackup: () => settingsCall("settings_export_backup", {}, wireBackup),
    },
    apps: {
      ...consent,
      register: (app) => writeApp("registerApp", { app }, app.visibility !== undefined),
      list: () => appCommand("listApps", {}, wireAppList),
      update: (id, patch) => writeApp("updateApp", { id, patch }, patch.visibility !== undefined),
      remove: (id) => appCommand("removeApp", { id }, wireAppDone),
    },
    profile: {
      get: async () => wireProfile.parse(await read("profileGet")),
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
      ...(supportsRelaySettings ? ["relayList", "relayPolicy"] as const : []),
      ...(supportsReactions ? ["reactions"] as const : []),
      ...(supportsOutbox ? ["retry"] as const : []),
      ...(supportsProfiles ? ["avatarBlob", "setProfile", "versionPolicy"] as const : []),
    ]),
  };
  return remote;
}
