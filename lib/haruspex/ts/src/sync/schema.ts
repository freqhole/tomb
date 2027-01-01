import { z } from "zod";
import { AES_GCM } from "../backup/bundle.js";
import { MAX_LINK_OPS } from "../devices/link/schema.js";
import { deviceAppearanceFields, DeviceOpWireSchema, peerKeyText } from "../devices/schema.js";
import { base64url, fromBase64url } from "../identity/foundation/base64url.js";
import { peerKeyCanonical } from "../identity/foundation/schema.js";
import { inboxEntryId, inboxEntryStatus, notificationPolicy } from "../inbox/read-model/schema.js";
import { joinedAppName, joinedAppSchema, JOINED_APP_KIND } from "../peer/joined-apps/schema.js";
import { GROUP_KIND, groupKey, MEMBERSHIP_KIND, membershipBody, membershipKey, ownedBody } from "../social/group/records.js";
import { DEFAULT_RECORD_LIMITS } from "../record/extra.js";
import { isJsonValue } from "../social/policy/json.js";
import { MutualsKeyTextSchema } from "../social/friend/schema.js";
import { validateBio, validateDisplayName, validateStatus, type ProfileStatus } from "../social/profile/profile.js";
import { isAgentName } from "../version/agent.js";
import { parseSemver } from "../version/semver.js";
import { MAX_CLOCK_SKEW_MS, parseHlc } from "./hlc.js";
import { MAX_BACKUP_COPIES, SYNC_KINDS, type SyncKind } from "./merge.js";
import type { SyncNotice } from "./notices.js";

const syncId = z.string().min(1).max(256);
const joinedAppId = z.string().refine((id) => {
  if (utf8.encode(id).length > DEFAULT_RECORD_LIMITS.maxBytes) return false;
  const slash = id.indexOf("/");
  return slash > 0 && peerKeyCanonical.safeParse(id.slice(0, slash)).success &&
    joinedAppName.safeParse(id.slice(slash + 1)).success;
});
const envelope = {
  id: syncId,
  v: z.literal(1),
  rev: z.int().nonnegative(),
  updated_at: z.int().nonnegative(),
  deleted_at: z.int().nonnegative().nullable(),
  hlc: z.string().max(290),
  origin: peerKeyText.nullable(),
};
const fieldHlc = z.record(z.string(), z.string().max(290));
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
  // the own mutuals key (url-safe base64 of 32 bytes); synced to own devices only, never shown.
  mutuals_key: MutualsKeyTextSchema,
}).partial();
// reachability is per device and no longer synced: a record from an older release that still carries
// it keeps the field as sent, and it is never read.
export const settingsFields = z.strictObject({
  audience: z.enum(["nobody", "friends", "everyone"]),
  relay_use: z.record(z.string(), z.enum(["use", "off"])),
  requests: z.enum(["allowed", "not_allowed"]),
  knocks: z.enum(["friends", "anyone", "off"]),
  notification_policy: notificationPolicy,
}).partial();
// a field added by a later release is kept as sent and not read; the known fields still merge.
export const profileBody = z.object({ ...profileFields.shape, ...envelope, field_hlc: fieldHlc }).passthrough();
// an unsupported policy shape must not stop unrelated settings from syncing.
export const settingsBody = z.object({ ...settingsFields.shape, knocks: z.unknown().optional(), notification_policy: z.unknown().optional(),
  ...envelope, field_hlc: fieldHlc }).passthrough();
export const inboxEntryBody = inboxEntryStatus.extend({ ...envelope, id: inboxEntryId });
export const DEVICE_PLATFORMS = ["web", "desktop", "android", "ios", "server", "other"] as const;
/** what a device says about its own use; only the device itself writes it, so it merges as one value. */
export const activityFields = z.strictObject({
  lastActiveAt: z.int().nonnegative(),
  app: z.strictObject({
    name: z.string().refine(isAgentName),
    version: z.string().max(64).refine((value) => parseSemver(value).ok),
  }).nullable(),
  platform: z.enum(DEVICE_PLATFORMS),
});
export const activityBody = activityFields.extend({ ...envelope, id: peerKeyText });
/** a stored activity entry read back without its envelope fields. */
export const activityEntry = z.object(activityFields.shape);
export const appearanceBody = deviceAppearanceFields.extend({
  ...envelope, id: peerKeyText, deleted_at: z.null(), origin: peerKeyText, field_hlc: fieldHlc,
}).refine((record) => {
  const fields = deviceAppearanceFields.keyof().options;
  const clocks = Object.keys(record.field_hlc);
  return clocks.length > 0 && clocks.every(key => fields.includes(key as never)) &&
    fields.every(key => (record[key] === undefined) === !(key in record.field_hlc));
});
/** how far this identity has read one chat thread; the record id is the thread id. */
export const chatReadFields = z.strictObject({
  upTo: z.strictObject({ at: z.int().nonnegative(), id: z.string().min(1).max(128) }),
});
export const chatReadBody = chatReadFields.extend(envelope);
export const chatMuteFields = z.strictObject({ muted: z.boolean() });
export const chatMuteBody = chatMuteFields.extend({
  ...envelope, id: z.string().min(1).max(128), deleted_at: z.null(), field_hlc: fieldHlc,
});
/** clears one chat thread on every device up to `at`, after a removal that deleted the conversation. */
export const chatClearFields = z.strictObject({ at: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER) });
export const chatClearBody = chatClearFields.extend({
  ...envelope, id: z.string().min(1).max(128), deleted_at: z.null(), field_hlc: fieldHlc,
});
export const rawRecord = z.strictObject({
  kind: z.enum(SYNC_KINDS).exclude([JOINED_APP_KIND, GROUP_KIND, MEMBERSHIP_KIND]), record: z.object(envelope).passthrough(),
});
export const joinedAppRecord = z.strictObject({
  kind: z.literal(JOINED_APP_KIND),
  record: z.strictObject({
    ...envelope, id: joinedAppId, origin: peerKeyText, field_hlc: z.strictObject({}).optional(),
    value: z.strictObject({ ...joinedAppSchema.shape, authority: peerKeyCanonical }).nullable(),
  }).refine(({ id, hlc, origin, deleted_at, value }) => parseHlc(hlc)?.[2] === origin &&
    (deleted_at !== null ? value === null : value !== null && `${value.authority}/${value.app}` === id)),
});
// a group row syncs whole; a decline, leave or deletion keeps its last value, as the stored row does.
const groupSyncId = z.string().min(1).refine((id) => utf8.encode(id).length <= DEFAULT_RECORD_LIMITS.maxBytes);
function groupSyncRecord<K extends string, T>(kind: K, body: z.ZodType<T>, key: (value: T) => string) {
  return z.strictObject({
    kind: z.literal(kind),
    record: z.strictObject({
      ...envelope, id: groupSyncId, origin: peerKeyText, field_hlc: z.strictObject({}).optional(), value: body,
    }).refine(({ id, hlc, origin, value }) => parseHlc(hlc)?.[2] === origin && key(value) === id),
  });
}
export const groupRecord = groupSyncRecord(GROUP_KIND, ownedBody, groupKey);
export const membershipRecord = groupSyncRecord(MEMBERSHIP_KIND, membershipBody, membershipKey);

const fixedBytes = (length: number) => z.string().refine((value) => {
  const bytes = fromBase64url(value);
  return bytes?.length === length && base64url(bytes) === value;
});
const sealedBackupKey = z.strictObject({
  key: peerKeyCanonical,
  wrapped: z.strictObject({
    suite: z.strictObject({ id: z.literal(AES_GCM), version: z.literal(1) }),
    nonce: fixedBytes(12),
    ciphertext: fixedBytes(48),
  }),
});
const backupPlaced = z.strictObject({
  locator: z.string().regex(/^locator:[0-9a-f]{64}$/),
  write_seed: fixedBytes(32),
  seq: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  bound: z.boolean(),
  saved_at: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
const backupCopy = z.strictObject({
  app: joinedAppName,
  hub: peerKeyCanonical,
  on: z.boolean(),
  switched_at: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  placed: z.array(backupPlaced).max(8).refine((placed) =>
    new Set(placed.map(({ locator }) => locator)).size === placed.length),
});
export const backupMaintenanceValue = z.strictObject({
  record_version: z.literal(1),
  generation: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  backup_key: peerKeyCanonical,
  maintenance: z.strictObject({
    backup_key: sealedBackupKey,
    wrap_key: fixedBytes(32),
    locator: z.string().regex(/^locator:[0-9a-f]{64}$/),
    hubs: z.array(peerKeyCanonical).max(8).refine((hubs) =>
      new Set(hubs).size === hubs.length && hubs.every((hub, index) => index === 0 || hubs[index - 1]! < hub)),
    write_seed: fixedBytes(32),
  }).nullable(),
  copies: z.array(backupCopy).max(MAX_BACKUP_COPIES).refine((copies) =>
    new Set(copies.map(({ app }) => app)).size === copies.length),
}).refine(({ backup_key, maintenance }) => maintenance === null || maintenance.backup_key.key === backup_key);
export type BackupMaintenanceValue = z.output<typeof backupMaintenanceValue>;
export const backupMaintenanceBody = z.strictObject({
  ...envelope,
  id: z.literal("backup_maintenance"),
  deleted_at: z.null(),
  value: backupMaintenanceValue,
});
export const backupMaintenanceRecord = z.strictObject({
  kind: z.literal("backup_maintenance"),
  record: backupMaintenanceBody,
});

export const noticeSchema = z.array(z.strictObject({
  id: z.string(), kind: z.enum(SYNC_KINDS), recordId: z.string(), field: z.string(),
  previous: z.custom<SyncNotice["previous"]>((v) => isJsonValue(v)),
  next: z.custom<SyncNotice["next"]>((v) => isJsonValue(v)),
  origin: z.string(), at: z.int().nonnegative(),
})).max(50);

export const MAX_SUMMARY_ITEMS = 500;
export const MAX_SYNC_RECORDS = 200;
export const MAX_SYNC_BYTES = 256 * 1024;

export const itemOf = (kinds: readonly SyncKind[]) =>
  z.object({ kind: z.enum(SYNC_KINDS).refine((kind) => kinds.includes(kind)), id: z.string() })
    .refine(({ kind, id }) => (kind === JOINED_APP_KIND ? joinedAppId
      : kind === GROUP_KIND || kind === MEMBERSHIP_KIND ? groupSyncId : syncId).safeParse(id).success);
export const summaryItemOf = (kinds: readonly SyncKind[]) =>
  itemOf(kinds).extend({ hlc: z.string().refine((text) => text === "" || parseHlc(text) !== undefined) });

const message = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), v: z.literal(1).default(1), ...shape });

export function syncByteLength(value: unknown): number {
  try {
    return utf8.encode(JSON.stringify(value)).length;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // a malformed record can be deeply nested without exceeding the frame's byte limit.
    let bytes = 0;
    const pending: unknown[] = [value];
    while (pending.length && bytes <= MAX_SYNC_BYTES) {
      const next = pending.pop();
      if (Array.isArray(next)) {
        bytes += 2 + Math.max(0, next.length - 1);
        for (const child of next) pending.push(child ?? null);
      } else if (next !== null && typeof next === "object") {
        const entries = Object.entries(next).filter(([, child]) => child !== undefined);
        bytes += 2 + Math.max(0, entries.length - 1);
        for (const [key, child] of entries) {
          bytes += utf8.encode(JSON.stringify(key)).length + 1;
          pending.push(child);
        }
      } else bytes += utf8.encode(JSON.stringify(next)).length;
    }
    return bytes;
  }
}

const utf8 = new TextEncoder();

export function syncMessageSchemas(kinds: readonly SyncKind[]) {
  const item = itemOf(kinds);
  const Summary = message("haruspex:sync-summary", {
    identity: peerKeyText, items: z.array(summaryItemOf(kinds)).max(MAX_SUMMARY_ITEMS),
    more: z.boolean().optional(), page: z.int().nonnegative(),
  });
  const Want = message("haruspex:sync-want", { items: z.array(item).max(MAX_SUMMARY_ITEMS) });
  const Records = message("haruspex:sync-records", {
    records: z.array(z.unknown()).max(MAX_SYNC_RECORDS), more: z.boolean().optional(),
  }).refine((value) => syncByteLength(value) <= MAX_SYNC_BYTES, { message: "sync record batch exceeds 256 KiB" });
  const Ops = message("haruspex:sync-ops", { ops: z.array(DeviceOpWireSchema).max(MAX_LINK_OPS) })
    .refine((value) => syncByteLength(value) <= MAX_SYNC_BYTES, { message: "sync operations exceed 256 KiB" });
  const Skew = message("haruspex:sync-skew", {
    items: z.array(item.extend({ ahead: z.int().min(MAX_CLOCK_SKEW_MS + 1) })).max(MAX_SYNC_RECORDS),
  });
  return { Summary, Want, Records, Ops, Skew };
}
