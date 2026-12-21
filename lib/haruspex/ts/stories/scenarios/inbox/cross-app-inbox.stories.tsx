import { HxInboxPanel, InboxAppCard, type HxInboxPanelProps, type InboxAppCardProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { mixedInbox, musicShare, opaqueItem } from "../../components/inbox/fixtures";

interface CrossAppInboxArgs {
  "nancy.inbox.onAction": NonNullable<HxInboxPanelProps["onAction"]>;
  "sluggo.music.onAction": NonNullable<InboxAppCardProps["onAction"]>;
  "fritzi.opaque.onAction": NonNullable<InboxAppCardProps["onAction"]>;
}

const meta = {
  title: "Scenarios/Inbox/Cross-app inbox",
  parameters: {
    docs: { description: { story: "nancy's inbox leaves the unknown kind inert. the other panes show a music share and an opaque card with actions supplied by a fixture host. clicks only log actions." } },
    haruspex: { flow: "F7", previewOnly: true, needs: ["inbox.crossAppDelivery", "inbox.opaqueActions"] },
  },
  args: {
    "nancy.inbox.onAction": fn(),
    "sluggo.music.onAction": fn(),
    "fritzi.opaque.onAction": fn(),
  },
  render: args => (
    <Stage ariaLabel="inbox and cross-app card examples">
      <Pane cast="nancy" name="nancy · mixed inbox">
        <HxInboxPanel input={mixedInbox} initialTab="shares" onAction={args["nancy.inbox.onAction"]} />
      </Pane>
      <Pane cast="sluggo" name="sluggo · music share">
        <InboxAppCard {...musicShare} onAction={args["sluggo.music.onAction"]} />
      </Pane>
      <Pane cast="fritzi" name="aunt fritzi · unknown app kind">
        <InboxAppCard {...opaqueItem} onAction={args["fritzi.opaque.onAction"]} />
      </Pane>
    </Stage>
  ),
} satisfies Meta<CrossAppInboxArgs>;

export default meta;
export const Static: StoryObj<typeof meta> = { name: "mixed inbox and app previews" };
