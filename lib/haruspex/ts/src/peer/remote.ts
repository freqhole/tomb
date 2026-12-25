// a peer that runs elsewhere (the rust PeerBridge behind tauri, electron or a socket), reached
// over a two-function channel. the json contract is documented once, on rust/src/peer/bridge.rs.
// the bridge answers raw records and this side projects them, so the view-models are built once.

import { z } from "zod";
import { isAvatarData, isAvatarHash } from "../avatar/value.js";
import type { ExistingDeviceState } from "../devices/link/machine.js";
import { parsePeerKey, type PeerKey } from "../identity/index.js";
import { ProfileExtSchema } from "../protocol/shared.js";
import { friendEdgeSchema } from "../record/friend-edge.js";
import { outboundRequestFromWire, pendingRequestFromWire } from "../social/core/model/codec.js";
import { DEFAULT_SOCIAL_LIMITS, resolveLimits, type LimitReached, type SocialLimitName } from "../social/core/limits.js";
import { ContactProfileSchema } from "../social/profile/contact-profile.js";
import { validateStatus, type ProfileStatus } from "../social/profile/profile.js";
import { parsePresenceAudience } from "../social/profile/presence.js";
import { parseReachability } from "../social/profile/reachability.js";
import { parseSemver } from "../version/semver.js";
import { GroupCardSchema } from "../protocol/codegen/schema.js";
import type { CoreSnapshot } from "./core/core.js";
import type { GroupResult } from "./groups.js";
import type {
  Peer, PeerCapability, PeerDeviceLink, PeerFailure, PeerResult, ProfileUpdateError,
} from "./api.js";
import type { Cancel } from "./ports.js";
import { projectSnapshot } from "./snapshot.js";

export interface BridgeRequest {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export type BridgeReply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: {
    readonly code: string;
    readonly message: string;
    readonly capability?: string;
    readonly profileError?: string;
    readonly field?: string;
    readonly setting?: string;
    /** with code `limit_reached`: which limit, its maximum and the count it was checked against. */
    readonly limit?: string;
    readonly max?: number;
    readonly current?: number;
  } };

export interface BridgeEvent {
  readonly type: string;
}

/** everything a shell forwards: requests one way, change events the other. */
export interface Channel {
  call(request: BridgeRequest): Promise<BridgeReply>;
  onEvent(listener: (event: BridgeEvent) => void): Cancel;
}

export type RemotePeer = Pick<Peer,
  "snapshot" | "subscribe" | "addFriend" | "respondToRequest" | "manageFriend" | "unblock" |
  "setReachability" | "setPresenceAudience" | "profile" | "settings" | "devices" | "groups" | "capabilities">;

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

const settingNames = z.enum(["presence", "requests", "reachability"]);
const wireSettings = z.object({
  presence: z.enum(["everyone", "friends", "nobody"]),
  requests: z.enum(["allowed", "not_allowed"]),
  reachability: z.enum(["open", "friends", "nobody"]),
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
  }),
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
  limits: z.record(z.string(), z.number()).optional(),
  findings: z.array(z.object({ code: z.string(), detail: z.string() })),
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
  /** group pictures by hash; absent from bridges that do not serve them yet. */
  groupAvatars: z.record(z.string(), z.union([
    z.object({ avatar: z.string() }).strict(), z.object({ avatarPending: z.literal(true) }).strict(),
  ])).optional(),
});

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
  let supportsProfiles: boolean | undefined;

  async function read(method: "snapshot" | "profileGet" | "settings_get"): Promise<unknown> {
    const reply = await channel.call({ method, params: {} });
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

  async function groupCommand<T>(
    method: string,
    params: Record<string, unknown>,
    hasValue = false,
  ): Promise<GroupResult<T>> {
    try {
      const reply = await channel.call({ method, params });
      if (reply.ok) {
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
    async snapshot() {
      const wire = wireSnapshot.parse(await read("snapshot"));
      const key = peerKey(wire.key);
      const edge = friendEdgeSchema();
      const snapshot = projectSnapshot({
        snapshot: {
          edges: wire.edges.map((record) => edge.parse(record)),
          pendingRequests: wire.pendingRequests.map((record) => pendingRequestFromWire(record)),
          outboundRequests: wire.outboundRequests.map((record) => outboundRequestFromWire(record)),
        },
        groups: (wire.groups ?? { owned: [], memberOf: [], invites: [] }) as CoreSnapshot["groups"],
        groupAvatars: new Map(Object.entries(wire.groupAvatars ?? {})),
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
        devices: { currentKey: wire.deviceKey === undefined ? key : peerKey(wire.deviceKey), now: 0 },
      });
      supportsProfiles = wire.profile !== undefined;
      return snapshot;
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
    setPresenceAudience: (audience) => command("setPresenceAudience", { audience }),
    settings: {
      get: async () => wireSettings.parse(await read("settings_get")),
      update: (patch) => command("settings_update", { patch }),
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
    },
    capabilities: () => new Set([
      "addFriend", "respondToRequest", "requestInbox", "requestOutcomes", "friendDirectory",
      "friendManagement", "friendTags", "presence", "lastSeen", "profileDisclosure",
      "settings", "groups",
      ...(supportsProfiles ? ["avatarBlob", "setProfile", "versionPolicy"] as const : []),
    ]),
  };
  return remote;
}
