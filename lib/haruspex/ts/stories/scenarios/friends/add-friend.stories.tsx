import { cast, expectScenarioPasses, runScenario } from "@freqhole/haruspex/testing";
import { storyTranslator } from "../../_support/pseudo";
import { JoinInvite as JoinInviteScreen, SocialPanel } from "@freqhole/haruspex/solid/ui";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { Flyout, Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";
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
    await userEvent.click(canvas.getByRole("button", { name: t("friends-add-send") }));
    // the rest of the fixture: the request is pending on both sides, sluggo accepts, and both see the friendship.
    expectScenarioPasses(await runScenario({ ...friendRequestScenario, steps: friendRequestScenario.steps.slice(1) }, world.env));
    await userEvent.click(canvas.getByRole("tab", { name: new RegExp(t("friends-list-title")) }));
    await expect(await canvas.findByText("sluggo")).toBeVisible();
  }),
};

export const JoinInvite: Story = {
  name: "join with an invite",
  parameters: {
    haruspex: { flow: "invite", needs: ["authority-backed invite inspection and redemption"] },
    docs: { description: { story: "a fake source previews an invitation; no authority or admission is connected." } },
  },
  render: () => <Stage ariaLabel="invite example"><Pane cast="nancy">
    <JoinInviteScreen onClose={() => {}} source={{
      inspect: async input => input.text === "sample invite"
        ? { authority: "example hub", resource: "wall", role: "viewer", join: async () => true }
        : null,
    }} />
  </Pane></Stage>,
  play: autoplay(async ({ canvasElement, globals, userEvent }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole("textbox", { name: t("invite-join-input") }), "sample invite");
    await userEvent.click(canvas.getByRole("button", { name: t("invite-join-review") }));
    await expect(await canvas.findByText(t("invite-join-preview-resource", { resource: "wall" }))).toBeVisible();
    await expect(canvas.getByText(t("invite-join-preview-role", { role: "viewer" }))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("invite-join-confirm") }));
    await expect(await canvas.findByRole("status")).toHaveTextContent(t("invite-join-success"));
  }),
};
