import { FriendContextMenu } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { translateFriendMenu } from "./fixtures";

const meta = {
  title: "Components/Chat/Friend menu",
  component: FriendContextMenu,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "opened by the host through `open`. arrow keys move, escape and tab close. each action only logs; nothing changes in the preview." } },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.friendManagement", "peer.mute", "peer.block"] },
  },
  args: {
    open: true,
    friendId: people.sluggo.id,
    translate: translateFriendMenu,
    onDm: fn(),
    onAlias: fn(),
    onMute: fn(),
    onBlock: fn(),
    onRemove: fn(),
    onClose: fn(),
  },
} satisfies Meta<typeof FriendContextMenu>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = { name: "open" };
export const MutedAndBlocked: Story = { name: "muted and blocked", args: { muted: true, blocked: true } };
export const WithoutBlockAndRemove: Story = {
  name: "without block and remove",
  args: { actions: ["dm", "alias", "mute"] },
  parameters: { haruspex: { needs: ["peer.friendManagement", "peer.mute"] } },
};
export const Closed: Story = { name: "closed", args: { open: false } };
