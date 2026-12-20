import { AddFriendSheet, type AddFriendViewModel } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";

const composing: AddFriendViewModel = {
  state: "composing",
  tab: "link",
  person: { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" },
  introduction: "",
  peerId: "",
  status: "composing",
  detail: "review what sluggo shared before sending.",
};

const meta = {
  title: "Components/Add a friend",
  component: AddFriendSheet,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.profileDisclosure"] } },
  args: { model: composing },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <main>
        <AddFriendSheet
          {...args}
          onTabChange={tab => updateArgs({ model: { ...args.model, tab } })}
          onIntroductionChange={introduction => updateArgs({ model: { ...args.model, introduction } })}
          onPeerIdChange={peerId => updateArgs({ model: { ...args.model, peerId } })}
        />
      </main>
    );
  },
} satisfies Meta<typeof AddFriendSheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Composing: Story = {
  name: "composing",
  parameters: { docs: { description: { story: "review the disclosed profile and add an optional introduction." } }, haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.profileDisclosure"] } },
};
export const Sending: Story = {
  name: "sending",
  args: { model: { ...composing, state: "sending", status: "sending", detail: "sending your request." } },
  parameters: { docs: { description: { story: "the request is being sent." } }, haruspex: { flow: "F2", needs: ["peer.addFriend"] } },
};
export const Pending: Story = {
  name: "pending",
  args: { model: { ...composing, state: "pending", status: "pending", detail: "waiting for a response." } },
  parameters: { docs: { description: { story: "the request is awaiting a response." } }, haruspex: { flow: "F2", needs: ["peer.addFriend"] } },
};
export const Accepted: Story = {
  name: "accepted",
  args: { model: { ...composing, state: "accepted", status: "accepted", detail: "you are now friends." } },
  parameters: { docs: { description: { story: "the other person accepted the request." } }, haruspex: { flow: "F2", needs: ["peer.addFriend"] } },
};
export const Declined: Story = {
  name: "declined",
  args: { model: { ...composing, state: "declined", status: "declined", detail: "the request was declined." } },
  parameters: { docs: { description: { story: "the other person declined the request." } }, haruspex: { flow: "F2", needs: ["peer.addFriend"] } },
};
export const Expired: Story = {
  name: "expired",
  args: { model: { ...composing, state: "expired", status: "expired", detail: "the request expired before a response." } },
  parameters: { docs: { description: { story: "the request expired." } }, haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.requestExpiry"] } },
};
export const QueuedOffline: Story = {
  name: "queued offline",
  args: { model: { ...composing, state: "queued offline", status: "queued offline", detail: "the request is waiting for a connection." } },
  parameters: { docs: { description: { story: "the request is queued until connectivity returns." } }, haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.retry"] } },
};
