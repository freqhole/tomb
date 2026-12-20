import { EmptyState } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

const meta = {
  title: "Components/Shared/Empty state",
  component: EmptyState,
  tags: ["autodocs"],
  args: { title: "no requests", detail: "friend requests and their outcomes will appear here." },
  parameters: { docs: { description: { component: "explains why a list is empty without implying a failed load." } } },
} satisfies Meta<typeof EmptyState>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Requests: Story = {
  name: "no requests",
  parameters: {
    docs: { description: { story: "there are no friend requests or outcomes to show." } },
    haruspex: { flow: "F3", matrix: [6] },
  },
};
export const Friends: Story = {
  name: "no friends yet",
  args: { title: "no friends yet", detail: "accepted friend requests will appear here." },
  parameters: {
    docs: { description: { story: "there are no accepted friends to show yet." } },
    haruspex: { flow: "F4", matrix: [6, 9] },
  },
};
