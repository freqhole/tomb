import {
  AvatarWithStatus,
  ChatComposer,
  ChatConversationList,
  ChatConversationView,
  type ChatConversation,
  type ChatMessage,
} from "@freqhole/haruspex/solid/ui";
import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { panelFriends, people, type CastName } from "../../_data/cast";
import { at, byDay, longThread, own, reactionKeys, theirs } from "../../components/chat/fixtures";
import { castAvatar, ReactionThread } from "../../components/chat/reaction-thread";

type Person = (typeof people)[CastName];

export interface ConversationSample {
  // lastMessage and lastActivityAt come from the messages.
  conversation: Omit<ChatConversation, "lastMessage" | "lastActivityAt">;
  messages: readonly ChatMessage[];
  // who answers nancy and with what; without it nancy cannot send and `blocked` shows instead of the composer.
  reply?: { from: Person; text: string };
  blocked?: string;
}

const PAGE = 50;
const REACTIONS = [reactionKeys.heart, reactionKeys["thumbs up"], reactionKeys.laughing, reactionKeys.sparkles];

const presenceOf = (id: string) => panelFriends[id as Exclude<CastName, "nancy">]?.presence;
// the gutter avatar with the author's presence dot; the row already names the author, so the dot stays quiet.
const avatar = (message: ChatMessage) => (
  <AvatarWithStatus presence={message.direction === "theirs" ? presenceOf(message.authorId ?? "") : undefined} announce={false}>
    {castAvatar(message)}
  </AvatarWithStatus>
);

const person = (name: Exclude<CastName, "nancy">): ConversationSample["conversation"] => ({
  id: name, kind: "direct", name: people[name].name, picture: people[name].picture, accent: people[name].tone,
  presence: panelFriends[name].presence,
});

const seed = (name: Exclude<CastName, "nancy">, minute: number, first: string): ChatMessage[] => [
  theirs(`${name}-1`, people[name], at(13, 16, minute), first),
  own(`${name}-2`, at(13, 16, minute + 10), "yes, i'm looking forward to it"),
];

// a direct conversation with each friend, sorted by the list; butch has blocked nancy.
export const friendSamples: readonly ConversationSample[] = [
  { conversation: { ...person("sluggo"), unread: 2 }, messages: seed("sluggo", 30, "hello nancy, are you coming to the record swap?"), reply: { from: people.sluggo, text: "sounds good, see you there" } },
  { conversation: person("fritzi"), messages: seed("fritzi", 1, "did you find the sleeve i lent you?"), reply: { from: people.fritzi, text: "thanks, i'll bring it along" } },
  { conversation: person("rollo"), messages: seed("rollo", 2, "the shop on fifth is open late"), reply: { from: people.rollo, text: "great, let me know" } },
  { conversation: { ...person("irma"), unread: 1 }, messages: seed("irma", 20, "the club meets thursday"), reply: { from: people.irma, text: "perfect, i'll add it to the list" } },
  { conversation: person("butch"), messages: seed("butch", 4, "hello nancy, see you around"), blocked: "in this sample, butch has blocked nancy, so messages cannot be sent." },
  { conversation: person("oona"), messages: seed("oona", 5, "the hub is back up"), reply: { from: people.oona, text: "i'll share it with everyone" } },
  { conversation: person("phil"), messages: seed("phil", 6, "can you relay the mix?"), reply: { from: people.phil, text: "thanks, that works for me" } },
];

const club = [people.nancy, people.irma, people.sluggo, people.fritzi, people.oona];
export const groupSample: ConversationSample = {
  conversation: {
    id: "record-club", kind: "group", name: "record club", bio: "trading records every thursday", accent: "yellow", unread: 3,
    members: club.map(member => ({ id: member.id, name: member.name, accent: member.tone })),
  },
  messages: [
    theirs("club-1", people.irma, at(13, 17, 0), "who is bringing the turntable?"),
    theirs("club-2", people.sluggo, at(13, 17, 1), "i can"),
    theirs("club-3", people.oona, at(13, 17, 4), "i'll bring snacks"),
    own("club-4", at(13, 17, 6), "i'll bring the crate of jazz"),
    theirs("club-5", people.fritzi, at(13, 17, 9), "see you all thursday"),
  ],
  reply: { from: people.irma, text: "perfect, i'll add it to the list" },
};

// sluggo's whole history, 400 messages, revealed a page at a time as the thread scrolls up.
export const longSample: ConversationSample = {
  conversation: person("sluggo"),
  messages: longThread(400, "long"),
  reply: { from: people.sluggo, text: "sounds good, see you there" },
};

/*
 * nancy's conversations screen: the list of people and groups, and one open conversation in its place. sending
 * gets a reply and a reaction in turns, half a second later; all of it is faked in the story.
 */
export function ConversationsScenario(props: { samples: readonly ConversationSample[]; open?: string; chunk?: number }) {
  const samples = props.samples;
  const [openId, setOpenId] = createSignal(props.open);
  const [messages, setMessages] = createSignal(Object.fromEntries(samples.map(sample => [sample.conversation.id, [...sample.messages]])));
  const [shown, setShown] = createSignal<Record<string, number>>({});
  const [read, setRead] = createSignal<ReadonlySet<string>>(new Set(props.open ? [props.open] : []));
  const [draft, setDraft] = createSignal("");
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const sent: Record<string, number> = {};
  onCleanup(() => { for (const timer of timers) clearTimeout(timer); });

  const update = (id: string, change: (entries: ChatMessage[]) => ChatMessage[]) =>
    setMessages(current => ({ ...current, [id]: change(current[id] ?? []) }));
  const conversations = createMemo(() => samples.map((sample): ChatConversation => {
    const last = messages()[sample.conversation.id]?.at(-1);
    return {
      ...sample.conversation, lastMessage: last?.text, lastActivityAt: last?.sentAt,
      unread: read().has(sample.conversation.id) ? undefined : sample.conversation.unread,
    };
  }));
  const open = (id: string) => { setOpenId(id); setDraft(""); setRead(ids => new Set([...ids, id])); };

  const send = (sample: ConversationSample, text: string) => {
    const id = sample.conversation.id;
    const after = () => messages()[id]?.at(-1)?.sentAt ?? 0;
    const messageId = `${id}-sent-${sent[id] = (sent[id] ?? 0) + 1}`;
    update(id, entries => [...entries, own(messageId, after() + 60 * 1000, text.trim())]);
    setDraft("");
    const withMessage = sent[id] % 2 === 1;
    const timer = setTimeout(() => {
      timers.delete(timer);
      const reply = sample.reply;
      if (!reply) return;
      if (withMessage) {
        update(id, entries => [...entries, theirs(`${messageId}-reply`, reply.from, after() + 30 * 1000, reply.text)]);
      } else {
        const key = REACTIONS[Math.floor(Math.random() * REACTIONS.length)];
        update(id, entries => entries.map(entry => entry.id === messageId
          ? { ...entry, reactions: [...(entry.reactions ?? []), { key, count: 1, mine: false, senders: [reply.from.name] }] }
          : entry));
      }
    }, 500);
    timers.add(timer);
  };
  const react = (id: string, add: boolean) => (messageId: string, key: string) => update(id, entries => entries.map(entry => {
    if (entry.id !== messageId) return entry;
    const existing = entry.reactions?.find(reaction => reaction.key === key);
    const rest = entry.reactions?.filter(reaction => reaction.key !== key) ?? [];
    const count = (existing?.count ?? 0) + (add ? 1 : -1);
    return { ...entry, reactions: count > 0 ? [...rest, { key, count, mine: add, senders: existing?.senders }] : rest };
  }));

  const current = () => samples.find(sample => sample.conversation.id === openId());
  return (
    <>
      <Show when={current()} keyed fallback={<ChatConversationList conversations={conversations()} onOpen={open} chunk={props.chunk} />}>
        {sample => {
          const id = sample.conversation.id;
          const all = () => messages()[id] ?? [];
          const count = () => shown()[id] ?? PAGE;
          return (
            <ChatConversationView
              conversation={conversations().find(entry => entry.id === id) ?? sample.conversation}
              onBack={() => setOpenId(undefined)}
              composer={sample.blocked
                ? <p>{sample.blocked}</p>
                : <ChatComposer draft={draft()} state="ready" onDraftChange={setDraft} onSend={text => send(sample, text)} />}
            >
              <ReactionThread conversationId={id} groups={byDay(all().slice(-count()))} avatar={avatar}
                showReaderNames={sample.conversation.kind === "group"}
                hasOlder={count() < all().length} loadingOlder={false}
                onLoadOlder={() => setShown(pages => ({ ...pages, [id]: count() + PAGE }))}
                onReact={react(id, true)} onUnreact={react(id, false)} />
            </ChatConversationView>
          );
        }}
      </Show>
    </>
  );
}
