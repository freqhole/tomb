import { SegmentedChoice } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { requestOptions, visibilityOptions } from "./fixtures";

const meta = {
  title: "Components/Settings/Segmented choice",
  component: SegmentedChoice,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a labelled radio group drawn as joined segments; the host owns the selected value." } },
    haruspex: { flow: "settings", previewOnly: true, needs: ["peer.settings"] },
  },
  args: {
    label: "who can see your profile",
    options: visibilityOptions,
    value: "friends",
    onChange: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <SegmentedChoice
        {...args}
        onChange={value => {
          args.onChange(value);
          updateArgs({ value });
        }}
      />
    );
  },
} satisfies Meta<typeof SegmentedChoice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ProfileVisibility: Story = {
  parameters: { docs: { description: { story: "profile visibility with friends selected; click or use arrow keys to move the selection." } } },
};
export const IncomingRequests: Story = {
  args: { label: "who can send you friend requests", options: requestOptions, value: "everyone" },
  parameters: { docs: { description: { story: "a two-option choice for incoming friend requests." } } },
};
export const Disabled: Story = {
  args: { disabled: true, description: "saving your previous change" },
  parameters: { docs: { description: { story: "segments are disabled while the host persists a choice." } } },
};
