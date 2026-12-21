import { ChatConversationHeader } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

const meta = {
  title: "Components/Chat/Conversation header",
  component: ChatConversationHeader,
  tags: ["autodocs"],
  parameters: { castFrame: "sluggo", haruspex: { flow: "F6", previewOnly: true, needs: ["peer.presence"] } },
  args: { name: "sluggo", presence: "online" },
} satisfies Meta<typeof ChatConversationHeader>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Online: Story = { name: "online" };
export const Offline: Story = { name: "offline", args: { presence: "offline" } };
