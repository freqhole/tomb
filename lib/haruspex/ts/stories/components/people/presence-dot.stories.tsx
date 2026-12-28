import { PresenceDot, type PresenceDotProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { statesStory } from "../../_support/states";

const meta = {
  title: "Components/People/Presence dot",
  component: PresenceDot,
  tags: ["autodocs"],
  args: { presence: "online" },
  parameters: {
    docs: { description: { component: "shows a presence label alongside its decorative dot, so color is not the only cue." } },
    haruspex: { flow: "F4", matrix: [6, 9] },
  },
} satisfies Meta<typeof PresenceDot>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "a friend is available online." } } },
};

const states = {
  offline: { caption: "a friend is offline.", args: { presence: "offline" } },
  nearby: { caption: "a friend was discovered nearby.", args: { presence: "nearby" } },
} satisfies Record<string, { caption: string; args: Partial<PresenceDotProps> }>;

export const States: Story = statesStory(states, (args: PresenceDotProps) => <PresenceDot {...args} />);
