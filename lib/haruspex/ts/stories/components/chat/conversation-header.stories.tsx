import { ChatConversationHeader } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

const meta = {
  title: "Components/Chat/Conversation header",
  component: ChatConversationHeader,
  tags: ["autodocs"],
  parameters: {
    castFrame: "sluggo",
    docs: { description: { component: "the name and presence header. the live thread menu and inline clear confirmation are exercised in Scenarios/Chat/Conversation." } },
    haruspex: { flow: "F6" },
  },
  args: { name: "sluggo", presence: "online" },
} satisfies Meta<typeof ChatConversationHeader>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Online: Story = { name: "online" };
export const Offline: Story = { name: "offline", args: { presence: "offline" } };
