import { z } from "zod";
import { canonicalJson, CanonicalJsonError } from "../record/canonical.js";
import { DEFAULT_RECORD_LIMITS, measureJson } from "../record/extra.js";
import { socialRecordSchema, type SocialRecord } from "../social/core/contracts.js";
import { validateBio, validateDisplayName, validateStatus, type ProfileStatus } from "../social/profile/profile.js";
import { normalizeAlias } from "../social/friend/labels.js";
import { isAgentName } from "../version/agent.js";
import { parseSemver } from "../version/semver.js";
import { peerKeyText } from "../devices/wire.js";
import { parseHlc } from "./hlc.js";
import { SYNC_KINDS, type SyncRecord } from "./merge.js";
import { inboxEntryId, inboxEntryStatus, notificationPolicy } from "../inbox/read-model/schema.js";

const envelope = {
  id: z.string().min(1).max(256),
  v: z.literal(1),
  rev: z.int().nonnegative(),
  updated_at: z.int().nonnegative(),
  deleted_at: z.int().nonnegative().nullable(),
  hlc: z.string().max(290),
  origin: peerKeyText.nullable(),
};
const fieldHlc = z.record(z.string(), z.string().max(290));
const cap = z.int().nonnegative();
export const profileFields = z.strictObject({
  name: z.string().refine((value) => validateDisplayName(value).ok),
  bio: z.string().refine((value) => validateBio(value).ok).nullable(),
  accent: z.int().nullable(),
  avatar: z.string().regex(/^blake3:[a-f0-9]{64}$/i).nullable(),
  // added after the first release: an older reader keeps it as sent and does not read it.
  status: z.custom<ProfileStatus>((value) => {
    const valid = validateStatus(value);
    return valid.ok && valid.value.text === (value as ProfileStatus).text;
  }).nullable(),
}).partial();
// reachability is per device and no longer synced: a record from an older release that still carries
// it keeps the field as sent, and it is never read.
export const settingsFields = z.strictObject({
  audience: z.enum(["nobody", "friends", "everyone"]),
  relay_policy: z.strictObject({
    holdFor: z.enum(["friends", "nobody"]),
    maxItems: cap, maxPerPeer: cap, maxPerTarget: cap, maxPayloadBytes: cap, maxTtlMs: cap,
  }),
  requests: z.enum(["allowed", "not_allowed"]),
  knocks: z.enum(["friends", "anyone", "off"]),
  notification_policy: notificationPolicy,
}).partial();
// a field added by a later release is kept as sent and not read; the known fields still merge.
const profileBody = z.object({ ...profileFields.shape, ...envelope, field_hlc: fieldHlc }).passthrough();
// an unsupported policy shape must not stop unrelated settings from syncing.
const settingsBody = z.object({ ...settingsFields.shape, knocks: z.unknown().optional(), notification_policy: z.unknown().optional(),
  ...envelope, field_hlc: fieldHlc }).passthrough();
const inboxEntryBody = inboxEntryStatus.extend({ ...envelope, id: inboxEntryId });
export const DEVICE_PLATFORMS = ["web", "desktop", "android", "ios", "server", "other"] as const;
export type DevicePlatform = typeof DEVICE_PLATFORMS[number];
/** what a device says about its own use; only the device itself writes it, so it merges as one value. */
export const activityFields = z.strictObject({
  lastActiveAt: z.int().nonnegative(),
  app: z.strictObject({
    name: z.string().refine(isAgentName),
    version: z.string().max(64).refine((value) => parseSemver(value).ok),
  }).nullable(),
  platform: z.enum(DEVICE_PLATFORMS),
});
export type DeviceActivity = z.output<typeof activityFields>;
const activityBody = activityFields.extend({ ...envelope, id: peerKeyText });
/** how far this identity has read one chat thread; the record id is the thread id. */
export const chatReadFields = z.strictObject({
  upTo: z.strictObject({ at: z.int().nonnegative(), id: z.string().min(1).max(128) }),
});
const chatReadBody = chatReadFields.extend(envelope);
export const chatMuteFields = z.strictObject({ muted: z.boolean() });
const chatMuteBody = chatMuteFields.extend({
  ...envelope, id: z.string().min(1).max(128), deleted_at: z.null(), field_hlc: fieldHlc,
});
const rawRecord = z.strictObject({ kind: z.enum(SYNC_KINDS), record: z.object(envelope).passthrough() });
const social = socialRecordSchema();

type SocialSyncRecord = Extract<SocialRecord, { kind: "friend_edge" | "pending_request" | "outbound_request" }>;

export function isSocialSyncRecord(record: SocialRecord): record is SocialSyncRecord {
  return record.kind === "friend_edge" || record.kind === "pending_request" || record.kind === "outbound_request";
}

export function projectSocialRecord(row: SocialSyncRecord): SyncRecord {
  const { id, rev, v, updated_at, deleted_at, hlc, origin } = row.record;
  const base = { id, rev, v, updated_at, deleted_at: deleted_at ?? null, hlc: hlc ?? "", origin: origin ?? null };
  if (row.kind === "friend_edge") {
    const { peer_key, peer_key_status, status, direction, alias, tags, created_at, alias_hlc, tag_hlc } = row.record;
    return { kind: row.kind, record: { ...base, peer_key, peer_key_status, status, direction, alias, tags, created_at,
      ...(alias_hlc === undefined ? {} : { alias_hlc }), ...(tag_hlc === undefined ? {} : { tag_hlc }) } };
  }
  if (row.kind === "pending_request") {
    const { from: { key }, request_id, received_at, status, relayed_by, expires_at, message, via, vouched_by } = row.record;
    return { kind: row.kind, record: { ...base, from: { key }, request_id, received_at, status,
      relayed_by: relayed_by ?? null, expires_at: expires_at ?? null, message: message ?? null,
      via: via ?? null, vouched_by: vouched_by ?? null } };
  }
  const { to: { key }, sent_at, expires_at, status } = row.record;
  return { kind: row.kind, record: { ...base, to: { key }, sent_at, expires_at: expires_at ?? null, status } };
}

export function toSocialSyncRecord(row: SyncRecord, local?: SocialSyncRecord): SocialSyncRecord | undefined {
  const { record } = row;
  let body: Record<string, unknown> = { ...local?.record, ...record };
  switch (row.kind) {
    case "own_profile":
    case "peer_settings":
    case "device_activity":
    case "ignored_identity":
    case "inbox_entry_state":
    case "chat_read": return;
    case "chat_mute": return;
    case "friend_edge": {
      const edge = local?.kind === "friend_edge" ? local.record : undefined;
      // the label clocks come from the synced record alone: an older record without them states its whole list.
      const { alias_hlc: _alias, tag_hlc: _tags, ...rest } = body;
      body = {
        ...rest, last_seen_at: edge?.last_seen_at ?? null, card: edge?.card ?? null,
        iroh_node_id: edge?.iroh_node_id ?? null, ext: edge?.ext ?? {},
        ...(record.alias_hlc === undefined ? {} : { alias_hlc: record.alias_hlc }),
        ...(record.tag_hlc === undefined ? {} : { tag_hlc: record.tag_hlc }),
      };
      break;
    }
    case "pending_request":
    case "outbound_request": {
      const party = local?.kind === "pending_request" ? local.record.from
        : local?.kind === "outbound_request" ? local.record.to : undefined;
      const field = row.kind === "pending_request" ? "from" : "to";
      if (party?.card) body = { ...body, [field]: { ...record[field] as object, card: party.card } };
      const request = local?.kind === "pending_request" || local?.kind === "outbound_request" ? local.record : undefined;
      body = { ...body, ext: request?.ext ?? {}, extra: request?.extra ?? {} };
    }
  }
  const parsed = social.safeParse({ kind: row.kind, record: body });
  if (parsed.success && isSocialSyncRecord(parsed.data)) return parsed.data;
}

export function parseSyncRecord(raw: unknown): SyncRecord | undefined {
  let measured: ReturnType<typeof measureJson>;
  try {
    measured = measureJson(raw);
  } catch (error) {
    if (error instanceof CanonicalJsonError || error instanceof RangeError) return;
    throw error;
  }
  if (measured.bytes > DEFAULT_RECORD_LIMITS.maxBytes || measured.depth > DEFAULT_RECORD_LIMITS.maxDepth) return;
  const parsed = rawRecord.safeParse(raw);
  if (!parsed.success) return;
  const { data } = parsed;
  if (data.kind === "ignored_identity") {
    const { id, hlc, updated_at, deleted_at } = data.record;
    const stamp = parseHlc(hlc);
    if (stamp && updated_at <= stamp[0] && (deleted_at === null || (deleted_at >= updated_at && deleted_at <= stamp[0])) &&
        peerKeyText.safeParse(id).success) return data;
    return;
  }
  if (data.kind === "device_activity") {
    const activity = activityBody.safeParse(data.record);
    return activity.success && (activity.data.hlc === "" || parseHlc(activity.data.hlc)?.[2] === activity.data.id)
      ? { kind: data.kind, record: activity.data } : undefined;
  }
  if (data.kind === "chat_read") {
    const read = chatReadBody.safeParse(data.record);
    return read.success ? { kind: data.kind, record: read.data } : undefined;
  }
  if (data.kind === "chat_mute") {
    const mute = chatMuteBody.safeParse(data.record);
    return mute.success && Object.values(mute.data.field_hlc).every((stamp) =>
      peerKeyText.safeParse(parseHlc(stamp)?.[2]).success) && Boolean(mute.data.field_hlc.muted)
      ? { kind: data.kind, record: mute.data } : undefined;
  }
  if (data.kind === "inbox_entry_state") {
    const state = inboxEntryBody.safeParse(data.record);
    return state.success && state.data.deleted_at === null && parseHlc(state.data.hlc) ? data : undefined;
  }
  if (data.kind === "own_profile" || data.kind === "peer_settings") {
    const schema = data.kind === "own_profile" ? profileBody : settingsBody;
    const parsed = schema.safeParse(data.record);
    if (data.record.id !== data.kind || !parsed.success ||
        Object.values(parsed.data.field_hlc).some((text) => !peerKeyText.safeParse(parseHlc(text)?.[2]).success)) return;
    return data;
  }
  const social = toSocialSyncRecord(data);
  if (!social) return;
  if (social.kind === "friend_edge") {
    const { alias, peer_key } = social.record;
    const normalized = normalizeAlias(alias);
    if (peer_key === null || !normalized.ok || normalized.value !== alias) return;
  }
  const projected = projectSocialRecord(social);
  const keys = Object.keys(projected.record);
  if (Object.keys(data.record).some((key) => !keys.includes(key)) ||
      (Object.hasOwn(data.record, "from") && !sameParty(data.record.from)) ||
      (Object.hasOwn(data.record, "to") && !sameParty(data.record.to))) return;
  return { ...projected, record: { ...projected.record, hlc: data.record.hlc, origin: data.record.origin } };
}

function sameParty(value: unknown): boolean {
  return typeof value === "object" && value !== null && Object.keys(value).length === 1 && Object.hasOwn(value, "key");
}

const decoder = new TextDecoder();
export function equalValue(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  return decoder.decode(canonicalJson(a)) === decoder.decode(canonicalJson(b));
}
