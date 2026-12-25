// the own profile through the peer: reading it, changing it, answering profile requests with what
// the disclosure rule allows, pushing a change to friends, and keeping the app namespaces friends send.
// own app namespaces and friends' namespaces live in opaque records on this device.

import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import type { SocialSnapshot, SocialTransaction } from "../../../social/core/contracts.js";
import type { JsonValue } from "../../../social/policy/types.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { ProfileRules, validateStatus, type ProfileStatus } from "../../../social/profile/profile.js";
import type { CoreContext } from "../context.js";
import { isFriend } from "../devices/directory.js";
import { checkPatch, disclosedFields, extVersions, profileResponse, type OwnProfile, type ProfilePatch, type ProfileUpdateError } from "./rules.js";

const OWN_KIND = "peer_core_own_ext";
const OWN_ID = RecordIdSchema.parse("own_ext");
const FRIEND_KIND = "peer_core_friend_ext";
const FRIEND_STATUS_KIND = "peer_core_friend_status";

async function transact<T>(ctx: CoreContext, work: (tx: SocialTransaction) => Promise<T>, commit = false): Promise<T> {
  const tx = await ctx.store.begin();
  try {
    const value = await work(tx);
    await (commit ? tx.commit() : tx.rollback());
    return value;
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

const put = (ctx: CoreContext, kind: string, text: string, value: JsonValue) => transact(ctx, async (tx) => {
  const id = RecordIdSchema.parse(text);
  const existing = await tx.loadOpaque(kind, id, DEFAULT_RECORD_LIMITS);
  await tx.compareExchangeOpaque(kind, id, existing?.revision ?? null, {
    recordKind: kind, id, revision: (existing?.revision ?? -1) + 1, updatedAt: ctx.clock.now(),
    deletedAt: null, version: 1, value,
  }, DEFAULT_RECORD_LIMITS);
}, true);

export async function readOwnProfile(ctx: CoreContext): Promise<OwnProfile> {
  const record = await transact(ctx, (tx) => tx.loadOpaque(OWN_KIND, OWN_ID, DEFAULT_RECORD_LIMITS));
  const { name, bio = null, avatar = null, accent = null } = ctx.profile;
  return {
    name, bio, avatar, accent, ext: record?.deletedAt === null ? record.value as OwnProfile["ext"] : {},
    status: current(ctx.status, ctx.clock.now()),
  };
}

/** a status whose `clearAt` has passed is already gone, even before its clear is written. */
const current = (status: ProfileStatus | null | undefined, now: number) =>
  status && (status.clearAt === undefined || status.clearAt > now) ? status : null;

/**
 * the own profile, the app namespaces each current friend has shown us with their versions, and
 * each current friend's status while it has not passed its `clearAt`.
 */
export async function readProfiles(ctx: CoreContext, { edges }: SocialSnapshot) {
  const friends = new Set(edges.filter((edge) => edge.deleted_at == null && isFriend(edge.status)).map((edge) => edge.peer_key));
  const [rows, statusRows] = await transact(ctx, (tx) => Promise.all([
    tx.listOpaque(FRIEND_KIND, DEFAULT_RECORD_LIMITS), tx.listOpaque(FRIEND_STATUS_KIND, DEFAULT_RECORD_LIMITS),
  ]));
  const now = ctx.clock.now();
  const ofFriend = (id: string, deletedAt: number | null) => {
    const key = parsePeerKey(id);
    return key.ok && deletedAt === null && friends.has(key.peer_key) ? key.peer_key : undefined;
  };
  return {
    own: await readOwnProfile(ctx),
    friends: new Map(rows.flatMap(({ id, deletedAt, value }): [PeerKey, Readonly<Record<string, number>>][] => {
      const key = ofFriend(id, deletedAt);
      return key ? [[key, extVersions(value)]] : [];
    })),
    statuses: new Map(statusRows.flatMap(({ id, deletedAt, value }): [PeerKey, ProfileStatus][] => {
      const key = ofFriend(id, deletedAt);
      const valid = validateStatus(value);
      const status = valid.ok ? current(valid.value, now) : null;
      return key && status ? [[key, status]] : [];
    })),
  };
}

/** what a profile request from `from` gets: nothing for a blocked peer, otherwise the disclosed fields. */
export async function profileReply(ctx: CoreContext, from: PeerKey) {
  const snapshot = await ctx.read([from]);
  const status = liveEdge(snapshot, from)?.status;
  if (status === "blocked") return;
  const fields = disclosedFields(snapshot.policy, ctx.options.profileDisclosure,
    { audiences: [isFriend(status) ? "friend" : "stranger"], groups: [] });
  return profileResponse(await readOwnProfile(ctx), fields);
}

/** keeps the app namespaces a friend showed us, as sent; they are shown, not interpreted. */
export async function receiveProfileExt(ctx: CoreContext, from: PeerKey, ext: Record<string, JsonValue> | undefined) {
  if (isFriend(liveEdge(await ctx.readSender(from), from)?.status)) await put(ctx, FRIEND_KIND, from, ext ?? {});
}

/**
 * keeps the status a friend showed us; a reply without one, or with one that breaks the profile
 * rules, clears what was kept. a stranger's status is never kept.
 */
export async function receiveProfileStatus(ctx: CoreContext, from: PeerKey, status: unknown) {
  if (!isFriend(liveEdge(await ctx.readSender(from), from)?.status)) return;
  const valid = status === undefined ? undefined : validateStatus(status);
  await put(ctx, FRIEND_STATUS_KIND, from, valid?.ok ? { ...valid.value } : null);
}

export async function updateProfile(
  ctx: CoreContext, patch: ProfilePatch,
): Promise<{ readonly ok: true } | {
  readonly ok: false; readonly reason: "invalid_profile"; readonly error: ProfileUpdateError; readonly detail: string;
}> {
  const snapshot = await ctx.read();
  const { policy } = snapshot;
  const rules = ProfileRules.fromLimits(policy.profileRules).intersect(ProfileRules.fromLimits(policy.appBounds.profileRules));
  const checked = checkPatch(patch, (await readOwnProfile(ctx)).ext, rules, ctx.clock.now());
  if (!checked.ok) return { ok: false, reason: "invalid_profile", error: checked.error, detail: `profile not changed: ${checked.error}` };
  if (checked.picture !== undefined) await ctx.avatars.writeOwn(checked.picture);
  if (Object.keys(checked.fields).length) await ctx.writeSyncFields("own_profile", checked.fields);
  if (checked.fields.avatar === null) await ctx.avatars.cleanup();
  if (checked.ext) await put(ctx, OWN_KIND, OWN_ID, checked.ext);
  // friends learn the change now when reachable, otherwise from the next profile request; never by relay.
  const body = profileResponse(await readOwnProfile(ctx),
    disclosedFields(policy, ctx.options.profileDisclosure, { audiences: ["friend"], groups: [] }));
  for (const edge of snapshot.edges) {
    if (edge.deleted_at == null && edge.peer_key !== null && isFriend(edge.status)) {
      ctx.track(ctx.send(edge.peer_key, body).catch(() => "failed"));
    }
  }
  ctx.options.onChange?.();
  return { ok: true };
}
