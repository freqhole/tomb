import { DeviceList, DeviceSyncStatus, PanelPopover, type DeviceListView, type DeviceSyncView, type PanelPopoverProps } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { devices, laptopPane } from "./fixtures";

const meta = {
  title: "Components/Devices/My devices",
  component: DeviceList,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F16", previewOnly: true, needs: ["peer.devices", "peer.deviceSync", "peer.deviceLink"], milestone: "DEV1" } },
  args: { model: devices, sync: { status: "up-to-date", lastSync: "today at 2:14 pm" }, onRemove: fn(), onLink: fn(), onSelect: fn() },
  render: args => {
    const [model, setModel] = createSignal<DeviceListView>(args.model);
    return (
      <PanelPopover ariaLabel={`${laptopPane} settings`} tabs={[{ id: "settings", label: "settings" }]} selected="settings" onSelect={args.onSelect}>
        <DeviceList model={model()} onLink={args.onLink} onRemove={(action, id) => {
          args.onRemove(action, id);
          setModel(view => ({
            ...view, removingId: action === "ask" ? id : undefined,
            devices: action === "confirm" ? view.devices.filter(device => device.id !== id) : view.devices,
          }));
        }} />
        <DeviceSyncStatus model={args.sync} />
      </PanelPopover>
    );
  },
} satisfies Meta<Parameters<typeof DeviceList>[0] & { sync: DeviceSyncView } & Pick<PanelPopoverProps, "onSelect">>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Synced: Story = {};
export const ConfirmRemoval: Story = { args: { model: { ...devices, removingId: "phone" } } };
export const OnlyThisDevice: Story = { args: { model: { ...devices, devices: devices.devices.slice(0, 1) } } };
export const Syncing: Story = { args: { sync: { status: "syncing" } } };
export const Offline: Story = { args: { sync: { status: "offline" } } };
export const SyncFailed: Story = { args: { sync: { status: "failed", detail: "couldn't reach your phone" } } };
