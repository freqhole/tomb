import { ChatMessageList, type ChatMessage } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { burstMessages, nancyMessages, reactedMessages, reactionOptions, translateMessages, translateReactions } from "./fixtures";

const castAvatar = (message: ChatMessage) => {
  const person = Object.values(people).find(candidate => candidate.id === message.authorId);
  return person && <span class={`hx-avatar hx-avatar--${person.tone}`} aria-hidden="true">{person.initials}</span>;
};

const meta = {
  title: "Components/Chat/Message list",
  component: ChatMessageList,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F6", previewOnly: true, needs: ["peer.sendMessage"] } },
  args: { groups: nancyMessages, translate: translateMessages },
} satisfies Meta<typeof ChatMessageList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Grouped: Story = { name: "grouped by day" };
export const Empty: Story = {
  name: "empty",
  args: { groups: [] },
  parameters: { haruspex: { needs: [] } },
};
export const ConsecutiveMessagesGrouped: Story = {
  name: "consecutive messages grouped",
  args: { groups: burstMessages, avatar: castAvatar },
};
export const GroupingOff: Story = {
  name: "grouping off",
  args: { groups: burstMessages, avatar: castAvatar, groupWindowMs: 0 },
};
export const WithReactions: Story = {
  name: "with reactions",
  args: {
    groups: reactedMessages,
    translateReactions,
    reactionOptions,
    onReact: fn(),
    onUnreact: fn(),
  },
  parameters: { haruspex: { needs: ["peer.sendMessage", "peer.reactions"] } },
};
