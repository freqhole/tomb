import { SettingsScreen, useT } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { expect, fn, userEvent, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";
import { confirmationWord, consequences, relayView, settingsToggles } from "./fixtures";

const meta = {
  title: "Components/Settings/Settings screen",
  component: SettingsScreen,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "settings grouped into connection, privacy, relays, preferences, backup and the danger zone last." } },
    haruspex: { flow: "settings", previewOnly: true, needs: ["peer.settings", "peer.connectionControl", "peer.backupExport", "peer.destroyIdentity", "peer.relayPolicy", "peer.relayList"] },
  },
  args: {
    connection: { status: "online", address: "192.168.1.24:4747" },
    profileVisibility: "friends",
    incomingRequests: "everyone",
    toggles: settingsToggles(),
    backup: { status: "idle" },
    danger: { confirmOpen: false, typed: "", confirmationWord, consequences },
    onStart: fn(),
    onStop: fn(),
    onProfileVisibilityChange: fn(),
    onIncomingRequestsChange: fn(),
    onToggle: fn(),
    onExport: fn(),
    onRequestDestroy: fn(),
    onTypedChange: fn(),
    onConfirmDestroy: fn(),
    onCancelDestroy: fn(),
  },
  render: args => {
    const t = useT();
    const [, updateArgs] = useArgs();
    const [reachability, setReachability] = createSignal(args.reachability?.value ?? "friends");
    const [presenceAudience, setPresenceAudience] = createSignal(args.presenceAudience?.value ?? "friends");
    return (
      <main>
        <SettingsScreen
          {...args}
          backup={{ lastExportLabel: t("settings-backup-last-export", { date: "dec 1, 2026" }), ...args.backup }}
          toggles={settingsToggles(t).map(toggle => ({
            ...toggle, checked: args.toggles.find(value => value.id === toggle.id)?.checked ?? toggle.checked,
          }))}
          reachability={args.reachability && {
            ...args.reachability,
            value: reachability(),
            onChange: value => {
              args.reachability?.onChange(value);
              setReachability(value);
            },
          }}
          presenceAudience={args.presenceAudience && {
            ...args.presenceAudience,
            value: presenceAudience(),
            onChange: value => {
              args.presenceAudience?.onChange(value);
              setPresenceAudience(value);
            },
          }}
          onProfileVisibilityChange={value => {
            args.onProfileVisibilityChange(value);
            updateArgs({ profileVisibility: value });
          }}
          onIncomingRequestsChange={value => {
            args.onIncomingRequestsChange(value);
            updateArgs({ incomingRequests: value });
          }}
          onToggle={(id, checked) => {
            args.onToggle(id, checked);
            updateArgs({ toggles: args.toggles.map(toggle => toggle.id === id ? { ...toggle, checked } : toggle) });
          }}
          onRequestDestroy={() => {
            args.onRequestDestroy();
            updateArgs({ danger: { ...args.danger, confirmOpen: true } });
          }}
          onTypedChange={typed => {
            args.onTypedChange(typed);
            updateArgs({ danger: { ...args.danger, typed } });
          }}
          onCancelDestroy={() => {
            args.onCancelDestroy();
            updateArgs({ danger: { ...args.danger, confirmOpen: false, typed: "" } });
          }}
        />
      </main>
    );
  },
} satisfies Meta<typeof SettingsScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "every group at rest; choices and switches respond in the preview." } } },
};
export const ConfirmingDestroy: Story = {
  args: { danger: { confirmOpen: true, typed: "", confirmationWord, consequences } },
  parameters: { docs: { description: { story: "the danger zone has opened its typed confirmation sheet." } } },
};
export const NetworkSettings: Story = {
  args: {
    reachability: { value: "friends", relayCount: 0, onChange: fn() },
    presenceAudience: { value: "friends", onChange: fn() },
    relays: {
      ...relayView, relays: [], addValue: "",
      onHoldsForFriendsChange: fn(), onAddValueChange: fn(), onAdd: fn(),
      onRemove: fn(), onRemoveConfirm: fn(), onRemoveCancel: fn(),
    },
  },
  play: async ({ canvasElement, args, globals }) => {
    const canvas = within(canvasElement);
    const t = storyTranslator(globals.locale);
    const reachability = within(canvas.getByRole("radiogroup", { name: t("settings-reachability-heading") }));
    await userEvent.click(reachability.getByRole("radio", { name: t("settings-reachability-nobody") }));
    await expect(args.reachability?.onChange).toHaveBeenCalledWith("nobody");
    await expect(await canvas.findByRole("note")).toHaveTextContent(t("settings-reachability-no-relays"));
    await expect(canvas.getByText(t("settings-relay-empty"))).toBeVisible();
  },
};
