// pure text projection; the ordered store owns the first-write-wins check.

import type { PeerKey } from "../../../identity/index.js";
import { CHAT_CONTENT_TYPE, type StoredChatMessage } from "../../chat.js";
import { CHAT_REGISTERS_PER_SENDER, type ChatContent } from "./content.js";

export interface ReactionRegister {
  readonly sender: PeerKey;
  readonly key: string;
  readonly on: boolean;
  readonly at: number;
  readonly nonce: string;
}

export function reaction(registers: ReactionRegister[], sender: PeerKey, content: ChatContent): boolean {
  if (content.kind !== "react") return false;
  const index = registers.findIndex((entry) => entry.sender === sender && entry.key === content.key);
  const prior = registers[index];
  if (prior && (prior.at > content.at || (prior.at === content.at && prior.nonce >= content.nonce))) return false;
  if (!prior && registers.filter((entry) => entry.sender === sender).length >= CHAT_REGISTERS_PER_SENDER) return false;
  const next = { sender, key: content.key, on: content.on, at: content.at, nonce: content.nonce };
  if (prior) registers[index] = next;
  else registers.push(next);
  return true;
}

export function projectReactions(registers: readonly ReactionRegister[]) {
  const keys = new Map<string, PeerKey[]>();
  for (const register of registers) {
    if (!register.on) continue;
    const by = keys.get(register.key) ?? [];
    by.push(register.sender);
    keys.set(register.key, by);
  }
  const compare = (a: string, b: string) => {
    const left = Array.from(a, (char) => char.codePointAt(0)!);
    const right = Array.from(b, (char) => char.codePointAt(0)!);
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      if (left[index] !== right[index]) return left[index] - right[index];
    }
    return left.length - right.length;
  };
  return [...keys].sort(([a], [b]) => compare(a, b))
    .map(([key, by]) => ({ key, by: by.sort() }));
}

/** how far past the receiver's clock a content's `at` may be before the receive time replaces it. */
export const CHAT_CLOCK_SKEW_MS = 120_000;

export function text(conversation: string, id: string, sender: PeerKey, content: ChatContent, now: number): StoredChatMessage | undefined {
  if (content.kind !== "text") return undefined;
  return {
    id, threadId: conversation, author: sender, sentAt: content.at > now + CHAT_CLOCK_SKEW_MS ? now : content.at,
    text: content.text, contentType: CHAT_CONTENT_TYPE, ...(content.ext && { ext: content.ext }),
    ...(content.reply && { reply: { to: content.reply.to } }),
  };
}
