import { ToggleRow } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";

const meta = {
  title: "Components/Settings/Toggle row",
  component: ToggleRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a labelled switch; the host owns the checked state." } },
    haruspex: { flow: "settings", previewOnly: true, needs: ["peer.settings"] },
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

export const On: Story = {
  parameters: { docs: { description: { story: "the switch is on and uses the accent track." } } },
};
export const Off: Story = {
  args: { checked: false },
  parameters: { docs: { description: { story: "the switch is off and uses the raised surface track." } } },
};
export const WithDescription: Story = {
  args: { description: "play a short sound when a message arrives." },
  parameters: { docs: { description: { story: "a description under the label is linked to the switch for assistive tech." } } },
};
