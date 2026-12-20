import { PresenceDot } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

const meta = {
  title: "Components/People/Presence dot",
  component: PresenceDot,
  tags: ["autodocs"],
  args: { presence: "online" },
  parameters: {
    docs: { description: { component: "shows a presence label alongside its decorative dot, so color is not the only cue." } },
    haruspex: { flow: "F4", matrix: [6, 9], needs: ["peer.presence"] },
  },
} satisfies Meta<typeof PresenceDot>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Online: Story = {
  name: "online",
  parameters: { docs: { description: { story: "a friend is available online." } } },
};
export const Offline: Story = {
  name: "offline",
  args: { presence: "offline" },
  parameters: { docs: { description: { story: "a friend is offline." } } },
};
export const Nearby: Story = {
  name: "nearby",
  args: { presence: "nearby" },
  parameters: { docs: { description: { story: "a friend was discovered nearby." } } },
};
