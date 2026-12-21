import type {
  ChatComposerKey,
  ChatMessageDay,
  ChatMessageListKey,
  ChatReactionOption,
  ChatReactionsKey,
  ChatReactionsTranslate,
  ChatScrollAreaKey,
  FriendContextMenuKey,
} from "@freqhole/haruspex/solid/ui";
import { people } from "../../_data/cast";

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

const reactionStrings: Record<Exclude<ChatReactionsKey, "reaction-count">, string> = {
  reactions: "reactions",
  "add-reaction": "add reaction",
  "pick-reaction": "pick a reaction",
};

export const translateReactions: ChatReactionsTranslate = (key, values) =>
  key === "reaction-count" ? `${values?.reaction ?? ""}, ${values?.count ?? 0} ${values?.count === 1 ? "reaction" : "reactions"}` : reactionStrings[key];

// hosts pass their own reaction keys; stories use short words and symbols.
export const reactionOptions: readonly ChatReactionOption[] = [
  { key: "+1", label: "agree" },
  { key: "ha", label: "laugh" },
  { key: "<3", label: "love" },
  { key: "?", label: "question" },
];

const scrollStrings: Record<ChatScrollAreaKey, string> = { history: "conversation history", "new-messages": "new messages" };
export const translateScroll = (key: ChatScrollAreaKey) => scrollStrings[key];

const friendMenuStrings: Record<FriendContextMenuKey, string> = {
  menu: "friend actions",
  dm: "message",
  alias: "set alias",
  mute: "mute",
  unmute: "unmute",
  block: "block",
  unblock: "unblock",
  remove: "remove friend",
};
export const translateFriendMenu = (key: FriendContextMenuKey) => friendMenuStrings[key];

const at = (minutes: number) => Date.UTC(2026, 1, 13, 18, minutes);

// a burst from sluggo, as nancy sees it: the first three group, the gap after 6:12 breaks the run.
export const burstMessages: readonly ChatMessageDay[] = [
  {
    date: "2026-02-13",
    label: "february 13",
    messages: [
      { id: "b1", direction: "theirs", sender: people.sluggo.name, authorId: people.sluggo.id, sentAt: at(0), text: "at the swap now", timeLabel: "6:00 pm" },
      { id: "b2", direction: "theirs", sender: people.sluggo.name, authorId: people.sluggo.id, sentAt: at(1), text: "the table by the window", timeLabel: "6:01 pm" },
      { id: "b3", direction: "theirs", sender: people.sluggo.name, authorId: people.sluggo.id, sentAt: at(3), text: "bring the blue tape", timeLabel: "6:03 pm" },
      { id: "b4", direction: "own", authorId: people.nancy.id, sentAt: at(4), text: "on my way", timeLabel: "6:04 pm", status: "delivered" },
      { id: "b5", direction: "own", authorId: people.nancy.id, sentAt: at(5), text: "five minutes", timeLabel: "6:05 pm", status: "sent" },
      { id: "b6", direction: "theirs", sender: people.sluggo.name, authorId: people.sluggo.id, sentAt: at(12), text: "found you a chair", timeLabel: "6:12 pm" },
      { id: "b7", direction: "theirs", sender: people.sluggo.name, authorId: people.sluggo.id, sentAt: at(20), text: "they are starting", timeLabel: "6:20 pm" },
    ],
  },
];

export const reactedMessages: readonly ChatMessageDay[] = [
  {
    date: "2026-02-13",
    label: "february 13",
    messages: [
      {
        id: "r1", direction: "theirs", sender: people.sluggo.name, authorId: people.sluggo.id, sentAt: at(0), text: "the swap moved to saturday", timeLabel: "6:00 pm",
        reactions: [{ key: "+1", count: 2, mine: false }, { key: "?", count: 1, mine: true }],
      },
      {
        id: "r2", direction: "own", authorId: people.nancy.id, sentAt: at(2), text: "saturday works", timeLabel: "6:02 pm", status: "delivered",
        reactions: [{ key: "<3", count: 1, mine: false }],
      },
    ],
  },
];

// the same two messages as sluggo sees them.
export const reactedMessagesForSluggo: readonly ChatMessageDay[] = [
  {
    date: "2026-02-13",
    label: "february 13",
    messages: [
      {
        id: "r1", direction: "own", authorId: people.sluggo.id, sentAt: at(0), text: "the swap moved to saturday", timeLabel: "6:00 pm", status: "delivered",
        reactions: [{ key: "+1", count: 2, mine: true }, { key: "?", count: 1, mine: false }],
      },
      {
        id: "r2", direction: "theirs", sender: people.nancy.name, authorId: people.nancy.id, sentAt: at(2), text: "saturday works", timeLabel: "6:02 pm",
        reactions: [{ key: "<3", count: 1, mine: true }],
      },
    ],
  },
];
