import { RequestBox } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { inboxMixed, outboxGrouped, translateBox } from "./box-fixtures";

const meta = {
  title: "Components/Requests/Request box",
  component: RequestBox,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "inbox and outbox of requests; the host decides what is shown, including resolved and expired items." } },
    haruspex: { flow: "F3", previewOnly: true, needs: ["peer.requestInbox", "peer.requestOutcomes", "peer.requestExpiry", "peer.resendRequest"] },
  },
  args: {
    selected: "inbox",
    inbox: inboxMixed,
    outboxGroups: outboxGrouped,
    inboxCount: 2,
    showResolved: true,
    translate: translateBox,
    onSelect: fn(),
    onToggleResolved: fn(),
    onClearAll: fn(),
    onAction: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <main>
        <RequestBox
          {...args}
          onSelect={selected => {
            args.onSelect(selected);
            updateArgs({ selected });
          }}
        />
      </main>
    );
  },
} satisfies Meta<typeof RequestBox>;

export default meta;
type Story = StoryObj<typeof meta>;

export const InboxMixed: Story = {
  parameters: { docs: { description: { story: "pending, relayed and resolved incoming requests together; switch tabs to see the outbox." } } },
};
export const OutboxGrouped: Story = {
  args: { selected: "outbox" },
  parameters: { docs: { description: { story: "outgoing requests grouped by outcome, with an expired request from 128 days ago." } } },
};
export const Empty: Story = {
  args: { inbox: [], outboxGroups: [], inboxCount: 0, showResolved: false, clearDisabled: true },
  parameters: { docs: { description: { story: "with nothing to show, each tab displays its empty state." } } },
};
