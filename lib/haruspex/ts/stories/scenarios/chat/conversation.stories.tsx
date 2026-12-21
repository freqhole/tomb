import { storyTranslator } from "../../_support/pseudo";
import {
  ChatComposer,
  ChatConversationHeader,
  type ChatComposerProps,
  type ChatMessage,
  type ChatMessageDay,
  type ChatThreadProps,
} from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { at, byDay, reactionKeys, reader, timeLabel } from "../../components/chat/fixtures";
import { ReactionThread } from "../../components/chat/reaction-thread";

type Viewer = "nancy" | "sluggo";
type React = NonNullable<ChatThreadProps["onReact"]>;

interface ConversationArgs {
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
function createFakeConversation() {
  const [entries, setEntries] = createSignal(seed);
  const [readUpTo, setReadUpTo] = createSignal<Record<Viewer, string>>({ nancy: "c4", sluggo: "c4" });
  const update = (id: string, change: (entry: Entry) => Entry) => setEntries(list => list.map(entry => (entry.id === id ? change(entry) : entry)));

  const send = (author: Viewer, text: string) => {
    const id = `c${entries().length + 1}`;
    const sentAt = (entries().at(-1)?.sentAt ?? at(13, 16, 0)) + 60 * 1000;
    setEntries(list => [...list, { id, author, text, sentAt, state: "pending", reactions: {} }]);
    setTimeout(() => update(id, entry => ({ ...entry, state: "sent" })), SEND_DELAY_MS);
  };
  const markRead = (viewer: Viewer, id: string) => setTimeout(() => setReadUpTo(read => ({ ...read, [viewer]: id })), READ_DELAY_MS);
  const react = (viewer: Viewer, id: string, key: string, add: boolean) => update(id, entry => {
    const others = (entry.reactions[key] ?? []).filter(person => person !== viewer);
    return { ...entry, reactions: { ...entry.reactions, [key]: add ? [...others, viewer] : others } };
  });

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

function ChatPane(props: { viewer: Viewer; conversation: FakeConversation; args: ConversationArgs }) {
  const other = () => (props.viewer === "nancy" ? people.sluggo : people.nancy);
  const spy = () => {
    const viewer = props.viewer;
    return {
      draft: props.args[`${viewer}.composer.onDraftChange` as const],
      send: props.args[`${viewer}.composer.onSend` as const],
      loadOlder: props.args[`${viewer}.thread.onLoadOlder` as const],
      readUpTo: props.args[`${viewer}.thread.onReadUpTo` as const],
      react: props.args[`${viewer}.onReact` as const],
      unreact: props.args[`${viewer}.onUnreact` as const],
    };
  };
  const [draft, setDraft] = createSignal("");
  return (
    <div style={{ display: "grid", gap: "var(--hx-space-2)", "--hx-chat-thread-height": "18rem" }}>
      <ChatConversationHeader name={other().name} presence="online" />
      <ReactionThread
        conversationId={`${props.viewer}-${other().id}`}
        groups={props.conversation.view(props.viewer)}
        showReaderNames
        hasOlder={false}
        loadingOlder={false}
        lastReadId={props.conversation.readUpTo()[props.viewer]}
        onLoadOlder={() => spy().loadOlder()}
        onReadUpTo={id => {
          spy().readUpTo(id);
          props.conversation.markRead(props.viewer, id);
        }}
        onReact={(id, key) => {
          spy().react(id, key);
          props.conversation.react(props.viewer, id, key, true);
        }}
        onUnreact={(id, key) => {
          spy().unreact(id, key);
          props.conversation.react(props.viewer, id, key, false);
        }}
      />
      <ChatComposer
        draft={draft()}
        state="ready"
        onDraftChange={value => {
          spy().draft(value);
          setDraft(value);
        }}
        onSend={value => {
          spy().send(value);
          props.conversation.send(props.viewer, value.trim());
          setDraft("");
        }}
      />
    </div>
  );
}

const meta = {
  title: "Scenarios/Chat/Conversation",
  parameters: {
    docs: { description: { story: "nancy and sluggo in one conversation. send in either pane: the message shows as queued, then sent, then appears on the other side, and a read receipt comes back once that side is at the latest message. reactions show on both sides. the delivery is faked in the story." } },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.sendMessage", "peer.presence", "peer.reactions", "peer.chatDelivery", "peer.readMarkers"] },
  },
  args: {
    "nancy.composer.onDraftChange": fn(),
    "nancy.composer.onSend": fn(),
    "nancy.thread.onLoadOlder": fn(),
    "nancy.thread.onReadUpTo": fn(),
    "nancy.onReact": fn(),
    "nancy.onUnreact": fn(),
    "sluggo.composer.onDraftChange": fn(),
    "sluggo.composer.onSend": fn(),
    "sluggo.thread.onLoadOlder": fn(),
    "sluggo.thread.onReadUpTo": fn(),
    "sluggo.onReact": fn(),
    "sluggo.onUnreact": fn(),
  },
  render: args => {
    const conversation = createFakeConversation();
    return (
      <Stage ariaLabel="two views of a conversation">
        <Pane name={people.nancy.name}>
          <ChatPane viewer="nancy" conversation={conversation} args={args} />
        </Pane>
        <Pane name={people.sluggo.name}>
          <ChatPane viewer="sluggo" conversation={conversation} args={args} />
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<ConversationArgs>;

export default meta;

const TYPED = "see you at six";

export const TwoSides: StoryObj<typeof meta> = {
  name: "two sides of a conversation",
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const pane = (name: string) => {
      const section = canvas.getByRole("heading", { level: 2, name }).parentElement;
      if (!section) throw new Error(`${name} pane missing`);
      return within(section);
    };
    const nancy = pane(people.nancy.name);
    const sluggo = pane(people.sluggo.name);

    await userEvent.type(nancy.getByRole("textbox", { name: t("chat-message") }), `${TYPED}{Enter}`);
    await expect(args["nancy.composer.onSend"]).toHaveBeenCalledWith(TYPED);

    const row = () => {
      const element = nancy.getByText(TYPED).closest<HTMLElement>("[data-message-id]");
      if (!element) throw new Error("sent row missing");
      return element;
    };
    await waitFor(() => expect(row().querySelector("[data-status]")?.getAttribute("data-status")).toBe("sent"), { timeout: 3000 });
    await waitFor(() => expect(sluggo.getByText(TYPED)).toBeInTheDocument(), { timeout: 3000 });
    await waitFor(() => expect(within(row()).getByText(t("chat-read-by", { name: people.sluggo.name }))).toBeInTheDocument(), { timeout: 3000 });
  },
};
