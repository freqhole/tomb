import { FriendList, type FriendListViewModel, type FriendView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";

const sluggo: FriendView = { person: people.sluggo, presence: "online", tags: ["neighbors", "record club"] };
const fritzi: FriendView = { person: people.fritzi, presence: "nearby", tags: ["neighbors"] };
const rollo: FriendView = { person: people.rollo, presence: "offline", lastSeen: "yesterday" };
const onlineFirst: FriendListViewModel = {
  groups: [
    { id: "online", heading: "online", friends: [sluggo] },
    { id: "nearby", heading: "nearby", friends: [fritzi] },
    { id: "offline", heading: "offline", friends: [rollo] },
  ],
};

const meta = {
  title: "Components/Friends/Friend list",
  component: FriendList,
  tags: ["autodocs"],
  args: { model: onlineFirst, onAction: fn() },
  parameters: {
    docs: { description: { component: "renders friends in the supplied sections and order without computing presence or changing relationships; groupBy can section by one of the person's tags instead." } },
    haruspex: { flow: "F4", matrix: [6, 9], needs: ["peer.friendDirectory", "peer.profileDisclosure", "peer.presence", "peer.lastSeen", "peer.friendManagement", "peer.friendTags"] },
  },
} satisfies Meta<typeof FriendList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const OnlineFirst: Story = {
  name: "online first",
  parameters: { docs: { description: { story: "the fixture places online friends first, then nearby and offline friends." } } },
};
export const Nearby: Story = {
  name: "nearby",
  args: { model: { groups: [{ id: "nearby", heading: "nearby", friends: [fritzi] }] } },
  parameters: { docs: { description: { story: "a nearby friend has a distinct label and dot." } } },
};
export const Offline: Story = {
  name: "offline and last seen",
  args: { model: { groups: [{ id: "offline", heading: "offline", friends: [rollo] }] } },
  parameters: { docs: { description: { story: "an offline friend can display a supplied last-seen label." } } },
};
export const FriendActions: Story = {
  name: "per-friend actions",
  args: { model: { groups: [{ id: "offline", heading: "offline", friends: [{ ...rollo, alias: "rollo next door" }] }] } },
  parameters: { docs: { description: { story: "the row shows an alias. open actions to see alias, block and remove." } } },
};
export const ByTag: Story = {
  name: "sectioned by a tag",
  args: { groupBy: "neighbors" },
  parameters: { docs: { description: { story: "with a chosen tag, friends with that tag come first and everyone else is listed under other. a friend with several tags is listed once." } } },
};
export const Empty: Story = {
  name: "empty",
  args: { model: { groups: [] } },
  parameters: { docs: { description: { story: "the list explains where accepted requests will appear." } } },
};
