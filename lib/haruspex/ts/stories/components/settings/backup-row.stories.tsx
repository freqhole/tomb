import { BackupRow } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { translateBackup } from "./fixtures";

const meta = {
  title: "Components/Settings/Backup row",
  component: BackupRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "explains the identity backup and offers an export button with a status line." } },
    haruspex: { flow: "settings", previewOnly: true, needs: ["peer.backupExport"] },
  },
  args: {
    status: "idle",
    lastExportLabel: "last exported dec 1, 2026",
    translate: translateBackup,
    onExport: fn(),
  },
} satisfies Meta<typeof BackupRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Idle: Story = {
  parameters: { docs: { description: { story: "ready to export, with the last export date." } } },
};
export const Exporting: Story = {
  args: { status: "exporting" },
  parameters: { docs: { description: { story: "the button is disabled while the export runs." } } },
};
export const Exported: Story = {
  args: { status: "exported", lastExportLabel: "last exported just now" },
  parameters: { docs: { description: { story: "the status line confirms the export." } } },
};
export const Failed: Story = {
  args: { status: "failed" },
  parameters: { docs: { description: { story: "the status line reports a failed export and the button stays available to retry." } } },
};
