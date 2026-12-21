import { ChatReactionPicker, ChatReactionRow } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { reactionOptions, translateReactions } from "./fixtures";

const meta = {
  title: "Components/Chat/Reactions",
  component: ChatReactionRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "reaction keys come from the host. chips and the picker only report onReact and onUnreact; counts do not change in the preview." } },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.reactions"] },
  },
  args: {
    messageId: "r1",
    options: reactionOptions,
    translate: translateReactions,
    onReact: fn(),
    onUnreact: fn(),
  },
} satisfies Meta<typeof ChatReactionRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NoReactions: Story = { name: "no reactions" };
export const WithReactions: Story = {
  name: "with reactions",
  args: { reactions: [{ key: "+1", count: 3, mine: false }, { key: "ha", count: 1, mine: false }] },
};
export const ReactedByMe: Story = {
  name: "reacted by me",
  args: { reactions: [{ key: "+1", count: 3, mine: true }, { key: "<3", count: 1, mine: false }] },
};
export const ReadOnly: Story = {
  name: "read only",
  args: { reactions: [{ key: "?", count: 2, mine: false }], onReact: undefined, onUnreact: undefined },
};
export const PickerOpen: Story = {
  name: "picker open",
  render: args => (
    <ChatReactionPicker options={reactionOptions} selected={["<3"]} translate={args.translate} onPick={fn()} onClose={fn()} />
  ),
};
