import { FriendRow } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { friendRowArgs } from "./fixtures";

const meta = {
  title: "Components/Friends/Friend row",
  component: FriendRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "one friend in the panel list: avatar with presence, name with an optional alias, a one-line bio and an optional relay or hub marker. the whole row opens the friend's details." } },
    haruspex: { flow: "F4", previewOnly: true, needs: ["peer.friendDirectory", "peer.presence", "peer.relayMarker"] },
  },
  args: {
    ...friendRowArgs("sluggo"),
    onSelect: fn(),
  },
  render: args => (
    <div style={{ "max-inline-size": "24rem" }}>
      <FriendRow {...args} />
    </div>
  ),
} satisfies Meta<typeof FriendRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Online: Story = {
  parameters: { docs: { description: { story: "an online friend with no alias or marker." } } },
};
export const OnlineOnPhone: Story = {
  args: { person: people.nancy, presence: "online", onlineOn: "phone" },
  parameters: { haruspex: { flow: "F16", needs: ["peer.devicePresence"], milestone: "DEV1" } },
};
export const OfflineWithAlias: Story = {
  args: friendRowArgs("fritzi"),
  parameters: { docs: { description: { story: "an offline friend; the alias you gave them sits in italics beside their own name." } } },
};
export const Relayed: Story = {
  args: friendRowArgs("butch"),
  parameters: { docs: { description: { story: "a friend reached through a relay carries a relayed marker." } } },
};
export const HubNode: Story = {
  args: friendRowArgs("oona"),
  parameters: { docs: { description: { story: "a hub node carries a hub marker." } } },
};
export const Selected: Story = {
  args: { ...friendRowArgs("irma"), selected: true },
  parameters: { docs: { description: { story: "the row whose details are open is marked current with an accent edge." } } },
};
export const LongBio: Story = {
  args: {
    ...friendRowArgs("rollo"),
    person: { ...people.rollo, description: "here for a chat, a long walk, a borrowed record and whatever else turns up on a slow sunday afternoon" },
  },
  parameters: { docs: { description: { story: "a long bio is cut to one line with an ellipsis." } } },
};
