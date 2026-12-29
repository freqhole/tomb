import { cast, expectScenarioPasses, runScenario } from "@freqhole/haruspex/testing";
import type { InviteInput, InviteResult, Peer } from "@freqhole/haruspex/peer";
import { storyTranslator } from "../../_support/pseudo";
import { createJoinInviteSource, JoinInvite as JoinInviteScreen, SocialPanel } from "@freqhole/haruspex/solid/ui";
import { shareFragment } from "@freqhole/haruspex/share";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { people } from "../../_data/cast";
import { Flyout, Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";
import { inState, statesStory } from "../../_support/states";
import { closeSocialScenarioWorld, createSocialScenarioWorld, friendRequestScenario, type SocialScenarioWorld } from "./scenario-world";

function LiveFriendStage(props: { world: SocialScenarioWorld }) {
  onCleanup(() => void closeSocialScenarioWorld(props.world).catch(error => console.error("could not close friend scenario peers", error)));
  return <Stage ariaLabel="add a friend"><Pane cast="nancy">
    <SocialPanel peer={props.world.peers.nancy} Flyout={Flyout} open route={{ tab: "friends" }} />
  </Pane></Stage>;
}

const meta = {
  title: "Scenarios/Friends/Add a friend",
  parameters: { haruspex: { flow: "F2" } },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Live: Story = {
  name: "interactive friend request",
  parameters: {
    haruspex: { flow: "F2", needs: [], scenario: friendRequestScenario },
    docs: { description: { story: "nancy adds sluggo by his id and he accepts. send the request by hand in the panel, or run the steps." } },
  },
  loaders: [async () => ({ world: await createSocialScenarioWorld("empty") })],
  render: (_args, { loaded }) => <LiveFriendStage world={loaded.world as SocialScenarioWorld} />,
  play: autoplay(async ({ canvasElement, globals, loaded, userEvent }) => {
    const t = storyTranslator(globals.locale);
    const world = loaded.world as SocialScenarioWorld;
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: t("friends-list-empty-add") }));
    await userEvent.click(await canvas.findByRole("textbox", { name: new RegExp(t("friends-add-their-id"), "i") }));
    await userEvent.paste(cast.sluggo.key);
    await userEvent.type(canvas.getByRole("textbox", { name: t("friends-add-introduction") }), "hi");
    await userEvent.click(canvas.getByRole("button", { name: t("friends-add-send") }));
    // the rest of the fixture: the request is pending on both sides, sluggo accepts, and both see the friendship.
    expectScenarioPasses(await runScenario({ ...friendRequestScenario, steps: friendRequestScenario.steps.slice(1) }, world.env));
    await userEvent.click(canvas.getByRole("tab", { name: new RegExp(t("friends-list-title")) }));
    await expect(await canvas.findByText("sluggo")).toBeVisible();
    // the other way in: show my own code so someone else can add me.
    await userEvent.click((await canvas.findAllByRole("button", { name: t("friends-add-actions") }))[0]!);
    await userEvent.click(await within(document.body).findByRole("menuitem", { name: t("friends-share-profile") }));
    await expect(await canvas.findByText(t("friends-share-profile-detail"))).toBeVisible();
  }),
};

const codeFor = (outcome: string) => `invite_demo_${outcome}`;
const linkFor = (outcome: string) => `https://freqhole.example/join${shareFragment({
  kind: "invite", nodeId: cast.nancy.key, resourceId: outcome === "skein" ? "skein" : "freqhole",
  code: codeFor(outcome), title: outcome === "skein" ? "skein" : "freqhole",
  inviter: { name: people.nancy.name, key: cast.nancy.key },
})}`;
const inviteLink = linkFor("open");
const results: Record<string, InviteResult> = {
  [codeFor("open")]: { status: "available", role: "viewer", bound: false },
  [codeFor("friend")]: { status: "available", role: "viewer", bound: false },
  [codeFor("expired")]: { status: "expired" },
  [codeFor("used")]: { status: "used_up" },
  [codeFor("revoked")]: { status: "revoked" },
  [codeFor("offline")]: { status: "available", role: "viewer", bound: false },
  [codeFor("unreachable")]: { status: "unreachable" },
  [codeFor("unavailable")]: { status: "unavailable" },
};

// the authority replies are controlled; the decoder and UI mapping are real.
function InviteScenario(props: { text?: string }) {
  let friend = false;
  const peer = {
    invites: {
      inspect: async (input: InviteInput) => {
        friend = input.code === codeFor("friend");
        return results[input.code] ?? { status: "unavailable" as const };
      },
      redeem: async (input: InviteInput): Promise<InviteResult> => [codeFor("offline"), codeFor("unreachable")].includes(input.code)
        ? { status: "unreachable" } : { status: "joined", role: "viewer" },
    },
    snapshot: async () => ({ friends: { groups: friend ? [{ friends: [{ person: { id: cast.nancy.key } }] }] : [] } }),
    addFriend: async () => ({ ok: true as const }),
  } as unknown as Peer;
  const stored = new Map<string, string>();
  const source = createJoinInviteSource(peer, { resourceId: "freqhole", storage: {
    getItem: key => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, value); },
  } });
  return <JoinInviteScreen text={props.text} onClose={() => {}} source={source} />;
}

const joinStates = {
  empty: { caption: "paste or scan an invite, then review it and join.", args: {} },
  "link opened": { caption: "an opened link fills the box and shows the preview: who invites you, to what, as which role. nothing is used until join.", args: { text: inviteLink } },
  "not an invite": { caption: "text that is not an invite.", args: { text: "hello agnes" } },
  "already friends": { caption: "the inviter is already a friend: no checkbox.", args: { text: linkFor("friend") } },
  expired: { caption: "the preview still shows who and what, then says why it cannot be used and who to ask. no join button.", args: { text: linkFor("expired") } },
  "used up": { caption: "every use is taken.", args: { text: linkFor("used") } },
  revoked: { caption: "the inviter cancelled it.", args: { text: linkFor("revoked") } },
  "wrong app": { caption: "the invite's title is shown as a display-only hint; no authority request or join is offered.", args: { text: linkFor("skein") } },
  "inviter offline": { caption: "join while the app cannot be reached: the opened invite is saved on this device.", args: { text: linkFor("offline") } },
};
const joinStory = statesStory(joinStates, (args: { text?: string }) => <Stage ariaLabel="invite example"><Pane cast="agnes">
  <InviteScenario text={args.text} />
</Pane></Stage>);

export const JoinInvite: StoryObj = {
  ...joinStory,
  name: "join with an invite",
  parameters: { ...joinStory.parameters, haruspex: { ...joinStory.parameters.haruspex, flow: "invite", needs: [] } },
  play: autoplay(async ({ canvasElement, globals, userEvent }) => {
    const t = storyTranslator(globals.locale);
    const opened = inState(canvasElement, "link opened");
    await expect(await opened.findByText(t("invite-join-preview", { resource: "freqhole", role: "viewer" }))).toBeVisible();
    const friends = inState(canvasElement, "already friends");
    await expect(await friends.findByRole("button", { name: t("invite-join-confirm", { resource: "freqhole" }) })).toBeVisible();
    await expect(friends.queryByRole("checkbox")).toBeNull();
    await expect(await inState(canvasElement, "expired").findByRole("alert")).toHaveTextContent(t("invite-join-expired", { name: people.nancy.name }));
    await expect(inState(canvasElement, "expired").queryByRole("button", { name: t("invite-join-confirm", { resource: "freqhole" }) })).toBeNull();
    await expect(await inState(canvasElement, "used up").findByRole("alert")).toHaveTextContent(t("invite-join-used", { name: people.nancy.name }));
    await expect(await inState(canvasElement, "revoked").findByRole("alert")).toHaveTextContent(t("invite-join-revoked", { name: people.nancy.name }));
    await expect(await inState(canvasElement, "wrong app").findByRole("alert")).toHaveTextContent(t("invite-join-other-app", { app: "skein" }));
    const offline = inState(canvasElement, "inviter offline");
    await userEvent.click(await offline.findByRole("button", { name: t("invite-join-confirm", { resource: "freqhole" }) }));
    await expect(await offline.findByRole("status")).toHaveTextContent(t("invite-join-waiting", { resource: "freqhole" }));
    await expect(await inState(canvasElement, "not an invite").findByRole("alert")).toHaveTextContent(t("invite-join-error"));
    const invalid = inState(canvasElement, "not an invite");
    const invalidText = invalid.getByRole("textbox", { name: t("invite-join-input") });
    await userEvent.clear(invalidText);
    await userEvent.paste(linkFor("unavailable"));
    await userEvent.click(invalid.getByRole("button", { name: t("invite-join-review") }));
    await expect(await invalid.findByRole("alert")).toHaveTextContent(t("invite-join-error"));
    await userEvent.clear(invalidText);
    await userEvent.paste(linkFor("unreachable"));
    await userEvent.click(invalid.getByRole("button", { name: t("invite-join-review") }));
    await userEvent.click(await invalid.findByRole("button", { name: t("invite-join-confirm", { resource: "freqhole" }) }));
    await expect(await invalid.findByRole("status")).toHaveTextContent(t("invite-join-waiting", { resource: "freqhole" }));
    const empty = inState(canvasElement, "empty");
    await userEvent.click(empty.getByRole("textbox", { name: t("invite-join-input") }));
    await userEvent.paste(inviteLink);
    await userEvent.click(empty.getByRole("button", { name: t("invite-join-review") }));
    await expect(await empty.findByText(t("invite-join-preview", { resource: "freqhole", role: "viewer" }))).toBeVisible();
    const befriend = empty.getByRole("checkbox", { name: t("invite-join-befriend", { name: people.nancy.name }) });
    await expect(befriend).not.toBeChecked();
    await userEvent.click(befriend);
    await userEvent.click(empty.getByRole("button", { name: t("invite-join-confirm", { resource: "freqhole" }) }));
    await expect(await empty.findByRole("status")).toHaveTextContent(t("invite-join-success", { resource: "freqhole", role: "viewer" }));
  }),
};
