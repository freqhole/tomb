import { AddFriendSheet } from "@freqhole/haruspex/solid/ui";
import { addFriendStateFixtures as fixtures } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";

const meta = {
  title: "Components/Friends/Add friend sheet",
  component: AddFriendSheet,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.profileDisclosure"] } },
  args: {
    model: fixtures.composing,
    onTabChange: fn(),
    onIntroductionChange: fn(),
    onPeerIdChange: fn(),
    onSend: fn(),
    onNextAction: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <main>
        <AddFriendSheet
          {...args}
          onTabChange={tab => {
            args.onTabChange?.(tab);
            updateArgs({ model: { ...args.model, tab } });
          }}
          onIntroductionChange={introduction => {
            args.onIntroductionChange?.(introduction);
            updateArgs({ model: { ...args.model, introduction } });
          }}
          onPeerIdChange={peerId => {
            args.onPeerIdChange?.(peerId);
            updateArgs({ model: { ...args.model, peerId } });
          }}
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
  args: { model: fixtures.sending },
  parameters: { docs: { description: { story: "the request is being sent." } }, haruspex: { flow: "F2", needs: ["peer.addFriend"] } },
};
export const Pending: Story = {
  name: "pending",
  args: { model: fixtures.pending },
  parameters: { docs: { description: { story: "the sent request stays read-only while awaiting a response." } }, haruspex: { flow: "F2", needs: ["peer.addFriend"] } },
};
export const Accepted: Story = {
  name: "accepted",
  args: { model: fixtures.accepted },
  parameters: { docs: { description: { story: "the other person accepted the request." } }, haruspex: { flow: "F2", needs: ["peer.addFriend"] } },
};
export const Declined: Story = {
  name: "declined",
  args: { model: fixtures.declined },
  parameters: { docs: { description: { story: "the other person declined the request." } }, haruspex: { flow: "F2", needs: ["peer.addFriend"] } },
};
export const Expired: Story = {
  name: "expired",
  args: { model: fixtures.expired },
  parameters: { docs: { description: { story: "the request expired." } }, haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.requestExpiry"] } },
};
export const QueuedOffline: Story = {
  name: "queued offline",
  args: { model: fixtures["queued offline"] },
  parameters: { docs: { description: { story: "the request is queued until connectivity returns." } }, haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.retry"] } },
};
