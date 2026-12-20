import { FriendList, type FriendListViewModel, type FriendView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";

const sluggo: FriendView = { person: { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" }, presence: "online" };
const fritzi: FriendView = { person: { id: "fritzi", name: "fritzi", initials: "F", tone: "blue", description: "a friend of a friend" }, presence: "nearby" };
const rollo: FriendView = { person: { id: "rollo", name: "rollo", initials: "R", tone: "green", description: "here for a chat" }, presence: "offline", lastSeen: "yesterday" };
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
    docs: { description: { component: "renders already-grouped friends in supplied order without computing presence or changing relationships." } },
    haruspex: { flow: "F4", matrix: [6, 9], needs: ["peer.friendDirectory", "peer.profileDisclosure", "peer.presence", "peer.lastSeen", "peer.friendManagement"] },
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
  args: { model: { groups: [{ id: "offline", heading: "offline", friends: [{ ...rollo, alias: "rollo next door", muted: true }] }] } },
  parameters: { docs: { description: { story: "the row shows an alias and muted status. open actions to see alias, mute, block and remove." } } },
};
export const Empty: Story = {
  name: "empty",
  args: { model: { groups: [] } },
  parameters: { docs: { description: { story: "the list explains where accepted requests will appear." } } },
};
