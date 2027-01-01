import { ConnectionRow, type ConnectionRowProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";

const meta = {
  title: "Components/Settings/Connection row",
  component: ConnectionRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the peer endpoint status with a single start or stop control." } },
    haruspex: { flow: "settings", needs: ["peer.connectionControl"] },
  },
  args: {
    status: "online",
    address: "192.168.1.24:4747",
    onStart: fn(),
    onStop: fn(),
  },
} satisfies Meta<typeof ConnectionRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  online: { caption: "online shows the address and a stop button.", args: {} },
  offline: { caption: "offline offers a primary start button.", args: { status: "offline", address: undefined } },
  starting: { caption: "the control is disabled while the endpoint starts.", args: { status: "starting", address: undefined } },
  stopping: { caption: "the control is disabled while the endpoint stops.", args: { status: "stopping" } },
} satisfies Record<string, { caption: string; args: Partial<ConnectionRowProps> }>;

export const States: Story = statesStory(states, (args: ConnectionRowProps) => <ConnectionRow {...args} />);
