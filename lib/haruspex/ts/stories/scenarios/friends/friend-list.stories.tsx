import { FriendList, type FriendListProps } from "@freqhole/haruspex/solid/ui";
import { friendListStage } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";

interface FriendListScenarioArgs {
  nancy: FriendListProps["model"];
  sluggo: FriendListProps["model"];
  fritzi: FriendListProps["model"];
  "nancy.friends.onAction": FriendListProps["onAction"];
  "sluggo.friends.onAction": FriendListProps["onAction"];
  "fritzi.friends.onAction": FriendListProps["onAction"];
}

const meta = {
  title: "Scenarios/Friends/Friend list",
  parameters: {
    docs: { description: { story: "compare nancy's online-first view, sluggo's offline friend, and fritzi's empty list. the fixtures supply sections, presence and last-seen labels." } },
    haruspex: { flow: "F4", matrix: [6, 9], needs: ["peer.friendDirectory", "peer.profileDisclosure", "peer.presence", "peer.lastSeen", "peer.friendManagement"] },
  },
  args: {
    nancy: friendListStage.nancy,
    sluggo: friendListStage.sluggo,
    fritzi: friendListStage.fritzi,
    "nancy.friends.onAction": fn(),
    "sluggo.friends.onAction": fn(),
    "fritzi.friends.onAction": fn(),
  },
  render: args => (
    <Stage ariaLabel="friend list examples">
      <Pane name="nancy">
        <FriendList model={args.nancy} onAction={args["nancy.friends.onAction"]} ariaLabel="nancy's friends" />
      </Pane>
      <Pane name="sluggo">
        <FriendList model={args.sluggo} onAction={args["sluggo.friends.onAction"]} ariaLabel="sluggo's friends" />
      </Pane>
      <Pane name="fritzi">
        <FriendList model={args.fritzi} onAction={args["fritzi.friends.onAction"]} ariaLabel="fritzi's friends" />
      </Pane>
    </Stage>
  ),
} satisfies Meta<FriendListScenarioArgs>;

export default meta;
export const Static: StoryObj<typeof meta> = { name: "static stage" };
