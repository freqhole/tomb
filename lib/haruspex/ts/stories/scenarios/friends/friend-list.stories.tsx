import { FriendList, type FriendListProps } from "@freqhole/haruspex/solid/ui";
import { friendListStage } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";

interface FriendListScenarioArgs {
  nancy: FriendListProps["model"];
  sluggo: FriendListProps["model"];
  fritzi: FriendListProps["model"];
  "nancy.friends.onOpen": FriendListProps["onOpen"];
  "sluggo.friends.onOpen": FriendListProps["onOpen"];
  "fritzi.friends.onOpen": FriendListProps["onOpen"];
}

const meta = {
  title: "Scenarios/Friends/Friend list",
  parameters: {
    docs: { description: { story: "compare nancy's online-first view, sluggo's offline friend, and fritzi's empty list. the fixtures supply presence and last-seen labels; a row click opens the friend's detail." } },
    haruspex: { flow: "F4", matrix: [6, 9] },
  },
  args: {
    nancy: friendListStage.nancy,
    sluggo: friendListStage.sluggo,
    fritzi: friendListStage.fritzi,
    "nancy.friends.onOpen": fn(),
    "sluggo.friends.onOpen": fn(),
    "fritzi.friends.onOpen": fn(),
  },
  render: args => (
    <Stage ariaLabel="friend list examples">
      <Pane cast="nancy">
        <FriendList model={args.nancy} onOpen={args["nancy.friends.onOpen"]} ariaLabel="nancy's friends" />
      </Pane>
      <Pane cast="sluggo">
        <FriendList model={args.sluggo} onOpen={args["sluggo.friends.onOpen"]} ariaLabel="sluggo's friends" />
      </Pane>
      <Pane cast="fritzi">
        <FriendList model={args.fritzi} onOpen={args["fritzi.friends.onOpen"]} ariaLabel="fritzi's friends" />
      </Pane>
    </Stage>
  ),
} satisfies Meta<FriendListScenarioArgs>;

export default meta;
export const Static: StoryObj<typeof meta> = { name: "static stage" };
