// the closed plaintext of a `.haruspex-backup` file (docs/haruspex-backup-file-spec.md, exact
// allowlists): what export writes and what restore accepts. unknown or missing fields refuse.

import { z } from "zod";
import { validAvatarData } from "../../../avatar/value.js";
import { DeviceOpWireSchema, deviceAppearanceFields, peerKeyText } from "../../../devices/schema.js";
import type { PeerKey } from "../../../identity/index.js";
import { GroupCardSchema } from "../../../protocol/codegen/schema.js";
import { validateBio, validateDisplayName } from "../../../social/profile/values.js";
import { CHAT_CONTENT_TYPE } from "../../chat.js";
import { joinedAppName } from "../../joined-apps/schema.js";
import { chatEditRevisionSchema, chatIdSchema, textLength } from "../../schema.js";

export const FILE_LIMITS = {
  ops: 1024, deps: 512, friends: 5000, apps: 1000, groups: 256, threads: 5000, messages: 100_000, members: 256,
  reactions: 256, hubs: 8,
} as const;
export const AVATAR_PREFIXES = ["data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,"] as const;

/** code point order, which is utf-8 byte order. */
export function utf8Compare(left: string, right: string): number {
  const a = [...left];
  const b = [...right];
  for (let at = 0; at < Math.min(a.length, b.length); at++) {
    const diff = a[at].codePointAt(0)! - b[at].codePointAt(0)!;
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

/** orders by each part in turn, as a tuple of strings. */
export function tupleCompare(left: readonly string[], right: readonly string[]): number {
  for (let at = 0; at < Math.min(left.length, right.length); at++) {
    const diff = utf8Compare(left[at], right[at]);
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

/** strictly ascending, so also unique. */
const ascending = <T>(key: (item: T) => string | readonly string[]) => (items: readonly T[]) =>
  items.every((item, at) => {
    if (at === 0) return true;
    const [before, now] = [key(items[at - 1]), key(item)];
    return tupleCompare(typeof before === "string" ? [before] : before, typeof now === "string" ? [now] : now) < 0;
  });
const sortedBy = <S extends z.ZodType>(array: z.ZodArray<S>, key: (item: z.output<S>) => string | readonly string[]) =>
  array.refine(ascending(key));
const distinct = (items: readonly string[]) => new Set(items).size === items.length;

const time = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const chars = (most: number) => z.string().min(1).refine((text) => textLength(text) <= most);
const key = peerKeyText as z.ZodType<PeerKey>;

const deviceOp = DeviceOpWireSchema.extend({ id: hex64 }).strict().refine(({ statement: { deps } }) =>
  deps.length <= FILE_LIMITS.deps && deps.every((dep) => /^[0-9a-f]{64}$/.test(dep)) && ascending<string>((dep) => dep)(deps));

const backupKey = z.strictObject({
  key,
  wrapped: z.strictObject({
    suite: z.strictObject({ id: z.string().min(1).max(64), version: z.int().min(1).max(65535) }),
    nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
    ciphertext: z.string().regex(/^[A-Za-z0-9_-]{64}$/),
  }),
});

const avatar = z.strictObject({ hash: z.string(), data: z.string() }).refine(({ hash, data }) =>
  validAvatarData(hash, data) && hash === hash.toLowerCase() && AVATAR_PREFIXES.some((prefix) => data.startsWith(prefix)));

const profile = z.strictObject({
  name: z.string().refine((name) => validateDisplayName(name).ok && name.trim() !== ""),
  bio: z.string().refine((bio) => validateBio(bio).ok).nullable(),
  accent: z.int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).nullable(),
  avatar: avatar.nullable(),
});

const settings = z.strictObject({
  presence: z.enum(["nobody", "friends", "everyone"]).optional(),
  requests: z.enum(["allowed", "not_allowed"]).optional(),
  knocks: z.enum(["friends", "off"]).optional(),
});

const friend = z.strictObject({ peer: key, status: z.enum(["accepted", "allowed"]) });

const app = z.strictObject({ authority: key, app: joinedAppName, joined_at: time, title: chars(256).optional() });

const { avatar: _, ...cardShape } = GroupCardSchema.shape;
const group = z.strictObject({
  id: chars(128),
  owner: key,
  relationship: z.enum(["owned", "joined"]),
  card: z.strictObject(cardShape),
  members: z.array(key).max(FILE_LIMITS.members).refine(ascending<string>((member) => member)).optional(),
}).refine(({ relationship, members }) => (relationship === "owned") === (members !== undefined));

const reaction = z.strictObject({
  key: chatIdSchema,
  by: z.array(key).min(1).max(FILE_LIMITS.reactions).refine(ascending<string>((by) => by)),
});

const message = z.strictObject({
  id: chatIdSchema,
  threadId: chatIdSchema,
  author: key,
  sentAt: time,
  text: z.string().refine((text) => textLength(text) <= 4000),
  contentType: z.literal(CHAT_CONTENT_TYPE),
  reply: z.strictObject({ to: chatIdSchema }).optional(),
  reactions: sortedBy(z.array(reaction).min(1).max(FILE_LIMITS.reactions), ({ key }) => key).optional(),
  edited: z.strictObject({ at: time, count: chatEditRevisionSchema }).optional(),
  deleted: z.strictObject({ at: time, scope: z.enum(["me", "everyone"]) }).optional(),
}).refine(({ deleted, text, reply, reactions, edited }) =>
  !deleted || (text === "" && !reply && !reactions && !edited));

const thread = z.strictObject({
  threadId: chatIdSchema,
  members: z.array(key).min(1).max(FILE_LIMITS.members).refine(distinct),
  createdAt: time,
});

const conversation = z.strictObject({ thread, messages: z.array(message) }).refine(({ thread: { threadId }, messages }) =>
  messages.every((item, at) => item.threadId === threadId && (at === 0 || messages[at - 1].sentAt < item.sentAt ||
    (messages[at - 1].sentAt === item.sentAt && utf8Compare(messages[at - 1].id, item.id) < 0))) &&
  distinct(messages.map(({ id }) => id)));

const small = {
  identity: key,
  created_at: time,
  device_ops: sortedBy(z.array(deviceOp).min(1).max(FILE_LIMITS.ops), ({ id }) => id),
  backup_key: backupKey,
  relay_hubs: z.array(key).max(FILE_LIMITS.hubs).refine(ascending<string>((hub) => hub)),
  device_names: sortedBy(z.array(deviceAppearanceFields.omit({ app: true }).extend({ key }).strict()).max(FILE_LIMITS.ops),
    ({ key }) => key),
  profile,
  settings,
  friends: sortedBy(z.array(friend).max(FILE_LIMITS.friends), ({ peer }) => peer),
  apps: sortedBy(z.array(app).max(FILE_LIMITS.apps), ({ authority, app }) => [authority, app]),
};

export const smallPayloadSchema = z.strictObject(small);
export const fullPayloadSchema = z.strictObject({
  ...small,
  groups: sortedBy(z.array(group).max(FILE_LIMITS.groups), ({ owner, id }) => [owner, id]),
  chat: sortedBy(z.array(conversation).max(FILE_LIMITS.threads), ({ thread }) => thread.threadId)
    .refine((chat) => chat.reduce((sum, { messages }) => sum + messages.length, 0) <= FILE_LIMITS.messages),
});

export type SmallPayload = z.output<typeof smallPayloadSchema>;
export type FullPayload = z.output<typeof fullPayloadSchema>;
export type BackupPayload = SmallPayload | FullPayload;
export type FileConversation = z.output<typeof conversation>;
export type FileMessage = z.output<typeof message>;
