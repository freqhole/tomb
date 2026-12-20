import { RequestCard, type FriendRequestView, type PersonView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";

const person: PersonView = { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" };
const incoming = { id: "request-1", direction: "incoming", status: "pending", person, introduction: "hello, fritzi suggested we connect.", mutualFriends: ["fritzi", "rollo"] } satisfies FriendRequestView;
const outgoing = { id: "request-2", direction: "outgoing", status: "pending", person } satisfies FriendRequestView;

const meta = {
  title: "Components/Requests/Request card",
  component: RequestCard,
  tags: ["autodocs"],
  args: { request: incoming, onAction: fn() },
  parameters: {
    docs: { description: { component: "shows a request and its supplied outcome. only pending incoming requests expose response actions." } },
    haruspex: { flow: "F3", matrix: [6], needs: ["peer.requestInbox", "peer.requestOutcomes", "peer.profileDisclosure"] },
  },
} satisfies Meta<typeof RequestCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IncomingPending: Story = {
  name: "incoming pending",
  parameters: {
    docs: { description: { story: "an introduction and mutual friends help you decide whether to accept, decline, block or ignore." } },
    haruspex: { flow: "F3", matrix: [6], needs: ["peer.requestInbox", "peer.profileDisclosure", "peer.mutualFriends", "peer.respondToRequest"] },
  },
};
export const IncomingAccepted: Story = {
  name: "incoming accepted",
  args: { request: { ...incoming, status: "accepted" } },
  parameters: { docs: { description: { story: "the request was accepted and no longer needs an action." } } },
};
export const IncomingDeclined: Story = {
  name: "incoming declined",
  args: { request: { ...incoming, status: "declined" } },
  parameters: { docs: { description: { story: "you declined the incoming request." } } },
};
export const IncomingBlocked: Story = {
  name: "incoming blocked",
  args: { request: { ...incoming, status: "blocked" } },
  parameters: { docs: { description: { story: "you blocked the sender from the request." } } },
};
export const IncomingIgnored: Story = {
  name: "incoming ignored",
  args: { request: { ...incoming, status: "ignored" } },
  parameters: { docs: { description: { story: "you dismissed the request without accepting or declining it." } } },
};
export const OutgoingPending: Story = {
  name: "outgoing pending",
  args: { request: outgoing },
  parameters: { docs: { description: { story: "the recipient has not responded yet." } } },
};
export const OutgoingAccepted: Story = {
  name: "outgoing accepted",
  args: { request: { ...outgoing, status: "accepted" } },
  parameters: { docs: { description: { story: "the recipient accepted your request." } } },
};
export const OutgoingDeclined: Story = {
  name: "outgoing declined",
  args: { request: { ...outgoing, status: "declined" } },
  parameters: { docs: { description: { story: "the recipient declined your request." } } },
};
export const OutgoingExpired: Story = {
  name: "outgoing expired",
  args: { request: { ...outgoing, status: "expired" } },
  parameters: {
    docs: { description: { story: "the request expired before a response." } },
    haruspex: { flow: "F3", matrix: [6], needs: ["peer.requestOutcomes", "peer.profileDisclosure", "peer.requestExpiry"] },
  },
};
export const OutgoingQueuedOffline: Story = {
  name: "outgoing queued offline",
  args: { request: { ...outgoing, status: "queued offline" } },
  parameters: {
    docs: { description: { story: "the request is waiting for a connection before it can be sent." } },
    haruspex: { flow: "F3", matrix: [6], needs: ["peer.requestOutcomes", "peer.profileDisclosure", "peer.retry"] },
  },
};
