import type { z } from "zod";
import { canonicalJson, CanonicalJsonError } from "../record/canonical.js";
import { DEFAULT_RECORD_LIMITS, measureJson } from "../record/extra.js";
import { socialRecordSchema, type SocialRecord } from "../social/core/contracts.js";
import { normalizeAlias } from "../social/friend/labels.js";
import { peerKeyText } from "../devices/schema.js";
import { JOINED_APP_KIND } from "../peer/joined-apps/schema.js";
import { GROUP_KIND, MEMBERSHIP_KIND } from "../social/group/records.js";
import { parseHlc } from "./hlc.js";
import type { SyncRecord } from "./merge.js";
import {
  activityBody, appearanceBody, chatClearBody, chatMuteBody, chatReadBody, groupRecord, inboxEntryBody, joinedAppRecord, MAX_SYNC_BYTES,
  backupMaintenanceRecord, membershipRecord, profileBody, rawRecord, settingsBody,
  type activityFields, type DEVICE_PLATFORMS,
} from "./schema.js";

export {
  activityFields, chatMuteFields, chatReadFields, DEVICE_PLATFORMS, profileFields, settingsFields,
} from "./schema.js";
export type DevicePlatform = typeof DEVICE_PLATFORMS[number];
export type DeviceActivity = z.output<typeof activityFields>;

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
    case "device_appearance":
    case "ignored_identity":
    case "inbox_entry_state":
    case JOINED_APP_KIND:
    case GROUP_KIND:
    case MEMBERSHIP_KIND:
    case "chat_read": return;
    case "chat_mute": return;
    case "chat_clear": return;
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

function withinBounds(raw: unknown, limits = DEFAULT_RECORD_LIMITS): boolean {
  try {
    const { bytes, depth } = measureJson(raw);
    return bytes <= limits.maxBytes && depth <= limits.maxDepth;
  } catch (error) {
    if (error instanceof CanonicalJsonError || error instanceof RangeError) return false;
    throw error;
  }
}

export function parseSyncRecord(raw: unknown): SyncRecord | undefined {
  const kind = typeof raw === "object" && raw !== null && "kind" in raw ? raw.kind : undefined;
  if (kind === GROUP_KIND || kind === MEMBERSHIP_KIND) {
    if (!withinBounds(raw, { maxBytes: MAX_SYNC_BYTES, maxDepth: DEFAULT_RECORD_LIMITS.maxDepth + 2 })) return;
    const parsed = (kind === GROUP_KIND ? groupRecord : membershipRecord).safeParse(raw);
    if (!parsed.success || !withinBounds(parsed.data.record.value)) return;
    const { field_hlc: _empty, ...record } = parsed.data.record;
    return { kind, record };
  }
  if (kind === "backup_maintenance") {
    if (!withinBounds(raw, { maxBytes: DEFAULT_RECORD_LIMITS.maxBytes, maxDepth: DEFAULT_RECORD_LIMITS.maxDepth + 2 })) return;
    const parsed = backupMaintenanceRecord.safeParse(raw);
    if (!parsed.success || parseHlc(parsed.data.record.hlc)?.[2] !== parsed.data.record.origin) return;
    return { kind, record: parsed.data.record };
  }
  if (kind === JOINED_APP_KIND) {
    // the key and value both carry the authority; only the value has the stored record's bounds.
    if (!withinBounds(raw, { maxBytes: MAX_SYNC_BYTES, maxDepth: DEFAULT_RECORD_LIMITS.maxDepth + 2 })) return;
    const parsed = joinedAppRecord.safeParse(raw);
    if (!parsed.success || !withinBounds(parsed.data.record.value)) return;
    const { field_hlc: _empty, ...record } = parsed.data.record;
    return { kind: JOINED_APP_KIND, record };
  }
  if (!withinBounds(raw)) return;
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
  if (data.kind === "device_appearance") {
    const appearance = appearanceBody.safeParse(data.record);
    return appearance.success ? { kind: data.kind, record: appearance.data } : undefined;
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
  if (data.kind === "chat_clear") {
    const clear = chatClearBody.safeParse(data.record);
    return clear.success && Object.values(clear.data.field_hlc).every((stamp) =>
      peerKeyText.safeParse(parseHlc(stamp)?.[2]).success) && Boolean(clear.data.field_hlc.at)
      ? { kind: data.kind, record: clear.data } : undefined;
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
