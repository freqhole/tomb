import { chatFailure, type ChatResult } from "../../chat.js";
import type { CoreContext } from "../context.js";
import { reaction } from "./apply.js";
import { CHAT_REACTIONS_PER_SENDER, CHAT_REGISTERS_PER_SENDER, hexId, pairThread, validReactionKey, type ChatContent } from "./content.js";
import { chatMutation } from "./mutation.js";
import { emptyMarks, findMessage, loadMarks, loadThread, pairPeer, putMarks } from "./records.js";
import { friendCheck, nextNonce, pendingEvent, pendingTo, queueEvent, reading, writing, type Emit } from "./send.js";

export async function sendReaction(current: CoreContext, emit: Emit, thread: string, message: string,
  key: string, on: boolean): Promise<ChatResult> {
  if (!validReactionKey(key)) return chatFailure("invalid_reaction", "invalid reaction key");
  if (!hexId(message)) return chatFailure("not_found", "no such chat message");
  const record = await reading(current.store, (tx) => loadThread(tx, thread));
  const friend = record && pairPeer(record, current.key);
  if (!friend || pairThread(current.key, friend) !== thread) return chatFailure("not_found", "no such chat thread");
  const refused = await friendCheck(current, friend);
  if (refused) return refused;
  return chatMutation(current, async () => {
    const active = await pendingTo(current, friend);
    const now = current.clock.now();
    const result = await writing(current.store, async (tx) => {
      const target = await findMessage(tx, thread, message);
      if (!target || target.deleted) return chatFailure("not_found", "no such chat message");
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
      const content: ChatContent = { v: 2, nonce: nextNonce(current), at, kind: "react", to: message, key, on };
      const pending = await pendingEvent(tx, thread, active, (content) => content.kind === "react" &&
        content.to === message && content.key === key);
      const queued = await queueEvent(current, tx, thread, friend, content, active, pending);
      if (!queued.ok) return queued;
      if (!reaction(registers, current.key, content)) throw new Error("reaction register was not updated");
      await putMarks(tx, message, marks, previous?.row, now);
      return queued;
    });
    if (result.ok && "value" in result) {
      emit(current, { type: "chat.changed", thread, message });
      current.track(current.outbox.committed(result.value));
    }
    return result.ok ? { ok: true } : result;
  });
}
