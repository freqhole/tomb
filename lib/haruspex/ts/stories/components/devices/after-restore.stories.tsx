import { RestoredLines, SecurityDevicesSection, type SecurityDevicesSectionProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";
import { securityDevices } from "./fixtures";

type Args = {
  history?: { messages: number; threads: number; skipped: number } | null;
  refused?: SecurityDevicesSectionProps["refused"];
  waiting?: boolean;
};

const restored = { ...securityDevices[0], lastActive: null };

const meta = {
  title: "Components/Devices/After a restore",
  parameters: { haruspex: { flow: "restore", needs: ["peer.devices", "peer.backup.importFile"] } },
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<Meta<Args>>;

const states = {
  waiting: { caption: "no other device or friend has agreed to this device yet.", args: { waiting: true } },
  "already used": { caption: "a refusal: the code already set up another device; link from it, or erase.", args: { refused: "already_used" } },
  "no longer works": { caption: "a refusal: the code was removed or replaced; erase this device.", args: { refused: "no_longer_works" } },
  "history skipped": { caption: "conversations that already had messages were skipped.", args: { history: { messages: 214, threads: 9, skipped: 2 } } },
  "history not imported": { caption: "the account was restored, but its history was not imported.", args: { history: null } },
} satisfies Record<string, { caption: string; args: Args }>;

export const States: Story = {
  ...statesStory(states, (args: Args) => <>
    {args.history !== undefined && <RestoredLines history={args.history} />}
    <SecurityDevicesSection devices={[{ ...restored, waiting: args.waiting }, securityDevices[1]]} refused={args.refused}
      onLinkDevice={() => undefined} onRemove={() => undefined} />
  </>),
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    await expect(inState(canvasElement, "waiting").getByText(t("devices-recovery-waiting"))).toBeVisible();
    await expect(inState(canvasElement, "already used").getByRole("alert")).toHaveTextContent(t("first-run-refused-already-used"));
    await expect(inState(canvasElement, "no longer works").getByRole("alert")).toHaveTextContent(t("first-run-refused-no-longer-works"));
    await expect(inState(canvasElement, "history skipped").getByText(t("backup-skipped", { count: 2 }))).toBeVisible();
    await expect(inState(canvasElement, "history not imported").getByRole("alert")).toHaveTextContent(t("first-run-restored-history-failed"));
  }),
};
