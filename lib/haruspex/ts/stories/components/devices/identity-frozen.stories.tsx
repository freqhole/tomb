import { IdentityFrozen } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Pane } from "../../_stage/stage";
import { frozenIdentity } from "./fixtures";

const meta = {
  title: "Components/Devices/Frozen identity",
  component: IdentityFrozen,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F16", previewOnly: true, needs: ["peer.devices"] } },
  args: { model: frozenIdentity, onRecover: fn(), onDetails: fn() },
  render: args => <Pane cast="nancy" device="phone"><IdentityFrozen {...args} /></Pane>,
} satisfies Meta<typeof IdentityFrozen>;

export default meta;
type Story = StoryObj<typeof meta>;
export const DetailsClosed: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "your identity is frozen" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "learn what happened" })).toHaveAttribute("aria-expanded", "false");
    await expect(canvas.queryByRole("list")).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: "recover with my recovery code" }));
    await expect(args.onRecover).toHaveBeenCalledOnce();
  },
};
export const DetailsOpen: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const details = canvas.getByRole("button", { name: "learn what happened" });
    await userEvent.click(details);
    await expect(args.onDetails).toHaveBeenCalledOnce();
    await expect(details).toHaveAttribute("aria-expanded", "true");
    await expect(canvas.getAllByRole("listitem")).toHaveLength(2);
  },
};
