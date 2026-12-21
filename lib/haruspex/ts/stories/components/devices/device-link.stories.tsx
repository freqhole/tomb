import { DeviceApproval, DeviceLink, type DeviceApprovalView, type DeviceLinkView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { approval, laptopPane, linkCode, phonePane } from "./fixtures";

const meta = {
  title: "Components/Devices/Link and inbox approval",
  component: DeviceLink,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F14 / F16", previewOnly: true, needs: ["peer.deviceLink"], milestone: "DEV1" } },
  args: { model: linkCode, approval, onRetry: fn(), onAction: fn() },
  render: args => (
    <Stage ariaLabel="device link states">
      <Pane name={phonePane}><DeviceLink model={args.model} onRetry={args.onRetry} /></Pane>
      <Pane name={laptopPane}><DeviceApproval model={args.approval} onAction={args.onAction} /></Pane>
    </Stage>
  ),
} satisfies Meta<{ model: DeviceLinkView; approval: DeviceApprovalView } &
  Pick<Parameters<typeof DeviceLink>[0], "onRetry"> & Pick<Parameters<typeof DeviceApproval>[0], "onAction">>;

export default meta;
type Story = StoryObj<typeof meta>;
export const CodeAndQr: Story = {};
export const Waiting: Story = { args: { model: { ...linkCode, status: "waiting" } } };
export const SecurityKey: Story = { args: { model: { ...linkCode, status: "waiting" }, approval: { ...approval, status: "security-key" } } };
export const SecurityKeyFailed: Story = {
  args: { model: { ...linkCode, status: "waiting" }, approval: { ...approval, status: "security-key", error: "the security key could not verify the request." } },
};
export const Approved: Story = { args: { model: { status: "approved" }, approval: { ...approval, status: "approved" } } };
export const Denied: Story = { args: { model: { status: "denied" }, approval: { ...approval, status: "denied" } } };
export const Expired: Story = { args: { model: { status: "expired" }, approval: { ...approval, status: "expired" } } };
export const Failed: Story = { args: { model: { status: "failed", detail: "the other device disconnected before linking finished." }, approval: { ...approval, status: "expired" } } };
