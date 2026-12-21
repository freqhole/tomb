import { IdentityMove } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { moveSummary } from "./fixtures";

const meta = {
  title: "Components/Devices/Link an identity",
  component: IdentityMove,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F17", previewOnly: true, needs: ["peer.identityMove"], milestone: "DEV2" } },
  args: { model: { ...moveSummary, side: "source", status: "review" }, onDecision: fn() },
} satisfies Meta<typeof IdentityMove>;

export default meta;
type Story = StoryObj<typeof meta>;
export const ReviewOnPhone: Story = {};
export const ReviewOnLaptop: Story = { args: { model: { ...moveSummary, side: "destination", status: "review" } } };
export const Waiting: Story = { args: { model: { ...moveSummary, side: "source", status: "waiting" } } };
export const Linked: Story = { args: { model: { ...moveSummary, side: "source", status: "linked" } } };
export const Declined: Story = { args: { model: { ...moveSummary, side: "source", status: "declined" } } };
