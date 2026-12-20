import { RequestList, type FriendRequestListViewModel, type PersonView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";

const sluggo: PersonView = { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" };
const fritzi: PersonView = { id: "fritzi", name: "fritzi", initials: "F", tone: "blue", description: "a friend of a friend" };
const model: FriendRequestListViewModel = {
  pendingCount: 1,
  incoming: [{ id: "incoming-1", direction: "incoming", status: "pending", person: sluggo, introduction: "let's connect!", mutualFriends: ["rollo"] }],
  outgoing: [{ id: "outgoing-1", direction: "outgoing", status: "accepted", person: fritzi }],
};

const meta = {
  title: "Components/Requests/Request list",
  component: RequestList,
  tags: ["autodocs"],
  args: { model, onAction: fn() },
  parameters: {
    docs: { description: { component: "puts incoming requests ahead of your outgoing outcomes and shows the supplied pending count." } },
    haruspex: { flow: "F3", matrix: [6], needs: ["peer.requestInbox", "peer.requestOutcomes", "peer.mutualFriends", "peer.respondToRequest", "peer.profileDisclosure"] },
  },
} satisfies Meta<typeof RequestList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IncomingAndOutcomes: Story = {
  name: "incoming and my outcomes",
  parameters: { docs: { description: { story: "the badge counts pending incoming requests, not completed outgoing requests." } } },
};
export const Empty: Story = {
  name: "empty",
  args: { model: { pendingCount: 0, incoming: [], outgoing: [] } },
  parameters: { docs: { description: { story: "when there are no requests or outcomes, the empty state replaces both sections." } } },
};
