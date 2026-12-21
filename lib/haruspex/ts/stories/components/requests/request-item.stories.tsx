import { RequestItem } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { requestItems, translateItem } from "./box-fixtures";

const meta = {
  title: "Components/Requests/Request item",
  component: RequestItem,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a generic request row with a status accent bar; the host decides the status, including expiry." } },
    haruspex: {
      flow: "F3",
      previewOnly: true,
      needs: ["peer.requestInbox", "peer.respondToRequest", "peer.requestExpiry", "peer.resendRequest", "peer.relayMarker"],
    },
  },
  args: {
    item: requestItems.incomingPending,
    translate: translateItem,
    onAction: fn(),
  },
} satisfies Meta<typeof RequestItem>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IncomingPending: Story = {
  parameters: { docs: { description: { story: "an incoming request offers accept and decline." } } },
};
export const IncomingRelayed: Story = {
  args: { item: requestItems.incomingRelayed },
  parameters: { docs: { description: { story: "a request that arrived through a relay is marked in the meta line." } } },
};
export const OutgoingSending: Story = {
  args: { item: requestItems.outgoingSending },
  parameters: { docs: { description: { story: "an outgoing request still on its way shows a muted status." } } },
};
export const OutgoingExpired: Story = {
  args: { item: requestItems.outgoingExpired },
  parameters: { docs: { description: { story: "the host marked this 106 day old request expired; it offers resend and dismiss." } } },
};
export const OutgoingFailed: Story = {
  args: { item: requestItems.outgoingFailed },
  parameters: { docs: { description: { story: "a request that could not be delivered offers resend and dismiss." } } },
};
export const Accepted: Story = {
  args: { item: requestItems.accepted },
  parameters: { docs: { description: { story: "an accepted request uses the success accent and can be dismissed." } } },
};
export const Declined: Story = {
  args: { item: requestItems.declined },
  parameters: { docs: { description: { story: "a declined request uses the danger accent and can be dismissed." } } },
};
