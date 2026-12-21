import { AccentSwatchRow, type AccentSwatchOption, type AccentSwatchRowTranslate } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";

const swatchCopy = { none: "no accent" } satisfies Record<Parameters<AccentSwatchRowTranslate>[0], string>;
const translateAccentSwatchRow: AccentSwatchRowTranslate = key => swatchCopy[key];

const swatchOptions = [
  { value: "pink", label: "pink", tone: "pink" },
  { value: "violet", label: "violet", tone: "violet" },
  { value: "blue", label: "blue", tone: "blue" },
  { value: "green", label: "green", tone: "green" },
  { value: "orange", label: "orange", tone: "orange" },
  { value: "yellow", label: "yellow", tone: "yellow" },
  { value: "teal", label: "teal", tone: "teal" },
  { value: "rose", label: "rose", tone: "rose" },
] satisfies readonly AccentSwatchOption[];

const meta = {
  title: "Components/Profile/Accent swatch row",
  component: AccentSwatchRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a radio group of round accent swatches. the host holds the selected value and saves it." } },
    haruspex: { flow: "F5", previewOnly: true, needs: ["peer.setProfile"] },
  },
  args: {
    label: "accent",
    options: swatchOptions,
    selected: "pink",
    translate: translateAccentSwatchRow,
    onSelect: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <AccentSwatchRow
        {...args}
        onSelect={value => {
          args.onSelect(value);
          updateArgs({ selected: value });
        }}
      />
    );
  },
} satisfies Meta<typeof AccentSwatchRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Selected: Story = {
  parameters: { docs: { description: { story: "pink is selected and carries a ring." } } },
};
export const NoneSelected: Story = {
  args: { selected: undefined },
  parameters: { docs: { description: { story: "no swatch is selected yet." } } },
};
export const WithNone: Story = {
  args: { allowNone: true, selected: "" },
  parameters: { docs: { description: { story: "an outlined first swatch lets you clear the accent; here it is selected." } } },
};
