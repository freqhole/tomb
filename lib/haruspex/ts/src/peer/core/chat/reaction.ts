import { checkLimit } from "../../../social/core/limits.js";
import { chatFailure, type ChatResult } from "../../chat.js";
import type { OutboxItem } from "../../outbox.js";
import type { CoreContext } from "../context.js";
import { reaction } from "./apply.js";
import { CHAT_REACTIONS_PER_SENDER, CHAT_REGISTERS_PER_SENDER, encode, id, pairThread, validReactionKey, type ChatContent } from "./content.js";
import { chatMutation } from "./mutation.js";
import { CHAT_OUTBOX, emptyMarks, findMessage, loadMarks, loadOut, loadThread, pairPeer, putMarks, putOut } from "./records.js";
import { friendCheck, reading, writing, type Emit } from "./send.js";

export async function sendReaction(current: CoreContext, emit: Emit, thread: string, message: string,
  key: string, on: boolean): Promise<ChatResult> {
  if (!validReactionKey(key)) return chatFailure("invalid_reaction", "invalid reaction key");
  if (!/^[0-9a-f]{32}$/.test(message)) return chatFailure("not_found", "no such chat message");
  const record = await reading(current.store, (tx) => loadThread(tx, thread));
  const friend = record && pairPeer(record, current.key);
  if (!friend || pairThread(current.key, friend) !== thread) return chatFailure("not_found", "no such chat thread");
  const refused = await friendCheck(current, friend);
  if (refused) return refused;
  return chatMutation(current, async () => {
    const active: OutboxItem[] = [];
    let after: string | undefined;
    do {
      const page = await current.outbox.api.list({ kind: CHAT_OUTBOX, limit: 100, ...(after && { after }) });
      active.push(...page.items.filter((item) => item.target === friend && (item.status === "pending" || item.status === "waiting")));
      after = page.next ?? undefined;
    } while (after);
    const now = current.clock.now();
    const nonce = id(current.options.signer.key, current.ids.next("chat-message"));
    const itemId = id(current.key, nonce);
    const result = await writing(current.store, async (tx) => {
      if (!await findMessage(tx, thread, message)) return chatFailure("not_found", "no such chat message");
      const previous = await loadMarks(tx, message);
      const marks = previous?.body ?? emptyMarks();
      const registers = marks.reactions[thread] ??= [];
      const prior = registers.find((entry) => entry.sender === current.key && entry.key === key);
      if (prior?.on === on) return { ok: true as const };
      if (on && registers.filter((entry) => entry.sender === current.key && entry.on).length >= CHAT_REACTIONS_PER_SENDER) {
        return chatFailure("failed", "too many active reactions");
      }
      if (!prior && registers.filter((entry) => entry.sender === current.key).length >= CHAT_REGISTERS_PER_SENDER) {
        return chatFailure("failed", "too many reaction keys");
      }
      const at = Math.max(now, prior ? prior.at + 1 : now);
      if (!Number.isSafeInteger(at)) return chatFailure("failed", "reaction clock overflow");
      const content: ChatContent = { v: 2, nonce, at, kind: "react", to: message, key, on };
      encode(content);
      let replacement: { item: OutboxItem; row: NonNullable<Awaited<ReturnType<typeof loadOut>>>["row"] } | undefined;
      for (const item of active) {
        const out = await loadOut(tx, item.id);
        if (out?.body && "content" in out.body && out.body.conversation === thread &&
            out.body.content.kind === "react" && out.body.content.to === message && out.body.content.key === key) {
          replacement = { item, row: out.row };
          break;
        }
      }
      let item: OutboxItem;
      if (replacement) {
        await putOut(tx, replacement.item.id, { conversation: thread, content }, replacement.row, now);
        item = replacement.item;
      } else {
        const limited = checkLimit(current.limits, "chatPending", active.length);
        if (limited) return limited;
        await putOut(tx, itemId, { conversation: thread, content }, undefined, now);
        const inserted = await current.outbox.insert(tx, { id: itemId, kind: CHAT_OUTBOX, target: friend, payloadRef: itemId });
        if (!inserted.ok) return inserted.reason === "limit_reached" ? inserted : chatFailure("failed", inserted.detail);
        item = inserted.value;
      }
      if (!reaction(registers, current.key, content)) throw new Error("reaction register was not updated");
      await putMarks(tx, message, marks, previous?.row, now);
      return { ok: true as const, item };
    });
    if (result.ok && "item" in result && result.item) {
      emit(current, { type: "chat.changed", thread, message });
      current.track(current.outbox.committed(result.item));
    }
    return result.ok ? { ok: true } : result;
  });
}
