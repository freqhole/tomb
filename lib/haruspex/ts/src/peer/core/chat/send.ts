// the transactional chat outbox and its ciphertext-only carrier. `send` writes the message, its
// `chat_out` body and the outbox item in one transaction; the `chat-message` outbox kind seals the
// content once, keeps only the ciphertext items until the carrier took each one, and records how
// far the message got.

import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { logger, shortId } from "../../../log.js";
import type { OpaqueSocialRecord, SocialStore, SocialTransaction } from "../../../social/core/contracts.js";
import { checkLimit } from "../../../social/core/limits.js";
import { compareOrdered } from "../../../social/core/ordered.js";
import { liveEdge } from "../../../social/friend/edge.js";
import {
  CHAT_CONTENT_TYPE, CHAT_UNAVAILABLE, chatFailure, type ChatCarrierEnvelope, type ChatEvent, type ChatResult,
  type PeerChatOptions, type ChatSendInput,
} from "../../chat.js";
import type { OutboxDelivery, OutboxItem } from "../../outbox.js";
import type { CoreContext } from "../context.js";
import { waitingPeople } from "../backup/people.js";
import { isFriend } from "../devices/directory.js";
import { text as applyText } from "./apply.js";
import { applyMutation, storeText } from "./backlog.js";
import { CHAT_EDIT_MAX, CHAT_QUOTE_MAX, encode, hexId, id as contentId, pairThread, parse, textContent, type ChatContent } from "./content.js";
import { chatMutation } from "./mutation.js";
import {
  CHAT_OUTBOX, cursorOf, findMessage, findRecord, latestRecord, listThreads, loadOut, MESSAGE_KIND, loadThread,
  pairPeer, putOut, putStatus, putThread, replaceMessage, textLength,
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

/** refuses anyone but a friend; `waiting` also admits a restored friend still waiting to confirm, whose chat only queues. */
export async function friendCheck(current: CoreContext, friend: PeerKey, waiting = false) {
  const edge = liveEdge(await current.read(), friend);
  if (edge?.status === "blocked") return chatFailure("blocked", "this peer is blocked");
  if (isFriend(edge?.status) || (waiting && await waitingFriend(current, friend))) return undefined;
  return chatFailure("not_a_friend", "chat opens only with a friend");
}

/** a restored friend who has not confirmed yet; their chat stays queued here until they do. */
export const waitingFriend = async (current: CoreContext, friend: PeerKey) =>
  (await waitingPeople(current.store)).friends.includes(friend);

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

export const nextNonce = (current: CoreContext): string => contentId(current.options.signer.key, current.ids.next("chat-message"));

export function invalidText(text: string, max: number) {
  if (!text.trim()) return chatFailure("invalid_text", "a chat message needs text");
  const length = textLength(text);
  if (length > max) return { ok: false, reason: "limit_reached", limit: "chatText", max, current: length,
    detail: `chatText limit reached (${length} of ${max})` } as const;
}

/** chat outbox items still to deliver to `friend`. */
export async function pendingTo(current: CoreContext, friend: PeerKey): Promise<OutboxItem[]> {
  const active: OutboxItem[] = [];
  let after: string | undefined;
  do {
    const page = await current.outbox.api.list({ kind: CHAT_OUTBOX, limit: 100, ...(after && { after }) });
    active.push(...page.items.filter((item) => (item.status === "pending" || item.status === "waiting") && item.target === friend));
    after = page.next ?? undefined;
  } while (after);
  return active;
}

export async function pendingEvent(tx: SocialTransaction, thread: string, active: readonly OutboxItem[],
  match: (content: ChatContent) => boolean) {
  for (const item of active) {
    const out = await loadOut(tx, item.id);
    if (out?.body && "content" in out.body && out.body.conversation === thread && match(out.body.content)) {
      return { item, row: out.row, content: out.body.content };
    }
  }
}

export async function queueEvent(current: CoreContext, tx: SocialTransaction, thread: string, friend: PeerKey,
  content: ChatContent, active: readonly OutboxItem[], replace?: { item: OutboxItem; row: OpaqueSocialRecord }): Promise<ChatResult<OutboxItem>> {
  encode(content);
  const now = current.clock.now();
  if (replace) {
    await putOut(tx, replace.item.id, { conversation: thread, content }, replace.row, now);
    return { ok: true, value: replace.item };
  }
  const limited = checkLimit(current.limits, "chatPending", active.length);
  if (limited) return limited;
  const id = contentId(current.key, content.nonce);
  await putOut(tx, id, { conversation: thread, content }, undefined, now);
  const inserted = await current.outbox.insert(tx, { id, kind: CHAT_OUTBOX, target: friend, payloadRef: id });
  return inserted.ok || inserted.reason === "limit_reached" ? inserted : chatFailure("failed", inserted.detail);
}

export async function sendMutation(current: CoreContext, emit: Emit, thread: string, message: string, text?: string): Promise<ChatResult> {
  if (!hexId(message)) return chatFailure("not_found", "no such chat message");
  if (text !== undefined) {
    const invalid = invalidText(text, current.limits.chatText);
    if (invalid) return invalid;
  }
  if (!current.options.chat) return CHAT_UNAVAILABLE;
  const held = await reading(current.store, (tx) => loadThread(tx, thread));
  const friend = held && pairPeer(held, current.key);
  if (!friend || pairThread(current.key, friend) !== thread) return chatFailure("not_found", "no such chat thread");
  const refused = await friendCheck(current, friend, true);
  if (refused) return refused;
  const result = await chatMutation(current, async () => {
    const active = await pendingTo(current, friend);
    return writing(current.store, async (tx) => {
      const record = await findRecord(tx, thread, message);
      if (record?.message.author !== current.key || record.message.contentType !== CHAT_CONTENT_TYPE || record.message.deleted?.scope === "me" ||
          (text !== undefined && record.message.deleted)) {
        return chatFailure("not_found", "no such chat message");
      }
      if (text === undefined ? record.message.deleted?.scope === "everyone" : record.message.text === text) return { ok: true as const };
      const pending = await pendingEvent(tx, thread, active, (content) => content.kind === "edit" && content.of === record.nonce);
      const now = current.clock.now();
      const base = { v: 2, nonce: nextNonce(current), of: record.nonce } as const;
      let content: ChatContent;
      if (text === undefined) content = { ...base, kind: "delete", at: now };
      else {
        const prior = record.edit;
        const rev = pending?.content.kind === "edit" ? pending.content.rev : (prior?.rev ?? 0) + 1;
        if (pending && prior?.rev !== rev) throw new Error("unsealed chat edit does not match local revision");
        if (rev > CHAT_EDIT_MAX) return chatFailure("limit_reached", "chat message reached the edit revision limit");
        const at = Math.max(now, prior ? prior.at + 1 : now);
        if (!Number.isSafeInteger(at)) throw new Error("edit clock overflow");
        content = { ...base, kind: "edit", text, at, rev };
      }
      if (!await applyMutation(tx, record, current.key, content, now) || !await replaceMessage(tx, record)) {
        throw new Error("chat mutation was not applied");
      }
      return queueEvent(current, tx, thread, friend, content, active, pending);
    });
  });
  if (!result.ok) return result;
  if ("value" in result) {
    emit(current, { type: "chat.changed", thread, message });
    current.track(current.outbox.committed(result.value));
  }
  return { ok: true };
}

/** sends a best-effort receipt for the latest visible friend message covered by the synced marker. */
export async function queueLocalRead(current: CoreContext, thread: string): Promise<void> {
  if (!current.options.chat) return;
  try {
    const result = await chatMutation(current, async () => {
      const upTo = (await current.syncStore.chatReads()).get(thread);
      if (!upTo) return;
      const held = await reading(current.store, (tx) => loadThread(tx, thread));
      const friend = held && pairPeer(held, current.key);
      if (!friend || pairThread(current.key, friend) !== thread || await friendCheck(current, friend)) return;
      const active = await pendingTo(current, friend);
      return writing(current.store, async (tx) => {
        const target = await latestRecord(tx, thread, ({ message }) => message.author === friend && !message.deleted &&
          hexId(message.id) && compareOrdered(cursorOf(message), upTo) <= 0);
        if (!target) return;
        const pending = await pendingEvent(tx, thread, active, (content) => content.kind === "read");
        if (pending?.content.kind === "read") {
          const before = await findMessage(tx, thread, pending.content.to);
          if (before && compareOrdered(cursorOf(before), cursorOf(target.message)) >= 0) return;
        }
        return queueEvent(current, tx, thread, friend, {
          v: 2, kind: "read", to: target.message.id, nonce: nextNonce(current), at: current.clock.now(),
        }, active, pending);
      });
    });
    if (result?.ok) current.track(current.outbox.committed(result.value));
  } catch (error) {
    log.warn("read-queue-failed", "chat receipt could not be queued", { reason: error instanceof Error ? error.name : "failed" });
  }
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
  const refused = await friendCheck(current, friend, true);
  if (refused) {
    log.warn("friend-refused", "chat queue refused", { reason: refused.reason });
    return refused;
  }
  // a message sorts after everything its sender has seen, even in the same millisecond or on a
  // clock that runs behind a peer's, so a reply never lands above what it answers.
  const now = Math.max(current.clock.now(), (newest ?? -Infinity) + 1);
  // the id source is random in production and device-scoped in deterministic worlds.
  const nonce = nextNonce(current);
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
  const inserted = await chatMutation(current, async () => {
    const active = await pendingTo(current, friend);
    return writing(current.store, async (tx) => {
      const result = await queueEvent(current, tx, thread, friend, content, active);
      if (!result.ok) return result;
      const stored = await storeText(tx, { message, nonce }, now);
      if (!stored) throw new Error("chat message id already exists");
      return { ...result, ...stored };
    });
  });
  if (!inserted.ok) {
    log.warn("outbox-refused", "chat queue refused", { reason: inserted.reason });
    return inserted;
  }
  log.debug("queued", "chat queued");
  emit(current, { type: "chat.message", thread, message: id });
  for (const reply of inserted.replies) emit(current, { type: "chat.changed", thread, message: reply });
  if (inserted.mutationChanged) emit(current, { type: "chat.changed", thread, message: id });
  current.track(current.outbox.committed(inserted.value));
  return { ok: true, value: id };
}

/** the carrier chat items leave by: the one configured, else the peer's own wire. */
export const carrierOf = (current: CoreContext, chat: PeerChatOptions) => chat.carrier ?? current.sealed?.carrier;

/** marks an own message failed when its outbox item gives up (or expires), or `discarded` when it was dropped unsent. */
export async function failed(current: CoreContext, emit: Emit, item: OutboxItem, status: "failed" | "discarded" = "failed"): Promise<void> {
  const now = current.clock.now();
  const thread = pairThread(current.key, item.target);
  const changed = await chatMutation(current, () => writing(current.store, async (tx) => {
    const body = (await loadOut(tx, item.id))?.body;
    const text = body && ("items" in body ? body.text : body.content.kind === "text");
    return text && putStatus(tx, thread, item.id, status, now);
  }));
  if (changed) {
    emit(current, { type: "chat.status", thread, message: item.id, status });
  }
}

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
    if ("items" in body) return { row: stored.row, waiting: body.items, text: body.text };
    if (body.conversation !== thread) throw new Error("chat outbox conversation does not match its audience");
    let items: readonly ChatCarrierEnvelope[];
    try { items = await chat.seal.seal(item.target, CHAT_CONTENT_TYPE, encode(body.content), now); }
    catch (error) {
      log.warn("seal-retry", "chat sealing will retry", { reason: "failed" });
      return { result: { status: "retry", reason: detail(error) } as OutboxDelivery };
    }
    const text = body.content.kind === "text";
    const row = await writing(current.store, (tx) => putOut(tx, item.id, { items, text }, stored.row, now));
    return { row, waiting: items, text };
  });
  if ("result" in staged && staged.result) return staged.result;
  const { row, waiting, text } = staged;
  const carrier = carrierOf(current, chat);
  if (!carrier) {
    log.warn("carrier-missing", "chat carrier unavailable", { reason: "unavailable" });
    return { status: "retry", reason: "chat has no carrier" };
  }
  const queue: ChatCarrierEnvelope[] = [...waiting];
  // a friend's device counts once it took every item for it here: a welcome alone is not the message.
  const reached = new Set<string>();
  // the apps whose relay holds an item for the friend.
  const held: string[] = [];
  let refused: string | undefined;
  while (queue.length > 0 && refused === undefined) {
    const envelope = queue.shift()!;
    const receipt = await carrier.deliver(envelope);
    const released = await chat.seal.acked(envelope.out, receipt.ok ? receipt.receipt : { reason: receipt.reason }, now);
    if (receipt.ok && envelope.to === item.target) {
      if (receipt.receipt === "delivered") reached.add(envelope.device);
      else held.push(...receipt.heldBy ?? []);
    } else if (!receipt.ok) {
      queue.unshift(envelope);
      refused = receipt.reason;
    }
    queue.push(...released);
  }
  const delivered = [...reached].some((device) => !queue.some((left) => left.device === device));
  const status = delivered ? "delivered" : refused === undefined ? "sent" : "pending";
  const changed = await chatMutation(current, () => writing(current.store, async (tx) => {
    await putOut(tx, item.id, refused === undefined ? undefined : { items: queue, text }, row, now);
    return text && (delivered || refused === undefined || held.length > 0) && putStatus(tx, thread, item.id, status, now, held);
  }));
  if (changed && status !== "pending") emit(current, { type: "chat.status", thread, message: item.id, status });
  if (refused !== undefined) {
    log.warn("carry-retry", "chat delivery will retry", { reason: "failed" });
    return { status: "retry", reason: refused };
  }
  return { status: "accepted" };
}
