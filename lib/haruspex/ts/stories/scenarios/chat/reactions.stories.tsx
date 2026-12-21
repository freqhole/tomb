import {
  ChatConversationHeader,
  ChatMessageList,
  ChatScrollArea,
  FriendContextMenu,
  type ChatMessageListProps,
  type FriendContextMenuProps,
} from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { people } from "../../_data/cast";
import {
  reactedMessages,
  reactedMessagesForSluggo,
  reactionOptions,
  translateFriendMenu,
  translateMessages,
  translateReactions,
  translateScroll,
} from "../../components/chat/fixtures";

type React = NonNullable<ChatMessageListProps["onReact"]>;
type FriendAction = NonNullable<FriendContextMenuProps["onDm"]>;
type FriendToggle = NonNullable<FriendContextMenuProps["onMute"]>;

interface ReactionsArgs {
  nancyMenuOpen: boolean;
  "nancy.onReact": React;
  "nancy.onUnreact": React;
  "sluggo.onReact": React;
  "sluggo.onUnreact": React;
  "nancy.friendMenu.onDm": FriendAction;
  "nancy.friendMenu.onAlias": FriendAction;
  "nancy.friendMenu.onMute": FriendToggle;
  "nancy.friendMenu.onBlock": FriendToggle;
  "nancy.friendMenu.onRemove": FriendAction;
}

const stack = { display: "grid", gap: "var(--hx-space-2)", position: "relative" } as const;

const meta = {
  title: "Scenarios/Chat/Reactions and friend menu",
  parameters: {
    docs: {
      description: {
        story: "nancy and sluggo react to the same two messages; each side sees which reactions are theirs. reacting only logs an action, counts do not change. the friend actions button next to the header is story-only glue that opens the menu.",
      },
    },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.sendMessage", "peer.presence", "peer.reactions", "peer.friendManagement", "peer.mute", "peer.block"] },
  },
  args: {
    nancyMenuOpen: false,
    "nancy.onReact": fn(),
    "nancy.onUnreact": fn(),
    "sluggo.onReact": fn(),
    "sluggo.onUnreact": fn(),
    "nancy.friendMenu.onDm": fn(),
    "nancy.friendMenu.onAlias": fn(),
    "nancy.friendMenu.onMute": fn(),
    "nancy.friendMenu.onBlock": fn(),
    "nancy.friendMenu.onRemove": fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs<ReactionsArgs>();
    const closeMenu = () => updateArgs({ nancyMenuOpen: false });
    return (
      <Stage ariaLabel="two views of reactions">
        <Pane name={people.nancy.name}>
          <div style={stack}>
            <ChatConversationHeader name={people.sluggo.name} presence="online" />
            <button type="button" aria-haspopup="menu" aria-expanded={args.nancyMenuOpen} onClick={() => updateArgs({ nancyMenuOpen: !args.nancyMenuOpen })}>
              friend actions
            </button>
            <FriendContextMenu
              open={args.nancyMenuOpen}
              friendId={people.sluggo.id}
              translate={translateFriendMenu}
              onDm={id => { args["nancy.friendMenu.onDm"](id); closeMenu(); }}
              onAlias={id => { args["nancy.friendMenu.onAlias"](id); closeMenu(); }}
              onMute={(id, next) => { args["nancy.friendMenu.onMute"](id, next); closeMenu(); }}
              onBlock={(id, next) => { args["nancy.friendMenu.onBlock"](id, next); closeMenu(); }}
              onRemove={id => { args["nancy.friendMenu.onRemove"](id); closeMenu(); }}
              onClose={closeMenu}
            />
            <ChatScrollArea itemCount={reactedMessages[0].messages.length} translate={translateScroll}>
              <ChatMessageList
                groups={reactedMessages}
                translate={translateMessages}
                translateReactions={translateReactions}
                reactionOptions={reactionOptions}
                onReact={args["nancy.onReact"]}
                onUnreact={args["nancy.onUnreact"]}
              />
            </ChatScrollArea>
          </div>
        </Pane>
        <Pane name={people.sluggo.name}>
          <div style={stack}>
            <ChatConversationHeader name={people.nancy.name} presence="online" />
            <ChatScrollArea itemCount={reactedMessagesForSluggo[0].messages.length} translate={translateScroll}>
              <ChatMessageList
                groups={reactedMessagesForSluggo}
                translate={translateMessages}
                translateReactions={translateReactions}
                reactionOptions={reactionOptions}
                onReact={args["sluggo.onReact"]}
                onUnreact={args["sluggo.onUnreact"]}
              />
            </ChatScrollArea>
          </div>
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<ReactionsArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const TwoSides: Story = {
  name: "two sides of the same reactions",
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const nancyPane = canvas.getByRole("heading", { name: people.nancy.name }).parentElement;
    if (!nancyPane) throw new Error("nancy pane missing");
    const nancy = within(nancyPane);

    await userEvent.click(nancy.getAllByRole("button", { name: /^\+1, 2 reactions/ })[0]);
    await expect(args["nancy.onReact"]).toHaveBeenCalledWith("r1", "+1");

    await userEvent.click(nancy.getAllByRole("button", { name: "add reaction" })[0]);
    await expect(nancy.getByRole("toolbar", { name: "pick a reaction" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(nancy.queryByRole("toolbar", { name: "pick a reaction" })).not.toBeInTheDocument());

    await userEvent.click(nancy.getByRole("button", { name: "friend actions" }));
    await userEvent.click(await nancy.findByRole("menuitem", { name: "mute" }));
    await expect(args["nancy.friendMenu.onMute"]).toHaveBeenCalledWith(people.sluggo.id, true);
  },
};
