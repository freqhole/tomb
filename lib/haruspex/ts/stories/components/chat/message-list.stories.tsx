import { ChatMessageList } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { nancyMessages, translateMessages } from "./fixtures";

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
