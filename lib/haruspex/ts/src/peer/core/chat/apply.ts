// pure text projection; the ordered store owns the first-write-wins check.

import type { PeerKey } from "../../../identity/index.js";
import { CHAT_CONTENT_TYPE, type StoredChatMessage } from "../../chat.js";
import type { ChatContent } from "./content.js";

/** how far past the receiver's clock a content's `at` may be before the receive time replaces it. */
export const CHAT_CLOCK_SKEW_MS = 120_000;

export function text(conversation: string, id: string, sender: PeerKey, content: ChatContent, now: number): StoredChatMessage | undefined {
  if (content.kind !== "text") return undefined;
  return {
    id, threadId: conversation, author: sender, sentAt: content.at > now + CHAT_CLOCK_SKEW_MS ? now : content.at,
    text: content.text, contentType: CHAT_CONTENT_TYPE, ...(content.ext && { ext: content.ext }),
  };
}
