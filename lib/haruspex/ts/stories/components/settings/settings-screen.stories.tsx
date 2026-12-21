import { SettingsScreen } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { confirmationWord, consequences, toggles, translateSettings } from "./fixtures";

const meta = {
  title: "Components/Settings/Settings screen",
  component: SettingsScreen,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "settings grouped into connection, privacy, preferences, backup and the danger zone last." } },
    haruspex: { flow: "settings", previewOnly: true, needs: ["peer.settings", "peer.connectionControl", "peer.backupExport", "peer.destroyIdentity"] },
  },
  args: {
    connection: { status: "online", address: "192.168.1.24:4747" },
    profileVisibility: "friends",
    incomingRequests: "everyone",
    toggles,
    backup: { status: "idle", lastExportLabel: "last exported dec 1, 2026" },
    danger: { confirmOpen: false, typed: "", confirmationWord, consequences },
    translate: translateSettings,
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
    const [, updateArgs] = useArgs();
    return (
      <main>
        <SettingsScreen
          {...args}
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
