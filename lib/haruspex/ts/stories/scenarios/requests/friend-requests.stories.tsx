import { FriendList, RequestList, type FriendListProps, type RequestListProps } from "@freqhole/haruspex/solid/ui";
import { friendListStage, friendRequestsStage } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";

interface RequestScenarioArgs {
  nancy: RequestListProps["model"];
  sluggo: RequestListProps["model"];
  accepted: RequestListProps["model"];
  acceptedFriends: FriendListProps["model"];
  "nancy.requests.onAction": RequestListProps["onAction"];
  "sluggo.requests.onAction": RequestListProps["onAction"];
  "nancy.accepted.requests.onAction": RequestListProps["onAction"];
  "nancy.accepted.friends.onAction": FriendListProps["onAction"];
}

const meta = {
  title: "Scenarios/Requests/Friend requests",
  parameters: {
    docs: { description: { story: "nancy's incoming request, sluggo's outgoing outcomes and nancy's post-acceptance view are separate fixtures. the buttons log actions and do not change any pane." } },
    haruspex: { flow: "F3", matrix: [6], needs: ["peer.requestInbox", "peer.requestOutcomes", "peer.profileDisclosure", "peer.introductions", "peer.respondToRequest", "peer.friendDirectory", "peer.presence", "peer.friendManagement"] },
  },
  args: {
    nancy: friendRequestsStage.nancy,
    sluggo: friendRequestsStage.sluggo,
    accepted: friendRequestsStage.accepted,
    acceptedFriends: friendListStage.accepted,
    "nancy.requests.onAction": fn(),
    "sluggo.requests.onAction": fn(),
    "nancy.accepted.requests.onAction": fn(),
    "nancy.accepted.friends.onAction": fn(),
  },
  render: args => (
    <Stage ariaLabel="friend request examples">
      <Pane cast="nancy">
        <RequestList model={args.nancy} onAction={args["nancy.requests.onAction"]} ariaLabel="nancy's incoming requests" />
      </Pane>
      <Pane cast="sluggo">
        <RequestList model={args.sluggo} onAction={args["sluggo.requests.onAction"]} ariaLabel="sluggo's outgoing requests" />
      </Pane>
      <Pane cast="nancy" name="nancy after acceptance">
        <RequestList model={args.accepted} onAction={args["nancy.accepted.requests.onAction"]} ariaLabel="nancy's completed requests" />
        <FriendList model={args.acceptedFriends} onAction={args["nancy.accepted.friends.onAction"]} ariaLabel="nancy's updated friends" />
      </Pane>
    </Stage>
  ),
} satisfies Meta<RequestScenarioArgs>;

export default meta;
export const Static: StoryObj<typeof meta> = { name: "static stage" };
