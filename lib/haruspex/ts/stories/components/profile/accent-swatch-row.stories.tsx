import { AccentSwatchRow, type AccentSwatchRowProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";
import { swatchOptions } from "./fixtures";

const meta = {
  title: "Components/Profile/Accent swatch row",
  component: AccentSwatchRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a radio group of round accent swatches. the host holds the selected value and saves it." } },
    haruspex: { flow: "F5" },
  },
  args: {
    options: swatchOptions,
    selected: "pink",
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

export const Default: Story = {
  parameters: { docs: { description: { story: "pink is selected and carries a ring." } } },
};

const states = {
  "none selected": { caption: "no swatch is selected yet.", args: { selected: undefined } },
  "with none": { caption: "an outlined first swatch lets you clear the accent; here it is selected.", args: { allowNone: true, selected: "" } },
} satisfies Record<string, { caption: string; args: Partial<AccentSwatchRowProps> }>;

export const States: Story = statesStory(states, (args: AccentSwatchRowProps) => <AccentSwatchRow {...args} />);
