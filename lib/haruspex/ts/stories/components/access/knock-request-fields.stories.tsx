import { HxKnockRequestFields, type HxKnockRequestFieldsProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";

const message = "we met at the tape swap.";
const maxMessageLength = 512;

const meta = {
  title: "Components/Access/Knock request fields",
  component: HxKnockRequestFields,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F9", needs: [] } },
  args: {
    idPrefix: "knock",
    onMessageChange: fn(),
  },
} satisfies Meta<typeof HxKnockRequestFields>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  empty: { caption: "a fresh knock: both fields empty with their placeholders.", args: {} },
  filled: { caption: "the name is prefilled from the identity and the message restores an editable draft.", args: { idPrefix: "knock-filled", initialUsername: "fritzi", message } },
  "at the message limit": {
    caption: "the draft fills the 512-character limit. remove some text before adding more.",
    args: {
      idPrefix: "knock-limit",
      initialUsername: "fritzi",
      message: `${message} `.repeat(Math.ceil(maxMessageLength / (message.length + 1))).slice(0, maxMessageLength),
      maxMessageLength,
    },
  },
} satisfies Record<string, { caption: string; args: Partial<HxKnockRequestFieldsProps> }>;

export const States: Story = statesStory(states, (args: HxKnockRequestFieldsProps) => <HxKnockRequestFields {...args} />);
