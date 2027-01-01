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
  [codeFor("open")]: { status: "joined", role: "viewer" },
  [codeFor("expired")]: { status: "expired" },
  [codeFor("used")]: { status: "used_up" },
  [codeFor("revoked")]: { status: "revoked" },
  [codeFor("offline")]: { status: "unreachable" },
};

// the authority replies are controlled; the decoder and UI mapping are real.
function InviteScenario(props: { text?: string }) {
  const peer = {
    invites: {
      redeem: async ({ code }: InviteInput) => results[code] ?? { status: "unavailable" as const },
    },
  } as unknown as Peer;
  const stored = new Map<string, string>();
  const source = createJoinInviteSource(peer, { resourceId: "freqhole", storage: {
    getItem: key => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, value); },
  } });
  return <JoinInviteScreen text={props.text} onClose={() => {}} source={source} />;
}

const joinStates = {
  empty: { caption: "paste or scan an invite, then review it and join.", args: {} },
  "link opened": { caption: "the preview shows only the app name and inviter from the link, not yet checked. joining grants app access, not friendship.", args: { text: inviteLink } },
  "not an invite": { caption: "text that is not an invite.", args: { text: "hello agnes" } },
  expired: { caption: "Join checks the link and reports that it expired.", args: { text: linkFor("expired") } },
  "used up": { caption: "Join reports that every use is taken.", args: { text: linkFor("used") } },
  revoked: { caption: "Join reports that the invite was cancelled.", args: { text: linkFor("revoked") } },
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
    const join = { name: t("invite-join-confirm", { resource: "freqhole" }) };
    await expect(await opened.findByText(t("invite-join-unverified"))).toBeVisible();
    await expect(opened.getByText("freqhole", { exact: true })).toBeVisible();
    await expect(opened.getByText(people.nancy.name)).toBeVisible();
    await expect(opened.getByRole("button", join)).toBeEnabled();
    await expect(opened.queryByRole("checkbox")).toBeNull();
    for (const [state, key] of [["expired", "invite-join-expired-generic"],
      ["used up", "invite-join-used-generic"], ["revoked", "invite-join-revoked-generic"]] as const) {
      const panel = inState(canvasElement, state);
      await userEvent.click(await panel.findByRole("button", join));
      await expect(await panel.findByRole("alert")).toHaveTextContent(t(key));
      await expect(panel.queryByRole("button", join)).toBeNull();
    }
    await expect(await inState(canvasElement, "wrong app").findByRole("alert")).toHaveTextContent(t("invite-join-other-app", { app: "skein" }));
    const offline = inState(canvasElement, "inviter offline");
    await userEvent.click(await offline.findByRole("button", join));
    await expect(await offline.findByRole("status")).toHaveTextContent(t("invite-join-waiting", { resource: "freqhole" }));
    await expect(await inState(canvasElement, "not an invite").findByRole("alert")).toHaveTextContent(t("invite-join-error"));
    const invalid = inState(canvasElement, "not an invite");
    const invalidText = invalid.getByRole("textbox", { name: t("invite-join-input") });
    await userEvent.clear(invalidText);
    await userEvent.paste(linkFor("unavailable"));
    await userEvent.click(invalid.getByRole("button", { name: t("invite-join-review") }));
    await userEvent.click(await invalid.findByRole("button", join));
    await expect(await invalid.findByRole("alert")).toHaveTextContent(t("invite-join-error"));
    const empty = inState(canvasElement, "empty");
    await userEvent.click(empty.getByRole("textbox", { name: t("invite-join-input") }));
    await userEvent.paste(inviteLink);
    await userEvent.click(empty.getByRole("button", { name: t("invite-join-review") }));
    await expect(await empty.findByText(t("invite-join-unverified"))).toBeVisible();
    await userEvent.click(empty.getByRole("button", join));
    await expect(await empty.findByRole("status")).toHaveTextContent(t("invite-join-success", { resource: "freqhole", role: "viewer" }));
  }),
};
