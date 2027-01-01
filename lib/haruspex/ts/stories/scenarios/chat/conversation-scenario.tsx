import {
  ChatComposer,
  ChatConversationHeader,
  type ChatComposerProps,
  type ChatMessage,
  type ChatMessageDay,
  type ChatThreadProps,
} from "@freqhole/haruspex/solid/ui";
import { createSignal, onCleanup, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { at, byDay, reactionKeys, reader, timeLabel } from "../../components/chat/fixtures";
import { ReactionThread } from "../../components/chat/reaction-thread";

type Viewer = "nancy" | "sluggo";
type React = NonNullable<ChatThreadProps["onReact"]>;

export interface ConversationArgs {
  "nancy.composer.onDraftChange": NonNullable<ChatComposerProps["onDraftChange"]>;
  "nancy.composer.onSend": NonNullable<ChatComposerProps["onSend"]>;
  "nancy.thread.onLoadOlder": ChatThreadProps["onLoadOlder"];
  "nancy.thread.onReadUpTo": NonNullable<ChatThreadProps["onReadUpTo"]>;
  "nancy.onReact": React;
  "nancy.onUnreact": React;
  "sluggo.composer.onDraftChange": NonNullable<ChatComposerProps["onDraftChange"]>;
  "sluggo.composer.onSend": NonNullable<ChatComposerProps["onSend"]>;
  "sluggo.thread.onLoadOlder": ChatThreadProps["onLoadOlder"];
  "sluggo.thread.onReadUpTo": NonNullable<ChatThreadProps["onReadUpTo"]>;
  "sluggo.onReact": React;
  "sluggo.onUnreact": React;
}

interface Entry {
  id: string;
  author: Viewer;
  text: string;
  sentAt: number;
  state: "pending" | "sent";
  reactions: Readonly<Record<string, readonly Viewer[]>>;
}

const seed: Entry[] = [
  { id: "c1", author: "sluggo", text: "did you find the blue tape?", sentAt: at(13, 16, 12), state: "sent", reactions: {} },
  { id: "c2", author: "nancy", text: "the one with the handwritten label? yep.", sentAt: at(13, 16, 15), state: "sent", reactions: { [reactionKeys.heart]: ["sluggo"] } },
  { id: "c3", author: "sluggo", text: "bring it saturday, the swap starts at six", sentAt: at(13, 16, 20), state: "sent", reactions: { [reactionKeys["thumbs up"]]: ["nancy"] } },
  { id: "c4", author: "nancy", text: "and the label maker", sentAt: at(13, 16, 21), state: "sent", reactions: {} },
];

const SEND_DELAY_MS = 800;
const READ_DELAY_MS = 600;

// story-only plumbing standing in for the peer: one shared list for both panes, with timers that fake
// delivery (pending, then sent and shown to the other side) and read receipts.
function createFakeConversation(onStatus?: (message: string) => void, simulateOtherReading = false) {
  const [entries, setEntries] = createSignal(seed);
  const [readUpTo, setReadUpTo] = createSignal<Record<Viewer, string>>({ nancy: "c4", sluggo: "c4" });
  const update = (id: string, change: (entry: Entry) => Entry) => setEntries(list => list.map(entry => (entry.id === id ? change(entry) : entry)));
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const schedule = (action: () => void, delay: number) => {
    const timer = setTimeout(() => { timers.delete(timer); action(); }, delay);
    timers.add(timer);
  };
  onCleanup(() => { for (const timer of timers) clearTimeout(timer); });

  const send = (author: Viewer, text: string) => {
    const id = `c${entries().length + 1}`;
    const sentAt = (entries().at(-1)?.sentAt ?? at(13, 16, 0)) + 60 * 1000;
    setEntries(list => [...list, { id, author, text, sentAt, state: "pending", reactions: {} }]);
    onStatus?.(`${author}'s sample message is queued.`);
    schedule(() => {
      update(id, entry => ({ ...entry, state: "sent" }));
      onStatus?.(`${author}'s sample message was delivered.`);
      if (simulateOtherReading && author === "nancy") markRead("sluggo", id);
    }, SEND_DELAY_MS);
  };
  const markRead = (viewer: Viewer, id: string) => schedule(() => setReadUpTo(read => ({ ...read, [viewer]: id })), READ_DELAY_MS);
  const react = (viewer: Viewer, id: string, key: string, add: boolean) => {
    update(id, entry => {
      const others = (entry.reactions[key] ?? []).filter(person => person !== viewer);
      return { ...entry, reactions: { ...entry.reactions, [key]: add ? [...others, viewer] : others } };
    });
    onStatus?.(`${viewer} ${add ? "added" : "removed"} a sample reaction.`);
  };

  const view = (viewer: Viewer): ChatMessageDay[] => {
    const other: Viewer = viewer === "nancy" ? "sluggo" : "nancy";
    return byDay(entries().filter(entry => entry.author === viewer || entry.state === "sent").map((entry): ChatMessage => {
      const author = people[entry.author];
      const shared = {
        id: entry.id,
        text: entry.text,
        sentAt: entry.sentAt,
        timeLabel: timeLabel(entry.sentAt),
        authorId: author.id,
        accent: author.tone,
        reactions: Object.entries(entry.reactions)
          .filter(([, by]) => by.length > 0)
          .map(([key, by]) => ({ key, count: by.length, mine: by.includes(viewer), senders: by.map(person => people[person].name) })),
      };
      if (entry.author !== viewer) return { ...shared, direction: "theirs", sender: author.name };
      const read = readUpTo()[other] === entry.id;
      return { ...shared, direction: "own", status: entry.state, readers: read ? [reader(people[other])] : undefined };
    }));
  };

  return { view, send, markRead, react, readUpTo };
}

type FakeConversation = ReturnType<typeof createFakeConversation>;

function ChatPane(props: { viewer: Viewer; conversation: FakeConversation; args?: Partial<ConversationArgs> }) {
  const other = () => (props.viewer === "nancy" ? people.sluggo : people.nancy);
  const spy = () => {
    const viewer = props.viewer;
    return {
      draft: props.args?.[`${viewer}.composer.onDraftChange` as const],
      send: props.args?.[`${viewer}.composer.onSend` as const],
      loadOlder: props.args?.[`${viewer}.thread.onLoadOlder` as const],
      readUpTo: props.args?.[`${viewer}.thread.onReadUpTo` as const],
      react: props.args?.[`${viewer}.onReact` as const],
      unreact: props.args?.[`${viewer}.onUnreact` as const],
    };
  };
  const [draft, setDraft] = createSignal("");
  return (
    <div style={{ display: "grid", gap: "var(--hx-space-2)", "--hx-chat-thread-height": "18rem" }}>
      <ChatConversationHeader name={other().name} presence="online" />
      <ReactionThread
        conversationId={`${props.viewer}-${other().id}`}
        self={people[props.viewer]}
        groups={props.conversation.view(props.viewer)}
        showReaderNames
        hasOlder={false}
        loadingOlder={false}
        lastReadId={props.conversation.readUpTo()[props.viewer]}
        onLoadOlder={() => spy().loadOlder?.()}
        onReadUpTo={id => {
          spy().readUpTo?.(id);
          props.conversation.markRead(props.viewer, id);
        }}
        onReact={(id, key) => {
          spy().react?.(id, key);
          props.conversation.react(props.viewer, id, key, true);
        }}
        onUnreact={(id, key) => {
          spy().unreact?.(id, key);
          props.conversation.react(props.viewer, id, key, false);
        }}
      />
      <ChatComposer
        draft={draft()}
        state="ready"
        sealStatus="ready"
        onDraftChange={value => {
          spy().draft?.(value);
          setDraft(value);
        }}
        onSend={value => {
          spy().send?.(value);
          props.conversation.send(props.viewer, value.trim());
          setDraft("");
        }}
      />
    </div>
  );
}

export function ConversationScenario(props: {
  args?: Partial<ConversationArgs>;
  onStatus?: (message: string) => void;
  actionsMount?: HTMLElement;
}) {
  const conversation = createFakeConversation(message => props.onStatus?.(message), Boolean(props.actionsMount));
  return (
    <>
      <Stage ariaLabel={props.actionsMount ? "nancy's conversation" : "two views of a conversation"}>
        <Pane cast="nancy">
          <ChatPane viewer="nancy" conversation={conversation} args={props.args} />
        </Pane>
        <Show when={!props.actionsMount}>
          <Pane cast="sluggo">
            <ChatPane viewer="sluggo" conversation={conversation} args={props.args} />
          </Pane>
        </Show>
      </Stage>
      <Show when={props.actionsMount}>{mount => (
        <Portal mount={mount()}>
          <div class="sb-tour__actions">
            <button type="button" class="hx-button hx-button--secondary"
              onClick={() => conversation.send("sluggo", "see you there")}>sluggo sends a message</button>
          </div>
        </Portal>
      )}</Show>
    </>
  );
}
