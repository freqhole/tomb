import { DeviceList, DeviceSyncStatus, PanelPopover, UiI18nProvider, useT, type DeviceListView, type DeviceSyncView, type PanelPopoverProps } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { conflictDevices, devices, laptopPane, removedDevices, richDevices } from "./fixtures";

const meta = {
  title: "Components/Devices/My devices",
  component: DeviceList,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F16", previewOnly: true, needs: ["peer.deviceSightings"] } },
  args: { model: devices, sync: { status: "up-to-date", lastSync: "today at 2:14 pm" }, onRemove: fn(), onLink: fn(), onSelect: fn() },
  render: args => {
    const t = useT();
    const [model, setModel] = createSignal<DeviceListView>(args.model);
    return (
      <PanelPopover ariaLabel={laptopPane} tabs={[{ id: "settings", label: t("devices-my-devices") }]} selected="settings" onSelect={args.onSelect}>
        <UiI18nProvider translate={t} locale="en-US" timeZone="America/New_York" now={() => Date.parse("2026-12-22T17:00:00Z")}>
          <DeviceList model={model()} onLink={args.onLink} onRemove={(action, id) => {
            args.onRemove(action, id);
            setModel(view => ({
              ...view, removingId: action === "ask" ? id : undefined,
              devices: action === "confirm" ? view.devices.filter(device => device.id !== id) : view.devices,
            }));
          }} />
        </UiI18nProvider>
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
export const DeviceConflict: Story = {
  args: { model: conflictDevices },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("device conflict")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: /open .*phone/ }));
    await expect(canvas.getByRole("note")).toHaveTextContent("device conflict");
    await userEvent.click(canvas.getByRole("button", { name: /remove .*phone/ }));
    await expect(args.onRemove).toHaveBeenCalledWith("ask", "phone");
    await expect(canvas.getByRole("button", { name: "confirm removal" })).toBeVisible();
  },
};
export const RichRows: Story = {
  args: { model: richDevices },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByText(/last active/)).toHaveLength(2);
    await expect(canvas.getByText("not seen yet")).toBeVisible();
    await expect(canvas.queryByText(/seen by/)).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: /open .*phone/ }));
    await expect(canvas.getByText(/app .*skein/)).toBeVisible();
    const summary = canvas.getByText(/seen by .*4.* relays, most recently/);
    await expect(summary).toHaveTextContent("9 minutes ago");
    await userEvent.click(summary);
    await expect(canvas.getByText(/garden relay/)).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "back to devices" }));
    await expect(canvas.getByRole("button", { name: /open .*phone/ })).toHaveFocus();
  },
};
export const ActivityWithoutAppOrSightings: Story = {
  args: { model: { ...devices, devices: [{ ...richDevices.devices[0], app: null, seenBy: [] }, devices.devices[1]] } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/last active/)).toBeVisible();
    await expect(canvas.getByText(/last seen/)).toBeVisible();
    await expect(canvas.queryByText(/^app /)).not.toBeInTheDocument();
    await expect(canvas.queryByText(/seen by/)).not.toBeInTheDocument();
  },
};
export const RemovedSeenAgain: Story = {
  args: { model: removedDevices },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("alert", { hidden: true })).not.toBeVisible();
    await userEvent.click(canvas.getByText("removed devices"));
    await expect(canvas.getByRole("alert")).toHaveTextContent(/this removed device was seen again/);
    await expect(canvas.getByRole("alert")).toHaveTextContent(/change your passwords and review what this device could access/);
    await expect(canvas.queryByRole("button", { name: /remove .*tablet/ })).not.toBeInTheDocument();
  },
};
