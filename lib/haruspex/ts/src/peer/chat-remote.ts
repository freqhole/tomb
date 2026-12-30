// `peer.chat` over a bridge: paged history, typed commands and chat events.

import { z } from "zod";
import type { LimitReached } from "../social/core/limits.js";
import { CHAT_EVENTS, CHAT_UNAVAILABLE, type ChatEvent, type ChatFailureReason, type ChatResult, type PeerChat } from "./chat.js";
import {
  BridgeChatEditInputSchema, BridgeChatMarkReadInputSchema, BridgeChatMessageInputSchema, BridgeChatThreadInputSchema,
} from "./codegen/schema.js";
import type { Cancel } from "./ports.js";
import { chatEventSchema as wireEvent, chatPageSchema as wirePage, chatThreadSchema } from "./schema.js";

type ChatReply<E> = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: E };

export interface ChatChannel<E extends { readonly code: string; readonly message: string }> {
  call(request: { readonly method: string; readonly params: Readonly<Record<string, unknown>> }): Promise<ChatReply<E>>;
  onEvent(listener: (event: { readonly type: string; readonly item?: unknown }) => void): Cancel;
}

const reasons = z.enum([
  "unavailable", "not_found", "stale_thread", "not_a_friend", "blocked", "invalid_text", "invalid_reaction", "limit_reached", "failed",
] satisfies ChatFailureReason[]);

export function createRemoteChat<E extends { readonly code: string; readonly message: string }>(
  channel: ChatChannel<E>, limited: (error: E) => LimitReached | undefined,
): PeerChat {
  async function read(method: string, params: Record<string, unknown>): Promise<unknown> {
    const reply = await channel.call({ method, params });
    if (!reply.ok) throw new Error(`${method} failed: ${reply.error.code}: ${reply.error.message}`);
    return reply.value;
  }

  async function command<T>(method: string, params: Record<string, unknown>, schemas?: {
    input?: z.ZodType<Record<string, unknown>>; output?: z.ZodType<T>;
  }): Promise<ChatResult<T>> {
    try {
      const reply = await channel.call({ method, params: schemas?.input?.parse(params) ?? params });
      if (reply.ok) {
        if (schemas?.output) return { ok: true, value: schemas.output.parse(reply.value) } as ChatResult<T>;
        z.null().parse(reply.value);
        return { ok: true } as ChatResult<T>;
      }
      const limit = limited(reply.error);
      if (limit) return limit;
      const reason = reasons.safeParse(reply.error.code);
      return { ok: false, reason: reason.success ? reason.data : "failed", detail: reply.error.message };
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    threads: async () => z.array(chatThreadSchema).parse(await read("chat_threads", {})),
    messages: (thread) => ({
      before: async (before, limit) => wirePage.parse(await read("chat_messages", { thread, ...(before && { before }), limit })),
      after: async (after, limit) => wirePage.parse(await read("chat_messages", { thread, after, limit })),
    }),
    markRead: (thread, upTo) => command("chat_mark_read", { thread, upTo }, { input: BridgeChatMarkReadInputSchema }),
    mute: (thread, on) => command("chat_mute", { thread, on }),
    open: (friend) => command("chat_open", { friend }, { output: z.string() }),
    send: (thread, input) => input.ext !== undefined
      ? Promise.resolve({ ok: false, reason: "unavailable", detail: "remote chat does not support app data" })
      : command("chat_send", { thread, ...input }, { output: z.string() }),
    react: (thread, message, key, on) => command("chat_react", { thread, message, key, on }),
    edit: (thread, message, text) => command("chat_edit", { thread, message, text }, { input: BridgeChatEditInputSchema }),
    remove: (thread, message) => command("chat_remove", { thread, message }, { input: BridgeChatMessageInputSchema }),
    hide: (thread, message) => command("chat_hide", { thread, message }, { input: BridgeChatMessageInputSchema }),
    clear: (thread) => command("chat_clear", { thread }, { input: BridgeChatThreadInputSchema }),
    // sealed items arrive at the peer that holds the seal, never through the bridge.
    receive: async () => CHAT_UNAVAILABLE,
    subscribe: (listener) => channel.onEvent((event) => {
      if (!(CHAT_EVENTS as readonly string[]).includes(event.type)) return;
      const parsed = wireEvent.safeParse(event);
      if (parsed.success) listener({ type: parsed.data.type, ...parsed.data.item } as ChatEvent);
    }),
  };
}
