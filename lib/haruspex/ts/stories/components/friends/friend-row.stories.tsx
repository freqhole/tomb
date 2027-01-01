import { FriendRow, type FriendRowProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { statesStory } from "../../_support/states";
import { friendRowArgs } from "./fixtures";

const meta = {
  title: "Components/Friends/Friend row",
  component: FriendRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "one friend in the panel list: avatar with presence, name with an optional alias, a one-line bio and an optional relay or hub marker. the whole row opens the friend's details." } },
    haruspex: { flow: "F4", needs: ["peer.relayMarker", "peer.devicePresence"] },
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

export const Default: Story = {};

const states = {
  online: { caption: "an online friend with no alias or marker.", args: {} },
  "online on phone": { caption: "an online friend shows which device they are on.", args: { person: people.nancy, presence: "online", onlineOn: "phone" } },
  "offline with alias": { caption: "an offline friend; the alias you gave them sits in italics beside their own name.", args: friendRowArgs("fritzi") },
  relayed: { caption: "a friend reached through a relay carries a relayed marker.", args: friendRowArgs("butch") },
  "hub node": { caption: "a hub node carries a hub marker.", args: friendRowArgs("oona") },
  selected: { caption: "the row whose details are open is marked current with an accent edge.", args: { ...friendRowArgs("irma"), selected: true } },
  "long bio": {
    caption: "a long bio is cut to one line with an ellipsis.",
    args: {
      ...friendRowArgs("rollo"),
      person: { ...people.rollo, description: "here for a chat, a long walk, a borrowed record and whatever else turns up on a slow sunday afternoon" },
    },
  },
} satisfies Record<string, { caption: string; args: Partial<FriendRowProps> }>;

export const States: Story = statesStory(states, (args: FriendRowProps) => (
  <div style={{ "max-inline-size": "24rem" }}>
    <FriendRow {...args} />
  </div>
));
