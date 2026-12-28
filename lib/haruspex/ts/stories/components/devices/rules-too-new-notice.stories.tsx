import { RulesTooNewNotice } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Pane } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";

const meta = {
  title: "Components/Devices/Newer device rules",
  component: RulesTooNewNotice,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F16" } },
  args: { onCheckUpdate: fn() },
  render: args => <Pane cast="nancy" device="laptop"><RulesTooNewNotice {...args} /></Pane>,
} satisfies Meta<typeof RulesTooNewNotice>;

export default meta;
type Story = StoryObj<typeof meta>;
export const UpdateRequired: Story = {
  play: autoplay(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("note")).toHaveTextContent("this identity uses newer device rules than this app understands. update this app to share with it again. nothing is lost.");
    await userEvent.click(canvas.getByRole("button", { name: "check for updates" }));
    await expect(args.onCheckUpdate).toHaveBeenCalledOnce();
  }),
};
