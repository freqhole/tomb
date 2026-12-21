import type {
  ChatComposerKey,
  ChatMessage,
  ChatMessageDay,
  ChatMessageListKey,
  ChatMessageStatus,
  ChatReaction,
  ChatReactionOption,
  ChatReactionsKey,
  ChatReactionsTranslate,
  ChatReader,
  ChatThreadKey,
  ChatThreadValues,
  FriendContextMenuKey,
} from "@freqhole/haruspex/solid/ui";
import { people, type CastName } from "../../_data/cast";

type Person = (typeof people)[CastName];

const messageStrings: Record<ChatMessageListKey, string> = {
  messages: "conversation messages",
  "no-messages": "no messages yet",
  you: "you",
  pending: "queued",
  failed: "could not send",
  sent: "sent",
  delivered: "delivered",
};

const composerStrings: Record<Exclude<ChatComposerKey, "remove-attachment">, string> = {
  message: "message",
  send: "send",
  sending: "sending message",
  queue: "queue message",
  offline: "offline · outgoing messages will be queued",
  attachments: "attachments",
};

export const translateMessages = (key: ChatMessageListKey) => messageStrings[key];
export const translateComposer = (key: ChatComposerKey, values?: { label: string }) =>
  key === "remove-attachment" ? `remove ${values?.label ?? "attachment"}` : composerStrings[key];

const threadStrings: Record<Exclude<ChatThreadKey, ChatMessageListKey>, string> = {
  history: "conversation history",
  unread: "new",
  "loading-older": "loading older messages",
  start: "this is the start of the conversation",
  "jump-to-latest": "back to current",
};

export const translateThread = (key: ChatThreadKey, values?: ChatThreadValues): string => {
  if (key === "jump-to-latest" && values?.count) return `${values.count} new ${values.count === 1 ? "message" : "messages"}`;
  return key in threadStrings ? threadStrings[key as keyof typeof threadStrings] : messageStrings[key as ChatMessageListKey];
};

export const translateReaders = (readers: readonly ChatReader[]): string => {
  const names = readers.map(reader => reader.name);
  if (names.length <= 2) return `read by ${names.join(" and ")}`;
  return `read by ${names[0]}, ${names[1]} and ${names.length - 2} more`;
};

export const reader = (person: Person): ChatReader => ({ id: person.id, name: person.name, accent: person.tone });

// fixed clock so stories render the same every time; nothing reads the current date.
export const at = (day: number, hour: number, minute: number) => Date.UTC(2026, 1, day, hour, minute);
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

export const timeLabel = (sentAt: number): string => {
  const time = new Date(sentAt);
  const hour = time.getUTCHours();
  return `${hour % 12 || 12}:${String(time.getUTCMinutes()).padStart(2, "0")} ${hour < 12 ? "am" : "pm"}`;
};

interface MessageExtras {
  reactions?: readonly ChatReaction[];
  readers?: readonly ChatReader[];
}

export const theirs = (id: string, person: Person, sentAt: number, text: string, extras?: MessageExtras & { sender?: string }): ChatMessage => ({
  id, direction: "theirs", sender: extras?.sender ?? person.name, authorId: person.id, accent: person.tone, sentAt, timeLabel: timeLabel(sentAt), text,
  reactions: extras?.reactions, readers: extras?.readers,
});

// a message from nancy, the viewer in every component story.
export const own = (id: string, sentAt: number, text: string, extras?: MessageExtras & { status?: ChatMessageStatus }): ChatMessage => ({
  id, direction: "own", authorId: people.nancy.id, accent: people.nancy.tone, sentAt, timeLabel: timeLabel(sentAt), text,
  status: extras?.status ?? "delivered", reactions: extras?.reactions, readers: extras?.readers,
});

// splits a flat, time-ordered list into days with a separator label each.
export function byDay(messages: readonly ChatMessage[]): ChatMessageDay[] {
  const days: { date: string; label: string; messages: ChatMessage[] }[] = [];
  for (const message of messages) {
    const time = new Date(message.sentAt ?? 0);
    const date = time.toISOString().slice(0, 10);
    const day = days.at(-1);
    if (day?.date === date) day.messages.push(message);
    else days.push({ date, label: `${MONTHS[time.getUTCMonth()]} ${time.getUTCDate()}`, messages: [message] });
  }
  return days;
}

// a record club thread: several senders, runs that group, a gap that breaks a run, a day separator,
// a long display name, a long unbroken word, a url and every outgoing status.
export const groupedThread = byDay([
  theirs("g1", people.irma, at(12, 19, 2), "record club this saturday. bring one tape you can part with."),
  theirs("g2", people.irma, at(12, 19, 3), "doors at six, swap at seven."),
  theirs("g3", people.sluggo, at(12, 19, 10), "i have the blue tape with the handwritten label"),
  theirs("g4", people.sluggo, at(12, 19, 11), "and a box of loose reels nobody has played in years"),
  own("g5", at(12, 19, 14), "i'll bring the folding table"),
  own("g6", at(12, 19, 15), "and the long extension cord"),
  theirs("g7", people.oona, at(13, 9, 30), "the hub will mirror the swap list overnight: https://tapes.example.org/record-club/2026/february/saturday-swap-list?sort=oldest&side=a", { sender: `${people.oona.name} from the third street listening society` }),
  theirs("g8", people.fritzi, at(13, 9, 41), "my tape is labeled reeltoreelbootlegcompilationvolumeseventeenthirdpressingdonotrecordover"),
  theirs("g9", people.fritzi, at(13, 9, 58), "never mind, found the case."),
  own("g10", at(13, 10, 2), "see everyone at six", { status: "sent" }),
  own("g11", at(13, 10, 3), "same room as last time?", { status: "failed" }),
  own("g12", at(13, 10, 4), "saving a spot by the window", { status: "pending" }),
]);

const PAGED_PHRASES = [
  "did anyone digitize the blue tape yet",
  "not yet, the deck needs a new belt",
  "i can lend you mine",
  "side b has that long hiss in the middle",
  "it is part of the charm",
  "here is the list so far: https://tapes.example.org/club/list",
  "saturday still works for me",
];

// one long conversation with sluggo, oldest first; stories load it a page at a time from the end.
export const PAGED_TOTAL = 100;
export const pagedThread: readonly ChatMessage[] = Array.from({ length: PAGED_TOTAL }, (_, index) => {
  const sentAt = at(9, 21, 0) + index * 3 * 60 * 1000;
  const text = `${PAGED_PHRASES[index % PAGED_PHRASES.length]} (${index + 1})`;
  return index % 5 < 2 ? own(`p${index}`, sentAt, text) : theirs(`p${index}`, people.sluggo, sentAt, text);
});

// a short day with sluggo; the unread stories move the stored last-read marker through it.
export const unreadThread = byDay([
  theirs("u0", people.sluggo, at(14, 11, 0), "morning, are you up?"),
  own("u1", at(14, 11, 4), "barely"),
  theirs("u2", people.sluggo, at(14, 11, 20), "the swap moved to the community room"),
  theirs("u3", people.sluggo, at(14, 11, 21), "bigger tables, worse coffee"),
  own("u4", at(14, 11, 30), "fair trade"),
  theirs("u5", people.sluggo, at(14, 12, 2), "can you grab the extension cord"),
  own("u6", at(14, 12, 10), "already in the bag"),
  own("u7", at(14, 12, 11), "also bringing the label maker"),
  theirs("u8", people.sluggo, at(14, 13, 40), "irma says the list is final"),
  theirs("u9", people.sluggo, at(14, 13, 41), "no more additions after noon"),
  own("u10", at(14, 13, 50), "ok"),
  theirs("u11", people.sluggo, at(14, 14, 15), "fritzi is bringing snacks"),
  own("u12", at(14, 14, 20), "then i am definitely coming"),
  theirs("u13", people.sluggo, at(14, 15, 0), "leaving in ten"),
  own("u14", at(14, 15, 2), "see you there"),
  theirs("u15", people.sluggo, at(14, 15, 30), "i am at the door, it is locked"),
]);

// the record club reads along; each reader shows once, under the latest message they have read.
export const receiptsThread = byDay([
  theirs("r0", people.irma, at(15, 18, 0), "final list is up"),
  own("r1", at(15, 18, 2), "thanks irma"),
  own("r2", at(15, 18, 3), "i'll print copies", { readers: [reader(people.fritzi)] }),
  theirs("r3", people.sluggo, at(15, 18, 20), "bring tape for the labels"),
  own("r4", at(15, 18, 24), "the blue kind or the masking kind?"),
  own("r5", at(15, 18, 25), "either way i have both", {
    readers: [people.sluggo, people.rollo, people.butch, people.irma, people.oona, people.phil].map(reader),
  }),
]);

// hosts pass their own reaction keys; stories build emoji from code points.
const emoji = (...codePoints: number[]) => String.fromCodePoint(...codePoints);
export const reactionKeys = {
  fire: emoji(0x1f525),
  heart: emoji(0x2764, 0xfe0f),
  "thumbs up": emoji(0x1f44d),
  laughing: emoji(0x1f602),
  crying: emoji(0x1f62d),
  sparkles: emoji(0x2728),
  "purple heart": emoji(0x1f49c),
  eyes: emoji(0x1f440),
  note: emoji(0x1f3b5),
  "raised hands": emoji(0x1f64c),
  skull: emoji(0x1f480),
  "mind blown": emoji(0x1f92f),
  clap: emoji(0x1f44f),
  notes: emoji(0x1f3b6),
  "heart eyes": emoji(0x1f60d),
};

// as nancy sees it: the reactions she added herself are marked as hers.
export const reactionThread = byDay([
  theirs("x0", people.sluggo, at(16, 18, 0), "the swap moved to saturday", {
    reactions: [{ key: reactionKeys["thumbs up"], count: 2, mine: true, senders: ["nancy", "fritzi"] }, { key: reactionKeys.eyes, count: 1, mine: false, senders: ["rollo"] }],
  }),
  own("x1", at(16, 18, 2), "saturday works", { reactions: [{ key: reactionKeys.heart, count: 1, mine: false, senders: ["sluggo"] }] }),
  theirs("x2", people.sluggo, at(16, 18, 5), "bring the label maker"),
  own("x3", at(16, 18, 6), "it is already in the bag"),
  theirs("x4", people.sluggo, at(16, 18, 9), "and the long extension cord, the outlets are all by the door", {
    reactions: [{ key: reactionKeys.laughing, count: 3, mine: true, senders: ["nancy", "rollo", "irma"] }, { key: reactionKeys.fire, count: 1, mine: false, senders: ["fritzi"] }],
  }),
]);

const reactionStrings: Record<Exclude<ChatReactionsKey, "reaction-count">, string> = {
  reactions: "reactions",
  "add-reaction": "add reaction",
  "pick-reaction": "pick a reaction",
  "more-reactions": "more reactions",
  "custom-reaction": "type a reaction",
  "cancel-custom-reaction": "cancel",
};

export const translateReactions: ChatReactionsTranslate = (key, values) =>
  key === "reaction-count" ? `${values?.reaction ?? ""}, ${values?.count ?? 0} ${values?.count === 1 ? "reaction" : "reactions"}` : reactionStrings[key];

const options = (...labels: (keyof typeof reactionKeys)[]): readonly ChatReactionOption[] =>
  labels.map(label => ({ key: reactionKeys[label], label }));
// the prototype's quick-react bar and its small picker grid.
export const quickReactionOptions = options("fire", "heart", "thumbs up", "laughing", "crying", "sparkles");
export const reactionOptions = options(
  "fire", "purple heart", "eyes", "note", "sparkles", "raised hands", "skull", "mind blown", "clap", "notes", "heart", "heart eyes",
);

const friendMenuStrings: Record<FriendContextMenuKey, string> = {
  menu: "friend actions",
  dm: "message",
  alias: "set alias",
  block: "block",
  unblock: "unblock",
  remove: "remove friend",
};
export const translateFriendMenu = (key: FriendContextMenuKey) => friendMenuStrings[key];
