// the own profile through the peer: reading it, changing it, answering profile requests with what
// the disclosure rule allows, pushing a change to friends, and keeping the app namespaces friends send.
// own app namespaces and friends' namespaces live in opaque records on this device.

import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isAvatarHash } from "../../../avatar/value.js";
import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { logger } from "../../../log.js";
import { decodeMessageTolerant, encodeMessage } from "../../../protocol/codec.js";
import type { ProfileResponseMessage } from "../../../protocol/messages.js";
import { canonicalJson } from "../../../record/canonical.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import type { SocialSnapshot, SocialTransaction } from "../../../social/core/contracts.js";
import type { JsonValue } from "../../../social/policy/types.js";
import { createExtRegistry } from "../../../record/ext_registry.js";
import { authorize } from "../../../social/access/rules.js";
import { grantsFromRecords } from "../../../social/access/grant.js";
import type { Scope } from "../../../social/access/scope.js";
import { RecordIdSchema, type UnixMillis } from "../../../social/core/primitives.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { readRequestProfile, REQUEST_PROFILE_KEY } from "../../../social/profile/contact-profile.js";
import { ProfileRules, validateStatus, type ProfileStatus } from "../../../social/profile/profile.js";
import type { Stream } from "../../../transport/ports.js";
import type { BridgeSnapshot } from "../../codegen/schema.js";
import type { CoreContext } from "../context.js";
import { dialDevice } from "../devices/dial.js";
import { isFriend } from "../devices/directory.js";
import { scopeFor } from "../ids.js";
import { appAnswers, loadSettings, readAppStatuses } from "../presence/settings.js";
import { checkPatch, disclosedCard, disclosedFields, extVersions, FRIEND_EXT_KIND, HOSTED_APPS_NAMESPACE, profileResponse, type OwnProfile, type ProfilePatch, type ProfileUpdateError } from "./rules.js";
import { mutualsKeyExt, rotateMutualsKey } from "./mutuals.js";
import { appRelaysInUse } from "./relay-hubs.js";
import { readHostedApps } from "./schema.js";

const OWN_KIND = "peer_core_own_ext";
const OWN_ID = RecordIdSchema.parse("own_ext");
const FRIEND_KIND = FRIEND_EXT_KIND;
const FRIEND_STATUS_KIND = "peer_core_friend_status";
const log = logger("peer.profile");

function revision(body: unknown): string | undefined {
  try {
    // hash the wire value, skipping undefined optionals added by the decoder.
    return bytesToHex(blake3(canonicalJson(JSON.parse(JSON.stringify(body)))));
  } catch {
    log.warn("revision-failed", "profile revision failed");
    return undefined;
  }
}

async function profileIdentity(ctx: CoreContext, device: PeerKey) {
  if (ctx.reachability === "nobody") return;
  const sender = await ctx.devices?.resolve(device);
  if (ctx.devices && (sender?.kind !== "friend" || !(await ctx.devices.active(ctx.key)).includes(ctx.options.transport.self))) return;
  const peer = sender?.kind === "friend" ? sender.identity : device;
  return peer === ctx.key ? undefined : peer;
}

export async function advertiseProfileRevision(ctx: CoreContext, device: PeerKey) {
  const peer = await profileIdentity(ctx, device);
  const body = peer && await profileReply(ctx, peer, true);
  const profileRevision = body && revision(body);
  return profileRevision === undefined ? {} : { profileRevision };
}

const requests = new WeakMap<CoreContext, {
  revisions: Map<PeerKey, string>;
  pending: Map<PeerKey, Stream | undefined>;
  closed?: true;
}>();

function state(ctx: CoreContext) {
  let entry = requests.get(ctx);
  if (!entry) requests.set(ctx, entry = { revisions: new Map(), pending: new Map() });
  return entry;
}

export function closeProfileRequests(ctx: CoreContext) {
  const entry = requests.get(ctx);
  if (!entry) return;
  entry.closed = true;
  for (const stream of entry.pending.values()) stream?.close();
}

export function pruneProfileRevisions(ctx: CoreContext, snapshot: SocialSnapshot) {
  const entry = requests.get(ctx);
  if (!entry?.revisions.size) return;
  const friends = new Set(snapshot.edges.filter((edge) => edge.deleted_at == null && isFriend(edge.status))
    .map((edge) => edge.peer_key));
  for (const peer of entry.revisions.keys()) {
    if (!friends.has(peer)) entry.revisions.delete(peer);
  }
}

export async function observeProfileRevision(ctx: CoreContext, device: PeerKey, offered: string | undefined) {
  if (offered === undefined) return;
  log.debug("observe", "checking profile revision");
  const entry = state(ctx);
  if (entry.closed) return;
  const peer = await profileIdentity(ctx, device);
  if (!peer || ctx.versions.refusal(peer)) return;
  const edge = liveEdge(await ctx.readSender(peer), peer);
  if (!edge || !isFriend(edge.status)) return;
  const { card } = edge;
  const { revisions, pending } = entry;
  const known = revisions.get(peer);
  if (entry.closed || known === offered || pending.has(peer)) return;
  pending.set(peer, undefined);
  let stream: Stream | undefined;
  let frames: AsyncIterator<Uint8Array> | undefined;
  let cancel: (() => void) | undefined;
  let expired = false;
  try {
    // the card exchanged on becoming friends often already equals the disclosed profile.
    if (known === undefined && card &&
        revision(profileResponse({ ...card, ext: {}, status: null }, ["name", "bio", "avatar", "accent"])) === offered &&
        await transact(ctx, async (tx) => {
          const id = RecordIdSchema.parse(peer);
          return !await tx.loadOpaque(FRIEND_KIND, id, DEFAULT_RECORD_LIMITS) &&
            !await tx.loadOpaque(FRIEND_STATUS_KIND, id, DEFAULT_RECORD_LIMITS);
        })) {
      if (!revisions.has(peer)) revisions.set(peer, offered);
      return;
    }
    if (entry.closed) return;
    stream = await dialDevice(ctx, peer, device);
    if (!stream || entry.closed) {
      if (!entry.closed) log.warn("dial-unavailable", "profile request unavailable", { reason: "unavailable" });
      return;
    }
    pending.set(peer, stream);
    const opened = stream;
    cancel = ctx.clock.schedule((ctx.clock.now() + 10_000) as UnixMillis, () => {
      expired = true;
      opened.close();
    });
    await ctx.deviceExchange?.announce(peer, device, stream);
    await stream.send(encodeMessage({ kind: "core", message: { type: "profile-request", v: 1 } }));
    frames = stream.frames()[Symbol.asyncIterator]();
    const first = await frames.next();
    if (first.done || entry.closed) return;
    if (!ctx.inboundBudget.allow(device) || await profileIdentity(ctx, device) !== peer || ctx.versions.refusal(peer)) {
      ctx.inboundBudget.drop(device, "profile");
      return;
    }
    // a push that arrived while waiting already updated the card.
    if (expired || entry.closed || revisions.get(peer) !== known) return;
    const reply = decodeMessageTolerant(first.value);
    if (reply.kind === "message" && reply.message.kind === "core" && reply.message.message.type === "profile-response") {
      await receiveProfile(ctx, peer, device, reply.message.message);
    }
  } finally {
    cancel?.();
    stream?.close();
    pending.delete(peer);
    await frames?.return?.();
  }
}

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

export async function readOwnProfile(ctx: CoreContext, tx?: SocialTransaction): Promise<OwnProfile> {
  const load = (tx: SocialTransaction) => tx.loadOpaque(OWN_KIND, OWN_ID, DEFAULT_RECORD_LIMITS);
  const [record, social, saved] = tx === undefined
    ? await transact(ctx, (transaction) => Promise.all([
      load(transaction), transaction.load(scopeFor(ctx.key, [], ["app_grant"])), loadSettings(ctx, transaction),
    ]))
    : await Promise.all([load(tx), tx.load(scopeFor(ctx.key, [], ["app_grant"])), loadSettings(ctx, tx)]);
  const { name, bio = null, avatar = null, accent = null } = ctx.profile;
  const manual = current(ctx.status, ctx.clock.now());
  const activity = appAnswers(saved.app_activity);
  const statuses = readAppStatuses(saved.app_statuses);
  const registry = ctx.options.extensions ?? createExtRegistry();
  const grants = grantsFromRecords(social.appGrants);
  const now = ctx.clock.now();
  const action: Scope = { kind: "action", name: "status:write" };
  const selected = Object.entries(statuses)
    .filter(([app, value]) => activity[app] === true && value.status !== null && current(value.status, now) !== null &&
      authorize({ unlisted: ctx.options.unlisted ?? "prompt" }, grants, registry, { app }, action, "write", now) === "allow")
    // newest HLC wins; ties use descending app id for stable projection.
    .sort(([leftApp, left], [rightApp, right]) =>
      right.hlc.localeCompare(left.hlc) || leftApp.localeCompare(rightApp))[0];
  return {
    name, bio, avatar, accent, ext: record?.deletedAt === null ? record.value as OwnProfile["ext"] : {},
    status: manual ?? (selected ? { ...selected[1].status!, via: selected[0] } : null),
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
  const friendVersions = new Map<PeerKey, Readonly<Record<string, number>>>();
  const hostedApps: NonNullable<BridgeSnapshot["friendHostedApps"]> = {};
  for (const { id, deletedAt, value } of rows) {
    const key = ofFriend(id, deletedAt);
    if (!key) continue;
    friendVersions.set(key, extVersions(value));
    const apps = value && typeof value === "object" && !Array.isArray(value)
      ? readHostedApps(value[HOSTED_APPS_NAMESPACE]) : [];
    if (apps.length) hostedApps[key] = apps;
  }
  return {
    own: await readOwnProfile(ctx),
    friends: friendVersions,
    hostedApps,
    statuses: new Map(statusRows.flatMap(({ id, deletedAt, value }): [PeerKey, ProfileStatus][] => {
      const key = ofFriend(id, deletedAt);
      const valid = validateStatus(value);
      const via = typeof value === "object" && value !== null && "via" in value &&
        typeof value.via === "string" && value.via !== "" ? value.via : undefined;
      const status = valid.ok ? current({ ...valid.value, ...(via ? { via } : {}) }, now) : null;
      return key && status ? [[key, status]] : [];
    })),
  };
}

const selectProfile = (ctx: CoreContext, from: PeerKey, friendOnly = false) => transact(ctx, async (tx) => {
  const snapshot = await tx.load(scopeFor(ctx.key, [from], ["social_policy", "friend_edge"]));
  const status = liveEdge(snapshot, from)?.status;
  if (status === "blocked" || (friendOnly && !isFriend(status))) return;
  const fields = disclosedFields(snapshot.policy, ctx.options.profileDisclosure,
    { audiences: [isFriend(status) ? "friend" : "stranger"], groups: [] });
  return { own: await readOwnProfile(ctx, tx), fields, accepted: status === "accepted", friend: isFriend(status) };
});

/** what a profile request from `from` gets: nothing for a blocked peer, otherwise the disclosed fields. */
export async function profileReply(ctx: CoreContext, from: PeerKey, friendOnly = false) {
  const selected = await selectProfile(ctx, from, friendOnly);
  if (selected) {
    return profileResponse(selected.own, selected.fields, selected.accepted ? await mutualsKeyExt(ctx) : {},
      selected.friend ? await appRelaysInUse(ctx) : []);
  }
}

export async function requestProfile(ctx: CoreContext, to: PeerKey) {
  const selected = await selectProfile(ctx, to);
  const card = selected && readRequestProfile(disclosedCard(selected.own, selected.fields));
  if (card) return { [REQUEST_PROFILE_KEY]: card };
}

/** a push and a requested reply take the same authenticated contact-card path. */
export async function receiveProfile(ctx: CoreContext, from: PeerKey, device: PeerKey, message: ProfileResponseMessage) {
  log.debug("receive", "receiving profile");
  const edge = liveEdge(await ctx.readSender(from), from);
  if (!isFriend(edge?.status)) return;
  const { avatarDataUrl, bio, username, accentColor, ext, status } = message;
  const avatar = isAvatarHash(avatarDataUrl) ? avatarDataUrl : avatarDataUrl === "" ? null : undefined;
  const stored = await ctx.friends.storeContactCard({
    peer: from, authenticated: true,
    card: { name: username || edge?.card?.name || from, bio, accent: accentColor ?? null, avatar },
  }, scopeFor(ctx.key, [from]), ctx.clock.now());
  if (!stored.ok) {
    log.warn("store-refused", "profile storage refused", { reason: "failed" });
    ctx.emergent("profile_response_failed", ctx.describe(stored.error), from);
    return;
  }
  await put(ctx, FRIEND_KIND, from, ext ?? {});
  const valid = validateStatus(status);
  const via = typeof status?.via === "string" && status.via !== "" ? status.via : undefined;
  await put(ctx, FRIEND_STATUS_KIND, from, valid?.ok
    ? { ...valid.value, ...(via ? { via } : {}) } : null);
  if (avatar !== undefined && avatar !== (edge?.card?.avatar ?? null)) await ctx.avatars.cleanup();
  const actual = revision(message);
  if (actual !== undefined) state(ctx).revisions.set(from, actual);
  if (avatar != null) ctx.track(ctx.avatars.received(device, avatar));
  ctx.options.onChange?.();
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
  if (checked.picture !== undefined) await ctx.avatars.writeOwn(checked.picture, checked.fields);
  else if (Object.keys(checked.fields).length) await ctx.writeSyncFields("own_profile", checked.fields);
  if (checked.fields.avatar === null) await ctx.avatars.cleanup();
  if (checked.ext) await put(ctx, OWN_KIND, OWN_ID, checked.ext);
  await pushProfile(ctx, snapshot);
  ctx.options.onChange?.();
  return { ok: true };
}

/** a new mutuals key after a remove or block, pushed to the remaining friends. */
export async function renewMutualsKey(ctx: CoreContext) {
  await rotateMutualsKey(ctx);
  await pushProfile(ctx, await ctx.read());
}

/**
 * a new friend gets the mutuals key now rather than at the next hello: our profile goes out, and with
 * `device` we also ask for theirs (no revision equals "", so the request is always made).
 */
export async function greetFriend(ctx: CoreContext, peer: PeerKey, device?: PeerKey) {
  const body = await profileReply(ctx, peer, true);
  if (body) {
    await ctx.send(peer, body).catch(() => {
      log.warn("greet-failed", "profile greeting failed", { reason: "failed" });
    });
  }
  if (device !== undefined) await observeProfileRevision(ctx, device, "");
}

/** friends learn a change now when reachable, otherwise from the next profile request; never by relay. */
export async function pushProfile(ctx: CoreContext, snapshot: SocialSnapshot) {
  const own = await readOwnProfile(ctx);
  const fields = disclosedFields(snapshot.policy, ctx.options.profileDisclosure, { audiences: ["friend"], groups: [] });
  const key = await mutualsKeyExt(ctx);
  const hubs = await appRelaysInUse(ctx);
  for (const edge of snapshot.edges) {
    if (edge.deleted_at == null && edge.peer_key !== null && isFriend(edge.status)) {
      ctx.track(ctx.send(edge.peer_key, profileResponse(own, fields, edge.status === "accepted" ? key : {}, hubs)).catch(() => {
        log.warn("push-failed", "profile push failed", { reason: "failed" });
        return "failed";
      }));
    }
  }
}
