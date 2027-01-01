import { InboxAppCard, VersionNotice } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";
import { people } from "../../_data/cast";

type NoticeArgs = Parameters<typeof VersionNotice>[0] & Pick<Parameters<typeof InboxAppCard>[0], "onAction">;

const meta = {
  title: "Components/Shared/Version notice",
  component: VersionNotice,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F15" } },
  args: { notice: { kind: "deprecated" }, onAction: fn() },
  render: args => (
    <InboxAppCard
      id="record-share" app="record club player" title={`a record from ${people.phil.name}`} detail="side two is my favorite."
      actions={["dismiss"]} onAction={args.onAction}
    ><VersionNotice notice={args.notice} /></InboxAppCard>
  ),
} satisfies Meta<NoticeArgs>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};

const states = {
  "update required": { caption: "the app needs a newer version to open this.", args: { notice: { kind: "update-required", min: "2.0.0" } } },
  "unsupported extension": { caption: "the item uses an extension this app does not know.", args: { notice: { kind: "unsupported-extension", namespace: "records.playback" } } },
  supported: { caption: "a supported item shows no notice.", args: { notice: { kind: "ok" } } },
} satisfies Record<string, { caption: string; args: Partial<NoticeArgs> }>;

export const States: Story = statesStory(states, (args: NoticeArgs) => meta.render(args));
