import { addFriendStage } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { StaticStage } from "./_stage/StaticStage";

const meta = {
  title: "Scenarios/Add a friend (static stage)",
  component: StaticStage,
  parameters: {
    haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.profileDisclosure", "peer.retry"] },
    docs: { description: { story: "three fixture-driven panes; no peers or requests are running." } },
  },
  args: addFriendStage,
} satisfies Meta<typeof StaticStage>;
export default meta;
export const Static: StoryObj<typeof meta> = { name: "static stage" };
