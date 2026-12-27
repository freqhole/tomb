// takes only authenticated seal output; routing and author never come from the content body. the
// pair comes from the seal: content is accepted only from the friend in it or from a sibling of
// this identity, and lands in the thread derived from the pair.

import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import type { OpaqueSocialRecord } from "../../../social/core/contracts.js";
import { HARUSPEX_VERSION } from "../../../index.js";
import { CHAT_CONTENT_TYPE, CHAT_UNAVAILABLE, type ChatCarrierEnvelope, type ChatResult, type Ciphertext, type OpenedChat } from "../../chat.js";
import { personView } from "../../projections.js";
import type { CoreContext } from "../context.js";
import { entry } from "../notifications/entry.js";
import { text as applyText } from "./apply.js";
import {
  CHAT_UNKNOWN_MS, CHAT_WAITING_MS, clear, createExpiry, keepUnknown, keepWaiting, markChecked, scenarioCounts, sweepIn,
  type Scope, type Unknown,
} from "./backlog.js";
import { id as contentId, nonceOf, pairThread, parse, target as targetOf, type Parsed } from "./content.js";
import { cursorOf, corrupt, putMessage } from "./records.js";
import { ensurePair, friendCheck, reading, writing, type Emit } from "./send.js";

type Parser = (body: Uint8Array, textMax: number) => Parsed;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function readerVersion(current: CoreContext): string {
  const agent = current.versions.agent;
  return agent ? `${agent.name}@${agent.version}/${HARUSPEX_VERSION}` : HARUSPEX_VERSION;
}

/** the scope of content from an opened pair, or undefined when it is not this identity's to read. */
async function authorize(current: CoreContext, item: OpenedChat): Promise<Scope | undefined> {
  const me = current.key;
  if (item.peer === me || (item.sender !== item.peer && item.sender !== me)) return undefined;
  if (await friendCheck(current, item.peer)) return undefined;
  return { sender: item.sender, peer: item.peer, conversation: pairThread(me, item.peer) };
}

/** the receive half of chat: open, authorize, apply or keep, and replay what a newer reader may know. */
export function createReceive(emit: Emit, carryAll: (current: CoreContext, items: readonly ChatCarrierEnvelope[]) => Promise<void>) {
  const expiries = new WeakMap<CoreContext, ReturnType<typeof createExpiry>>();
  const expiry = (current: CoreContext) => {
    let found = expiries.get(current);
    if (!found) {
      found = createExpiry(current, () => sweep(current));
      expiries.set(current, found);
    }
    return found;
  };

  async function sweep(current: CoreContext) {
    const { unknown, next } = await writing(current.store, (tx) => sweepIn(tx, current.clock.now()));
    if (next !== undefined) expiry(current).arm(next);
    return unknown;
  }

  async function applyParsed(current: CoreContext, scope: Scope, parsed: Parsed, now: number,
    replay?: OpaqueSocialRecord): Promise<void> {
    if (parsed.type !== "known") {
      if (replay) await writing(current.store, (tx) => clear(tx, replay, now));
      return;
    }
    const { content } = parsed;
    const me = current.key;
    const id = contentId(scope.sender, content.nonce);
    const own = scope.sender === me;
    const target = targetOf(content, scope.sender);
    if (target !== undefined) {
      const ignored = own && content.kind === "read";
      await writing(current.store, async (tx) => {
        // this lane only applies text. later event lanes drain the waiting target.
        if (!ignored) await keepWaiting(tx, { scope, id, target, content }, now);
        if (replay) await clear(tx, replay, now);
      });
      if (!ignored) expiry(current).arm(now + CHAT_WAITING_MS);
      return;
    }
    const thread = scope.conversation;
    const message = applyText(thread, id, scope.sender, content, now);
    if (!message) throw new Error("expected chat text");
    const stored = await current.withNotificationContext(async () => {
      const viewing = current.notificationContext;
      const focused = viewing.focused && viewing.thread === thread;
      const muted = !own && !focused && !replay && (await current.syncStore.chatMutes()).get(thread) === true;
      const written = await writing(current.store, async (tx) => {
        const available = await ensurePair(current, tx, thread, scope.peer, message.sentAt);
        const inserted = available.ok && await putMessage(tx, message);
        const read = inserted && !own && focused
          ? await current.syncStore.writeChatRead(thread, cursorOf(message), tx) : undefined;
        if (replay) await clear(tx, replay, now);
        return { inserted, read };
      });
      return { ...written, viewing, focused, muted };
    });
    if (!stored.inserted) return;
    if (stored.read && current.sync) current.track(current.sync.push([stored.read]));
    if (!own && !stored.focused && !stored.muted && !replay) {
      const row = entry(id, {
        kind: "chat-message", createdAt: now, from: personView(message.author, undefined),
        summary: { key: "inbox-notification-chat-preview", values: { text: message.text } },
      }, "chat-message", thread);
      if (stored.viewing.focused) current.options.onChatSound?.(row);
      else current.options.onInboxEntry?.(row);
    }
    emit(current, { type: "chat.message", thread, message: id });
  }

  async function receive(current: CoreContext, sealed: Ciphertext): Promise<ChatResult<boolean>> {
    const chat = current.options.chat;
    if (!chat) return CHAT_UNAVAILABLE;
    const now = current.clock.now();
    const opened = await chat.seal.open(sealed, now);
    for (const item of opened.chats) {
      // assumption (CHAT): other content types wait for the app registry (SEAL-ONE).
      if (item.contentType !== CHAT_CONTENT_TYPE) continue;
      const scope = await authorize(current, item);
      if (!scope) continue;
      const parsed = parse(item.body, current.limits.chatText);
      if (parsed.type !== "unknown") {
        await applyParsed(current, scope, parsed, now);
        continue;
      }
      // newer versions need not have a readable nonce; dedupe those by raw body.
      const kept: Unknown = {
        scope, id: contentId(scope.sender, nonceOf(item.body)), body: base64url(item.body), bytes: item.body.length,
        version: readerVersion(current),
      };
      await writing(current.store, (tx) => keepUnknown(tx, kept, now));
      expiry(current).arm(now + CHAT_UNKNOWN_MS);
    }
    await carryAll(current, opened.carry);
    return { ok: true, value: opened.taken };
  }

  async function replayUnknown(current: CoreContext, version: string, parser: Parser): Promise<void> {
    const now = current.clock.now();
    for (const { row, body: item } of await sweep(current)) {
      if (item.version === version) continue;
      const body = fromBase64url(item.body);
      if (!body || body.length !== item.bytes) throw corrupt(row.id, "invalid kept chat content");
      const scope = await authorize(current, { sender: item.scope.sender, peer: item.scope.peer, contentType: CHAT_CONTENT_TYPE, body });
      if (!scope) {
        await writing(current.store, (tx) => clear(tx, row, now));
        continue;
      }
      if (scope.sender !== item.scope.sender || scope.peer !== item.scope.peer || scope.conversation !== item.scope.conversation) {
        throw corrupt(row.id, "kept chat conversation changed");
      }
      const parsed = parser(body, current.limits.chatText);
      if (parsed.type === "unknown") await writing(current.store, (tx) => markChecked(tx, row, item, version));
      else await applyParsed(current, scope, parsed, now, row);
    }
  }

  return {
    receive,
    /** replays kept content a previous reader did not know. */
    start: (current: CoreContext) => replayUnknown(current, readerVersion(current), parse),
    close(current: CoreContext): void {
      expiries.get(current)?.close();
    },
    /** testing: replays kept content with a reader that also knows `future-text`. */
    upgradeForScenario: (current: CoreContext) => replayUnknown(current, "scenario-upgrade", (body, max) => {
      try {
        const value: unknown = JSON.parse(decoder.decode(body));
        if (typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "future-text") {
          return parse(encoder.encode(JSON.stringify({ ...value, kind: "text" })), max);
        }
      } catch {
        // not JSON: the plain reader decides.
      }
      return parse(body, max);
    }),
    /** testing: kept unknown content and waiting content per target. */
    backlog: (current: CoreContext) => reading(current.store, scenarioCounts),
  };
}

export type ChatReceive = ReturnType<typeof createReceive>;
