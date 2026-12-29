// chat history at rest: a thread is an owner-bound opaque social record, its messages are one
// ordered stream (kind `chat_message`, stream = thread id), and the read marker is the synced
// `chat_read` record. none of these leave the device except the read marker, to siblings. an own
// message's delivery status (`chat_marks`) and its outbox body (`chat_out`: the content until it
// is sealed, then only the ciphertext items waiting for a carrier) are opaque records keyed by
// message id.

import { z } from "zod";
import { peerKeyText } from "../../../devices/schema.js";
import { DEFAULT_RECORD_LIMITS, measureJson } from "../../../record/extra.js";
import type { OpaqueSocialRecord, SocialStore, SocialTransaction } from "../../../social/core/contracts.js";
import type { JsonValue } from "../../../social/policy/validate.js";
import { SOCIAL_LIMIT_BOUNDS } from "../../../social/core/limits.js";
import { ORDERED_PAGE_MAX, type OrderedPage } from "../../../social/core/ordered.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { SocialStoreError } from "../../../social/core/store-error.js";
import type { PeerKey } from "../../../identity/index.js";
import {
  CHAT_CONTENT_TYPE, ciphertextFromSealed, type ChatCarrierEnvelope, type ChatCursor, type ChatMessageStatus,
  type StoredChatMessage,
} from "../../chat.js";
import {
  ChatMessageStatusSchema, ChatReactionSchema, ChatReplySchema, ChatReplyStateSchema, StoredChatMessageSchema,
} from "../../codegen/schema.js";
import { CHAT_EXT_MAX, pairThread, parse, type ChatContent, type Reply } from "./content.js";
import { projectReactions, reaction, type ReactionRegister } from "./apply.js";

export const CHAT_OUTBOX = "chat-message";
export const THREAD_KIND = "chat_thread";
export const MESSAGE_KIND = "chat_message";

const chatId = z.string().min(1).max(128);
const at = z.int().nonnegative();

/** characters as a person counts them: code points, not utf-16 units. */
export const textLength = (text: string): number => [...text].length;

const threadBody = z.strictObject({
  threadId: chatId,
  /** everyone in the thread, this identity included. */
  members: z.array(peerKeyText).min(1).max(SOCIAL_LIMIT_BOUNDS.groupMembers.max),
  createdAt: at,
});
export type ThreadRecord = z.output<typeof threadBody>;

/** the other member of a two-member thread holding `me`. */
export function pairPeer({ members }: ThreadRecord, me: PeerKey): PeerKey | undefined {
  const [a, b] = members as PeerKey[];
  if (members.length !== 2) return undefined;
  return a === me && b !== me ? b : b === me && a !== me ? a : undefined;
}

const extBody = z.record(z.string(), z.unknown()).refine((ext) => {
  const size = measureJson(ext);
  return size.bytes <= CHAT_EXT_MAX && size.depth <= DEFAULT_RECORD_LIMITS.maxDepth;
});

// rust's `StoredChatMessage` with this store's bounds; every optional field is omitted, never null.
export const chatMessageSchema = StoredChatMessageSchema.extend({
  id: chatId,
  threadId: chatId,
  author: peerKeyText,
  sentAt: at,
  text: z.string().refine((text) => textLength(text) <= SOCIAL_LIMIT_BOUNDS.chatText.max),
  contentType: z.literal(CHAT_CONTENT_TYPE),
  reply: ChatReplySchema.extend({ to: chatId, quote: z.string().optional(), state: ChatReplyStateSchema.optional() }).strict().optional(),
  reactions: z.array(ChatReactionSchema.extend({ by: z.array(peerKeyText) }).strict()).optional(),
  ext: extBody.optional(),
  status: ChatMessageStatusSchema.optional(),
}).strict();

export async function listThreads(tx: SocialTransaction, me: PeerKey): Promise<{ row: OpaqueSocialRecord; body: ThreadRecord }[]> {
  return (await tx.listOpaque(THREAD_KIND, DEFAULT_RECORD_LIMITS)).flatMap((row) => {
    const body = threadBody.safeParse(row.value);
    if (!body.success || row.id !== body.data.threadId) {
      throw new SocialStoreError("corrupt_record", "invalid chat thread record", row.id);
    }
    if (row.deletedAt !== null) return [];
    const peer = pairPeer(body.data, me);
    return peer && pairThread(me, peer) !== body.data.threadId ? [] : [{ row, body: body.data }];
  });
}

export async function loadThread(tx: SocialTransaction, thread: string): Promise<ThreadRecord | undefined> {
  const parsed = chatId.safeParse(thread);
  if (!parsed.success) return;
  const row = await tx.loadOpaque(THREAD_KIND, RecordIdSchema.parse(parsed.data), DEFAULT_RECORD_LIMITS);
  if (row === null || row.deletedAt !== null) return;
  const body = threadBody.safeParse(row.value);
  if (!body.success) throw new SocialStoreError("corrupt_record", "invalid chat thread record", row.id);
  return body.data;
}

export async function putThread(tx: SocialTransaction, body: ThreadRecord): Promise<void> {
  const value = threadBody.parse(body);
  const id = RecordIdSchema.parse(value.threadId);
  await tx.compareExchangeOpaque(THREAD_KIND, id, null, {
    recordKind: THREAD_KIND, id, value, updatedAt: value.createdAt, version: 1, revision: 0, deletedAt: null,
  }, DEFAULT_RECORD_LIMITS);
}

/** stores one message in its thread's history; false when the thread already holds its id. */
export function putMessage(tx: SocialTransaction, message: StoredChatMessage): Promise<boolean> {
  const value = chatMessageSchema.parse(message);
  return tx.putOrdered(MESSAGE_KIND, value.threadId, { id: value.id, at: value.sentAt, value: value as JsonValue });
}

export async function pageMessages(
  tx: SocialTransaction, thread: string, page: OrderedPage,
): Promise<StoredChatMessage[]> {
  const messages = (await tx.pageOrdered(MESSAGE_KIND, thread, page)).map((entry) => {
    const body = chatMessageSchema.safeParse(entry.value);
    if (!body.success || body.data.id !== entry.id || body.data.sentAt !== entry.at || body.data.threadId !== thread) {
      throw new SocialStoreError("corrupt_record", "invalid chat message record", RecordIdSchema.parse(entry.id));
    }
    return body.data as StoredChatMessage;
  });
  return Promise.all(messages.map(async (message) => {
    const marks = (await loadMarks(tx, message.id))?.body;
    const status = message.status && marks?.status;
    const reactions = projectReactions(marks?.reactions[thread] ?? []);
    let reply = message.reply;
    if (reply) {
      const held = await findMessage(tx, thread, reply.to);
      const parentMarks = held ? undefined : (await loadMarks(tx, reply.to))?.body;
      const quote = parentMarks?.quotes[`${thread}/${message.id}`];
      reply = { to: reply.to, state: held ? "held" : "missing", ...(quote !== undefined && { quote }) };
    }
    return { ...message, ...(status && { status }), ...(reply && { reply }), ...(reactions.length > 0 && { reactions }) };
  }));
}

const MARKS_KIND = "chat_marks";
const OUT_KIND = "chat_out";
// one carrier item per device, plus the seal's control items.
const OUT_LIMITS = { maxBytes: 16 * 1024 * 1024, maxDepth: 10 };
const registerBody = z.strictObject({
  sender: peerKeyText, key: z.string(), on: z.boolean(), at: z.int().nonnegative(), nonce: z.string(),
});
const marksBody = z.strictObject({
  status: z.enum(["pending", "sent", "delivered", "failed"]).optional(),
  reactions: z.record(z.string(), z.array(registerBody)).default({}),
  quotes: z.record(z.string(), z.string()).default({}),
  references: z.record(z.string(), z.array(z.string())).default({}),
});
export type Marks = { status?: ChatMessageStatus; reactions: Record<string, ReactionRegister[]>;
  quotes: Record<string, string>; references: Record<string, string[]> };
const sealedItem = z.strictObject({
  to: peerKeyText, device: z.string(), out: z.int().nonnegative(), sealed: z.string().regex(/^(?:[0-9a-f]{2})*$/),
});
const outBody = z.union([
  z.strictObject({ conversation: z.string(), content: z.record(z.string(), z.unknown()) }),
  z.strictObject({ items: z.array(sealedItem) }),
]);

export function corrupt(id: string, message: string): SocialStoreError {
  return new SocialStoreError("corrupt_record", message, RecordIdSchema.parse(id));
}

export function putRecord(tx: SocialTransaction, kind: string, id: string, value: JsonValue, previous: OpaqueSocialRecord | undefined,
  at: number, deleted = false, limits = DEFAULT_RECORD_LIMITS): Promise<OpaqueSocialRecord> {
  const key = RecordIdSchema.parse(id);
  const row: OpaqueSocialRecord = {
    recordKind: kind, id: key, value, updatedAt: at, version: 1, revision: (previous?.revision ?? -1) + 1,
    deletedAt: deleted ? at : null,
  };
  return tx.compareExchangeOpaque(kind, key, previous?.revision ?? null, row, limits).then(() => row);
}

async function loadRecord(tx: SocialTransaction, kind: string, id: string): Promise<OpaqueSocialRecord | undefined> {
  const key = RecordIdSchema.safeParse(id);
  return (key.success ? await tx.loadOpaque(kind, key.data, DEFAULT_RECORD_LIMITS) : null) ?? undefined;
}

export async function loadMarks(tx: SocialTransaction, message: string): Promise<{ body: Marks; row: OpaqueSocialRecord } | undefined> {
  const row = await loadRecord(tx, MARKS_KIND, message);
  if (!row) return undefined;
  const body = marksBody.safeParse(row.value);
  if (!body.success || row.version !== 1) throw new SocialStoreError("corrupt_record", "invalid chat marks record", row.id);
  return { body: body.data as Marks, row };
}

export const emptyMarks = (): Marks => ({ reactions: {}, quotes: {}, references: {} });

export async function putMarks(tx: SocialTransaction, message: string, marks: Marks,
  previous: OpaqueSocialRecord | undefined, at: number): Promise<void> {
  const value = marksBody.parse(marks);
  await putRecord(tx, MARKS_KIND, message, value as JsonValue, previous, at);
}

export async function applyReaction(tx: SocialTransaction, thread: string, message: string, sender: PeerKey,
  content: ChatContent, now: number): Promise<boolean> {
  const previous = await loadMarks(tx, message);
  const marks = previous?.body ?? emptyMarks();
  const registers = marks.reactions[thread] ??= [];
  if (!reaction(registers, sender, content)) return false;
  await putMarks(tx, message, marks, previous?.row, now);
  return true;
}

/** records an own message's status; false when it already had it. */
export async function putStatus(tx: SocialTransaction, message: string, status: ChatMessageStatus, at: number): Promise<boolean> {
  const previous = await loadMarks(tx, message);
  if (previous?.body.status === status) return false;
  await putMarks(tx, message, { ...(previous?.body ?? emptyMarks()), status }, previous?.row, at);
  return true;
}

export async function findMessage(tx: SocialTransaction, thread: string, id: string): Promise<StoredChatMessage | undefined> {
  let before: { at: number; id: string } | undefined;
  for (;;) {
    const entries = await tx.pageOrdered(MESSAGE_KIND, thread, { before, limit: ORDERED_PAGE_MAX });
    for (const entry of entries) {
      const body = chatMessageSchema.safeParse(entry.value);
      if (!body.success || body.data.id !== entry.id || body.data.sentAt !== entry.at || body.data.threadId !== thread) {
        throw corrupt(entry.id, "invalid chat message record");
      }
      if (entry.id === id) return body.data as StoredChatMessage;
    }
    if (entries.length < ORDERED_PAGE_MAX) return undefined;
    const last = entries[entries.length - 1];
    before = { at: last.at, id: last.id };
  }
}

export async function rememberQuote(tx: SocialTransaction, thread: string, message: string,
  reply: Reply | undefined, at: number): Promise<void> {
  if (!reply || await findMessage(tx, thread, reply.to)) return;
  const previous = await loadMarks(tx, reply.to);
  const marks = previous?.body ?? emptyMarks();
  const waiting = marks.references[thread] ??= [];
  if (!waiting.includes(message)) waiting.push(message);
  if (reply.quote !== undefined) marks.quotes[`${thread}/${message}`] = reply.quote;
  await putMarks(tx, reply.to, marks, previous?.row, at);
}

export async function resolveReplies(tx: SocialTransaction, thread: string, parent: string, at: number): Promise<string[]> {
  const previous = await loadMarks(tx, parent);
  if (!previous) return [];
  const replies = previous.body.references[thread] ?? [];
  delete previous.body.references[thread];
  for (const reply of replies) delete previous.body.quotes[`${thread}/${reply}`];
  if (replies.length > 0) await putMarks(tx, parent, previous.body, previous.row, at);
  return replies;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));

/** a message's outbox body: its content before the seal, then the ciphertext items still to carry. */
export type OutBody =
  | { readonly conversation: string; readonly content: ChatContent }
  | { readonly items: readonly ChatCarrierEnvelope[] };

/**
 * a message's outbox record; `body` is absent on the tombstone, which means the carrier finished
 * before the generic outbox recorded acceptance.
 */
export async function loadOut(tx: SocialTransaction, message: string): Promise<{ row: OpaqueSocialRecord; body?: OutBody } | undefined> {
  const key = RecordIdSchema.safeParse(message);
  const row = key.success ? await tx.loadOpaque(OUT_KIND, key.data, OUT_LIMITS) : null;
  if (!row) return undefined;
  if (row.version !== 1) throw corrupt(message, "unsupported chat outbox record version");
  if (row.deletedAt !== null) return { row };
  const body = outBody.safeParse(row.value);
  if (!body.success) throw corrupt(message, "invalid chat outbox record");
  if ("items" in body.data) {
    return { row, body: { items: body.data.items.map(({ to, device, out, sealed }) => ({
      to: to as PeerKey, device, out, sealed: ciphertextFromSealed(unhex(sealed)),
    })) } };
  }
  const content = parse(new TextEncoder().encode(JSON.stringify(body.data.content)), SOCIAL_LIMIT_BOUNDS.chatText.max);
  if (content.type !== "known") throw corrupt(message, "invalid chat outbox record");
  return { row, body: { conversation: body.data.conversation, content: content.content } };
}

/** writes a message's outbox body, or its tombstone when `body` is absent. */
export function putOut(tx: SocialTransaction, message: string, body: OutBody | undefined,
  previous: OpaqueSocialRecord | undefined, at: number): Promise<OpaqueSocialRecord> {
  const value: JsonValue = body === undefined ? null : "items" in body
    ? { items: body.items.map(({ to, device, out, sealed }) => ({ to, device, out, sealed: hex(sealed) })) }
    : { conversation: body.conversation, content: body.content as unknown as JsonValue };
  return putRecord(tx, OUT_KIND, message, value, previous, at, body === undefined, OUT_LIMITS);
}

export const cursorOf = ({ sentAt, id }: StoredChatMessage): ChatCursor => ({ at: sentAt, id });

/** a thread and its messages, written as local history; used to seed a demo world and scenarios. */
export interface ChatHistorySeed {
  readonly thread: ThreadRecord;
  readonly messages: readonly Omit<StoredChatMessage, "threadId" | "contentType">[];
}

export async function writeChatHistory(store: SocialStore, { thread, messages }: ChatHistorySeed): Promise<void> {
  const tx = await store.begin();
  try {
    if (!await loadThread(tx, thread.threadId)) await putThread(tx, thread);
    for (const message of messages) {
      await putMessage(tx, { ...message, threadId: thread.threadId, contentType: CHAT_CONTENT_TYPE });
    }
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}
