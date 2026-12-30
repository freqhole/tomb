import { BackupSettings } from "@freqhole/haruspex/solid/ui";
import type { PeerBackup } from "@freqhole/haruspex/peer";
import { castKey } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";

const status = { state: "on", hub: castKey("rollo"), lastOkAt: null, seq: 1, generation: 1, pending: false, reason: null } as const;
const unavailable = async () => ({ ok: false, reason: "failed", detail: "not available in this example" } as const);
const usage = { hub: status.hub, used: 1200, allowed: 4000, datasets: [{ name: "friends", bytes: 400 }, { name: "messages", bytes: 800 }] };
const backup: PeerBackup = {
  status: async () => ({ ok: true, value: status }), enable: unavailable, disable: unavailable, rotate: unavailable,
  restore: unavailable, usage: async () => ({ ok: true, value: { hubs: [usage] } }), exportFile: unavailable,
};

const meta = {
  title: "Components/Settings/Backup usage",
  parameters: { haruspex: { flow: "settings", needs: ["peer.backup.usage"] } },
  render: () => <BackupSettings backup={backup} hubName={() => "rollo"} />,
} satisfies Meta;
export default meta;

export const UsageAndDatasets: StoryObj<typeof meta> = {
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const progress = await canvas.findByRole("progressbar");
    await expect(progress).toHaveAttribute("value", "1200");
    await expect(progress).toHaveAttribute("max", "4000");
    await userEvent.click(canvas.getByRole("button", { name: t("backup-datasets-open") }));
    await expect(canvas.getByRole("heading", { name: t("backup-datasets-title") })).toBeVisible();
    const [friends, messages] = canvas.getAllByRole("listitem");
    await expect(friends).toHaveTextContent(/friends.*400/);
    await expect(messages).toHaveTextContent(/messages.*800/);
    await userEvent.click(canvas.getByRole("button", { name: t("backup-datasets-back") }));
    await expect(canvas.getByRole("progressbar")).toBeVisible();
  }),
};
