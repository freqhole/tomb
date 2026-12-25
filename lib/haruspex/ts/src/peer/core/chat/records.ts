// chat history at rest: a thread is an owner-bound opaque social record, its messages are one
// ordered stream (kind `chat_message`, stream = thread id), and the read marker is the synced
// `chat_read` record. none of these leave the device except the read marker, to siblings. an own
// message's delivery status (`chat_status`) and its sealed items waiting for a carrier
// (`chat_sealed`, ciphertext only) are opaque records keyed by message id.

import { z } from "zod";
import { peerKeyText } from "../../../devices/wire.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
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

export const chatMessageSchema = z.strictObject({
  id: chatId,
  threadId: chatId,
  author: peerKeyText,
  sentAt: at,
  text: z.string().refine((text) => textLength(text) <= SOCIAL_LIMIT_BOUNDS.chatText.max),
  contentType: z.literal(CHAT_CONTENT_TYPE),
  status: z.enum(["pending", "sent", "delivered", "failed"]).optional(),
});

export async function listThreads(tx: SocialTransaction): Promise<{ row: OpaqueSocialRecord; body: ThreadRecord }[]> {
  return (await tx.listOpaque(THREAD_KIND, DEFAULT_RECORD_LIMITS)).flatMap((row) => {
    const body = threadBody.safeParse(row.value);
    if (!body.success || row.id !== body.data.threadId) {
      throw new SocialStoreError("corrupt_record", "invalid chat thread record", row.id);
    }
    return row.deletedAt === null ? [{ row, body: body.data }] : [];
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
  return tx.putOrdered(MESSAGE_KIND, value.threadId, { id: value.id, at: value.sentAt, value });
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
  // an own message's latest status lives beside it, since history entries are written once.
  return Promise.all(messages.map(async (message) => {
    const status = message.status && (await loadStatus(tx, message.id))?.status;
    return status ? { ...message, status } : message;
  }));
}

/** an own message by id, found among the messages written at `sentAt`. */
export async function findMessage(
  tx: SocialTransaction, thread: string, id: string, sentAt: number,
): Promise<StoredChatMessage | undefined> {
  const page = await pageMessages(tx, thread, { before: { at: sentAt + 1, id: "0" }, limit: ORDERED_PAGE_MAX });
  return page.filter((message) => message.sentAt === sentAt).find((message) => message.id === id);
}

const STATUS_KIND = "chat_status";
const SEALED_KIND = "chat_sealed";
const statusBody = z.strictObject({ status: z.enum(["pending", "sent", "delivered", "failed"]) });
const sealedBody = z.strictObject({
  items: z.array(z.strictObject({
    to: peerKeyText, device: z.string(), out: z.int().nonnegative(), sealed: z.string().regex(/^(?:[0-9a-f]{2})*$/),
  })),
});

function putRecord(tx: SocialTransaction, kind: string, id: string, value: JsonValue, previous: OpaqueSocialRecord | undefined,
  at: number, deleted = false): Promise<void> {
  const key = RecordIdSchema.parse(id);
  return tx.compareExchangeOpaque(kind, key, previous?.revision ?? null, {
    recordKind: kind, id: key, value, updatedAt: at, version: 1, revision: (previous?.revision ?? -1) + 1,
    deletedAt: deleted ? at : null,
  }, DEFAULT_RECORD_LIMITS);
}

async function loadRecord(tx: SocialTransaction, kind: string, id: string): Promise<OpaqueSocialRecord | undefined> {
  const key = RecordIdSchema.safeParse(id);
  return (key.success ? await tx.loadOpaque(kind, key.data, DEFAULT_RECORD_LIMITS) : null) ?? undefined;
}

async function loadStatus(tx: SocialTransaction, message: string) {
  const row = await loadRecord(tx, STATUS_KIND, message);
  if (!row) return undefined;
  const body = statusBody.safeParse(row.value);
  if (!body.success) throw new SocialStoreError("corrupt_record", "invalid chat status record", row.id);
  return { status: body.data.status as ChatMessageStatus, row };
}

/** records an own message's status; false when it already had it. */
export async function putStatus(tx: SocialTransaction, message: string, status: ChatMessageStatus, at: number): Promise<boolean> {
  const previous = await loadStatus(tx, message);
  if (previous?.status === status) return false;
  await putRecord(tx, STATUS_KIND, message, statusBody.parse({ status }), previous?.row, at);
  return true;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));

/** the sealed items of a message still waiting for the carrier; absent when it was never sealed. */
export async function loadSealed(tx: SocialTransaction, message: string) {
  const row = await loadRecord(tx, SEALED_KIND, message);
  if (!row) return undefined;
  const body = sealedBody.safeParse(row.value);
  if (!body.success) throw new SocialStoreError("corrupt_record", "invalid chat sealed record", row.id);
  const items: ChatCarrierEnvelope[] = body.data.items.map(({ to, device, out, sealed }) => ({
    to: to as PeerKey, device, out, sealed: ciphertextFromSealed(unhex(sealed)),
  }));
  return { items, row };
}

/** keeps the items still to carry; the record stays, deleted, once all were carried. */
export function putSealed(tx: SocialTransaction, message: string, items: readonly ChatCarrierEnvelope[],
  previous: OpaqueSocialRecord | undefined, at: number): Promise<void> {
  const value = sealedBody.parse({
    items: items.map(({ to, device, out, sealed }) => ({ to, device, out, sealed: hex(sealed) })),
  });
  return putRecord(tx, SEALED_KIND, message, value, previous, at, items.length === 0);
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
