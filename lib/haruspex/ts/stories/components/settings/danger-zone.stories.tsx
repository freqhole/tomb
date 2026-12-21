import { DangerZone } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { confirmationWord, consequences, translateDanger } from "./fixtures";

const meta = {
  title: "Components/Settings/Danger zone",
  component: DangerZone,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the destroy identity control and its typed confirmation sheet; the host owns the open state and typed text." } },
    haruspex: { flow: "settings", previewOnly: true, needs: ["peer.destroyIdentity"] },
  },
  args: {
    confirmOpen: false,
    typed: "",
    confirmationWord,
    consequences,
    translate: translateDanger,
    onRequestDestroy: fn(),
    onTypedChange: fn(),
    onConfirmDestroy: fn(),
    onCancel: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <DangerZone
        {...args}
        onRequestDestroy={() => {
          args.onRequestDestroy();
          updateArgs({ confirmOpen: true });
        }}
        onTypedChange={typed => {
          args.onTypedChange(typed);
          updateArgs({ typed });
        }}
        onCancel={() => {
          args.onCancel();
          updateArgs({ confirmOpen: false, typed: "" });
        }}
      />
    );
  },
} satisfies Meta<typeof DangerZone>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Closed: Story = {
  parameters: { docs: { description: { story: "the danger zone before anything is requested." } } },
};
export const Confirming: Story = {
  args: { confirmOpen: true },
  parameters: { docs: { description: { story: "the confirmation sheet lists the consequences; destroy stays disabled until the word is typed." } } },
};
export const TypedWrongWord: Story = {
  args: { confirmOpen: true, typed: "destory" },
  parameters: { docs: { description: { story: "a near miss keeps the destroy button disabled." } } },
};
export const ReadyToDestroy: Story = {
  args: { confirmOpen: true, typed: confirmationWord },
  parameters: { docs: { description: { story: "the exact word enables the destroy button." } } },
};
export const Destroying: Story = {
  args: { confirmOpen: true, typed: confirmationWord, destroying: true },
  parameters: { docs: { description: { story: "while the host destroys the identity, every control is disabled." } } },
};
