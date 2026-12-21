import { InboxAppCard, VersionNotice } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";

const meta = {
  title: "Components/Policy/Version notice",
  component: VersionNotice,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F15", previewOnly: true, needs: ["peer.versionPolicy"], milestone: "EX1" } },
  args: { notice: { kind: "deprecated" }, onAction: fn() },
  render: args => (
    <InboxAppCard
      id="record-share" app="record club player" title={`a record from ${people.phil.name}`} detail="side two is my favorite."
      actions={["dismiss"]} onAction={args.onAction}
    ><VersionNotice notice={args.notice} /></InboxAppCard>
  ),
} satisfies Meta<Parameters<typeof VersionNotice>[0] & Pick<Parameters<typeof InboxAppCard>[0], "onAction">>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Older: Story = {};
export const UpdateRequired: Story = { args: { notice: { kind: "update-required", min: "2.0.0" } } };
export const UnsupportedExtension: Story = {
  args: { notice: { kind: "unsupported-extension", namespace: "records.playback" } },
  parameters: { haruspex: { needs: ["peer.extensionSupport"] } },
};
export const Supported: Story = {
  args: { notice: { kind: "ok" } },
  parameters: { haruspex: { needs: [] } },
};
