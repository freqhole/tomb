import type {
  ChatMessage,
  ChatMessageDay,
  ChatMessageStatus,
  ChatReaction,
  ChatReactionOption,
  ChatHeldBy,
  ChatReader,
} from "@freqhole/haruspex/solid/ui";
import { people, type CastName } from "../../_data/cast";

type Person = (typeof people)[CastName];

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
export const own = (id: string, sentAt: number, text: string, extras?: MessageExtras & { status?: ChatMessageStatus; deliveredTo?: readonly ChatReader[]; heldBy?: readonly ChatHeldBy[] }): ChatMessage => ({
  id, direction: "own", authorId: people.nancy.id, accent: people.nancy.tone, sentAt, timeLabel: timeLabel(sentAt), text,
  status: extras?.status ?? "delivered", reactions: extras?.reactions, readers: extras?.readers, deliveredTo: extras?.deliveredTo, heldBy: extras?.heldBy,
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

// a very long conversation for the endless stories, oldest first: a message every seven minutes from january 1,
// so days change every 200 or so; every eleventh message is a longer one and every ninth carries a picture.
export const LONG_TOTAL = 10_000;
const LONG_START = Date.UTC(2025, 0, 1, 8, 0);
export function longThread(count = LONG_TOTAL, prefix = "l"): ChatMessage[] {
  return Array.from({ length: count }, (_, index) => {
    const sentAt = LONG_START + index * 7 * 60 * 1000;
    const phrase = PAGED_PHRASES[index % PAGED_PHRASES.length];
    const text = index % 11 === 0 ? `${phrase}. ${PAGED_PHRASES.join(", ")} (${index + 1})` : `${phrase} (${index + 1})`;
    const author = [people.sluggo, people.irma, people.fritzi][index % 3];
    return index % 4 === 0 ? own(`${prefix}${index}`, sentAt, text) : theirs(`${prefix}${index}`, author, sentAt, text);
  });
}
export const hasPicture = (message: ChatMessage) => Number(/\d+$/.exec(message.id)?.[0] ?? 1) % 9 === 0;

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

// the record club group with every message action rendering: replies (one quoting a message that is not loaded,
// one quoting a deleted one), an edited message, a message deleted for everyone, and "delivered to" under nancy's
// newest message. groups show delivery, not "seen" (no receipts in group threads yet).
export const actionsThread: readonly ChatMessage[] = [
  theirs("a0", people.irma, at(16, 18, 0), "who has the key to the shed?"),
  { ...theirs("a1", people.sluggo, at(16, 18, 1), "not me"), reply: { id: "a-old", state: "missing" } },
  { ...own("a2", at(16, 18, 2), "i do, i'll bring it saturday"), reply: { id: "a0", sender: "irma", text: "who has the key to the shed?" } },
  { ...theirs("a3", people.fritzi, at(16, 18, 4), ""), deleted: true },
  { ...theirs("a4", people.oona, at(16, 18, 6), "can someone grab the folding table too"), edited: { count: 2 },
    reactions: [{ key: reactionKeys["thumbs up"], count: 3, mine: true, senders: ["nancy", "irma", "fritzi"] }] },
  { ...own("a5", at(16, 18, 7), "on it"), reply: { id: "a3", state: "deleted" } },
  { ...own("a6", at(16, 18, 9), "table and key are in the car"), edited: { count: 1 },
    deliveredTo: [reader(people.irma), reader(people.sluggo), reader(people.fritzi), reader(people.oona)] },
];

// a 1:1 with sluggo: "read by" sits under the newest message he has read, the next one is delivered (the check in
// the gutter) and the newest is only sent (a relay holds it until his device picks it up).
export const seenThread: readonly ChatMessage[] = [
  theirs("s0", people.sluggo, at(16, 17, 50), "are you bringing the tapes?"),
  own("s1", at(16, 17, 52), "yes, both boxes", { readers: [reader(people.sluggo)] }),
  own("s2", at(16, 17, 58), "and the label maker", { status: "delivered" }),
  own("s3", at(16, 18, 3), "leaving now", { status: "sent" }),
];

// a preview of group "seen" (the events spec does not send reads in groups yet): irma and sluggo read nancy's newest
// message, fritzi and oona only got it. one row: the delivered avatars muted first, then the readers.
const readA6 = (...readers: Person[]): readonly ChatMessage[] => actionsThread.map(message => message.id !== "a6" ? message
  : { ...message, readers: readers.map(reader) });
export const groupSeenThread = readA6(people.irma, people.sluggo);
// everyone in the group read it.
export const groupAllSeenThread = readA6(people.irma, people.sluggo, people.fritzi, people.oona);

const options = (...labels: (keyof typeof reactionKeys)[]): readonly ChatReactionOption[] =>
  labels.map(label => ({ key: reactionKeys[label], label }));
// the prototype's quick-react bar and its small picker grid.
export const quickReactionOptions = options("fire", "heart", "thumbs up", "laughing", "crying", "sparkles");
export const reactionOptions = options(
  "fire", "purple heart", "eyes", "note", "sparkles", "raised hands", "skull", "mind blown", "clap", "notes", "heart", "heart eyes",
);

// the newest stretch of the full conversation story, the day after the long history ends: same-minute bursts,
// reactions, read receipts, a long name and url, an unbroken word, a picture and every outgoing status.
const TAIL_DAY = Date.UTC(2025, 1, 20);
const tailAt = (hour: number, minute: number, second = 0) => TAIL_DAY + ((hour * 60 + minute) * 60 + second) * 1000;
export const conversationTail: readonly ChatMessage[] = [
  theirs("t0", people.irma, tailAt(18, 0, 5), "record club this saturday. bring one tape you can part with.", {
    reactions: [{ key: reactionKeys["thumbs up"], count: 2, mine: true, senders: ["nancy", "fritzi"] }],
  }),
  theirs("t1", people.irma, tailAt(18, 0, 20), "doors at six"),
  theirs("t2", people.irma, tailAt(18, 0, 40), "swap at seven"),
  own("t3", tailAt(18, 2), "i'll bring the folding table", { readers: [reader(people.irma)] }),
  theirs("t4", people.oona, tailAt(18, 9), "the hub will mirror the swap list overnight: https://tapes.example.org/record-club/2025/february/saturday-swap-list?sort=oldest&side=a", {
    sender: `${people.oona.name} from the third street listening society`,
    reactions: [{ key: reactionKeys.eyes, count: 1, mine: false, senders: ["rollo"] }],
  }),
  theirs("t5", people.fritzi, tailAt(18, 12), "my tape is labeled reeltoreelbootlegcompilationvolumeseventeenthirdpressingdonotrecordover"),
  theirs("t6", people.sluggo, tailAt(18, 20, 3), "here is the box of loose reels (9)"),
  theirs("t7", people.sluggo, tailAt(18, 20, 30), "nobody has played these in years", {
    reactions: [{ key: reactionKeys.laughing, count: 3, mine: true, senders: ["nancy", "rollo", "irma"] }, { key: reactionKeys.fire, count: 1, mine: false, senders: ["fritzi"] }],
  }),
  own("t8", tailAt(18, 24, 2), "see everyone at six", { status: "delivered", readers: [people.sluggo, people.rollo, people.butch, people.oona, people.phil].map(reader) }),
  own("t9", tailAt(18, 24, 30), "and i found the long extension cord", { status: "sent" }),
  own("t10", tailAt(18, 25, 10), "same room as last time?", { status: "failed" }),
  own("t11", tailAt(18, 25, 40), "saving a spot by the window", { status: "pending" }),
];
// the reader last saw nancy's folding table reply, so the "new" line sits before oona's message.
export const conversationTailLastRead = "t3";
