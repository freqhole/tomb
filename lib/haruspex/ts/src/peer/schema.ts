import { z } from "zod";
import { peerKeyInput } from "../identity/foundation/schema.js";
import type { PeerKey } from "../identity/foundation/types.js";
import { appRelaySchema } from "../inbox/schema.js";
import { withRequestProfile } from "../panel/view-models/add-friend.js";
import { WireKnockScopeSchema } from "../protocol/schema.js";
import { appGrantRecordFromWire } from "../social/access/grant.js";
import { requestProfileField } from "../social/profile/contact-profile.js";
import { joinedAppSchema } from "./joined-apps/schema.js";
import {
  AppRegistrationSchema, BridgeAccessSchema, BridgeConsentPendingSchema, BridgeConsentRequestSchema,
  BridgeKnockDecisionSchema, BridgeKnockRecordSchema, BridgeRegisteredAppSchema, KnockErrorCodeSchema, LinkedHostedAppSchema,
} from "./codegen/schema.js";

export function bridgePeerKey(text: string): PeerKey {
  const parsed = peerKeyInput.safeParse(text);
  if (!parsed.success) throw new Error(`the bridge sent an invalid peer key: ${text}`);
  return parsed.data;
}

export const bridgeAppRelaySchema = appRelaySchema.extend({
  key: z.string().transform(bridgePeerKey),
});

/** a rust `skip_serializing_if` field: generated as `.nullish()`, the bridge omits it rather than sending null. */
function omitted<T extends z.ZodType>(field: z.ZodOptional<z.ZodNullable<T>>): z.ZodOptional<T> {
  return field.unwrap().unwrap().optional();
}

const nullToUndefined = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

/** `{ok: true, value}` from the bridge. */
export const bridgeSuccess = <T extends z.ZodType>(value: T) => z.object({ ok: z.literal(true), value });

/** `{ok: false, detail, reason}` from the bridge; `reason` is the failure's code. */
export const bridgeFailure = <T extends z.ZodType>(reason: T) => z.object({ ok: z.literal(false), detail: z.string(), reason });

export const bridgeDone = z.object({ ok: z.literal(true) });

export const knockFailureSchema = bridgeFailure(KnockErrorCodeSchema);
// rust `AppError` and `ScopedError` carry `&'static str` fields, so their shapes are written here.
export const consentFailureSchema = bridgeFailure(z.enum(["not_found", "failed"]));
export const appFailureSchema = z.union([
  bridgeFailure(z.literal("invalid_app")).extend({ error: z.enum([
    "invalid-entry", "description-too-long", "description-control-character",
    "icon-not-data-url", "icon-mime-not-allowed", "icon-too-large",
  ]) }),
  consentFailureSchema,
]);
export const scopedStatusSchema = z.union([
  bridgeDone,
  z.object({ ok: z.literal(false), decision: z.enum(["needs_prompt", "deny"]) }),
  z.object({ ok: z.literal(false), reason: z.enum(["unavailable", "failed"]) }),
]);

export const consentPendingSchema = BridgeConsentPendingSchema.extend({ status: z.literal("pending") });

// the bridge sends decisions with a final outcome only.
export const knockDecisionSchema = BridgeKnockDecisionSchema.extend({
  outcome: z.enum(["accepted", "denied"]),
  grantedRole: BridgeKnockDecisionSchema.shape.grantedRole.transform(nullToUndefined),
});

export const knockRecordSchema = BridgeKnockRecordSchema.extend({
  scope: WireKnockScopeSchema,
  processedAt: BridgeKnockRecordSchema.shape.processedAt.transform(nullToUndefined),
  processedBy: BridgeKnockRecordSchema.shape.processedBy.transform(nullToUndefined),
  decisions: z.array(knockDecisionSchema),
  trust: omitted(BridgeKnockRecordSchema.shape.trust),
  app: omitted(BridgeKnockRecordSchema.shape.app),
  profile: requestProfileField,
}).transform(({ app, profile, ...row }) => ({
  ...row,
  ...(app === undefined ? {} : { metadata: { app } }),
  ...(row.direction === "inbound" && profile ? { profile } : {}),
}));

export const bridgeAccessSchema = BridgeAccessSchema.extend({
  knocksIn: z.array(knockRecordSchema),
  knocksOut: z.array(knockRecordSchema),
  consent: z.array(BridgeConsentRequestSchema.extend({ status: z.literal("pending") })),
  joinedApps: z.array(joinedAppSchema).optional(),
  appGrants: z.array(z.unknown().transform((row, ctx) => {
    try {
      return appGrantRecordFromWire(row);
    } catch {
      ctx.addIssue({ code: "custom", message: "invalid app grant" });
      return z.NEVER;
    }
  })),
});

export const linkedHostedAppsSchema = z.array(LinkedHostedAppSchema.extend({
  authority: peerKeyInput,
  app: joinedAppSchema.shape.app,
}).strict())
  .max(128).refine(rows => {
    const apps = rows.map(row => row.app);
    return new Set(apps).size === apps.length && new TextEncoder().encode(JSON.stringify(apps)).length <= 16 * 1024;
  }).nullable();
export type LinkedHostedApp = NonNullable<z.output<typeof linkedHostedAppsSchema>>[number];

export const bridgeAppSchema = AppRegistrationSchema.extend({
  description: omitted(AppRegistrationSchema.shape.description),
  icon: omitted(AppRegistrationSchema.shape.icon),
  visibility: omitted(AppRegistrationSchema.shape.visibility),
  relay: bridgeAppRelaySchema.optional(),
  relayUse: z.enum(["use", "off"]).optional().transform((value) => value ?? "use"),
});

export const registeredAppSchema = BridgeRegisteredAppSchema.extend({
  icon: omitted(BridgeRegisteredAppSchema.shape.icon),
  visibility: omitted(BridgeRegisteredAppSchema.shape.visibility),
});

// area: notifications (notifications-remote.ts)
// imports for this area sit here so concurrent area edits do not touch the shared import block.
import { MESSAGE_KEYS, type MessageKey } from "../i18n/generated.js";
import type { InboxKind, InboxMessage } from "../inbox/read-model/contracts.js";
import { ACCENT_TONES } from "../state/accent-color.js";
import {
  BridgeUndoTokenSchema, InboxActionResultSchema, InboxCountsSchema, InboxEntrySchema, InboxPageSchema, NotificationSchema,
  PeerEventSchema,
} from "./codegen/schema.js";

const inboxKind = z.union([
  z.enum([
    "friend-request", "request-outcome", "request-failed", "group-invite", "share", "knock",
    "knock-outcome", "app-consent", "admin-event", "security", "device-link", "system", "chat-message", "app-added",
  ]),
  z.custom<Extract<InboxKind, `app:${string}/${string}`>>((value) => typeof value === "string" && /^app:[^/]+\/.+$/.test(value)),
]);
const messageKeys: ReadonlySet<unknown> = new Set(MESSAGE_KEYS);
const inboxMessageBase = NotificationSchema.shape.title;
const inboxMessage = z.union([
  inboxMessageBase.extend({ key: z.literal("inbox-summary-share"), values: z.object({ title: z.union([z.string(), z.number()]) }) }),
  inboxMessageBase.extend({ key: z.literal("inbox-notification-chat-preview"), values: z.object({ text: z.union([z.string(), z.number()]) }) }),
  inboxMessageBase.extend({ key: z.literal("policy-update-required-detail"), values: z.object({ version: z.union([z.string(), z.number()]) }) }),
  inboxMessageBase.extend({ key: z.literal("inbox-notification-member-joined"), values: z.object({
    name: z.union([z.string(), z.number()]), app: z.union([z.string(), z.number()]), role: z.union([z.string(), z.number()]),
  }) }),
  inboxMessageBase.extend({ key: z.literal("inbox-notification-app-added"), values: z.object({
    name: z.union([z.string(), z.number()]), app: z.union([z.string(), z.number()]),
  }) }),
  inboxMessageBase.pick({ key: true }).extend({
    key: z.custom<Exclude<InboxMessage["key"], "inbox-summary-share" | "inbox-notification-chat-preview" | "policy-update-required-detail" | "inbox-notification-member-joined" | "inbox-notification-app-added">>((value) =>
      typeof value === "string" && value !== "inbox-summary-share" && value !== "inbox-notification-chat-preview" &&
      value !== "inbox-notification-member-joined" && value !== "inbox-notification-app-added" && messageKeys.has(value) &&
      /^inbox-(summary|notification)-/.test(value)),
  }).transform(({ key }) => ({ key }) as InboxMessage),
]);
// the person id keeps the lenient policy and the bridge's own error text.
const inboxPerson = InboxEntrySchema.shape.from.unwrap().unwrap().extend({
  id: z.string().transform((id, ctx) => {
    const parsed = peerKeyInput.safeParse(id);
    if (parsed.success) return parsed.data;
    ctx.addIssue({ code: "custom", message: "invalid peer key" });
    return z.NEVER;
  }),
  tone: z.enum(ACCENT_TONES),
  profile: requestProfileField,
}).transform(({ profile, ...person }) => withRequestProfile(person, profile));
const inboxTarget = InboxEntrySchema.shape.target.extend({ kind: inboxKind });
const inboxTimestamp = z.int().nonnegative();

export const inboxEntrySchema = InboxEntrySchema.extend({
  kind: inboxKind,
  app: omitted(InboxEntrySchema.shape.app),
  from: inboxPerson.optional(),
  summary: inboxMessage,
  createdAt: inboxTimestamp,
  resolution: InboxEntrySchema.shape.resolution.unwrap().unwrap().extend({ at: inboxTimestamp }).optional(),
  actions: z.array(InboxEntrySchema.shape.actions.element.extend({ label: z.custom<MessageKey>((value) => messageKeys.has(value)) })),
  target: inboxTarget,
});

export const notificationSchema = NotificationSchema.extend({
  kind: inboxKind,
  app: omitted(NotificationSchema.shape.app),
  actor: inboxPerson.optional(),
  title: inboxMessage,
  body: inboxMessage,
  createdAt: inboxTimestamp,
  target: inboxTarget,
});

// rust `PeerEvent` also carries `app.data`, which this reader drops.
const [entryEvent, notificationEvent, chatSoundEvent, appDataEvent] = PeerEventSchema.options;
export const peerEventSchema = z.discriminatedUnion("type", [
  entryEvent.extend({ entry: inboxEntrySchema }),
  notificationEvent.extend({ notification: notificationSchema }),
  chatSoundEvent.extend({ notification: notificationSchema }),
]);

// the generated `next` is `.nullish()`; the bridge always sends it, so null or a cursor.
export const inboxCursorSchema = InboxPageSchema.shape.next.unwrap().unwrap().extend({ at: inboxTimestamp });
export const inboxPageSchema = InboxPageSchema.extend({
  items: z.array(inboxEntrySchema), next: inboxCursorSchema.nullable(),
});
export const inboxCountsSchema = InboxCountsSchema;

export const inboxActionResultSchema = InboxActionResultSchema.extend({ open: omitted(InboxActionResultSchema.shape.open) });
export const undoTokenSchema = BridgeUndoTokenSchema.extend({ token: z.string().min(1), undoMs: z.int().nonnegative() });

import { RecordIdSchema } from "../social/core/primitives.js";
import type { SendShareOutput } from "../inbox/share.js";

// the bridge only returns SendShareOutput when every direct delivery was acknowledged.
export const sendShareOutputSchema = z.object({
  itemId: RecordIdSchema,
  recipientCount: z.int().positive(),
  expiresAt: UnixMillisSchema,
  delivery: z.object({ delivered: z.array(peerKeyInput), deferred: z.tuple([]), failed: z.tuple([]) }),
}).refine(({ recipientCount, delivery: { delivered } }) =>
  delivered.length === recipientCount && new Set(delivered).size === recipientCount) satisfies z.ZodType<SendShareOutput>;

// area: backup (backup-remote.ts)
// imports for this area sit here so concurrent area edits do not touch the shared import block.
import {
  BackupCopiesSchema, BackupCopyChangedSchema, BackupDatasetUsageSchema, BackupEnabledSchema, BackupHubUsageSchema,
  BackupStatusSchema, BackupUsageSchema, BridgeBackupCopyFoundSchema, BridgeBackupFileSchema, BridgeBackupRestoredSchema,
  BackupImportedSchema, RecoveryCodeStateSchema,
} from "./codegen/schema.js";
import { fromBase64url } from "../identity/foundation/base64url.js";
import type { BackupCopies, BackupCopyChanged, BackupImported, RecoveryCodeState } from "./backup.js";

const backupCount = z.number().int().nonnegative();
// backup hub keys stay lenient, with their own error text.
const backupHubKey = z.string().transform((text, ctx) => {
  const parsed = peerKeyInput.safeParse(text);
  if (parsed.success) return parsed.data;
  ctx.addIssue({ code: "custom", message: "invalid backup hub peer key" });
  return z.NEVER;
});

// rust sends `hub`, `lastOkAt` and `reason` as null rather than omitting them.
export const backupStatusSchema = BackupStatusSchema.extend({
  hub: backupHubKey.nullable(),
  lastOkAt: backupCount.nullable(),
  seq: backupCount,
  generation: backupCount,
  reason: BackupStatusSchema.shape.reason.unwrap().unwrap().nullable(),
});
export const backupEnabledSchema = BackupEnabledSchema.extend({
  recoveryCode: z.string().nullable(),
  status: backupStatusSchema,
});
export const backupRestoredSchema = BridgeBackupRestoredSchema.extend({
  createdAt: backupCount,
  generation: backupCount,
  friends: backupCount,
  datasets: z.record(z.string(), z.unknown()),
});
export const backupDatasetUsageSchema = BackupDatasetUsageSchema.extend({ bytes: backupCount });
export const backupHubUsageSchema = BackupHubUsageSchema.extend({
  hub: backupHubKey,
  used: backupCount,
  allowed: backupCount.optional(),
  bundleCap: backupCount.optional(),
  datasets: z.array(backupDatasetUsageSchema),
});
export const backupUsageSchema = BackupUsageSchema.extend({ hubs: z.array(backupHubUsageSchema) });
// the on-disk caps of docs/haruspex-backup-file-spec.md: 6 MiB small, 44 MiB full.
const backupFileCap = { small: 6 * 1_048_576, full: 44 * 1_048_576 } as const;
export const backupFileSchema = BridgeBackupFileSchema.extend({
  file: z.string().max(Math.ceil(backupFileCap.full * 4 / 3)),
  // only the export that made the code returns it; a recovery string is at most 1024 bytes.
  recoveryCode: z.string().min(1).max(1024).nullable(),
  summary: BridgeBackupFileSchema.shape.summary.extend({
    deviceOps: backupCount, friends: backupCount, apps: backupCount,
    groups: backupCount, threads: backupCount, messages: backupCount,
  }),
}).transform(({ file, ...rest }, ctx) => {
  const bytes = file.length <= Math.ceil(backupFileCap[rest.scope] * 4 / 3) ? fromBase64url(file) : undefined;
  if (bytes === undefined || bytes.length > backupFileCap[rest.scope]) {
    ctx.addIssue({ code: "custom", message: "invalid backup file bytes" });
    return z.NEVER;
  }
  return { bytes, ...rest };
});
export const recoveryCodeStateSchema = RecoveryCodeStateSchema.extend({
  key: peerKeyInput.nullable(),
  addedAt: backupCount.nullable(),
}) satisfies z.ZodType<RecoveryCodeState>;
export const backupImportedSchema = BackupImportedSchema.extend({
  createdAt: backupCount, threads: backupCount, messages: backupCount,
}) satisfies z.ZodType<BackupImported>;
// rust sends `savedAt` and `reason` as null rather than omitting them.
const backupCopySchema = BackupCopiesSchema.shape.copies.element.extend({
  hub: backupHubKey,
  savedAt: backupCount.nullable(),
  reason: BackupCopiesSchema.shape.copies.element.shape.reason.unwrap().unwrap().nullable(),
});
export const backupCopiesSchema = BackupCopiesSchema.extend({
  copies: z.array(backupCopySchema),
}) satisfies z.ZodType<BackupCopies>;
export const backupCopyChangedSchema = BackupCopyChangedSchema.extend({
  recoveryCode: z.string().min(1).max(1024).nullable(),
  copies: backupCopiesSchema,
}) satisfies z.ZodType<BackupCopyChanged>;
// a copy is one small snapshot, so it is held to the small file cap.
export const backupCopyFoundSchema = BridgeBackupCopyFoundSchema.extend({
  file: z.string().max(Math.ceil(backupFileCap.small * 4 / 3)),
  hub: backupHubKey,
}).transform(({ file, hub }, ctx) => {
  const bytes = fromBase64url(file);
  if (bytes === undefined || bytes.length > backupFileCap.small) {
    ctx.addIssue({ code: "custom", message: "invalid backup copy bytes" });
    return z.NEVER;
  }
  return { bytes, hub };
});

// area: storage (storage-remote.ts)
// imports for this area sit here so concurrent area edits do not touch the shared import block.
import { StorageKindUsageSchema, StorageReportSchema } from "./codegen/schema.js";
import type { StorageReport } from "./api.js";

const storedBytes = z.number().int().nonnegative();
export const storageReportSchema = StorageReportSchema.extend({
  totalBytes: storedBytes,
  kinds: z.array(StorageKindUsageSchema.extend({ bytes: storedBytes })),
}) satisfies z.ZodType<StorageReport>;

// area: chat and app data (chat-remote.ts, app-data-remote.ts)
// imports for this area sit here so concurrent area edits do not touch the shared import block.
import { peerKeyText } from "../devices/schema.js";
import { DEFAULT_RECORD_LIMITS, measureJson } from "../record/extra.js";
import { SOCIAL_LIMIT_BOUNDS } from "../social/core/limits.js";
import { OrderedCursorSchema } from "../social/core/ordered.js";
import { CHAT_CONTENT_TYPE, CHAT_EDIT_MAX, FRIENDSHIP_CONTENT_TYPE, CHAT_EXT_MAX, type ChatPage, type StoredChatMessage, type ThreadSummary } from "./chat.js";
import {
  AppDataSchema, AppSendSchema, BridgeChatThreadSchema, ChatMessageStatusSchema, ChatPageSchema,
  ChatDeletionSchema, ChatEditedSchema, ChatReactionSchema, ChatReplySchema, ChatReplyStateSchema, StoredChatMessageSchema,
} from "./codegen/schema.js";

/** one ts-owned bridge item event: `{ type, item }`; `app.data` is the generated `PeerEvent` variant. */
function bridgeItemEvent<T extends string, I extends z.ZodType>(type: T, item: I) {
  return z.object({ type: z.literal(type), item });
}

export const appSendSchema = AppSendSchema;

// `from` keeps the canonical, bounded device peer key; the body is any json value.
export const appDataItemSchema = AppDataSchema.extend({ from: peerKeyText, body: z.json() });
export const appDataEventSchema = appDataEvent.extend({ item: appDataItemSchema });

export const chatMessageStatusSchema = ChatMessageStatusSchema;

// the bridge documents these events but no rust type builds them, so the item shape is typescript-owned.
const chatEventItem = z.object({ thread: z.string(), message: z.string() });
export const chatEventSchema = z.discriminatedUnion("type", [
  bridgeItemEvent("chat.message", chatEventItem),
  bridgeItemEvent("chat.changed", chatEventItem),
  bridgeItemEvent("chat.status", chatEventItem.extend({ status: chatMessageStatusSchema })),
]);

export const chatIdSchema = z.string().min(1).max(128);
export const chatTimestampSchema = z.int().nonnegative();
export const chatEditRevisionSchema = z.int().min(1).max(CHAT_EDIT_MAX);

/** characters as a person counts them: code points, not utf-16 units. */
export const textLength = (text: string): number => [...text].length;

const chatExt = z.record(z.string(), z.unknown()).refine((ext) => {
  const size = measureJson(ext);
  return size.bytes <= CHAT_EXT_MAX && size.depth <= DEFAULT_RECORD_LIMITS.maxDepth;
});

// rust's `StoredChatMessage` with shared bounds; every optional field is omitted, never null.
export const chatMessageSchema = StoredChatMessageSchema.extend({
  id: chatIdSchema,
  threadId: chatIdSchema,
  author: peerKeyText,
  sentAt: chatTimestampSchema,
  text: z.string().refine((text) => textLength(text) <= SOCIAL_LIMIT_BOUNDS.chatText.max),
  contentType: z.enum([CHAT_CONTENT_TYPE, FRIENDSHIP_CONTENT_TYPE]),
  reply: ChatReplySchema.extend({ to: chatIdSchema, quote: z.string().optional(), state: ChatReplyStateSchema.optional() }).strict().optional(),
  reactions: z.array(ChatReactionSchema.extend({ by: z.array(peerKeyText) }).strict()).optional(),
  ext: chatExt.optional(),
  edited: ChatEditedSchema.extend({ at: chatTimestampSchema, count: chatEditRevisionSchema }).strict().optional(),
  deleted: ChatDeletionSchema.extend({ at: chatTimestampSchema }).strict().optional(),
  status: chatMessageStatusSchema.optional(),
  heldBy: z.array(z.string()).optional(),
}).strict().refine(({ contentType, deleted, text, reply, ext, edited, status }) => contentType !== FRIENDSHIP_CONTENT_TYPE ||
  (deleted !== undefined || text === "ended" || text === "again") && !reply && !ext && !edited && !status);

const chatMessage = chatMessageSchema.transform((value) => value as StoredChatMessage);

// the cursor keeps the strict, bounded social cursor schema; absent optionals are dropped.
export const chatThreadSchema = BridgeChatThreadSchema.extend({
  members: z.array(peerKeyText),
  createdAt: chatTimestampSchema,
  lastMessage: chatMessage.optional(),
  lastActivityAt: chatTimestampSchema,
  readUpTo: OrderedCursorSchema.optional(),
  unread: chatTimestampSchema,
}).transform(({ lastMessage, readUpTo, ...thread }): ThreadSummary =>
  ({ ...thread, ...(lastMessage && { lastMessage }), ...(readUpTo && { readUpTo }) }));

export const chatPageSchema = ChatPageSchema.extend({ items: z.array(chatMessage), next: OrderedCursorSchema.optional() })
  .transform(({ items, next }): ChatPage => ({ items, ...(next && { next }) }));

// area: snapshot social (remote.ts)
// imports for this area sit here so concurrent area edits do not touch the shared import block.
import { isAvatarData, isAvatarHash } from "../avatar/value.js";
import { ProfileExtSchema } from "../protocol/schema.js";
import { ContactProfileSchema } from "../social/profile/contact-profile.js";
import { validateStatus, type ProfileStatus } from "../social/profile/profile.js";
import { parseSemver } from "../version/semver.js";
import type { ProfileUpdateError } from "./core/profile/rules.js";
import {
  AvatarViewSchema, GroupErrorCodeSchema, GroupMembershipSchema, GroupPendingInviteSchema, GroupSnapshotEntrySchema,
  OwnedGroupSchema, PeerGroupsSnapshotSchema, PeerProfileSchema, TransportStatusSchema, VersionNoticeSchema,
} from "./codegen/schema.js";

export const transportStatusSchema = TransportStatusSchema;

export const profileExtVersion = z.number().int().positive();
// the status keeps `validateStatus` (strict and bounded); the generated object strips and is unbounded.
export const profileStatusSchema = z.custom<ProfileStatus>((value) => validateStatus(value).ok);
// strict like the contact profile, whose card fields (and null defaults) it keeps.
export const peerProfileSchema = PeerProfileSchema.extend({
  ...ContactProfileSchema.shape,
  avatar: z.string().refine(isAvatarHash).nullable(),
  ext: ProfileExtSchema.pipe(z.record(z.string(), z.object({ v: profileExtVersion }).catchall(z.json()))),
  // a bridge from before the status sends none.
  status: profileStatusSchema.nullable().default(null),
}).strict();

// rust `BridgeError.profileError` is a `&'static str`, so the codes are written here.
export const profileErrorSchema = z.enum({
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

// the generated view is one object with both fields; the bridge sends exactly one of them.
const avatarImage = AvatarViewSchema.pick({ avatar: true });
const avatarPending = AvatarViewSchema.pick({ avatarPending: true }).extend({ avatarPending: z.literal(true) });
export const avatarViewSchema = z.union([avatarImage.extend({ avatar: z.string().refine(isAvatarData) }), avatarPending]);
export const groupAvatarSchema = z.union([avatarImage.extend({ avatar: z.string() }).strict(), avatarPending.strict()]);

const [deprecatedNotice, updateRequiredNotice] = VersionNoticeSchema.options;
export const versionNoticeSchema = z.discriminatedUnion("kind", [
  deprecatedNotice,
  updateRequiredNotice.extend({ min: z.string().refine((value) => parseSemver(value).ok) }),
]);

/** the snapshot fields a bridge with profiles sends together. */
export const snapshotProfileShape = {
  profile: peerProfileSchema,
  avatars: z.record(z.string(), avatarViewSchema),
  friendProfileExt: z.record(z.string(), z.record(z.string(), profileExtVersion)),
  friendStatus: z.record(z.string(), profileStatusSchema).optional(),
  versionNotices: z.record(z.string(), versionNoticeSchema),
};

// group bodies keep plain-string peer keys and an unbounded `expiresAt`; rows stay unchecked.
const groupKey = z.string();
const groupEntry = <T extends z.ZodType>(body: T) => GroupSnapshotEntrySchema.extend({ row: z.unknown(), body });
const ownedGroupSchema = OwnedGroupSchema.extend({
  members: z.array(groupKey),
  pending: z.array(GroupPendingInviteSchema.extend({ peer: groupKey })),
});
const groupMembershipSchema = GroupMembershipSchema.extend({ owner: groupKey, expiresAt: z.number().optional() });
export const peerGroupsSnapshotSchema = PeerGroupsSnapshotSchema.extend({
  owned: z.array(groupEntry(ownedGroupSchema)),
  memberOf: z.array(groupEntry(groupMembershipSchema)),
  invites: z.array(groupEntry(groupMembershipSchema)),
});

// `limit_reached` is read as the typed limit failure first, so it is not a group failure code.
type GroupFailureCode = Exclude<z.infer<typeof GroupErrorCodeSchema>, "limit_reached">;
export const groupErrorSchema = z.enum(GroupErrorCodeSchema.options
  .map((option) => option.value)
  .filter((code): code is GroupFailureCode => code !== "limit_reached"));

// area: snapshot rest (remote.ts)
// imports for this area sit here so concurrent area edits do not touch the shared import block.
import { deviceAppearanceFields, DeviceOpWireSchema } from "../devices/schema.js";
import type { ExistingDeviceState } from "../devices/link/machine.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import type { PeerFinding } from "./api.js";
import {
  BridgeDeviceLinkSchema, BridgeDeviceSnapshotSchema, BridgeQueuedInviteSchema, DeviceSetSchema, EraseReportSchema,
  KnockAudienceSchema, LimitReachedSchema, OutboxCountsSchema, OutboxItemSchema, OutboxPageSchema, PeerFindingSchema,
  PeerSettingsSchema, SealedThreadSchema, SealStatusSchema, SettingNameSchema, ShareCountsSchema,
} from "./codegen/schema.js";

const bridgeKey = z.string().transform(bridgePeerKey);
const bridgeCount = z.int().nonnegative();

// an outbox target keeps its own message rather than the bridge peer-key error.
const outboxTarget = z.string().transform((text, ctx) => {
  const parsed = peerKeyInput.safeParse(text);
  if (parsed.success) return parsed.data;
  ctx.addIssue({ code: "custom", message: "invalid outbox target" });
  return z.NEVER;
});
export const outboxItemSchema = OutboxItemSchema.extend({
  target: outboxTarget,
  attempts: bridgeCount,
  maxAttempts: z.int().positive(),
  nextAttemptAt: OutboxItemSchema.shape.nextAttemptAt.unwrap(),
  lastError: omitted(OutboxItemSchema.shape.lastError),
});
export const outboxPageSchema = OutboxPageSchema.extend({
  items: z.array(outboxItemSchema), next: OutboxPageSchema.shape.next.unwrap(),
});
export const outboxCountsSchema = OutboxCountsSchema;
export const shareCountsSchema = ShareCountsSchema;
// rust `BridgeError.code` is a `&'static str`, so the outbox and device codes are written here.
export const outboxFailureSchema = z.enum(["not_found", "invalid", "expired", "failed"]);
export const deviceFailureSchema = z.enum(["refused", "busy", "bad_offer", "expired", "not_active", "would_leave_no_devices"]);
export const queuedInviteSchema = BridgeQueuedInviteSchema.extend({ queued: z.literal(true) });
export const limitReachedSchema = LimitReachedSchema;

export const settingNameSchema = SettingNameSchema;
const settingLocks = PeerSettingsSchema.shape.locks.shape;
// a bridge from before knocks sends no `knocks`; every lock is omitted when unset.
export const peerSettingsSchema = PeerSettingsSchema.extend({
  knocks: KnockAudienceSchema.optional(),
  relay_use: PeerSettingsSchema.shape.relay_use.optional().transform((value) => value ?? {}),
  locks: PeerSettingsSchema.shape.locks.extend({
    presence: omitted(settingLocks.presence),
    requests: omitted(settingLocks.requests),
    reachability: omitted(settingLocks.reachability),
    knocks: omitted(settingLocks.knocks),
  }),
});


export const eraseReportSchema = EraseReportSchema.extend({
  notified: z.array(EraseReportSchema.shape.notified.element.extend({ peer: bridgeKey })),
  backup: z.array(EraseReportSchema.shape.backup.element.extend({ hub: bridgeKey })),
});

const deviceEntry = DeviceSetSchema.shape.devices.element;
const backupEntry = DeviceSetSchema.shape.backup.unwrap().element;
export const deviceSetSchema = DeviceSetSchema.extend({
  identity: bridgeKey,
  devices: z.array(deviceEntry.extend({
    key: bridgeKey,
    addedBy: bridgeKey.nullable(),
    // the ts device entry keeps branded `UnixMillis`.
    addedAt: UnixMillisSchema,
    removedBy: bridgeKey.nullable(),
    removedAt: UnixMillisSchema.nullable(),
    conflict: deviceEntry.shape.conflict.optional(),
    reason: omitted(deviceEntry.shape.reason),
  })),
  // a set without backup keys omits the field.
  backup: z.array(backupEntry.extend({
    key: bridgeKey,
    addedBy: bridgeKey,
    addedAt: UnixMillisSchema,
    recovered: bridgeKey.optional(),
  })).optional(),
});
const deviceHistorySchema = BridgeDeviceSnapshotSchema.shape.history.extend({
  set: deviceSetSchema.nullish(),
  ops: z.array(DeviceOpWireSchema),
}).transform(({ set, ...history }) => ({ ...history, set: set ?? undefined }));
// a bridge without device history sends none.
export const devicesSchema = BridgeDeviceSnapshotSchema.extend({
  currentKey: bridgeKey,
  history: deviceHistorySchema.optional(),
  appearance: z.record(peerKeyText, deviceAppearanceFields).optional(),
});

// the link state is passed through as sent once its phase and offer nonce look right.
const linkState = BridgeDeviceLinkSchema.shape.state;
const linkStateCheck = linkState.pick({ phase: true, offer: true }).extend({
  phase: z.string(),
  offer: linkState.shape.offer.pick({ nonce: true }).extend({ nonce: z.string().length(22) }),
});
export const deviceLinkViewSchema = BridgeDeviceLinkSchema.extend({
  id: z.string().min(1),
  state: z.custom<ExistingDeviceState>((state) => linkStateCheck.safeParse(state).success),
  words: z.array(z.string()).length(4).nullable(),
});

export const sealStatusSchema = SealStatusSchema;
export const sealedThreadSchema = SealedThreadSchema.extend({ peer: bridgeKey });
// only `requests_suppressed` keeps its count.
export const peerFindingSchema = PeerFindingSchema.extend({ count: z.int().positive().optional() })
  .transform(({ code, detail, count }): PeerFinding =>
    code === "requests_suppressed" && count !== undefined ? { code, detail, count } : { code, detail });

// area: snapshot (remote.ts)
// imports for this area sit here so concurrent area edits do not touch the shared import block.
import { BridgeSnapshotSchema } from "./codegen/schema.js";

// the generated reply with each field's existing layer. peer keys stay plain strings here and are
// checked by the projection; `audience` and `reachability` stay unknown because the projection
// reads them fail-closed; `limits` stays a loose record that `resolveLimits` fills in.
export const snapshotBaseSchema = BridgeSnapshotSchema.omit({
  profile: true, avatars: true, friendProfileExt: true, friendStatus: true, versionNotices: true,
}).extend({
  key: z.string(),
  deviceKey: z.string(),
  online: z.array(z.string()),
  audience: z.unknown(),
  reachability: z.unknown(),
  settings: peerSettingsSchema,
  access: bridgeAccessSchema,
  limits: z.record(z.string(), z.number()),
  findings: z.array(peerFindingSchema),
  groups: peerGroupsSnapshotSchema,
  chat: z.array(chatThreadSchema),
  sealed: z.array(sealedThreadSchema),
  groupAvatars: z.record(z.string(), groupAvatarSchema),
  devices: devicesSchema,
  registeredApps: z.array(registeredAppSchema),
}).partial({
  // a bridge from before each feature omits its fields.
  deviceKey: true, connection: true, settings: true, access: true, limits: true, outbox: true, inbox: true,
  shares: true, groups: true, chat: true, sealStatus: true, sealed: true, groupAvatars: true,
  appVisibility: true, reactions: true, deviceOps: true, deviceLink: true, wipe: true,
  devices: true, registeredApps: true, mutualFriends: true,
});

// the profile fields arrive together, or not at all from a bridge without profiles.
export const snapshotSchema = z.union([
  snapshotBaseSchema.extend(snapshotProfileShape),
  snapshotBaseSchema.extend({
    profile: z.never().optional(),
    avatars: z.never().optional(),
    friendProfileExt: z.never().optional(),
    friendStatus: z.never().optional(),
    versionNotices: z.never().optional(),
  }),
]);
