import { FriendGroupSection, FriendRow } from "@freqhole/haruspex/solid/ui";
import { For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { panelFriends } from "../../_data/cast";
import { friendRowArgs, translateFriendRow, type FriendName } from "./fixtures";

const membersOf = (group: string) => (Object.keys(panelFriends) as FriendName[]).filter(name => panelFriends[name].group === group);

const meta = {
  title: "Components/Friends/Friend group section",
  component: FriendGroupSection,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a collapsible group of friend rows. open state is held by the host; the section only reports toggles." } },
    haruspex: { flow: "F4", previewOnly: true, needs: ["peer.friendGroups"] },
  },
  args: {
    heading: "neighbors",
    count: membersOf("neighbors").length,
    open: true,
    onToggle: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <div style={{ "max-inline-size": "24rem" }}>
        <FriendGroupSection
          {...args}
          onToggle={open => {
            args.onToggle(open);
            updateArgs({ open });
          }}
        >
          <For each={membersOf(args.heading)}>{name => (
            <FriendRow {...friendRowArgs(name)} translate={translateFriendRow} onSelect={fn()} />
          )}</For>
        </FriendGroupSection>
      </div>
    );
  },
} satisfies Meta<typeof FriendGroupSection>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {
  parameters: { docs: { description: { story: "an open group shows its friend rows and a muted count." } } },
};
export const Collapsed: Story = {
  args: { open: false },
  parameters: { docs: { description: { story: "a collapsed group keeps only its heading and count visible." } } },
};
export const HubNodes: Story = {
  args: { heading: "hub nodes", count: membersOf("hub nodes").length, tone: "hub" },
  parameters: { docs: { description: { story: "the hub group gets a warning-colored bar along its edge." } } },
};
