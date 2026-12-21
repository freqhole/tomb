import { ConnectedInstances } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { connected } from "./fixtures";

const meta = {
  title: "Components/Federation/Connected instances",
  component: ConnectedInstances,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F20", previewOnly: true, needs: ["peer.connectedInstances"], milestone: "FED1" } },
  args: { model: connected, onRemove: fn() },
  render: args => {
    const [removed, setRemoved] = createSignal<string[]>([]);
    return <ConnectedInstances model={{ instances: args.model.instances.filter(instance => !removed().includes(instance.id)) }}
      onRemove={id => { args.onRemove(id); setRemoved(current => [...current, id]); }} />;
  },
} satisfies Meta<typeof ConnectedInstances>;

export default meta;
type Story = StoryObj<typeof meta>;
export const SeenNeverSeenAndRemove: Story = {};
export const Empty: Story = { args: { model: { instances: [] } } };
