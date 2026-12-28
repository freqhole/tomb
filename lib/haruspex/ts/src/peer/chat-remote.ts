// `peer.chat` over a bridge: the read methods and the two chat events. `chat_open` and
// `chat_send` answer whatever the bridge answers, which is `unavailable` until a seal exists.

import { z } from "zod";
import { peerKeyText } from "../devices/wire.js";
import type { LimitReached } from "../social/core/limits.js";
import { OrderedCursorSchema } from "../social/core/ordered.js";
import {
  CHAT_EVENTS, CHAT_UNAVAILABLE, type ChatEvent, type ChatFailureReason, type ChatMessageStatus, type ChatPage, type ChatResult, type PeerChat,
  type StoredChatMessage, type ThreadSummary,
} from "./chat.js";
import { chatMessageSchema } from "./core/chat/records.js";
import type { Cancel } from "./ports.js";

type ChatReply<E> = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: E };

export interface ChatChannel<E extends { readonly code: string; readonly message: string }> {
  call(request: { readonly method: string; readonly params: Readonly<Record<string, unknown>> }): Promise<ChatReply<E>>;
  onEvent(listener: (event: { readonly type: string; readonly item?: unknown }) => void): Cancel;
}

const message = chatMessageSchema.transform((value) => value as StoredChatMessage);
const status = z.enum(["pending", "sent", "delivered", "failed"] satisfies ChatMessageStatus[]);

export const wireChatThread = z.object({
  id: z.string(),
  members: z.array(peerKeyText),
  createdAt: z.int().nonnegative(),
  lastMessage: message.optional(),
  lastActivityAt: z.int().nonnegative(),
  readUpTo: OrderedCursorSchema.optional(),
  unread: z.int().nonnegative(),
  muted: z.boolean(),
}).transform(({ lastMessage, readUpTo, ...thread }): ThreadSummary =>
  ({ ...thread, ...(lastMessage && { lastMessage }), ...(readUpTo && { readUpTo }) }));

const wirePage = z.object({ items: z.array(message), next: OrderedCursorSchema.optional() })
  .transform(({ items, next }): ChatPage => ({ items, ...(next && { next }) }));

const wireEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("chat.message"), item: z.object({ thread: z.string(), message: z.string() }) }),
  z.object({ type: z.literal("chat.changed"), item: z.object({ thread: z.string(), message: z.string() }) }),
  z.object({ type: z.literal("chat.status"), item: z.object({ thread: z.string(), message: z.string(), status }) }),
]);

const reasons = z.enum(["unavailable", "not_found", "not_a_friend", "blocked", "invalid_text", "invalid_reaction", "failed"] satisfies ChatFailureReason[]);

export function createRemoteChat<E extends { readonly code: string; readonly message: string }>(
  channel: ChatChannel<E>, limited: (error: E) => LimitReached | undefined,
): PeerChat {
  async function read(method: string, params: Record<string, unknown>): Promise<unknown> {
    const reply = await channel.call({ method, params });
    if (!reply.ok) throw new Error(`${method} failed: ${reply.error.code}: ${reply.error.message}`);
    return reply.value;
  }

  async function command<T>(method: string, params: Record<string, unknown>, value?: z.ZodType<T>): Promise<ChatResult<T>> {
    try {
      const reply = await channel.call({ method, params });
      if (reply.ok) return (value ? { ok: true, value: value.parse(reply.value) } : { ok: true }) as ChatResult<T>;
      const limit = limited(reply.error);
      if (limit) return limit;
      const reason = reasons.safeParse(reply.error.code);
      return { ok: false, reason: reason.success ? reason.data : "failed", detail: reply.error.message };
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    threads: async () => z.array(wireChatThread).parse(await read("chat_threads", {})),
    messages: (thread) => ({
      before: async (before, limit) => wirePage.parse(await read("chat_messages", { thread, ...(before && { before }), limit })),
      after: async (after, limit) => wirePage.parse(await read("chat_messages", { thread, after, limit })),
    }),
    markRead: (thread, upTo) => command("chat_mark_read", { thread, upTo }),
    mute: (thread, on) => command("chat_mute", { thread, on }),
    open: (friend) => command("chat_open", { friend }, z.string()),
    send: (thread, input) => input.ext !== undefined
      ? Promise.resolve({ ok: false, reason: "unavailable", detail: "remote chat does not support app data" })
      : command("chat_send", { thread, ...input }, z.string()),
    react: (thread, message, key, on) => command("chat_react", { thread, message, key, on }),
    // sealed items arrive at the peer that holds the seal, never through the bridge.
    receive: async () => CHAT_UNAVAILABLE,
    subscribe: (listener) => channel.onEvent((event) => {
      if (!(CHAT_EVENTS as readonly string[]).includes(event.type)) return;
      const parsed = wireEvent.safeParse(event);
      if (parsed.success) listener({ type: parsed.data.type, ...parsed.data.item } as ChatEvent);
    }),
  };
}
