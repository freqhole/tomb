import { ChatComposer, ChatThread, type ChatMessage, type ChatThreadProps } from "@freqhole/haruspex/solid/ui";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";
import { createMemo, createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import {
  at,
  byDay,
  conversationTail,
  conversationTailLastRead,
  groupedThread,
  hasPicture,
  LONG_TOTAL,
  longThread,
  own,
  pagedThread,
  reactionThread,
  reader,
  receiptsThread,
  theirs,
  unreadThread,
} from "./fixtures";
import { createLiveChat } from "./live-chat";
import { PlaceholderPicture } from "./placeholder-picture";
import { ReactionThread } from "./reaction-thread";
import { people } from "../../_data/cast";
import { freqholeIcon, skeinIcon } from "../../_data/apps/sample-apps";

const freqholeRelay = { id: "freqhole", name: "freqhole", icon: freqholeIcon };
const skeinRelay = { id: "skein", name: "skein", icon: skeinIcon };

const PAGE = 20;
// long enough that the "new" line stays while you look at the story.
const KEEP_UNREAD_MS = 10 * 60 * 1000;
// every thread stays shorter than the window, so the page never scrolls instead of the thread.
const frame = { "--hx-chat-thread-height": "min(24rem, 60dvh)", "max-inline-size": "40rem" };
const about = (story: string) => ({ docs: { description: { story } } });

const meta = {
  title: "Components/Chat/Thread",
  component: ChatThread,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the endless conversation scroller: grouped rows, day separators, paging on scroll up, the \"new\" line and read receipts. data is fixed; paging is simulated in the story." } },
    haruspex: { flow: "F6", needs: ["peer.sendMessage", "peer.chatHistory", "peer.chatDelivery", "peer.readMarkers", "peer.reactions", "peer.relayDelivery"] },
  },
  decorators: [Story => <div style={frame}><Story /></div>],
  args: {
    conversationId: "record-club",
    groups: groupedThread,
    showReaderNames: true,
    self: people.nancy,
    hasOlder: false,
    loadingOlder: false,
    onLoadOlder: fn(),
    onReadUpTo: fn(),
    onScrollPositionChange: fn(),
  },
} satisfies Meta<typeof ChatThread>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FullConversation: Story = {
  name: "full conversation",
  args: { conversationId: "record-club-full", hasOlder: true, lastReadId: conversationTailLastRead, unreadDismissMs: KEEP_UNREAD_MS, onReact: fn(), onUnreact: fn() },
  parameters: about("everything at once: a 10,000 message history that pages in as you scroll up, day separators, runs that share an avatar, bursts within one minute that share a time, the \"new\" line, reactions with the shared overlay, read receipts, pictures that finish loading late, a long name, url and unbroken word, failed and pending marks in the lane under the avatar, and the newest own message's check, which fades after 5 seconds. hover a row for its time; the time's title has the exact day. send a message and, a moment later, someone may reply, react or stay quiet."),
  render: args => <EndlessThread {...args} tail={conversationTail} pictures reactions live />,
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole("textbox", { name: t("chat-message") }), "who is bringing the deck?{Enter}");
    const sent = await canvas.findByText("who is bringing the deck?");
    await waitFor(() => expect(sent.closest("[data-message-id]")?.querySelector("[data-status]")).toHaveAttribute("data-status", "delivered"), { timeout: 3000 });
  }),
};

const friendshipThread = byDay([
  theirs("f1", people.sluggo, at(10, 18, 0), "see you at the swap?"),
  own("f2", at(10, 18, 2), "yes, bringing the crate"),
  { ...own("f3", at(11, 9, 0), ""), notice: "ended" },
  { ...own("f4", at(14, 20, 15), ""), notice: "again" },
  theirs("f5", people.sluggo, at(14, 20, 16), "good to have you back"),
]);

export const FriendshipLines: Story = {
  name: "friendship lines",
  args: { conversationId: "sluggo-friendship", groups: friendshipThread },
  parameters: about("after an unfriend, the conversation shows a quiet \"you're no longer friends\" line instead of a pop-up; when you become friends again, the same conversation continues under a \"you're friends again\" line. both lines are local to each device and have no actions."),
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const notes = await canvas.findAllByRole("note");
    await expect(notes.map(note => note.textContent?.trim())).toEqual([t("chat-friendship-ended"), t("chat-friendship-again")]);
    await expect(canvasElement.querySelector('[data-message-id="f3"]')).toBeNull();
    await expect(await canvas.findByText("good to have you back")).toBeVisible();
  }),
};

const waitingThread = byDay([
  theirs("w1", people.sluggo, at(2, 19, 5), "see you at the swap"),
  own("w2", at(9, 10, 12), "back on a new phone, are we still on for saturday?", { status: "pending" }),
  own("w3", at(9, 10, 13), "i kept the blue tape for you", { status: "pending" }),
]);

export const WaitingToConfirm: Story = {
  name: "waiting for them to confirm",
  args: { conversationId: "sluggo-waiting", groups: waitingThread },
  parameters: about("after a restore, sluggo has not confirmed nancy's new device yet. the conversation opens from the restored history; new messages stay queued on this device and send once he confirms, so each shows the pending mark. the composer says so quietly."),
  render: args => <div style={{ display: "grid", gap: "var(--hx-space-2)" }}>
    <ChatThread {...args} />
    <ChatComposer draft="" state="ready" sealStatus="confirming" onDraftChange={fn()} onSend={fn()} />
  </div>,
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(await canvas.findByText(t("chat-confirming-note"))).toBeVisible();
    await expect(canvas.getByRole("textbox", { name: t("chat-message") })).toBeEnabled();
    for (const id of ["w2", "w3"]) {
      const row = await waitFor(() => {
        const element = canvasElement.querySelector(`[data-message-id="${id}"] [data-status]`);
        if (!element) throw new Error(`message ${id} missing`);
        return element;
      });
      await expect(row).toHaveAttribute("data-status", "pending");
    }
  }),
};

const LONG_PAGE = 50;
const longHistory = longThread();

export const TenThousandLoaded: Story = {
  args: { groups: byDay(longHistory) },
  play: autoplay(async ({ canvasElement }) => {
    const viewport = canvasElement.querySelector<HTMLElement>("[data-list-viewport]")!;
    await waitFor(() => expect(viewport.querySelector(`[data-message-id="l${LONG_TOTAL - 1}"]`)).not.toBeNull());
    await expect(viewport.querySelector("[data-windowed]")).toHaveAttribute("data-windowed", "true");
    viewport.scrollTop = viewport.scrollHeight * 0.5;
    await waitFor(() => expect(viewport.querySelector(`[data-message-id="l${LONG_TOTAL - 1}"]`)).toBeNull());
    await expect(viewport.querySelectorAll("[data-index]").length).toBeLessThan(60);
  }),
};

const storyButton = "hx-button hx-button--secondary";
const controls = { display: "flex", gap: "var(--hx-space-2)", "margin-block-end": "var(--hx-space-2)", "font-family": "var(--hx-font)" };

// an endless conversation: older pages come from a 10,000 message history. new ones arrive from the buttons, or with
// `live`, from the composer, where nancy's messages may get a reply or reactions from the cast a moment later.
function EndlessThread(props: Parameters<typeof ChatThread>[0] & { pictures?: boolean; reactions?: boolean; live?: boolean; tail?: readonly ChatMessage[] }) {
  const [loaded, setLoaded] = createSignal(LONG_PAGE);
  const [loading, setLoading] = createSignal(false);
  const [arrived, setArrived] = createSignal<ChatMessage[]>([]);
  const [draft, setDraft] = createSignal("");
  const history = () => props.tail?.at(-1)?.sentAt ?? longHistory.at(-1)?.sentAt ?? 0;
  const live = createLiveChat({ cast: [people.sluggo, people.irma, people.fritzi, people.oona], after: history() });
  const arrive = (mine: boolean) => {
    const sentAt = (arrived().at(-1)?.sentAt ?? history()) + 60 * 1000;
    const id = `n${arrived().length}`;
    const text = `a new message (${arrived().length + 1})`;
    setArrived(list => [...list, mine ? own(id, sentAt, text) : theirs(id, people.sluggo, sentAt, text)]);
  };
  const messages = createMemo(() => [...longHistory.slice(LONG_TOTAL - loaded()), ...(props.tail ?? []), ...arrived(), ...live.messages()].map(live.withReactions));
  const react = (add: boolean) => (id: string, key: string) => {
    (add ? props.onReact : props.onUnreact)?.(id, key);
    const message = messages().find(candidate => candidate.id === id);
    if (message) live.react(message, key, add);
  };
  const thread = {
    get groups() { return byDay(messages()); },
    get hasOlder() { return loaded() < LONG_TOTAL; },
    get loadingOlder() { return loading(); },
    renderExtras: props.pictures
      ? (message: ChatMessage) => hasPicture(message) || live.hasPicture(message) ? <PlaceholderPicture seed={message.id} late /> : undefined
      : undefined,
    onReact: react(true),
    onUnreact: react(false),
    onLoadOlder: () => {
      props.onLoadOlder?.();
      setLoading(true);
      setTimeout(() => {
        setLoaded(count => Math.min(LONG_TOTAL, count + LONG_PAGE));
        setLoading(false);
      }, 500);
    },
  };
  return (
    <div style={{ display: "grid", gap: "var(--hx-space-2)" }}>
      <Show when={!props.live}>
        <div style={controls}>
          <button type="button" class={storyButton} onClick={() => arrive(false)}>sluggo sends one</button>
          <button type="button" class={storyButton} onClick={() => arrive(true)}>nancy sends one</button>
        </div>
      </Show>
      <Show when={props.reactions} fallback={<ChatThread {...props} {...thread} />}>
        <ReactionThread {...props} {...thread} />
      </Show>
      <Show when={props.live}>
        <ChatComposer
          draft={draft()}
          state="ready"
          onDraftChange={setDraft}
          onSend={value => {
            live.send(value.trim());
            setDraft("");
          }}
        />
      </Show>
    </div>
  );
}

export const Endless: Story = {
  name: "endless thread",
  args: { conversationId: "sluggo-endless", hasOlder: true },
  parameters: about("a 10,000 message history that loads 50 older messages at a time half a second after you near the top; only the rows on screen are rendered. every ninth message carries a picture that grows to full size a moment after it renders; the message you are reading stays put while rows above it grow and while older pages arrive. the buttons add new messages: at the bottom the thread follows them, further up the jump button counts sluggo's, and nancy's own always scroll into view."),
  render: args => <EndlessThread {...args} pictures />,
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const region = await within(canvasElement).findByRole("region", { name: t("chat-history") });
    await waitFor(() => expect(region.querySelector(`[data-message-id="l${LONG_TOTAL - 1}"]`)).not.toBeNull());
    const before = region.querySelectorAll("[data-index]").length;
    region.scrollTop = 0;
    await waitFor(() => expect(args.onLoadOlder).toHaveBeenCalled());
    await waitFor(() => expect(region.scrollHeight).toBeGreaterThan(region.clientHeight * 2), { timeout: 3000 });
    await expect(region.querySelectorAll("[data-index]").length).toBeLessThan(before + LONG_PAGE + 1);
  }),
};

// irma and sluggo read it, rollo and butch have it, oona and phil are offline: two relay apps hold it for them.
const mixedDeliveryThread = byDay([
  theirs("g1", people.irma, at(9, 19, 0), "who has the van on saturday?"),
  own("g2", at(9, 19, 4), "i can drive", { readers: [people.butch, people.rollo].map(reader) }),
  theirs("g3", people.sluggo, at(9, 19, 6), "i'll bring the crates"),
  own("g4", at(9, 19, 12), "meet at the shop at nine", {
    status: "sent",
    readers: [people.irma, people.sluggo].map(reader),
    deliveredTo: [people.irma, people.sluggo, people.rollo, people.butch].map(reader),
    heldBy: [freqholeRelay, skeinRelay],
  }),
]);

const states = {
  grouped: {
    caption: "several senders over two days. runs from one author within five minutes share one avatar and name; fritzi's later message starts a new run. covers a long display name, a long unbroken word, a url, failed and pending marks, and the newest own message's check (it fades after 5 seconds). the add chip or a long press opens the reaction overlay, and \"more reactions\" opens the full emoji picker.",
    args: { onReact: fn(), onUnreact: fn() },
  },
  empty: { caption: "a conversation with no messages yet.", args: { conversationId: "empty", groups: [] } },
  "loading older": {
    caption: "an older page is on its way; the reader is at the top and the edge says so until it arrives.",
    args: { conversationId: "sluggo-loading", groups: byDay(pagedThread.slice(-PAGE)), hasOlder: true, loadingOlder: true, savedScrollTop: 0 },
  },
  "unread near the top": {
    caption: "nancy last read her own early reply, so almost the whole day is new. the thread opens with the \"new\" line at the top.",
    args: { conversationId: "unread-top", groups: unreadThread, lastReadId: "u1", unreadDismissMs: KEEP_UNREAD_MS },
  },
  "unread in the middle": {
    caption: "the \"new\" line sits before the first message from sluggo after the last one nancy read.",
    args: { conversationId: "unread-middle", groups: unreadThread, lastReadId: "u7", unreadDismissMs: KEEP_UNREAD_MS },
  },
  "unread last message only": {
    caption: "only the latest message is new.",
    args: { conversationId: "unread-last", groups: unreadThread, lastReadId: "u14", unreadDismissMs: KEEP_UNREAD_MS },
  },
  "unread fades without moving messages": {
    caption: "the new line fades in place after reaching the bottom, without moving messages.",
    args: {
      conversationId: "unread-dismissal",
      groups: byDay([
        ...unreadThread.flatMap(day => day.messages),
        theirs("u16", people.sluggo, at(14, 15, 31), "can you let me in?"),
        theirs("u17", people.sluggo, at(14, 16, 2), "it is cold out here"),
      ]),
      lastReadId: "u15",
      unreadDismissMs: 1200,
    },
  },
  "nothing unread": {
    caption: "everything was read; the thread opens at the latest message with no \"new\" line.",
    args: { conversationId: "unread-none", groups: unreadThread, lastReadId: "u15" },
  },
  "read receipts": {
    caption: "each reader shows once, under the latest message they read. fritzi stopped early; six others read the last message, so the stack ends in an overflow count.",
    args: { conversationId: "record-club-receipts", groups: receiptsThread },
  },
  "not sent": {
    caption: "sluggo did not confirm nancy after her restore, so the messages she queued for him were dropped; each says it was not sent.",
    args: {
      conversationId: "sluggo-not-sent",
      groups: byDay([
        theirs("n1", people.sluggo, at(2, 19, 5), "see you at the swap"),
        own("n2", at(9, 10, 12), "back on a new phone, are we still on for saturday?", { status: "discarded" }),
        own("n3", at(9, 10, 13), "i kept the blue tape for you", { status: "discarded" }),
      ]),
    },
  },
  "held by a relay": {
    caption: "sluggo is offline, so the freqhole app holds the latest message; its icon follows the arrow until a delivery receipt replaces it.",
    args: {
      conversationId: "sluggo-held",
      groups: byDay([
        theirs("h1", people.sluggo, at(3, 21, 2), "heading out, phone is dying"),
        own("h2", at(3, 21, 40), "found the record you wanted", { status: "sent" }),
        own("h3", at(3, 21, 41), "saving it for saturday", { status: "sent", heldBy: [freqholeRelay] }),
      ]),
    },
  },
  "group delivery states": {
    caption: "group receipt preview only: one line could show app icons for relays, muted circles for delivery, and filled circles for readers. live group chat does not send read receipts.",
    args: { conversationId: "record-club-delivery", groups: mixedDeliveryThread },
  },
  reactions: {
    caption: "chips show counts and highlight the ones nancy added. the add chip shows on hover, focus or a touch; it or a long press opens the shared overlay. reacting only logs an action.",
    args: { conversationId: "sluggo-reactions", groups: reactionThread, onReact: fn(), onUnreact: fn() },
  },
} satisfies Record<string, { caption: string; args: Partial<ChatThreadProps> }>;

const stateRoot = (canvasElement: HTMLElement, name: string) => canvasElement.querySelector<HTMLElement>(`[data-state="${name}"]`)!;

export const States: Story = {
  ...statesStory(states, (args: ChatThreadProps) => <ReactionThread {...args} />),
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    await expect(await inState(canvasElement, "held by a relay").findByRole("img", { name: t("chat-held-by", { name: "freqhole" }) })).toBeVisible();
    // a sent message no relay app took carries no held-by icon.
    await expect(inState(canvasElement, "held by a relay").queryAllByRole("img", { name: /freqhole/ })).toHaveLength(1);

    const held = await inState(canvasElement, "group delivery states").findByRole("img", { name: t("chat-held-by", { name: "freqhole, skein" }) });
    await expect(inState(canvasElement, "not sent").getAllByText(t("chat-discarded"))).toHaveLength(2);
    const line = held.closest(".hx-chat-messages__readers")!;
    await expect(line.getAttribute("data-receipt")).toBe("read");
    await expect(line.querySelectorAll(".hx-avatar-stack__member").length).toBe(4);

    // the add chip shows for a touch or focus and hides again on blur; then it opens the overlay.
    const reacted = await waitFor(() => {
      const element = stateRoot(canvasElement, "reactions").querySelector<HTMLElement>('[data-message-id="x4"]');
      if (!element) throw new Error("message row missing");
      return element;
    });
    const add = reacted.querySelector<HTMLElement>(".hx-chat-reactions__add")!;
    expect(getComputedStyle(add).opacity).toBe("0");
    reacted.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    await waitFor(() => expect(getComputedStyle(add).opacity).toBe("1"));
    expect(document.activeElement).toBe(reacted);
    add.focus();
    expect(getComputedStyle(add).opacity).toBe("1");
    add.blur();
    await waitFor(() => expect(getComputedStyle(add).opacity).toBe("0"));
    reacted.focus();
    await userEvent.click(add);
    const body = within(canvasElement.ownerDocument.body);
    await expect(await body.findByRole("toolbar", { name: t("chat-pick-reaction") })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    const fading = stateRoot(canvasElement, "unread fades without moving messages");
    fading.scrollIntoView();
    const viewport = fading.querySelector<HTMLElement>("[data-list-viewport]")!;
    const divider = await waitFor(() => {
      const element = viewport.querySelector<HTMLElement>(".hx-chat-messages__unread");
      if (!element) throw new Error("unread divider missing");
      return element;
    });
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight - 80;
    await waitFor(() => expect(divider.getBoundingClientRect().bottom).toBeGreaterThan(viewport.getBoundingClientRect().top));
    viewport.scrollTop = viewport.scrollHeight;
    await waitFor(() => expect(viewport.querySelector('[data-message-id="u16"]')).not.toBeNull());
    expect(divider.getBoundingClientRect().top).toBeLessThan(viewport.getBoundingClientRect().bottom);
    expect(divider.getBoundingClientRect().bottom).toBeGreaterThan(viewport.getBoundingClientRect().top);
    const rows = Array.from(viewport.querySelectorAll<HTMLElement>("[data-message-id]"))
      .filter(row => row.getBoundingClientRect().top >= viewport.getBoundingClientRect().top);
    const positions = rows.map(row => row.getBoundingClientRect().top);
    expect(rows.length).toBeGreaterThan(0);
    const scrollTop = viewport.scrollTop;
    await waitFor(() => expect(divider).toHaveAttribute("data-dismissed", "true"), { timeout: 3000 });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(viewport.scrollTop).toBe(scrollTop);
    expect(rows.map(row => row.getBoundingClientRect().top)).toEqual(positions);
    expect(getComputedStyle(divider).opacity).toBe("0");
  }),
};
