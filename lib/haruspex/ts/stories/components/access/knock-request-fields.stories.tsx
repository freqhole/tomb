import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxKnockRequestFields } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";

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
    translate: defaultUiTranslator,
  },
} satisfies Meta<typeof HxKnockRequestFields>;

export default meta;
type Story = StoryObj<typeof meta>;

const renderControlled: NonNullable<Story["render"]> = args => {
  const [, updateArgs] = useArgs();
  return (
    <HxKnockRequestFields
      {...args}
      onMessageChange={message => {
        args.onMessageChange?.(message);
        updateArgs({ message });
      }}
    />
  );
};

export const Empty: Story = {
  name: "empty",
  parameters: { docs: { description: { story: "a fresh knock: both fields empty with their placeholders." } }, haruspex: { flow: "F9", needs: [] } },
};
export const Filled: Story = {
  name: "filled",
  args: { initialUsername: "fritzi", message },
  render: renderControlled,
  parameters: { docs: { description: { story: "the name is prefilled from the identity and the message restores an editable draft." } }, haruspex: { flow: "F9", needs: [] } },
};
export const AtLimit: Story = {
  name: "at the message limit",
  args: {
    initialUsername: "fritzi",
    message: `${message} `.repeat(Math.ceil(maxMessageLength / (message.length + 1))).slice(0, maxMessageLength),
    maxMessageLength,
  },
  render: renderControlled,
  parameters: { docs: { description: { story: "the draft fills the 512-character limit. remove some text before adding more." } }, haruspex: { flow: "F9", needs: [] } },
};
