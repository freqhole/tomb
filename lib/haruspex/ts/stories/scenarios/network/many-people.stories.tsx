import { defaultUiTranslator as t } from "@freqhole/haruspex/i18n";
import type { DeclaredScenario } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn } from "storybook/test";
import fiveFriendsAsk from "../../../../rust/fixtures/scenarios/access/five-friends-ask-one-host-mixed.json?raw";
import fourFriendsAsk from "../../../../rust/fixtures/scenarios/access/four-friends-ask-host-answers-by-name.json?raw";
import inviteLinks from "../../../../rust/fixtures/scenarios/access/invite-links-several-joiners.json?raw";
import oneFriendAsksFive from "../../../../rust/fixtures/scenarios/access/one-friend-asks-five-hosts.json?raw";
import removedMember from "../../../../rust/fixtures/scenarios/access/removed-member-with-bystanders-asks-again.json?raw";
import threeFriendsAsk from "../../../../rust/fixtures/scenarios/access/three-friends-ask-one-host.json?raw";
import fiveInvited from "../../../../rust/fixtures/scenarios/groups/five-invited-mixed-answers.json?raw";
import unfriendWithBystanders from "../../../../rust/fixtures/scenarios/chat/unfriend-with-bystanders-in-a-group.json?raw";
import twoFriendsDropSluggo from "../../../../rust/fixtures/scenarios/chat/two-friends-drop-sluggo-a-third-stays.json?raw";
import friendOfBoth from "../../../../rust/fixtures/scenarios/mutuals/friend-of-both-shows-the-name.json?raw";
import fourFriendsVouch from "../../../../rust/fixtures/scenarios/mutuals/four-friends-vouch-for-one-of-two-askers.json?raw";
import vouchesDrop from "../../../../rust/fixtures/scenarios/mutuals/vouches-drop-after-unfriend-and-block.json?raw";
import nancyAsksFive from "../../../../rust/fixtures/scenarios/nancy-asks-five-mixed-answers.json?raw";
import presenceCircle from "../../../../rust/fixtures/scenarios/presence-circle-of-five.json?raw";
import relayPuts from "../../../../rust/fixtures/scenarios/relay/relay-puts-follow-each-friends-apps.json?raw";
import sixAskNancy from "../../../../rust/fixtures/scenarios/six-ask-nancy-mixed-answers.json?raw";
import { ReplayStage } from "./replay-stage";
import { fixtureScenario, replayStory } from "./replay-story";

const meta = {
  title: "Scenarios/Network/Many people",
  parameters: {
    docs: { description: { component: "replay shared many-person scenarios (asks to a host, app removal with bystanders, friend requests with mutual friends, unfriend and block with bystanders, groups, presence and relay puts) on real peers with loopback transport and memory stores. every step's own expectations are checked for each person; reset builds a fresh world and nothing persists." } },
    haruspex: { flow: "F3" },
  },
  argTypes: { scenario: { control: false } },
  args: { onPlay: fn(), onPause: fn(), onStep: fn(), onReset: fn(), onAdvance: fn() },
  render: args => <ReplayStage scenario={args.scenario} controls={args} />,
} satisfies Meta<{ scenario: DeclaredScenario } & Parameters<typeof ReplayStage>[0]["controls"]>;

export default meta;
type Story = StoryObj<typeof meta>;

const replay = (raw: string, check?: (root: HTMLElement) => void): Story => replayStory(fixtureScenario(raw), check);

export const ThreeFriendsAskOneHost = replay(threeFriendsAsk);
export const FourFriendsAskHostAnswersByName = replay(fourFriendsAsk);
export const FiveFriendsAskOneHostMixed = replay(fiveFriendsAsk);
export const OneFriendAsksFiveHosts = replay(oneFriendAsksFive);
export const InviteLinksSeveralJoiners = replay(inviteLinks);
export const RemovedMemberWithBystanders = replay(removedMember);
export const NancyAsksFiveMixedAnswers = replay(nancyAsksFive);
export const SixAskNancyMixedAnswers = replay(sixAskNancy);
export const FiveInvitedMixedAnswers = replay(fiveInvited);
export const PresenceCircleOfFive = replay(presenceCircle);
export const RelayPutsFollowEachFriendsApps = replay(relayPuts);

const nancysPane = (root: HTMLElement) => root.querySelector('[data-cast="nancy"]')?.textContent ?? "";

export const FriendOfBothShowsTheName = replay(friendOfBoth, root => {
  expect(nancysPane(root)).toContain(t("requests-card-mutual-friends", { names: "aunt fritzi" }));
});
export const FourFriendsVouchForOneOfTwoAskers = replay(fourFriendsVouch, root => {
  expect(nancysPane(root)).toContain(t("requests-card-mutual-friends", { names: "club irma, fritzi, oona goosepimple" }));
  expect(nancysPane(root)).toContain(t("requests-card-mutual-more", { count: 1 }));
});
export const VouchesDropAfterUnfriendAndBlock = replay(vouchesDrop);
export const TwoFriendsDropSluggoAThirdStays = replay(twoFriendsDropSluggo);
export const UnfriendWithBystandersInAGroup = replay(unfriendWithBystanders);
