import { DeviceApproval, DeviceLink, type DeviceApprovalView, type DeviceLinkView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { approval, linkChallenge, linkCode, linkWords } from "./fixtures";

const meta = {
  title: "Components/Devices/Link and inbox approval",
  component: DeviceLink,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F14 / F16", previewOnly: true, needs: ["peer.deviceLink"] } },
  args: { model: linkCode, approval, onRetry: fn(), onConfirm: fn(), onAction: fn() },
  render: args => (
    <Stage ariaLabel="device link states">
      <Pane cast="nancy" device="phone"><DeviceLink model={args.model} onRetry={args.onRetry} onConfirm={args.onConfirm} /></Pane>
      <Pane cast="nancy" device="laptop"><DeviceApproval model={args.approval} onAction={args.onAction} /></Pane>
    </Stage>
  ),
} satisfies Meta<{ model: DeviceLinkView; approval: DeviceApprovalView } &
  Pick<Parameters<typeof DeviceLink>[0], "onRetry" | "onConfirm"> & Pick<Parameters<typeof DeviceApproval>[0], "onAction">>;

export default meta;
type Story = StoryObj<typeof meta>;
export const CodeAndQr: Story = {};
export const CompareWords: Story = {
  args: { model: { status: "compare", words: linkWords, expires: linkChallenge.expires } },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(linkWords.join(" "))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "the words match" }));
    await expect(args.onConfirm).toHaveBeenCalledWith(true);
    await userEvent.click(canvas.getByRole("button", { name: "stop" }));
    await expect(args.onConfirm).toHaveBeenCalledWith(false);
  },
};
export const StoppedRefused: Story = { args: { model: { status: "stopped", reason: "refused" } } };
export const StoppedNeverConnected: Story = { args: { model: { status: "stopped", reason: "never_connected" } } };
export const Waiting: Story = { args: { model: { ...linkCode, status: "waiting" } } };
export const SecurityKey: Story = { args: { model: { ...linkCode, status: "waiting" }, approval: { ...approval, status: "security-key" } } };
export const SecurityKeyFailed: Story = {
  args: { model: { ...linkCode, status: "waiting" }, approval: { ...approval, status: "security-key", error: "the security key could not verify the request." } },
};
export const Approved: Story = { args: { model: { status: "approved" }, approval: { ...approval, status: "approved" } } };
export const Denied: Story = { args: { model: { status: "denied" }, approval: { ...approval, status: "denied" } } };
export const Expired: Story = { args: { model: { status: "expired" }, approval: { ...approval, status: "expired" } } };
export const Failed: Story = { args: { model: { status: "failed", detail: "the other device disconnected before linking finished." }, approval: { ...approval, status: "expired" } } };
