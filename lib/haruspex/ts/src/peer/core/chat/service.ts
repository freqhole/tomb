// chat: threads with unread counts, history a page at a time, the read marker, and sealed send
// and receive. sending lives in `send.ts` (the `chat-message` outbox kind), receiving in
// `receive.ts`. without a seal port, `open` and `send` answer `unavailable`: chat never falls back
// to plaintext.

import { ZodError } from "zod";
import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { logger } from "../../../log.js";
import { SocialStoreError } from "../../../social/core/store-error.js";
import { compareOrdered, ORDERED_PAGE_MAX, OrderedCursorSchema } from "../../../social/core/ordered.js";
import {
  CHAT_UNAVAILABLE, CHAT_UNREAD_SCAN, chatFailure, type ChatCursor, type ChatEvent, type ChatHistory,
  type ChatCarrierEnvelope, type ChatPage, type ChatResult, type Ciphertext, type PeerChat, type SealOutput, type ThreadSummary,
} from "../../chat.js";
import type { OutboxItem } from "../../outbox.js";
import type { CoreContext } from "../context.js";
import { hide } from "./apply.js";
import { discardTarget } from "./backlog.js";
import { friendshipId, hexId, pairThread } from "./content.js";
import { chatMutation } from "./mutation.js";
import { createReceive } from "./receive.js";
import {
  CHAT_OUTBOX, clearHistory, clearMarks, cursorOf, findRecord, latestVisible, listThreads, loadThread, pageMessages,
  putFriendshipLine, replaceMessage,
} from "./records.js";
import { carrierOf, carry, detail, failed, friendCheck, invalidText, pendingTo, queueLocalRead, reading, sendMutation, sendText, threadWith, waitingFriend, writing } from "./send.js";
import { sendReaction } from "./reaction.js";

const noThread = chatFailure("not_found", "no such chat thread");
const log = logger("peer.core.chat");
const reasonFor = (error: unknown) =>
  error instanceof SocialStoreError ? error.code : error instanceof ZodError ? "zod_error" : "failed";

/** every thread, the most recent activity first, at most `chatThreads` of them. */
export async function readThreads(ctx: CoreContext): Promise<ThreadSummary[]> {
  const reads = await ctx.syncStore.chatReads();
  const mutes = await ctx.syncStore.chatMutes();
  const threads = await reading(ctx.store, async (tx) => Promise.all((await listThreads(tx, ctx.key)).map(async ({ body }) => {
    const { threadId: id, createdAt } = body;
    const lastMessage = await latestVisible(tx, id);
    const readUpTo = reads.get(id);
    // old clear fences must not consume the entire unread window before newer messages.
    const recent = await pageMessages(tx, id, { limit: CHAT_UNREAD_SCAN });
    const summary: ThreadSummary = {
      id, createdAt, members: body.members.filter((key) => key !== ctx.key) as PeerKey[],
      lastActivityAt: lastMessage?.sentAt ?? createdAt,
      unread: recent.filter((message) => message.author !== ctx.key && !message.deleted &&
        (!readUpTo || compareOrdered(cursorOf(message), readUpTo) > 0)).length,
      muted: mutes.get(id) === true,
      ...(lastMessage && { lastMessage }), ...(readUpTo && { readUpTo }),
    };
    return summary;
  })));
  return threads.sort((a, b) => b.lastActivityAt - a.lastActivityAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, ctx.limits.chatThreads);
}

function page(ctx: () => Promise<CoreContext>, thread: string, cursor: ChatCursor | undefined, limit: number,
  direction: "before" | "after"): Promise<ChatPage> {
  return ctx().then((current) => reading(current.store, async (tx) => {
    if (!await loadThread(tx, thread)) return { items: [] };
    const size = Math.min(Math.max(1, Math.trunc(limit) || 1), ORDERED_PAGE_MAX);
    const at = cursor && OrderedCursorSchema.parse(cursor);
    const items = await pageMessages(tx, thread, direction === "after" && at ? { after: at, limit: size } : { before: at, limit: size });
    // `next` continues the walk: past the oldest item going back, past the newest going forward.
    const edge = direction === "after" ? items[0] : items.at(-1);
    return { items, ...(items.length === size && edge && { next: cursorOf(edge) }) };
  }));
}

/**
 * hands items the seal answered with to the carrier, each outcome back to the seal, until none
 * are left; one that cannot leave now is acked failed and left to the seal's retries.
 */
export async function carryAll(current: CoreContext, items: readonly ChatCarrierEnvelope[]): Promise<void> {
  const chat = current.options.chat;
  const carrier = chat && carrierOf(current, chat);
  if (!chat || !carrier) return;
  const now = current.clock.now();
  const queue = [...items];
  while (queue.length > 0) {
    const envelope = queue.shift()!;
    const receipt = await carrier.deliver(envelope);
    const released = await chat.seal.acked(envelope.out, receipt.ok ? receipt.receipt : { reason: receipt.reason }, now);
    if (receipt.ok) queue.push(...released);
  }
}

/**
 * the chat half of a core: the facade, the `chat-message` outbox kind each open context registers,
 * and the hook that marks a message failed when its outbox item fails.
 */
export function createChat(ctx: () => Promise<CoreContext>, clearNotices?: (thread: string) => boolean) {
  const listeners = new Set<(event: ChatEvent) => void>();

  function broadcast(event: ChatEvent): void {
    for (const listener of [...listeners]) {
      try { listener(event); }
      catch { log.error("listener", "chat listener failed"); }
    }
  }

  function emit(current: CoreContext, event: ChatEvent): void {
    broadcast(event);
    current.options.onChange?.();
  }

  async function withThread<T>(thread: string, work: (current: CoreContext) => Promise<ChatResult<T>>): Promise<ChatResult<T>> {
    try {
      const current = await ctx();
      const held = await reading(current.store, (tx) => loadThread(tx, thread));
      if (!held) log.warn("thread-missing", "chat thread unavailable", { reason: "not_found" });
      return held ? await work(current) : noThread;
    } catch (error) {
      log.warn("thread-failed", "chat action failed", { reason: reasonFor(error) });
      return chatFailure("failed", detail(error));
    }
  }

  const receiver = createReceive(emit, carryAll);

  /** clears `thread` up to `until` (all of it when absent); a thread this identity does not hold is left alone. */
  async function clearUntil(current: CoreContext, thread: string, until?: number): Promise<ChatResult<void>> {
    const result = await current.withNotificationContext(() => chatMutation(current, async () => {
      const messages = await writing(current.store, async (tx) => {
        const row = await loadThread(tx, thread);
        return row?.members.includes(current.key) ? clearHistory(tx, thread, current.clock.now(), until) : noThread;
      });
      return Array.isArray(messages) ? { messages, notices: clearNotices?.(thread) } : messages;
    }));
    if ("ok" in result) return result;
    for (const message of result.messages) broadcast({ type: "chat.changed", thread, message });
    if (result.notices || result.messages.length > 0) current.options.onChange?.();
    return { ok: true };
  }

  async function friendshipLine(current: CoreContext, peer: PeerKey, text: "ended" | "again", now: number = current.clock.now()): Promise<void> {
    const thread = pairThread(current.key, peer);
    const id = friendshipId(thread, text, now);
    const written = await chatMutation(current, () =>
      writing(current.store, (tx) => putFriendshipLine(tx, thread, current.key, id, text, now)));
    if (written) emit(current, { type: "chat.message", thread, message: id });
  }

  const api: PeerChat = {
    threads: async () => readThreads(await ctx()),
    messages: (thread): ChatHistory => ({
      before: (cursor, limit) => page(ctx, thread, cursor, limit, "before"),
      after: (cursor, limit) => page(ctx, thread, cursor, limit, "after"),
    }),
    markRead: (thread, upTo) => withThread(thread, async (current) => {
      const marker = OrderedCursorSchema.safeParse(upTo);
      if (!marker.success) return chatFailure("not_found", "the read marker is not a message cursor");
      const next = await current.syncStore.writeChatRead(thread, marker.data);
      if (next) {
        current.options.onChange?.();
        if (current.sync) current.track(current.sync.push([next]));
        await queueLocalRead(current, thread);
      }
      return { ok: true };
    }),
    mute: (thread, on) => withThread(thread, async (current) => {
      const next = await current.syncStore.writeChatMute(thread, on);
      if (next) {
        current.options.onChange?.();
        if (current.sync) current.track(current.sync.push([next]));
      }
      return { ok: true };
    }),
    async open(text) {
      const parsed = parsePeerKey(text);
      if (!parsed.ok) return chatFailure("failed", "invalid peer key");
      const friend = parsed.peer_key;
      try {
        const current = await ctx();
        const refused = await friendCheck(current, friend, true);
        if (refused) return refused;
        return current.options.chat ? await threadWith(current, friend) : CHAT_UNAVAILABLE;
      } catch (error) {
        log.warn("open-failed", "chat open failed", { reason: reasonFor(error) });
        return chatFailure("failed", detail(error));
      }
    },
    send: (thread, input) => withThread(thread, async (current) => {
      const invalid = invalidText(input.text, current.limits.chatText);
      if (invalid) {
        if (invalid.reason === "invalid_text") log.warn("text-invalid", "chat queue refused", { reason: invalid.reason });
        else log.warn("text-limit", "chat queue refused", { reason: invalid.reason });
        return invalid;
      }
      if (!current.options.chat) {
        log.warn("seal-unavailable", "chat queue refused", { reason: "unavailable" });
        return CHAT_UNAVAILABLE;
      }
      return sendText(current, emit, thread, input);
    }),
    react: (thread, message, key, on) => withThread(thread, (current) =>
      current.options.chat ? sendReaction(current, emit, thread, message, key, on) : Promise.resolve(CHAT_UNAVAILABLE)),
    edit: (thread, message, text) => withThread(thread, (current) => sendMutation(current, emit, thread, message, text)),
    remove: (thread, message) => withThread(thread, (current) => sendMutation(current, emit, thread, message)),
    hide: (thread, message) => withThread(thread, async (current) => {
      const result = await chatMutation(current, () => writing(current.store, async (tx) => {
        const record = hexId(message) && await findRecord(tx, thread, message);
        if (!record) return chatFailure("not_found", "no such chat message");
        const now = current.clock.now();
        if (!hide(record, now)) return false;
        await clearMarks(tx, message, now);
        await discardTarget(tx, thread, message, now);
        if (!await replaceMessage(tx, record)) throw new Error("chat message disappeared while hiding");
        return true;
      }));
      if (typeof result !== "boolean") return result;
      if (result) emit(current, { type: "chat.changed", thread, message });
      return { ok: true };
    }),
    clear: (thread) => withThread(thread, (current) => clearUntil(current, thread)),
    async receive(sealed) {
      try {
        const received = await receiver.receive(await ctx(), sealed);
        return received.ok ? { ok: true } : received;
      } catch (error) {
        log.warn("receive-failed", "chat receive failed", { reason: reasonFor(error) });
        return chatFailure("failed", detail(error));
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };

  return {
    api,
    /**
     * registers the `chat-message` outbox kind on an open context and replays kept content a
     * previous reader did not know; without a seal there is neither.
     */
    register(current: CoreContext): void {
      const chat = current.options.chat;
      if (chat) {
        current.outbox.register(CHAT_OUTBOX, { send: async (item: OutboxItem) => {
          // nothing for a restored friend leaves before they confirm; promotion sweeps the queue.
          if (await waitingFriend(current, item.target)) return { status: "retry", reason: "waiting for confirmation" };
          await current.sealed?.sync(item.target);
          try {
            return await carry(current, emit, chat, item);
          } catch (error) {
            log.warn("carry-retry", "chat delivery will retry", { reason: reasonFor(error) });
            return { status: "retry", reason: detail(error) };
          }
        } });
        // replay once the context is open; `ctx` is not readable while it opens.
        current.track(Promise.resolve().then(ctx).then((open) => open === current ? receiver.start(open) : undefined));
      }
    },
    /** stops the backlog expiry of a context being closed. */
    close: (current: CoreContext) => receiver.close(current),
    /** one item from the wire; true when the seal is done with it (a failed write keeps it). */
    take: async (current: CoreContext, sealed: Ciphertext): Promise<boolean> => {
      const received = await receiver.receive(current, sealed);
      return received.ok && received.value;
    },
    /** keeps what a seal call beside `take` opened (a device change), then carries its answers. */
    settle: (current: CoreContext, output: SealOutput) => receiver.settle(current, output, current.clock.now()),
    /** a sibling's removal asked to clear `thread` up to `until`. */
    clearUntil: async (current: CoreContext, thread: string, until: number): Promise<void> => {
      await clearUntil(current, thread, until);
    },
    /**
     * on removal: clears the conversation (and tells this identity's other devices) when
     * `remove`, otherwise marks where the friendship ended.
     */
    async endConversation(current: CoreContext, peer: PeerKey, remove: boolean, now: number): Promise<void> {
      if (!remove) return friendshipLine(current, peer, "ended", now);
      const thread = pairThread(current.key, peer);
      await clearUntil(current, thread, now);
      if (!current.devices) return;
      const next = await current.syncStore.writeChatClear(thread, now);
      if (next && current.sync) current.track(current.sync.push([next]));
    },
    friendshipLine,
    /** a restored friend dropped before confirming: cancels what was queued for them, unsent, and marks each text discarded. */
    async discardQueued(current: CoreContext, peer: PeerKey): Promise<void> {
      for (const item of await pendingTo(current, peer)) {
        if ((await current.outbox.api.cancel(item.id)).ok) await failed(current, emit, item, "discarded");
      }
    },
    /** marks an own message failed when its outbox item gives up (or expires). */
    outboxChanged(current: CoreContext, item: OutboxItem): void {
      if (item.kind === CHAT_OUTBOX && item.status === "failed") current.track(failed(current, emit, item));
    },
  };
}
