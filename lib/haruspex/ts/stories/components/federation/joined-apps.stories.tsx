import { AppRows, type AppRowView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { freqholeIcon, skeinIcon } from "../../_data/apps/sample-apps";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";

const apps: AppRowView[] = [
  { id: "freqhole", app: "freqhole", icon: freqholeIcon, authority: "sluggo", access: "member" },
  { id: "skein", app: "skein", icon: skeinIcon, authority: "rollo", access: "waiting" },
  { id: "playlistz", app: "playlistz", authority: "fritzi", access: "pending" },
];

const meta = {
  title: "Components/Federation/Apps/Joined apps",
  component: AppRows,
  tags: ["autodocs"],
  parameters: {
    haruspex: { flow: "restore" },
    docs: { description: { component: "the apps nancy is in, as the apps tab lists them. after a restore onto a new device, an app from the backup shows with a quiet \"waiting to confirm\" until its host confirms her; until then it grants nothing." } },
  },
  args: { apps, label: "apps", onOpen: fn() },
  render: args => <div style={{ "max-inline-size": "28rem" }}><AppRows {...args} /></div>,
} satisfies Meta<typeof AppRows>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WaitingAfterRestore: Story = {
  name: "waiting to confirm after a restore",
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const list = within(within(canvasElement).getByRole("list", { name: "apps" }));
    await expect(list.getByText(t("apps-row-joined"))).toBeVisible();
    await expect(list.getByText(t("apps-row-waiting"))).toBeVisible();
    await userEvent.click(list.getByRole("button", { name: t("apps-open-owned", { app: "skein", name: "rollo" }) }));
    await expect(args.onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "skein", access: "waiting" }));
  }),
};
