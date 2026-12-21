import { ChatThread } from "@freqhole/haruspex/solid/ui";
import { storyTranslator } from "../../_support/pseudo";
import { createSignal, type JSX } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import {
  byDay,
  groupedThread,
  PAGED_TOTAL,
  pagedThread,
  reactionThread,
  receiptsThread,
  unreadThread,
} from "./fixtures";
import { castAvatar, ReactionThread } from "./reaction-thread";

const PAGE = 20;
// long enough that the "new" line stays while you look at the story.
const KEEP_UNREAD_MS = 10 * 60 * 1000;
const frame = { "--hx-chat-thread-height": "24rem", "max-inline-size": "40rem" };
const about = (story: string) => ({ docs: { description: { story } } });
// short fixtures render at full height so every row is in the screenshot.
const fullHeight = (Story: () => JSX.Element) => <div style={{ "--hx-chat-thread-height": "none" }}><Story /></div>;

const meta = {
  title: "Components/Chat/Thread",
  component: ChatThread,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the endless conversation scroller: grouped rows, day separators, paging on scroll up, the \"new\" line and read receipts. data is fixed; paging is simulated in the story." } },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.sendMessage"] },
  },
  decorators: [Story => <div style={frame}><Story /></div>],
  args: {
    conversationId: "record-club",
    groups: groupedThread,
    showReaderNames: true,
    avatar: castAvatar,
    hasOlder: false,
    loadingOlder: false,
    onLoadOlder: fn(),
    onReadUpTo: fn(),
    onScrollPositionChange: fn(),
  },
} satisfies Meta<typeof ChatThread>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Grouped: Story = {
  name: "grouped thread",
  decorators: [fullHeight],
  args: { onReact: fn(), onUnreact: fn() },
  parameters: {
    ...about("several senders over two days. runs from one author within five minutes share one avatar and name; fritzi's later message starts a new run. covers a long display name, a long unbroken word, a url and every outgoing status. the add chip or a long press opens the reaction overlay, and \"more reactions\" opens the full emoji picker."),
    haruspex: { needs: ["peer.sendMessage", "peer.chatDelivery", "peer.reactions"] },
  },
  render: args => <ReactionThread {...args} />,
};

export const Empty: Story = {
  name: "empty",
  args: { conversationId: "empty", groups: [] },
  parameters: about("a conversation with no messages yet."),
};

export const Paging: Story = {
  name: "long thread with paging",
  args: { conversationId: "sluggo-paged", hasOlder: true },
  parameters: {
    ...about("scroll up to load older messages. the story keeps a list of 100 messages, hands out 20 at a time after a short delay and runs out after five pages. the view stays on the message you were reading."),
    haruspex: { needs: ["peer.sendMessage", "peer.chatHistory"] },
  },
  render: args => {
    const [loaded, setLoaded] = createSignal(PAGE);
    const [loading, setLoading] = createSignal(false);
    return (
      <ChatThread
        {...args}
        groups={byDay(pagedThread.slice(PAGED_TOTAL - loaded()))}
        hasOlder={loaded() < PAGED_TOTAL}
        loadingOlder={loading()}
        onLoadOlder={() => {
          args.onLoadOlder();
          setLoading(true);
          setTimeout(() => {
            setLoaded(count => Math.min(PAGED_TOTAL, count + PAGE));
            setLoading(false);
          }, 700);
        }}
      />
    );
  },
};

export const LoadingOlder: Story = {
  name: "loading older",
  args: { conversationId: "sluggo-loading", groups: byDay(pagedThread.slice(-PAGE)), hasOlder: true, loadingOlder: true, savedScrollTop: 0 },
  parameters: {
    ...about("an older page is on its way; the reader is at the top and the edge says so until it arrives."),
    haruspex: { needs: ["peer.sendMessage", "peer.chatHistory"] },
  },
};

const unreadParameters = (story: string) => ({ ...about(story), haruspex: { needs: ["peer.sendMessage", "peer.readMarkers"] } });

export const UnreadNearTop: Story = {
  name: "unread near the top",
  args: { conversationId: "unread-top", groups: unreadThread, lastReadId: "u1", unreadDismissMs: KEEP_UNREAD_MS },
  parameters: unreadParameters("nancy last read her own early reply, so almost the whole day is new. the thread opens with the \"new\" line at the top."),
};

export const UnreadMiddle: Story = {
  name: "unread in the middle",
  args: { conversationId: "unread-middle", groups: unreadThread, lastReadId: "u7", unreadDismissMs: KEEP_UNREAD_MS },
  parameters: unreadParameters("the \"new\" line sits before the first message from sluggo after the last one nancy read."),
};

export const UnreadLastMessage: Story = {
  name: "unread last message only",
  args: { conversationId: "unread-last", groups: unreadThread, lastReadId: "u14", unreadDismissMs: KEEP_UNREAD_MS },
  parameters: unreadParameters("only the latest message is new."),
};

export const NoUnread: Story = {
  name: "nothing unread",
  args: { conversationId: "unread-none", groups: unreadThread, lastReadId: "u15" },
  parameters: unreadParameters("everything was read; the thread opens at the latest message with no \"new\" line."),
};

export const ReadReceipts: Story = {
  name: "read receipts",
  decorators: [fullHeight],
  args: { conversationId: "record-club-receipts", groups: receiptsThread },
  parameters: {
    ...about("each reader shows once, under the latest message they read. fritzi stopped early; six others read the last message, so the stack ends in an overflow count."),
    haruspex: { needs: ["peer.sendMessage", "peer.readMarkers"] },
  },
};

export const ReactionOverlayOpen: Story = {
  name: "reaction overlay open",
  decorators: [fullHeight],
  args: { conversationId: "sluggo-reactions", groups: reactionThread, onReact: fn(), onUnreact: fn() },
  parameters: {
    ...about("chips show counts and highlight the ones nancy added. the play step opens the shared overlay from the add chip on one of her messages; a long press on a message opens it too. reacting only logs an action."),
    haruspex: { needs: ["peer.sendMessage", "peer.reactions"] },
  },
  render: args => <ReactionThread {...args} />,
  play: async ({ canvasElement, globals }) => {
    await openReactionOverlay(canvasElement, storyTranslator(globals.locale));
  },
};

async function openReactionOverlay(canvasElement: HTMLElement, t: ReturnType<typeof storyTranslator>) {
  const row = await waitFor(() => {
    const found = canvasElement.querySelector<HTMLElement>('[data-message-id="x3"]');
    if (!found) throw new Error("message row missing");
    return found;
  });
  await userEvent.click(within(row).getByRole("button", { name: t("chat-add-reaction") }));
  await expect(await within(canvasElement.ownerDocument.body).findByRole("toolbar", { name: t("chat-pick-reaction") })).toBeInTheDocument();
}

export const NarrowWidth: Story = {
  name: "narrow width",
  args: { conversationId: "record-club-narrow" },
  decorators: [Story => <div style={{ "inline-size": "320px", "max-inline-size": "100%", "--hx-chat-thread-height": "none" }}><Story /></div>],
  parameters: {
    ...about("the grouped thread in a 320px column: long names truncate, long words and urls wrap."),
    haruspex: { needs: ["peer.sendMessage", "peer.chatDelivery"] },
  },
};
