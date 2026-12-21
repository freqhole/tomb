import { OutboxGroup, RequestItem } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { requestItems, translateItem } from "./box-fixtures";

const onAction = fn();

const meta = {
  title: "Components/Requests/Outbox group",
  component: OutboxGroup,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a status line with a count above the outgoing requests that share that outcome." } },
    haruspex: { flow: "F3", previewOnly: true, needs: ["peer.requestOutcomes"] },
  },
  args: {
    label: "request received, waiting for a response",
    count: 2,
  },
  render: args => (
    <OutboxGroup {...args}>
      <RequestItem item={requestItems.outgoingWaitingIrma} translate={translateItem} onAction={onAction} />
      <RequestItem item={requestItems.outgoingWaitingOona} translate={translateItem} onAction={onAction} />
    </OutboxGroup>
  ),
} satisfies Meta<typeof OutboxGroup>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Waiting: Story = {
  parameters: { docs: { description: { story: "two delivered requests waiting for a response." } } },
};
