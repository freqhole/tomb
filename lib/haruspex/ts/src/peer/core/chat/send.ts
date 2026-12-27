// the transactional chat outbox and its ciphertext-only carrier. `send` writes the message, its
// `chat_out` body and the outbox item in one transaction; the `chat-message` outbox kind seals the
// content once, keeps only the ciphertext items until the carrier took each one, and records how
// far the message got.

import type { PeerKey } from "../../../identity/index.js";
import type { SocialStore, SocialTransaction } from "../../../social/core/contracts.js";
import { checkLimit } from "../../../social/core/limits.js";
import { liveEdge } from "../../../social/friend/edge.js";
import {
  CHAT_CONTENT_TYPE, chatFailure, type ChatCarrierEnvelope, type ChatEvent, type ChatMessageStatus, type ChatResult,
  type PeerChatOptions,
} from "../../chat.js";
import type { OutboxDelivery, OutboxItem } from "../../outbox.js";
import type { CoreContext } from "../context.js";
import { isFriend } from "../devices/directory.js";
import { text as applyText } from "./apply.js";
import { encode, id as contentId, pairThread, textContent } from "./content.js";
import {
  CHAT_OUTBOX, listThreads, loadOut, MESSAGE_KIND, loadThread, pairPeer, putMessage, putOut, putStatus, putThread,
} from "./records.js";

export type Emit = (current: CoreContext, event: ChatEvent) => void;

export const detail = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function reading<T>(store: SocialStore, work: (tx: SocialTransaction) => Promise<T>): Promise<T> {
  const tx = await store.begin();
  try {
    return await work(tx);
  } finally {
    await tx.rollback();
  }
}

/** runs `work` in one transaction, committed unless it answers `{ ok: false }` or throws. */
export async function writing<T>(store: SocialStore, work: (tx: SocialTransaction) => Promise<T>): Promise<T> {
  const tx = await store.begin();
  try {
    const result = await work(tx);
    const refused = typeof result === "object" && result !== null && "ok" in result && result.ok === false;
    if (refused) await tx.rollback();
    else await tx.commit();
    return result;
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

export async function friendCheck(current: CoreContext, friend: PeerKey) {
  const edge = liveEdge(await current.read(), friend);
  if (edge?.status === "blocked") return chatFailure("blocked", "this peer is blocked");
  return isFriend(edge?.status) ? undefined : chatFailure("not_a_friend", "chat opens only with a friend");
}

/** the derived pair thread with `peer`, created when missing; a stored one must hold the same pair. */
export async function ensurePair(current: CoreContext, tx: SocialTransaction, thread: string, peer: PeerKey,
  at: number): Promise<ChatResult> {
  const record = await loadThread(tx, thread);
  if (record) {
    if (pairPeer(record, current.key) !== peer) throw new Error("stored chat members do not match their conversation");
    return { ok: true };
  }
  const limited = checkLimit(current.limits, "chatThreads", (await listThreads(tx)).length);
  if (limited) return limited;
  await putThread(tx, { threadId: thread, members: [current.key, peer], createdAt: at });
  return { ok: true };
}

export async function threadWith(current: CoreContext, friend: PeerKey): Promise<ChatResult<string>> {
  const thread = pairThread(current.key, friend);
  const result = await writing(current.store, (tx) => ensurePair(current, tx, thread, friend, current.clock.now()));
  if (!result.ok) return result;
  current.options.onChange?.();
  return { ok: true, value: thread };
}

/** the chat-message outbox items still to deliver to `friend`, read in one pass. */
async function pendingTo(current: CoreContext, friend: PeerKey): Promise<number> {
  let count = 0;
  let after: string | undefined;
  do {
    const page = await current.outbox.api.list({ kind: CHAT_OUTBOX, limit: 100, ...(after && { after }) });
    count += page.items.filter((item) =>
      (item.status === "pending" || item.status === "waiting") && item.target === friend).length;
    after = page.next ?? undefined;
  } while (after);
  return count;
}

export async function sendText(current: CoreContext, emit: Emit, thread: string, text: string): Promise<ChatResult<string>> {
  const me = current.key;
  const [record, newest] = await reading(current.store, async (tx) =>
    [await loadThread(tx, thread), (await tx.pageOrdered(MESSAGE_KIND, thread, { limit: 1 }))[0]?.at] as const);
  if (!record) return chatFailure("not_found", "no such chat thread");
  const friend = pairPeer(record, me);
  if (!friend) return chatFailure("unavailable", "sealing needs a derived pair thread");
  if (pairThread(me, friend) !== thread) return chatFailure("not_found", "no such chat thread");
  const refused = await friendCheck(current, friend);
  if (refused) return refused;
  const limited = checkLimit(current.limits, "chatPending", await pendingTo(current, friend));
  if (limited) return limited;
  // a message sorts after everything its sender has seen, even in the same millisecond or on a
  // clock that runs behind a peer's, so a reply never lands above what it answers.
  const now = Math.max(current.clock.now(), (newest ?? -Infinity) + 1);
  // the id source is random in production and device-scoped in deterministic worlds.
  const nonce = contentId(current.options.signer.key, current.ids.next("chat-message"));
  const id = contentId(me, nonce);
  const content = textContent(nonce, now, text);
  encode(content);
  const message = { ...applyText(thread, id, me, content, now)!, status: "pending" as const };
  const inserted = await writing(current.store, async (tx) => {
    if (!await putMessage(tx, message)) throw new Error("chat message id already exists");
    await putOut(tx, id, { conversation: thread, content }, undefined, now);
    return current.outbox.insert(tx, { id, kind: CHAT_OUTBOX, target: friend, payloadRef: id });
  });
  if (!inserted.ok) return inserted.reason === "limit_reached" ? inserted : chatFailure("failed", inserted.detail);
  emit(current, { type: "chat.message", thread, message: id });
  current.track(current.outbox.committed(inserted.value));
  return { ok: true, value: id };
}

/** the carrier chat items leave by: the one configured, else the peer's own wire. */
export const carrierOf = (current: CoreContext, chat: PeerChatOptions) => chat.carrier ?? current.sealed?.carrier;

async function setStatus(current: CoreContext, emit: Emit, item: OutboxItem, status: ChatMessageStatus): Promise<void> {
  const now = current.clock.now();
  if (await writing(current.store, (tx) => putStatus(tx, item.id, status, now))) {
    emit(current, { type: "chat.status", thread: pairThread(current.key, item.target), message: item.id, status });
  }
}

/** marks an own message failed when its outbox item gives up (or expires). */
export const failed = (current: CoreContext, emit: Emit, item: OutboxItem) => setStatus(current, emit, item, "failed");

/**
 * seals the content once (the ciphertext items are kept before any leaves), then hands each
 * item still waiting to the carrier, in order, until one is refused.
 */
export async function carry(current: CoreContext, emit: Emit, chat: PeerChatOptions, item: OutboxItem): Promise<OutboxDelivery> {
  const now = current.clock.now();
  const thread = pairThread(current.key, item.target);
  const stored = await reading(current.store, (tx) => loadOut(tx, item.id));
  if (!stored) return { status: "fail", reason: "the chat outbox content is missing" };
  let { row } = stored;
  const { body } = stored;
  if (!body) return { status: "accepted" };
  let waiting: readonly ChatCarrierEnvelope[];
  if ("items" in body) waiting = body.items;
  else {
    if (body.conversation !== thread) throw new Error("chat outbox conversation does not match its audience");
    try {
      waiting = await chat.seal.seal(item.target, CHAT_CONTENT_TYPE, encode(body.content), now);
    } catch (error) {
      return { status: "retry", reason: detail(error) };
    }
    const items = waiting;
    const previous = row;
    row = await writing(current.store, (tx) => putOut(tx, item.id, { items }, previous, now));
  }
  const carrier = carrierOf(current, chat);
  if (!carrier) return { status: "retry", reason: "chat has no carrier" };
  const queue: ChatCarrierEnvelope[] = [...waiting];
  let held = false;
  let refused: string | undefined;
  while (queue.length > 0 && refused === undefined) {
    const envelope = queue.shift()!;
    const receipt = await carrier.deliver(envelope);
    const released = await chat.seal.acked(envelope.out, receipt.ok ? receipt.receipt : { reason: receipt.reason }, now);
    if (receipt.ok) held ||= receipt.receipt === "held";
    else {
      queue.unshift(envelope);
      refused = receipt.reason;
    }
    queue.push(...released);
  }
  const previous = row;
  if (refused !== undefined) {
    await writing(current.store, (tx) => putOut(tx, item.id, { items: queue }, previous, now));
    return { status: "retry", reason: refused };
  }
  const status = held ? "sent" : "delivered";
  const changed = await writing(current.store, async (tx) => {
    await putOut(tx, item.id, undefined, previous, now);
    return putStatus(tx, item.id, status, now);
  });
  if (changed) emit(current, { type: "chat.status", thread, message: item.id, status });
  return { status: "accepted" };
}
