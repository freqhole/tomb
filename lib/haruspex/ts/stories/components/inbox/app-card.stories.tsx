import { InboxAppCard } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { canvasInvitation, musicShare, opaqueItem, translateActions } from "./fixtures";

const meta = {
  title: "Components/Inbox/App card",
  component: InboxAppCard,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the host supplies badge, summary and available actions; the card never looks inside an app payload. buttons only log fixture actions." } },
    haruspex: { flow: "F7", previewOnly: true, needs: ["inbox.crossAppDelivery", "inbox.opaqueActions"] },
  },
  args: { ...musicShare, translate: translateActions, onAction: fn() },
} satisfies Meta<typeof InboxAppCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const MusicShare: Story = { name: "music share" };
export const CanvasInvitation: Story = { name: "canvas invitation", args: canvasInvitation };
export const Opaque: Story = {
  name: "unknown app kind",
  args: opaqueItem,
  parameters: { docs: { description: { story: "a generic summary with fixture-only actions supplied by the host, without opening the unknown payload." } } },
};
export const ReadOnly: Story = {
  name: "read only",
  args: { actions: [] },
  parameters: { haruspex: { needs: ["inbox.crossAppDelivery"] } },
};
