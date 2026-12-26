// chat: threads with unread counts, history a page at a time, the read marker, and sealed send
// and receive. `send` writes the message and its outbox item in one transaction; the
// `chat-message` outbox kind seals the content once, keeps the ciphertext items (never the text)
// until the carrier took each one, and records how far the message got. `receive` opens an item
// through the seal and stores a chat message from a friend once. without a seal port, `open` and
// `send` answer `unavailable`: chat never falls back to plaintext.

import { z } from "zod";

import type { PeerKey } from "../../../identity/index.js";
import type { SocialStore, SocialTransaction } from "../../../social/core/contracts.js";
import { checkLimit } from "../../../social/core/limits.js";
import { ORDERED_PAGE_MAX, OrderedCursorSchema } from "../../../social/core/ordered.js";
import { liveEdge } from "../../../social/friend/edge.js";
import {
  CHAT_CONTENT_TYPE, CHAT_UNAVAILABLE, CHAT_UNREAD_SCAN, chatFailure, type ChatCursor, type ChatEvent, type ChatHistory,
  type ChatCarrierEnvelope, type ChatMessageStatus, type ChatPage, type ChatResult, type Ciphertext, type PeerChat, type PeerChatOptions,
  type StoredChatMessage, type ThreadSummary,
} from "../../chat.js";
import type { OutboxDelivery, OutboxItem } from "../../outbox.js";
import { personView } from "../../projections.js";
import type { CoreContext } from "../context.js";
import { isFriend } from "../devices/directory.js";
import { entry } from "../notifications/entry.js";
import {
  cursorOf, findMessage, listThreads, loadSealed, loadThread, pageMessages, putMessage, putSealed, putStatus, putThread,
  textLength, type ThreadRecord,
} from "./records.js";

export const CHAT_OUTBOX = "chat-message";
/** how far past the receiver's clock a `sentAt` may be before the receive time replaces it. */
export const CHAT_CLOCK_SKEW_MS = 120_000;

/** what travels inside the seal, under the content type `haruspex:chat`. */
const chatContent = z.strictObject({
  v: z.number(), threadId: z.string(), messageId: z.string(), sentAt: z.int(), text: z.string(),
});
type ChatContent = z.output<typeof chatContent>;

const noThread = chatFailure("not_found", "no such chat thread");
const detail = (error: unknown) => error instanceof Error ? error.message : String(error);

async function reading<T>(store: SocialStore, work: (tx: SocialTransaction) => Promise<T>): Promise<T> {
  const tx = await store.begin();
  try {
    return await work(tx);
  } finally {
    await tx.rollback();
  }
}

/** runs `work` in one transaction, committed unless it answers `{ ok: false }` or throws. */
async function writing<T>(store: SocialStore, work: (tx: SocialTransaction) => Promise<T>): Promise<T> {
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

/** every thread, the most recent activity first, at most `chatThreads` of them. */
export async function readThreads(ctx: CoreContext): Promise<ThreadSummary[]> {
  const reads = await ctx.syncStore.chatReads();
  const mutes = await ctx.syncStore.chatMutes();
  const threads = await reading(ctx.store, async (tx) => Promise.all((await listThreads(tx)).map(async ({ body }) => {
    const { threadId: id, createdAt } = body;
    const [lastMessage] = await pageMessages(tx, id, { limit: 1 });
    const readUpTo = reads.get(id);
    const after = await pageMessages(tx, id, readUpTo ? { after: readUpTo, limit: CHAT_UNREAD_SCAN } : { limit: CHAT_UNREAD_SCAN });
    const summary: ThreadSummary = {
      id, createdAt, members: body.members.filter((key) => key !== ctx.key) as PeerKey[],
      lastActivityAt: lastMessage?.sentAt ?? createdAt,
      unread: after.filter(({ author }) => author !== ctx.key).length,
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

/** the outbox item's `payloadRef` is `{sentAt}/{thread}`: enough to find the message again. */
function outboxRef({ payloadRef }: OutboxItem): { at: number; thread: string } | undefined {
  const split = payloadRef.indexOf("/");
  const at = Number(payloadRef.slice(0, split));
  return split > 0 && Number.isSafeInteger(at) ? { at, thread: payloadRef.slice(split + 1) } : undefined;
}

const pair = (thread: ThreadRecord, me: PeerKey, friend: PeerKey) =>
  thread.members.length === 2 && thread.members.includes(me) && thread.members.includes(friend);

async function friendCheck(current: CoreContext, friend: PeerKey) {
  const edge = liveEdge(await current.read(), friend);
  if (edge?.status === "blocked") return chatFailure("blocked", "this peer is blocked");
  return isFriend(edge?.status) ? undefined : chatFailure("not_a_friend", "chat opens only with a friend");
}

/** the oldest thread with just this friend, or a new one. */
async function threadWith(current: CoreContext, friend: PeerKey): Promise<ChatResult<string>> {
  const result = await writing(current.store, async (tx): Promise<ChatResult<string>> => {
    const threads = (await listThreads(tx)).map(({ body }) => body);
    const [oldest] = threads.filter((thread) => pair(thread, current.key, friend))
      .sort((a, b) => a.createdAt - b.createdAt || (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0));
    if (oldest) return { ok: true, value: oldest.threadId };
    const limited = checkLimit(current.limits, "chatThreads", threads.length);
    if (limited) return limited;
    const thread = { threadId: current.ids.next("chat-thread"), members: [current.key, friend], createdAt: current.clock.now() };
    await putThread(tx, thread);
    return { ok: true, value: thread.threadId };
  });
  if (result.ok) current.options.onChange?.();
  return result;
}

/** the chat-message outbox items still to deliver in `thread`, read in one pass. */
async function pendingIn(current: CoreContext, thread: string): Promise<number> {
  let count = 0;
  let after: string | undefined;
  do {
    const page = await current.outbox.api.list({ kind: CHAT_OUTBOX, limit: 100, ...(after && { after }) });
    count += page.items.filter((item) =>
      (item.status === "pending" || item.status === "waiting") && outboxRef(item)?.thread === thread).length;
    after = page.next ?? undefined;
  } while (after);
  return count;
}

/** the carrier chat items leave by: the one configured, else the peer's own wire. */
const carrierOf = (current: CoreContext, chat: PeerChatOptions) => chat.carrier ?? current.sealed?.carrier;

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
export function createChat(ctx: () => Promise<CoreContext>) {
  const listeners = new Set<(event: ChatEvent) => void>();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  function emit(current: CoreContext, event: ChatEvent): void {
    for (const listener of [...listeners]) {
      try { listener(event); }
      catch (error) { console.error("chat listener failed", error); }
    }
    current.options.onChange?.();
  }

  async function withThread<T>(thread: string, work: (current: CoreContext) => Promise<ChatResult<T>>): Promise<ChatResult<T>> {
    try {
      const current = await ctx();
      const held = await reading(current.store, (tx) => loadThread(tx, thread));
      return held ? await work(current) : noThread;
    } catch (error) {
      return chatFailure("failed", detail(error));
    }
  }

  /** records an own message's status and emits `chat.status` when it changed. */
  async function setStatus(current: CoreContext, thread: string, message: string, status: ChatMessageStatus) {
    const now = current.clock.now();
    if (await writing(current.store, (tx) => putStatus(tx, message, status, now))) {
      emit(current, { type: "chat.status", thread, message, status });
    }
  }

  async function send(current: CoreContext, thread: string, text: string): Promise<ChatResult<string>> {
    const record = await reading(current.store, (tx) => loadThread(tx, thread));
    if (!record) return noThread;
    const others = record.members.filter((key) => key !== current.key) as PeerKey[];
    // assumption (CHAT): a thread of more than two needs group sealing (CHAT-2); one model, one
    // audience per thread until then.
    if (others.length !== 1) return chatFailure("unavailable", "sealing for a thread of more than two is not here yet");
    const [friend] = others;
    const refused = await friendCheck(current, friend);
    if (refused) return refused;
    const limited = checkLimit(current.limits, "chatPending", await pendingIn(current, thread));
    if (limited) return limited;
    const now = current.clock.now();
    const id = current.ids.next("chat-message");
    const message: StoredChatMessage = {
      id, threadId: thread, author: current.key, sentAt: now, text, contentType: CHAT_CONTENT_TYPE, status: "pending",
    };
    const inserted = await writing(current.store, async (tx) => {
      await putMessage(tx, message);
      return current.outbox.insert(tx, { id, kind: CHAT_OUTBOX, target: friend, payloadRef: `${now}/${thread}` });
    });
    if (!inserted.ok) return inserted.reason === "limit_reached" ? inserted : chatFailure("failed", inserted.detail);
    emit(current, { type: "chat.message", thread, message: id });
    current.track(current.outbox.committed(inserted.value));
    return { ok: true, value: id };
  }

  /**
   * seals the message once (the ciphertext items are kept before any leaves), then hands each
   * item still waiting to the carrier, in order, until one is refused.
   */
  async function carry(current: CoreContext, chat: PeerChatOptions, item: OutboxItem): Promise<OutboxDelivery> {
    const ref = outboxRef(item);
    if (!ref) return { status: "fail", reason: "invalid chat outbox item" };
    const now = current.clock.now();
    const stored = await reading(current.store, (tx) => loadSealed(tx, item.id));
    let waiting: readonly ChatCarrierEnvelope[];
    if (stored) waiting = stored.items;
    else {
      const message = await reading(current.store, (tx) => findMessage(tx, ref.thread, item.id, ref.at));
      if (!message) return { status: "fail", reason: "the chat message is gone" };
      const content: ChatContent = { v: 1, threadId: message.threadId, messageId: message.id, sentAt: message.sentAt, text: message.text };
      try {
        waiting = await chat.seal.seal(item.target, CHAT_CONTENT_TYPE, encoder.encode(JSON.stringify(content)), now);
      } catch (error) {
        return { status: "retry", reason: detail(error) };
      }
      const items = waiting;
      await writing(current.store, (tx) => putSealed(tx, item.id, items, undefined, now));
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
    await writing(current.store, async (tx) => putSealed(tx, item.id, queue, (await loadSealed(tx, item.id))?.row, now));
    if (refused !== undefined) return { status: "retry", reason: refused };
    await setStatus(current, ref.thread, item.id, held ? "sent" : "delivered");
    return { status: "accepted" };
  }

  /** opens an item and stores what it carries; answers whether the item is done with. */
  async function receive(current: CoreContext, sealed: Ciphertext): Promise<ChatResult<boolean>> {
    const chat = current.options.chat;
    if (!chat) return CHAT_UNAVAILABLE;
    const now = current.clock.now();
    const { chats, carry, taken } = await chat.seal.open(sealed, now);
    for (const opened of chats) {
      // assumption (CHAT): other content types wait for the app registry (SEAL-ONE).
      if (opened.contentType !== CHAT_CONTENT_TYPE) continue;
      let content;
      try {
        content = chatContent.safeParse(JSON.parse(decoder.decode(opened.body)));
      } catch {
        continue;
      }
      if (!content.success || content.data.v !== 1) continue;
      const stored = await storeReceived(current, opened.sender, content.data, now);
      if (!stored.ok) return stored;
    }
    await carryAll(current, carry);
    return { ok: true, value: taken };
  }

  async function storeReceived(current: CoreContext, sender: PeerKey, content: ChatContent, now: number): Promise<ChatResult> {
    const me = current.key;
    // a sibling's own message is history sync, not chat (carried); a stranger or a blocked peer
    // is dropped without a trace.
    if (sender === me || await friendCheck(current, sender)) return { ok: true };
    if (content.text.trim() === "" || textLength(content.text) > current.limits.chatText) return { ok: true };
    // the sender's clock orders the thread, but never from the future.
    const sentAt = content.sentAt < 0 || content.sentAt > now + CHAT_CLOCK_SKEW_MS ? now : content.sentAt;
    const stored = await current.withNotificationContext(async () => {
      const mutes = await current.syncStore.chatMutes();
      return writing(current.store, async (tx) => {
        let thread: string;
        const known = await loadThread(tx, content.threadId);
        if (known) {
          if (!known.members.includes(sender)) return { ok: true as const, value: undefined };
          thread = known.threadId;
        } else {
          const threads = (await listThreads(tx)).map(({ body }) => body);
          // assumption (CHAT): both sides opened at once; the first thread with this friend keeps
          // the history (re-addressing by the smaller id is CHAT-1 work).
          const existing = threads.find((each) => pair(each, me, sender));
          if (existing) thread = existing.threadId;
          else {
            const limited = checkLimit(current.limits, "chatThreads", threads.length);
            if (limited) return limited;
            try {
              await putThread(tx, { threadId: content.threadId, members: [me, sender], createdAt: sentAt });
            } catch (error) {
              // an id that is not a valid thread id is not a thread.
              if (error instanceof z.ZodError) return { ok: true as const, value: undefined };
              throw error;
            }
            thread = content.threadId;
          }
        }
        try {
          const message: StoredChatMessage = {
            id: content.messageId, threadId: thread, author: sender, sentAt, text: content.text, contentType: CHAT_CONTENT_TYPE,
          };
          if (!await putMessage(tx, message)) return { ok: true as const, value: undefined };
          const viewing = current.notificationContext;
          const read = viewing.focused && viewing.thread === thread
            ? await current.syncStore.writeChatRead(thread, cursorOf(message), tx) : undefined;
          return { ok: true as const, value: { thread, read, viewing, muted: mutes.get(thread) === true } };
        } catch (error) {
          if (error instanceof z.ZodError) return { ok: true as const, value: undefined };
          throw error;
        }
      });
    });
    if (!stored.ok) return stored;
    if (stored.value !== undefined) {
      const { thread, read, viewing, muted } = stored.value;
      if (read && current.sync) current.track(current.sync.push([read]));
      if (!(viewing.focused && viewing.thread === thread) && !muted) {
        const row = entry(content.messageId, {
          kind: "chat-message", createdAt: now, from: personView(sender, undefined),
          summary: { key: "inbox-notification-chat-preview", values: { text: content.text } },
        }, "chat-message", thread);
        if (viewing.focused) current.options.onChatSound?.(row);
        else current.options.onInboxEntry?.(row);
      }
      emit(current, { type: "chat.message", thread, message: content.messageId });
    }
    return { ok: true };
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
    async open(friend) {
      try {
        const current = await ctx();
        const refused = await friendCheck(current, friend);
        if (refused) return refused;
        return current.options.chat ? await threadWith(current, friend) : CHAT_UNAVAILABLE;
      } catch (error) {
        return chatFailure("failed", detail(error));
      }
    },
    send: (thread, { text }) => withThread(thread, async (current) => {
      const length = textLength(text);
      if (text.trim() === "") return chatFailure("invalid_text", "a chat message needs text");
      const max = current.limits.chatText;
      if (length > max) {
        return { ok: false, reason: "limit_reached", limit: "chatText", max, current: length,
          detail: `chatText limit reached (${length} of ${max})` };
      }
      return current.options.chat ? send(current, thread, text) : CHAT_UNAVAILABLE;
    }),
    async receive(sealed) {
      try {
        const received = await receive(await ctx(), sealed);
        return received.ok ? { ok: true } : received;
      } catch (error) {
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
    /** registers the `chat-message` outbox kind on an open context; without a seal there is none. */
    register(current: CoreContext): void {
      const chat = current.options.chat;
      if (chat) {
        current.outbox.register(CHAT_OUTBOX, { send: async (item: OutboxItem) => {
          await current.sealed?.sync(item.target);
          return carry(current, chat, item);
        } });
      }
    },
    /** one item from the wire; true when the seal is done with it (a failed write keeps it). */
    take: async (current: CoreContext, sealed: Ciphertext): Promise<boolean> => {
      const received = await receive(current, sealed);
      return received.ok && received.value;
    },
    /** marks an own message failed when its outbox item gives up (or expires). */
    outboxChanged(current: CoreContext, item: OutboxItem): void {
      if (item.kind !== CHAT_OUTBOX || item.status !== "failed") return;
      const ref = outboxRef(item);
      if (ref) current.track(setStatus(current, ref.thread, item.id, "failed"));
    },
  };
}
