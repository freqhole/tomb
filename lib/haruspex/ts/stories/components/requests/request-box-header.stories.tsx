import { RequestBoxHeader } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { translateHeader } from "./box-fixtures";

const meta = {
  title: "Components/Requests/Request box header",
  component: RequestBoxHeader,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "inbox and outbox tabs with show resolved and clear all controls." } },
    haruspex: { flow: "F3", previewOnly: true, needs: ["peer.requestInbox"] },
  },
  args: {
    selected: "inbox",
    inboxCount: 2,
    showResolved: false,
    translate: translateHeader,
    onSelect: fn(),
    onToggleResolved: fn(),
    onClearAll: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <RequestBoxHeader
        {...args}
        onSelect={selected => {
          args.onSelect(selected);
          updateArgs({ selected });
        }}
        onToggleResolved={showResolved => {
          args.onToggleResolved(showResolved);
          updateArgs({ showResolved });
        }}
      />
    );
  },
} satisfies Meta<typeof RequestBoxHeader>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Inbox: Story = {
  parameters: { docs: { description: { story: "the inbox tab is selected and shows the supplied pending count." } } },
};
export const Outbox: Story = {
  args: { selected: "outbox" },
  parameters: { docs: { description: { story: "the outbox tab is selected." } } },
};
export const ShowingResolved: Story = {
  args: { showResolved: true },
  parameters: { docs: { description: { story: "resolved requests are shown, so the toggle offers to hide them." } } },
};
