import { DangerZone } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal } from "solid-js";
import { expect, fn, userEvent, within } from "storybook/test";
import { defaultUiTranslator as t } from "@freqhole/haruspex/i18n";
import { confirmationWord, consequences } from "./fixtures";

const meta = {
  title: "Components/Settings/Danger zone",
  component: DangerZone,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the destroy identity control and its typed confirmation sheet; the host owns the open state and typed text." } },
    haruspex: { flow: "settings" },
  },
  args: {
    confirmOpen: false,
    typed: "",
    confirmationWord,
    consequences,
    onRequestDestroy: fn(),
    onTypedChange: fn(),
    onConfirmDestroy: fn(),
    onCancel: fn(),
  },
  render: args => {
    const [confirmOpen, setConfirmOpen] = createSignal<boolean>();
    const [typed, setTyped] = createSignal<string>();
    return (
      <DangerZone
        {...args}
        confirmOpen={confirmOpen() ?? args.confirmOpen}
        typed={typed() ?? args.typed}
        onRequestDestroy={() => {
          args.onRequestDestroy();
          setConfirmOpen(true);
        }}
        onTypedChange={typed => {
          args.onTypedChange(typed);
          setTyped(typed);
        }}
        onCancel={() => {
          args.onCancel();
          setConfirmOpen(false);
          setTyped("");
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
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const confirm = canvas.getByRole("button", { name: t("settings-danger-confirm-action") });
    await expect(confirm).toBeDisabled();
    await userEvent.type(canvas.getByRole("textbox"), confirmationWord);
    await userEvent.click(confirm);
    await expect(args.onConfirmDestroy).toHaveBeenCalledOnce();
  },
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

export const RetiredDevice: Story = {
  args: { onWipeLocal: fn() },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("alertdialog")).not.toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: t("settings-danger-action") })).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: t("settings-danger-erase-confirm") }));
    await expect(args.onWipeLocal).toHaveBeenCalledOnce();
  },
};
