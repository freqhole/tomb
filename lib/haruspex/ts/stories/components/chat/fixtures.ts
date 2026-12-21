import type { ChatComposerKey, ChatMessageDay, ChatMessageListKey } from "@freqhole/haruspex/solid/ui";

const messageStrings: Record<ChatMessageListKey, string> = {
  messages: "conversation messages",
  "no-messages": "no messages yet",
  you: "you",
  pending: "queued",
  failed: "could not send",
  sent: "sent",
  delivered: "delivered",
};

const composerStrings: Record<ChatComposerKey, string> = {
  message: "message",
  send: "send",
  sending: "sending message",
  queue: "queue message",
  offline: "offline · outgoing messages will be queued",
};

export const translateMessages = (key: ChatMessageListKey) => messageStrings[key];
export const translateComposer = (key: ChatComposerKey) => composerStrings[key];

export const nancyMessages: readonly ChatMessageDay[] = [
  {
    date: "2026-02-12",
    label: "february 12",
    messages: [
      { id: "tape", direction: "theirs", sender: "sluggo", text: "did you find the blue tape?", timeLabel: "4:12 pm" },
      { id: "found", direction: "own", text: "the one with the handwritten label? yep.", timeLabel: "4:15 pm", status: "delivered" },
    ],
  },
  {
    date: "2026-02-13",
    label: "february 13",
    messages: [
      { id: "swap", direction: "own", text: "the tape swap starts at six.", timeLabel: "10:03 am", status: "sent" },
      { id: "room", direction: "own", text: "same room as last time?", timeLabel: "10:04 am", status: "failed" },
      { id: "table", direction: "own", text: "i'll save you a spot.", timeLabel: "10:05 am", status: "pending" },
    ],
  },
];

export const sluggoMessages: readonly ChatMessageDay[] = [
  {
    date: "2026-02-12",
    label: "february 12",
    messages: [
      { id: "tape", direction: "own", text: "did you find the blue tape?", timeLabel: "4:12 pm", status: "delivered" },
      { id: "found", direction: "theirs", sender: "nancy", text: "the one with the handwritten label? yep.", timeLabel: "4:15 pm" },
    ],
  },
];
