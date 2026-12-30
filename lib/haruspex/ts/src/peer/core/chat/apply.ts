// pure chat projection; the ordered store owns the text first-write-wins check.

import type { PeerKey } from "../../../identity/index.js";
import { CHAT_CONTENT_TYPE, type StoredChatMessage } from "../../chat.js";
import { CHAT_EDIT_MAX, CHAT_REGISTERS_PER_SENDER, id as contentId, type ChatContent } from "./content.js";

export interface ChatHistoryEntry {
  message: StoredChatMessage;
  readonly nonce: string;
  edit?: Pick<Extract<ChatContent, { kind: "edit" }>, "rev" | "at" | "nonce">;
}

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

export function edit(record: ChatHistoryEntry, sender: PeerKey, content: ChatContent): boolean {
  const { message, edit: prior } = record;
  if (content.kind !== "edit" || message.deleted || sender !== message.author || contentId(sender, content.of) !== message.id ||
      content.rev < 1 || content.rev > CHAT_EDIT_MAX) return false;
  const { rev, at, nonce, text } = content;
  if (prior && (prior.rev > rev || (prior.rev === rev &&
      (prior.at > at || (prior.at === at && prior.nonce >= nonce))))) return false;
  record.message = { ...message, text, edited: { at, count: rev } };
  record.edit = { rev, at, nonce };
  return true;
}

export function remove(record: ChatHistoryEntry, sender: PeerKey, content: ChatContent): boolean {
  const { id, author, deleted } = record.message;
  if (content.kind !== "delete" || deleted?.scope === "everyone" || sender !== author || contentId(sender, content.of) !== id) return false;
  scrub(record, { at: content.at, scope: "everyone" });
  return true;
}

export function hide(record: ChatHistoryEntry, at: number): boolean {
  if (record.message.deleted) return false;
  scrub(record, { at, scope: "me" });
  return true;
}

function scrub(record: ChatHistoryEntry, deleted: NonNullable<StoredChatMessage["deleted"]>): void {
  const { id, threadId, author, sentAt, contentType } = record.message;
  record.message = { id, threadId, author, sentAt, contentType, text: "", deleted };
  delete record.edit;
}
