import { DeviceList, DeviceSyncStatus, PanelPopover, UiI18nProvider, useT, type DeviceListView, type DeviceSyncView, type PanelPopoverProps } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { inState, statesStory } from "../../_support/states";
import { conflictDevices, devices, laptopPane, removedDevices, richDevices } from "./fixtures";

type ListArgs = Parameters<typeof DeviceList>[0] & { sync: DeviceSyncView } & Pick<PanelPopoverProps, "onSelect">;

function MyDevices(args: ListArgs) {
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
}

const meta = {
  title: "Components/Devices/My devices",
  component: DeviceList,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F16", needs: ["peer.deviceSightings"] } },
  args: { model: devices, sync: { status: "up-to-date", lastSync: "today at 2:14 pm" }, onRemove: fn(), onLink: fn(), onSelect: fn() },
  render: MyDevices,
} satisfies Meta<ListArgs>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};

const states = {
  synced: { caption: "this laptop and the phone, up to date.", args: {} },
  "confirm removal": { caption: "removing the phone asks for confirmation.", args: { model: { ...devices, removingId: "phone" } } },
  "only this device": { caption: "no other device is linked yet.", args: { model: { ...devices, devices: devices.devices.slice(0, 1) } } },
  syncing: { caption: "a sync is in progress.", args: { sync: { status: "syncing" } } },
  offline: { caption: "this device is offline.", args: { sync: { status: "offline" } } },
  "sync failed": { caption: "the last sync failed.", args: { sync: { status: "failed", detail: "couldn't reach your phone" } } },
  "device conflict": { caption: "two devices removed each other; the phone shows a conflict.", args: { model: conflictDevices } },
  "rich rows": { caption: "rows with last activity, app and the relays that saw the device.", args: { model: richDevices } },
  "activity without app or sightings": {
    caption: "a device with activity but no app or relay sightings.",
    args: { model: { ...devices, devices: [{ ...richDevices.devices[0], app: null, seenBy: [] }, devices.devices[1]] } },
  },
  "removed, seen again": { caption: "a removed device was seen again; the warning sits under removed devices.", args: { model: removedDevices } },
} satisfies Record<string, { caption: string; args: Partial<ListArgs> }>;

export const States: Story = {
  ...statesStory(states, MyDevices),
  play: autoplay(async ({ canvasElement, args }) => {
    let canvas = inState(canvasElement, "device conflict");
    await expect(canvas.getByText("device conflict")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: /open .*phone/ }));
    await expect(canvas.getByRole("note")).toHaveTextContent("device conflict");
    await userEvent.click(canvas.getByRole("button", { name: /remove .*phone/ }));
    await expect(args.onRemove).toHaveBeenCalledWith("ask", "phone");
    await expect(canvas.getByRole("button", { name: "confirm removal" })).toBeVisible();

    canvas = inState(canvasElement, "rich rows");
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

    canvas = inState(canvasElement, "activity without app or sightings");
    await expect(canvas.getByText(/last active/)).toBeVisible();
    await expect(canvas.getByText(/last seen/)).toBeVisible();
    await expect(canvas.queryByText(/^app /)).not.toBeInTheDocument();
    await expect(canvas.queryByText(/seen by/)).not.toBeInTheDocument();

    canvas = inState(canvasElement, "removed, seen again");
    await expect(canvas.getByRole("alert", { hidden: true })).not.toBeVisible();
    await userEvent.click(canvas.getByText("removed devices"));
    await expect(canvas.getByRole("alert")).toHaveTextContent(/this removed device was seen again/);
    await expect(canvas.getByRole("alert")).toHaveTextContent(/change your passwords and review what this device could access/);
    await expect(canvas.queryByRole("button", { name: /remove .*tablet/ })).not.toBeInTheDocument();
  }),
};
