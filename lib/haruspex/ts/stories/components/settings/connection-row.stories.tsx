import { ConnectionRow } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { translateConnection } from "./fixtures";

const meta = {
  title: "Components/Settings/Connection row",
  component: ConnectionRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the peer endpoint status with a single start or stop control." } },
    haruspex: { flow: "settings", previewOnly: true, needs: ["peer.connectionControl"] },
  },
  args: {
    status: "online",
    address: "192.168.1.24:4747",
    translate: translateConnection,
    onStart: fn(),
    onStop: fn(),
  },
} satisfies Meta<typeof ConnectionRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Online: Story = {
  parameters: { docs: { description: { story: "online shows the address and a stop button." } } },
};
export const Offline: Story = {
  args: { status: "offline", address: undefined },
  parameters: { docs: { description: { story: "offline offers a primary start button." } } },
};
export const Starting: Story = {
  args: { status: "starting", address: undefined },
  parameters: { docs: { description: { story: "the control is disabled while the endpoint starts." } } },
};
export const Stopping: Story = {
  args: { status: "stopping" },
  parameters: { docs: { description: { story: "the control is disabled while the endpoint stops." } } },
};
