import { InboxAppCard, type InboxAppCardProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";
import { canvasInvitation, musicShare, opaqueItem } from "./fixtures";

const meta = {
  title: "Components/Inbox/App card",
  component: InboxAppCard,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the host supplies badge, summary and available actions; the card never looks inside an app payload. buttons only log fixture actions." } },
    haruspex: { flow: "F7", needs: ["inbox.crossAppDelivery"] },
  },
  args: { ...musicShare, onAction: fn() },
} satisfies Meta<typeof InboxAppCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  "music share": { caption: "a playlist shared from the music app.", args: {} },
  "canvas invitation": { caption: "an invitation to collaborate on a canvas.", args: canvasInvitation },
  "unknown app kind": { caption: "a generic summary with fixture-only actions supplied by the host, without opening the unknown payload.", args: opaqueItem },
  "read only": { caption: "without actions the card only shows the summary.", args: { actions: [] } },
} satisfies Record<string, { caption: string; args: Partial<InboxAppCardProps> }>;

export const States: Story = statesStory(states, (args: InboxAppCardProps) => <InboxAppCard {...args} />);
