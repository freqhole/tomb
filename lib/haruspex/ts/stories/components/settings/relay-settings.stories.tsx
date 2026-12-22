import { RelaySettings } from "@freqhole/haruspex/solid/ui";
import { createStore } from "solid-js/store";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { relayView } from "./fixtures";

const meta = {
  title: "Components/Settings/Relay settings",
  component: RelaySettings,
  tags: ["autodocs"],
  parameters: {
    castFrame: "nancy",
    haruspex: { flow: "settings", previewOnly: true, needs: ["peer.relayPolicy", "peer.relayList"] },
  },
  args: {
    ...relayView,
    addValue: "",
    onHoldsForFriendsChange: fn(),
    onAddValueChange: fn(),
    onAdd: fn(),
    onRemove: fn(),
    onRemoveConfirm: fn(),
    onRemoveCancel: fn(),
  },
  render: args => {
    const [view, setView] = createStore({ ...args });
    return <RelaySettings
      {...view}
      onHoldsForFriendsChange={holdsForFriends => {
        args.onHoldsForFriendsChange(holdsForFriends);
        setView({ holdsForFriends });
      }}
      onAddValueChange={addValue => {
        args.onAddValueChange(addValue);
        setView({ addValue, addError: undefined });
      }}
      onRemove={removeConfirmId => {
        args.onRemove(removeConfirmId);
        setView({ removeConfirmId });
      }}
      onRemoveConfirm={id => {
        args.onRemoveConfirm(id);
        setView({ relays: view.relays.filter(relay => relay.id !== id), removeConfirmId: undefined });
      }}
      onRemoveCancel={() => {
        args.onRemoveCancel();
        setView({ removeConfirmId: undefined });
      }}
    />;
  },
  play: async ({ canvasElement, args, globals }) => {
    const canvas = within(canvasElement);
    const t = storyTranslator(globals.locale);
    await expect(canvas.getByText(t("settings-relay-caps", args.caps), { exact: false })).toBeVisible();
    await expect(canvas.getByText(t("settings-relay-size", args.caps), { exact: false })).toBeVisible();
    if (args.relays.length === 0) await expect(canvas.getByText(t("settings-relay-empty"))).toBeVisible();
    else await expect(canvas.getAllByRole("listitem")).toHaveLength(args.relays.length);
    if (args.addError) {
      await expect(canvas.getByRole("textbox")).toHaveAttribute("aria-invalid", "true");
      await expect(canvas.getByRole("alert")).toHaveTextContent(t(`settings-relay-add-${args.addError}`));
    }
    if (args.removeConfirmId) {
      await userEvent.click(canvas.getByRole("button", { name: t("settings-relay-remove-confirm") }));
      await expect(args.onRemoveConfirm).toHaveBeenCalledWith(args.removeConfirmId);
    }
    const checked = args.holdsForFriends;
    await expect(canvas.getByRole("switch")).toHaveAttribute("aria-checked", String(checked));
    await userEvent.click(canvas.getByRole("switch"));
    await expect(args.onHoldsForFriendsChange).toHaveBeenCalledWith(!checked);
    await expect(canvas.getByRole("switch")).toHaveAttribute("aria-checked", String(!checked));
  },
} satisfies Meta<typeof RelaySettings>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = { args: { relays: [] } };
export const OneRelay: Story = { args: { relays: relayView.relays.slice(0, 1) } };
export const SeveralRelays: Story = {
  play: async context => {
    await meta.play(context);
    const canvas = within(context.canvasElement);
    const t = storyTranslator(context.globals.locale);
    await userEvent.click(canvas.getByRole("button", { name: t("settings-relay-remove-label", { name: people.sluggo.name }) }));
    await expect(context.args.onRemove).toHaveBeenCalledWith(people.sluggo.id);
    await userEvent.click(await canvas.findByRole("button", { name: t("settings-relay-remove-cancel") }));
    await expect(context.args.onRemoveCancel).toHaveBeenCalledOnce();
    await userEvent.type(canvas.getByRole("textbox"), people.oona.id);
    await expect(context.args.onAddValueChange).toHaveBeenLastCalledWith(people.oona.id);
    await userEvent.click(canvas.getByRole("button", { name: t("settings-relay-add") }));
    await expect(context.args.onAdd).toHaveBeenCalledOnce();
  },
};
export const AddFieldInvalid: Story = { args: { addValue: "not-a-key", addError: "malformed" } };
export const AddFieldEmpty: Story = { args: { addError: "empty" } };
export const RemoveConfirm: Story = { args: { removeConfirmId: people.sluggo.id } };
export const ToggleOff: Story = { args: { holdsForFriends: false } };
