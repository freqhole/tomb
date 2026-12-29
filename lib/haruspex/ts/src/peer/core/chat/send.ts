// the transactional chat outbox and its ciphertext-only carrier. `send` writes the message, its
// `chat_out` body and the outbox item in one transaction; the `chat-message` outbox kind seals the
// content once, keeps only the ciphertext items until the carrier took each one, and records how
// far the message got.

import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { logger, shortId } from "../../../log.js";
import type { SocialStore, SocialTransaction } from "../../../social/core/contracts.js";
import { checkLimit } from "../../../social/core/limits.js";
import { liveEdge } from "../../../social/friend/edge.js";
import {
  CHAT_CONTENT_TYPE, chatFailure, type ChatCarrierEnvelope, type ChatEvent, type ChatMessageStatus, type ChatResult,
  type PeerChatOptions, type ChatSendInput,
} from "../../chat.js";
import type { OutboxDelivery, OutboxItem } from "../../outbox.js";
import type { CoreContext } from "../context.js";
import { isFriend } from "../devices/directory.js";
import { text as applyText } from "./apply.js";
import { takeReactions } from "./backlog.js";
import { CHAT_QUOTE_MAX, encode, id as contentId, pairThread, parse, textContent } from "./content.js";
import { chatMutation } from "./mutation.js";
import {
  applyReaction, CHAT_OUTBOX, findMessage, listThreads, loadOut, MESSAGE_KIND, loadThread, pairPeer,
  putMessage, putOut, putStatus, putThread, resolveReplies,
} from "./records.js";

export type Emit = (current: CoreContext, event: ChatEvent) => void;

const log = logger("peer.chat.send");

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
  const limited = checkLimit(current.limits, "chatThreads", (await listThreads(tx, current.key)).length);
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

export async function sendText(current: CoreContext, emit: Emit, thread: string, input: ChatSendInput): Promise<ChatResult<string>> {
  log.debug("start", "queuing chat");
  const me = current.key;
  const [record, newest] = await reading(current.store, async (tx) =>
    [await loadThread(tx, thread), (await tx.pageOrdered(MESSAGE_KIND, thread, { limit: 1 }))[0]?.at] as const);
  if (!record) {
    log.warn("thread-missing", "chat queue refused", { reason: "not_found" });
    return chatFailure("not_found", "no such chat thread");
  }
  const friend = pairPeer(record, me);
  if (!friend) {
    log.warn("pair-unavailable", "chat queue refused", { reason: "unavailable" });
    return chatFailure("unavailable", "sealing needs a derived pair thread");
  }
  const derived = pairThread(me, friend);
  if (derived !== thread) {
    const members = record.members.map(parsePeerKey);
    log.warn("thread-mismatch", "chat queue refused", {
      reason: "stale_thread", stored: shortId(thread), derived: shortId(derived),
      members: record.members.map(shortId).filter(member => member !== undefined),
      canonical: members.every((member, index) => member.ok && member.peer_key === record.members[index]),
    });
    return chatFailure("stale_thread", "this conversation is stale");
  }
  const refused = await friendCheck(current, friend);
  if (refused) {
    log.warn("friend-refused", "chat queue refused", { reason: refused.reason });
    return refused;
  }
  const limited = checkLimit(current.limits, "chatPending", await pendingTo(current, friend));
  if (limited) {
    log.warn("pending-limit", "chat queue refused", { reason: "limit_reached" });
    return limited;
  }
  // a message sorts after everything its sender has seen, even in the same millisecond or on a
  // clock that runs behind a peer's, so a reply never lands above what it answers.
  const now = Math.max(current.clock.now(), (newest ?? -Infinity) + 1);
  // the id source is random in production and device-scoped in deterministic worlds.
  const nonce = contentId(current.options.signer.key, current.ids.next("chat-message"));
  const id = contentId(me, nonce);
  const parent = input.replyTo === undefined ? undefined
    : await reading(current.store, (tx) => findMessage(tx, thread, input.replyTo!));
  if (input.replyTo !== undefined && !parent) {
    log.warn("reply-missing", "chat queue refused", { reason: "not_found" });
    return chatFailure("not_found", "no such chat message");
  }
  const content = { ...textContent(nonce, now, input.text), ...(input.ext && { ext: input.ext }),
    ...(parent && { reply: { to: parent.id, quote: [...parent.text].slice(0, CHAT_QUOTE_MAX).join("") } }) };
  if (parse(encode(content), current.limits.chatText).type !== "known") {
    log.warn("content-invalid", "chat queue refused", { reason: "invalid_text" });
    return chatFailure("failed", "invalid chat content");
  }
  const message = { ...applyText(thread, id, me, content, now)!, status: "pending" as const };
  const inserted = await chatMutation(current, () => writing(current.store, async (tx) => {
    if (!await putMessage(tx, message)) throw new Error("chat message id already exists");
    const changed = await resolveReplies(tx, thread, id, now);
    let reactionChanged = false;
    for (const waiting of await takeReactions(tx, thread, id, now)) {
      reactionChanged = await applyReaction(tx, thread, id, waiting.scope.sender, waiting.content, now) || reactionChanged;
    }
    await putOut(tx, id, { conversation: thread, content }, undefined, now);
    const result = await current.outbox.insert(tx, { id, kind: CHAT_OUTBOX, target: friend, payloadRef: id });
    return result.ok ? { ...result, changed, reactionChanged } : result;
  }));
  if (!inserted.ok) {
    log.warn("outbox-refused", "chat queue refused", { reason: inserted.reason });
    return inserted.reason === "limit_reached" ? inserted : chatFailure("failed", inserted.detail);
  }
  log.debug("queued", "chat queued");
  emit(current, { type: "chat.message", thread, message: id });
  for (const reply of inserted.changed) emit(current, { type: "chat.changed", thread, message: reply });
  if (inserted.reactionChanged) emit(current, { type: "chat.changed", thread, message: id });
  current.track(current.outbox.committed(inserted.value));
  return { ok: true, value: id };
}

/** the carrier chat items leave by: the one configured, else the peer's own wire. */
export const carrierOf = (current: CoreContext, chat: PeerChatOptions) => chat.carrier ?? current.sealed?.carrier;

async function setStatus(current: CoreContext, emit: Emit, item: OutboxItem, status: ChatMessageStatus): Promise<void> {
  const now = current.clock.now();
  if (await chatMutation(current, () => writing(current.store, (tx) => putStatus(tx, item.id, status, now)))) {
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
  log.debug("carry-start", "carrying chat");
  const now = current.clock.now();
  const thread = pairThread(current.key, item.target);
  const staged = await chatMutation(current, async () => {
    const stored = await reading(current.store, (tx) => loadOut(tx, item.id));
    if (!stored) return { result: { status: "fail", reason: "the chat outbox content is missing" } as OutboxDelivery };
    const { body } = stored;
    if (!body) return { result: { status: "accepted" } as OutboxDelivery };
    if ("items" in body) return { row: stored.row, waiting: body.items };
    if (body.conversation !== thread) throw new Error("chat outbox conversation does not match its audience");
    let items: readonly ChatCarrierEnvelope[];
    try { items = await chat.seal.seal(item.target, CHAT_CONTENT_TYPE, encode(body.content), now); }
    catch (error) {
      log.warn("seal-retry", "chat sealing will retry", { reason: "failed" });
      return { result: { status: "retry", reason: detail(error) } as OutboxDelivery };
    }
    const row = await writing(current.store, (tx) => putOut(tx, item.id, { items }, stored.row, now));
    return { row, waiting: items };
  });
  if ("result" in staged && staged.result) return staged.result;
  const { row, waiting } = staged;
  const carrier = carrierOf(current, chat);
  if (!carrier) {
    log.warn("carrier-missing", "chat carrier unavailable", { reason: "unavailable" });
    return { status: "retry", reason: "chat has no carrier" };
  }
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
    log.warn("carry-retry", "chat delivery will retry", { reason: "failed" });
    await writing(current.store, (tx) => putOut(tx, item.id, { items: queue }, previous, now));
    return { status: "retry", reason: refused };
  }
  const status = held ? "sent" : "delivered";
  const changed = await chatMutation(current, () => writing(current.store, async (tx) => {
    await putOut(tx, item.id, undefined, previous, now);
    return putStatus(tx, item.id, status, now);
  }));
  if (changed) emit(current, { type: "chat.status", thread, message: item.id, status });
  return { status: "accepted" };
}
