import { DeviceApproval, DeviceLink, type DeviceApprovalView, type DeviceLinkView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";
import { inState, statesStory } from "../../_support/states";
import { approval, linkChallenge, linkCode, linkWords } from "./fixtures";

type LinkArgs = {
  model: DeviceLinkView;
  approval: DeviceApprovalView;
  onRetry: () => void;
  onConfirm: (ok: boolean) => void;
  onAction: (action: "approve" | "deny" | "security-key") => void;
};

const LinkStage = (args: LinkArgs) => (
  <Stage ariaLabel="device link states">
    <Pane cast="nancy" device="phone"><DeviceLink model={args.model} onRetry={args.onRetry} onConfirm={args.onConfirm} /></Pane>
    <Pane cast="nancy" device="laptop"><DeviceApproval model={args.approval} onAction={args.onAction} /></Pane>
  </Stage>
);

const meta = {
  title: "Components/Devices/Link and inbox approval",
  component: DeviceLink,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F14 / F16" } },
  args: { model: linkCode, approval, onRetry: fn(), onConfirm: fn(), onAction: fn() },
  render: LinkStage,
} satisfies Meta<LinkArgs>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};

const waiting = { ...linkCode, status: "waiting" } as const;
const states = {
  "code and QR": { caption: "the phone shows a code and QR; the laptop inbox asks to approve.", args: {} },
  "compare words": { caption: "both devices show the same words to compare.", args: { model: { status: "compare", words: linkWords, expires: linkChallenge.expires } } },
  "stopped, refused": { caption: "the other device refused the link.", args: { model: { status: "stopped", reason: "refused" } } },
  "stopped, never connected": { caption: "the other device never connected.", args: { model: { status: "stopped", reason: "never_connected" } } },
  waiting: { caption: "the phone waits for the laptop to approve.", args: { model: waiting } },
  "security key": { caption: "the laptop asks for a security key before approving.", args: { model: waiting, approval: { ...approval, status: "security-key" } } },
  "security key failed": {
    caption: "the security key could not verify the request.",
    args: { model: waiting, approval: { ...approval, status: "security-key", error: "the security key could not verify the request." } },
  },
  approved: { caption: "the link is approved on both devices.", args: { model: { status: "approved" }, approval: { ...approval, status: "approved" } } },
  denied: { caption: "the laptop denied the link.", args: { model: { status: "denied" }, approval: { ...approval, status: "denied" } } },
  expired: { caption: "the request expired before anyone answered.", args: { model: { status: "expired" }, approval: { ...approval, status: "expired" } } },
  failed: {
    caption: "the other device disconnected before linking finished.",
    args: { model: { status: "failed", detail: "the other device disconnected before linking finished." }, approval: { ...approval, status: "expired" } },
  },
} satisfies Record<string, { caption: string; args: Partial<LinkArgs> }>;

export const States: Story = {
  ...statesStory(states, LinkStage),
  play: autoplay(async ({ canvasElement, args }) => {
    const canvas = inState(canvasElement, "compare words");
    await expect(canvas.getByText(linkWords.join(" "))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "the words match" }));
    await expect(args.onConfirm).toHaveBeenCalledWith(true);
    await userEvent.click(canvas.getByRole("button", { name: "stop" }));
    await expect(args.onConfirm).toHaveBeenCalledWith(false);
  }),
};
