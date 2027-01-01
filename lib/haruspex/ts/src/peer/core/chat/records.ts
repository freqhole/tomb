// chat history at rest: a thread is an owner-bound opaque social record, its messages are one
// ordered stream (kind `chat_message`, stream = thread id), and the read marker is the synced
// `chat_read` record. none of these leave the device except the read marker, to siblings. an own
// message's delivery status (`chat_marks`) and its outbox body (`chat_out`: the content until it
// is sealed, then only the ciphertext items waiting for a carrier) are opaque records keyed by
// message id.

import { z } from "zod";
import { peerKeyText } from "../../../devices/schema.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import type { OpaqueSocialRecord, SocialStore, SocialTransaction } from "../../../social/core/contracts.js";
import type { JsonValue } from "../../../social/policy/validate.js";
import { SOCIAL_LIMIT_BOUNDS } from "../../../social/core/limits.js";
import { compareOrdered, ORDERED_PAGE_MAX, OrderedCursorSchema, type OrderedEntry, type OrderedPage } from "../../../social/core/ordered.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { SocialStoreError } from "../../../social/core/store-error.js";
import type { PeerKey } from "../../../identity/index.js";
import {
  CHAT_CONTENT_TYPE, FRIENDSHIP_CONTENT_TYPE, ciphertextFromSealed, type ChatCarrierEnvelope, type ChatCursor, type ChatMessageStatus,
  type StoredChatMessage,
} from "../../chat.js";
import { ChatMessageStatusSchema } from "../../codegen/schema.js";
import {
  chatEditRevisionSchema as editRevision, chatIdSchema as chatId, chatMessageSchema, chatTimestampSchema as at,
} from "../../schema.js";
import { hexId, pairThread, parse, type ChatContent, type Reply } from "./content.js";
import { hide, projectReactions, reaction, type ChatHistoryEntry, type ReactionRegister } from "./apply.js";

export { textLength } from "../../schema.js";

export const CHAT_OUTBOX = "chat-message";
export const THREAD_KIND = "chat_thread";
export const MESSAGE_KIND = "chat_message";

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

const historyBody = z.strictObject({
  message: chatMessageSchema,
  nonce: z.string(),
  edit: z.strictObject({ rev: editRevision, at, nonce: z.string().refine(hexId) }).optional(),
}).refine(({ message: { edited, deleted, text, reply, reactions, ext, status }, edit }) =>
  edited?.at === edit?.at && edited?.count === edit?.rev &&
  (!deleted || (!text && !reply && !reactions?.length && !ext && !status && !edit)));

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
  if (!body.success || body.data.threadId !== thread) throw corrupt(row.id, "invalid chat thread record");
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
export function putMessage(tx: SocialTransaction, record: ChatHistoryEntry): Promise<boolean> {
  const { id, sentAt: at, threadId } = record.message;
  return tx.putOrdered(MESSAGE_KIND, threadId, { id, at, value: historyBody.parse(record) as JsonValue });
}

export function replaceMessage(tx: SocialTransaction, record: ChatHistoryEntry): Promise<boolean> {
  const { id, threadId } = record.message;
  return tx.replaceOrdered(MESSAGE_KIND, threadId, id, historyBody.parse(record) as JsonValue);
}

function readHistory(entry: OrderedEntry, thread: string): ChatHistoryEntry {
  const body = historyBody.safeParse(entry.value);
  if (!body.success || body.data.message.id !== entry.id || body.data.message.sentAt !== entry.at || body.data.message.threadId !== thread) {
    throw corrupt(entry.id, "invalid chat message record");
  }
  return body.data as ChatHistoryEntry;
}

export async function pageMessages(
  tx: SocialTransaction, thread: string, page: OrderedPage,
): Promise<StoredChatMessage[]> {
  const read = await recipientRead(tx, thread);
  const messages: StoredChatMessage[] = [];
  let cursor = page;
  while (messages.length < page.limit) {
    const remaining = page.limit - messages.length;
    const query: OrderedPage = cursor.after === undefined
      ? { before: cursor.before, limit: remaining }
      : { after: cursor.after, limit: remaining };
    const entries = await tx.pageOrdered(MESSAGE_KIND, thread, query);
    if (entries.length === 0) break;
    const hasMore = entries.length === remaining;
    const boundary = query.after === undefined ? entries.at(-1)! : entries[0]!;
    const projected = await Promise.all(entries.map((entry) => projectMessage(tx, readHistory(entry, thread).message, read)));
    // a cleared friendship line is not chat content and should not consume a page slot.
    messages.push(...projected.filter((message) => message.contentType !== FRIENDSHIP_CONTENT_TYPE || !message.deleted));
    if (messages.length === page.limit || !hasMore) break;
    const next = { at: boundary.at, id: boundary.id };
    cursor = query.after === undefined
      ? { before: next, limit: remaining }
      : { after: next, limit: remaining };
  }
  return messages;
}

async function projectMessage(tx: SocialTransaction, message: StoredChatMessage, read: ChatCursor | undefined): Promise<StoredChatMessage> {
  if (message.deleted) return message;
  const { threadId: thread, id } = message;
  const marks = (await loadMarks(tx, id))?.body;
  const status = message.status && (read && compareOrdered(cursorOf(message), read) <= 0 ? "read" : marks?.status);
  const heldBy = status === "sent" ? marks?.held_by : undefined;
  const reactions = projectReactions(marks?.reactions[thread] ?? []);
  let reply = message.reply;
  if (reply) {
    const held = await findMessage(tx, thread, reply.to);
    const parentMarks = held ? undefined : (await loadMarks(tx, reply.to))?.body;
    const quote = parentMarks?.quotes[`${thread}/${id}`];
    reply = { to: reply.to, state: held ? held.deleted ? "deleted" : "held" : "missing", ...(quote !== undefined && { quote }) };
  }
  return { ...message, ...(status && { status }), ...(heldBy?.length && { heldBy }), ...(reply && { reply }), ...(reactions.length > 0 && { reactions }) };
}

const MARKS_KIND = "chat_marks";
const OUT_KIND = "chat_out";
// one carrier item per device, plus the seal's control items.
const OUT_LIMITS = { maxBytes: 16 * 1024 * 1024, maxDepth: 10 };
const registerBody = z.strictObject({
  sender: peerKeyText, key: z.string(), on: z.boolean(), at: z.int().nonnegative(), nonce: z.string(),
});
const marksBody = z.strictObject({
  status: ChatMessageStatusSchema.optional(),
  // the apps whose relay acked an item of this message for the recipient.
  held_by: z.array(z.string()).optional(),
  recipient_read: OrderedCursorSchema.optional(),
  reactions: z.record(z.string(), z.array(registerBody)).default({}),
  quotes: z.record(z.string(), z.string()).default({}),
  references: z.record(z.string(), z.array(z.string())).default({}),
});
export type Marks = Omit<z.output<typeof marksBody>, "reactions"> & { reactions: Record<string, ReactionRegister[]> };
const sealedItem = z.strictObject({
  to: peerKeyText, device: z.string(), out: z.int().nonnegative(), sealed: z.string().regex(/^(?:[0-9a-f]{2})*$/),
});
const outBody = z.union([
  z.strictObject({ conversation: z.string(), content: z.record(z.string(), z.unknown()) }),
  z.strictObject({ items: z.array(sealedItem), text: z.boolean() }),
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
  if (row) return { body: readMarks(row), row };
}

function readMarks(row: OpaqueSocialRecord): Marks {
  const body = marksBody.safeParse(row.value);
  if (!body.success || row.version !== 1 || row.deletedAt !== null) throw corrupt(row.id, "invalid chat marks record");
  return body.data as Marks;
}

export const emptyMarks = (): Marks => ({ reactions: {}, quotes: {}, references: {} });

export async function putMarks(tx: SocialTransaction, message: string, marks: Marks,
  previous: OpaqueSocialRecord | undefined, at: number): Promise<void> {
  const value = marksBody.parse(marks);
  await putRecord(tx, MARKS_KIND, message, z.json().parse(value), previous, at);
}

export async function clearMarks(tx: SocialTransaction, message: string, at: number): Promise<void> {
  const previous = await loadMarks(tx, message);
  if (previous) await putMarks(tx, message, emptyMarks(), previous.row, at);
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

/** records an own message's status and the apps whose relay holds it; false when nothing changed. */
export async function putStatus(
  tx: SocialTransaction, thread: string, id: string, status: ChatMessageStatus, at: number, held: readonly string[] = [],
): Promise<boolean> {
  const message = await findMessage(tx, thread, id);
  if (!message || message.deleted) return false;
  const read = await recipientRead(tx, thread);
  if (read && compareOrdered(cursorOf(message), read) <= 0) return false;
  const previous = await loadMarks(tx, id);
  const marks = previous?.body ?? emptyMarks();
  const before = marks.status;
  const moves = !(before === status || before === "read" || (before === "delivered" && status !== "read"));
  const added = held.filter((app, index) => !marks.held_by?.includes(app) && held.indexOf(app) === index);
  if (!moves && !added.length) return false;
  await putMarks(tx, id, {
    ...marks, ...(moves && { status }), ...(added.length && { held_by: [...marks.held_by ?? [], ...added] }),
  }, previous?.row, at);
  return true;
}

async function* historyRecords(tx: SocialTransaction, thread: string): AsyncGenerator<ChatHistoryEntry> {
  let before: ChatCursor | undefined;
  for (;;) {
    const entries = await tx.pageOrdered(MESSAGE_KIND, thread, { before, limit: ORDERED_PAGE_MAX });
    for (const entry of entries) yield readHistory(entry, thread);
    if (entries.length < ORDERED_PAGE_MAX) return;
    const last = entries[entries.length - 1];
    before = { at: last.at, id: last.id };
  }
}

export async function latestRecord(tx: SocialTransaction, thread: string, matches: (record: ChatHistoryEntry) => boolean) {
  for await (const record of historyRecords(tx, thread)) if (matches(record)) return record;
}

export function findRecord(tx: SocialTransaction, thread: string, id: string) {
  return latestRecord(tx, thread, ({ message }) => message.id === id);
}

export async function findMessage(tx: SocialTransaction, thread: string, id: string): Promise<StoredChatMessage | undefined> {
  const message = (await findRecord(tx, thread, id))?.message;
  return message?.contentType === CHAT_CONTENT_TYPE ? message : undefined;
}

export async function latestVisible(tx: SocialTransaction, thread: string) {
  const record = await latestRecord(tx, thread, ({ message }) => !message.deleted && message.contentType === CHAT_CONTENT_TYPE);
  if (record) return projectMessage(tx, record.message, await recipientRead(tx, thread));
}

/** hides every message, or only those sent at or before `until`. */
export async function clearHistory(tx: SocialTransaction, thread: string, now: number, until?: number): Promise<string[]> {
  const changed: string[] = [];
  for await (const record of historyRecords(tx, thread)) {
    if ((until !== undefined && record.message.sentAt > until) || !hide(record, now)) continue;
    if (!await replaceMessage(tx, record)) throw new Error("chat message disappeared during clear");
    changed.push(record.message.id);
  }
  // quotes can be keyed by a parent that never arrived.
  for (const row of await tx.listOpaque(MARKS_KIND, DEFAULT_RECORD_LIMITS)) {
    const marks = readMarks(row);
    const reactions = Object.hasOwn(marks.reactions, thread);
    delete marks.reactions[thread];
    if (removeReplies(marks, thread) || reactions) await putMarks(tx, row.id, marks, row, now);
  }
  return changed;
}

/**
 * a quiet local line (`ended` or `again`) in `thread`, only when the conversation still shows
 * something and its last line is not already this one. false when nothing was written.
 */
export async function putFriendshipLine(tx: SocialTransaction, thread: string, author: PeerKey, id: string,
  text: "ended" | "again", at: number): Promise<boolean> {
  const last = await latestRecord(tx, thread, ({ message }) => !message.deleted);
  if (!last || (last.message.contentType === FRIENDSHIP_CONTENT_TYPE && last.message.text === text)) return false;
  return putMessage(tx, { nonce: id, message: { id, threadId: thread, author, sentAt: at, text, contentType: FRIENDSHIP_CONTENT_TYPE } });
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
  const replies = removeReplies(previous.body, thread);
  if (replies) await putMarks(tx, parent, previous.body, previous.row, at);
  return replies ?? [];
}

function removeReplies(marks: Marks, thread: string): string[] | undefined {
  if (!Object.hasOwn(marks.references, thread)) return;
  const replies = marks.references[thread];
  delete marks.references[thread];
  for (const reply of replies) delete marks.quotes[`${thread}/${reply}`];
  return replies;
}

export async function recipientRead(tx: SocialTransaction, thread: string): Promise<ChatCursor | undefined> {
  return (await loadMarks(tx, thread))?.body.recipient_read;
}

export async function applyRead(tx: SocialTransaction, me: PeerKey, thread: string, sender: PeerKey,
  target: string, now: number): Promise<boolean> {
  if (sender === me) return false;
  const message = await findMessage(tx, thread, target);
  if (message?.author !== me || (!message.status && !message.deleted)) return false;
  const upTo = cursorOf(message);
  const previous = await loadMarks(tx, thread);
  const marks = previous?.body ?? emptyMarks();
  if (marks.recipient_read && compareOrdered(upTo, marks.recipient_read) <= 0) return false;
  await putMarks(tx, thread, { ...marks, recipient_read: upTo }, previous?.row, now);
  return true;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));

/** a message's outbox body: its content before the seal, then the ciphertext items still to carry. */
export type OutBody =
  | { readonly conversation: string; readonly content: ChatContent }
  | { readonly items: readonly ChatCarrierEnvelope[]; readonly text: boolean };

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
    })), text: body.data.text } };
  }
  const content = parse(new TextEncoder().encode(JSON.stringify(body.data.content)), SOCIAL_LIMIT_BOUNDS.chatText.max);
  if (content.type !== "known") throw corrupt(message, "invalid chat outbox record");
  return { row, body: { conversation: body.data.conversation, content: content.content } };
}

/** writes a message's outbox body, or its tombstone when `body` is absent. */
export function putOut(tx: SocialTransaction, message: string, body: OutBody | undefined,
  previous: OpaqueSocialRecord | undefined, at: number): Promise<OpaqueSocialRecord> {
  const value: JsonValue = body === undefined ? null : "items" in body
    ? { items: body.items.map(({ to, device, out, sealed }) => ({ to, device, out, sealed: hex(sealed) })), text: body.text }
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
      await putMessage(tx, { nonce: message.id, message: { ...message, threadId: thread.threadId, contentType: CHAT_CONTENT_TYPE } });
    }
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}
