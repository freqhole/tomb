import { BackupRow, type BackupRowProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";

const meta = {
  title: "Components/Settings/Backup row",
  component: BackupRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "explains the identity backup and offers an export button with a status line." } },
    haruspex: { flow: "settings", needs: ["peer.backupExport"] },
  },
  args: {
    status: "idle",
    lastExportLabel: "last exported dec 1, 2026",
    onExport: fn(),
  },
} satisfies Meta<typeof BackupRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  idle: { caption: "ready to export, with the last export date.", args: {} },
  exporting: { caption: "the button is disabled while the export runs.", args: { status: "exporting" } },
  exported: { caption: "the status line confirms the export.", args: { status: "exported", lastExportLabel: "last exported just now" } },
  failed: { caption: "the status line reports a failed export and the button stays available to retry.", args: { status: "failed" } },
} satisfies Record<string, { caption: string; args: Partial<BackupRowProps> }>;

export const States: Story = statesStory(states, (args: BackupRowProps) => <BackupRow {...args} />);
