import { DeviceSyncStatus, type DeviceSyncView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { statesStory } from "../../_support/states";

type Args = { model: DeviceSyncView };

const meta = {
  title: "Components/Devices/Sync status",
  component: DeviceSyncStatus,
  args: { model: { status: "up-to-date", lastSync: "today at 2:14 pm" } },
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = statesStory({
  "up to date": { caption: "every device is up to date.", args: {} },
  syncing: { caption: "a sync is in progress.", args: { model: { status: "syncing" } } },
  offline: { caption: "this device is offline.", args: { model: { status: "offline" } } },
  "sync failed": { caption: "the last sync failed.", args: { model: { status: "failed", detail: "couldn't reach your phone" } } },
}, (args: Args) => <DeviceSyncStatus model={args.model} />);
