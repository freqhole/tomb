import { DangerZone, type DangerZoneProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal } from "solid-js";
import { expect, fn, userEvent, within } from "storybook/test";
import { defaultUiTranslator as t } from "@freqhole/haruspex/i18n";
import { autoplay } from "../../_support/autoplay";
import { inState, statesStory } from "../../_support/states";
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

export const Default: Story = {
  parameters: { docs: { description: { story: "the danger zone before anything is requested; the confirmation sheet opens and responds in the preview." } } },
  play: autoplay(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: t("settings-danger-action") }));
    const confirm = canvas.getByRole("button", { name: t("settings-danger-confirm-action") });
    await expect(confirm).toBeDisabled();
    await userEvent.type(canvas.getByRole("textbox"), confirmationWord);
    await userEvent.click(confirm);
    await expect(args.onConfirmDestroy).toHaveBeenCalledOnce();
  }),
};

const wipeLocal = fn();
const states = {
  closed: { caption: "the danger zone before anything is requested.", args: {} },
  confirming: {
    caption: "the confirmation sheet lists the consequences; destroy stays disabled until the word is typed.",
    args: { confirmOpen: true },
  },
  "typed wrong word": { caption: "a near miss keeps the destroy button disabled.", args: { confirmOpen: true, typed: "destory" } },
  "ready to destroy": { caption: "the exact word enables the destroy button.", args: { confirmOpen: true, typed: confirmationWord } },
  destroying: {
    caption: "while the host destroys the identity, every control is disabled.",
    args: { confirmOpen: true, typed: confirmationWord, destroying: true },
  },
  "retired device": {
    caption: "with a local wipe handler only the erase button shows; it clears this device without a typed confirmation.",
    args: { onWipeLocal: wipeLocal },
  },
} satisfies Record<string, { caption: string; args: Partial<DangerZoneProps> }>;

export const States: Story = {
  ...statesStory(states, (args: DangerZoneProps) => <DangerZone {...args} />),
  play: autoplay(async ({ canvasElement }) => {
    const retired = inState(canvasElement, "retired device");
    await expect(retired.queryByRole("alertdialog")).not.toBeInTheDocument();
    await expect(retired.queryByRole("button", { name: t("settings-danger-action") })).not.toBeInTheDocument();
    await userEvent.click(retired.getByRole("button", { name: t("settings-danger-erase-confirm") }));
    await expect(wipeLocal).toHaveBeenCalledOnce();
    await expect(inState(canvasElement, "typed wrong word").getByRole("button", { name: t("settings-danger-confirm-action") })).toBeDisabled();
    await expect(inState(canvasElement, "ready to destroy").getByRole("button", { name: t("settings-danger-confirm-action") })).toBeEnabled();
  }),
};
