import { ToggleRow, type ToggleRowProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";

const meta = {
  title: "Components/Settings/Toggle row",
  component: ToggleRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a labelled switch; the host owns the checked state." } },
    haruspex: { flow: "settings", needs: ["peer.settings"] },
  },
  args: {
    label: "message sounds",
    checked: true,
    onChange: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <ToggleRow
        {...args}
        onChange={checked => {
          args.onChange(checked);
          updateArgs({ checked });
        }}
      />
    );
  },
} satisfies Meta<typeof ToggleRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  on: { caption: "the switch is on and uses the accent track.", args: {} },
  off: { caption: "the switch is off and uses the raised surface track.", args: { checked: false } },
  "with description": {
    caption: "a description under the label is linked to the switch for assistive tech.",
    args: { description: "play a short sound when a message arrives." },
  },
} satisfies Record<string, { caption: string; args: Partial<ToggleRowProps> }>;

export const States: Story = statesStory(states, (args: ToggleRowProps) => <ToggleRow {...args} />);
