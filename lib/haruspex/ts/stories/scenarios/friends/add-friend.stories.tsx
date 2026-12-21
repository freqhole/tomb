import { addFriendStage, addFriendStateFixtures as fixtures, storyPeople } from "@freqhole/haruspex/testing";
import { storyTranslator } from "../../_support/pseudo";
import { AddFriendSheet, type AddFriendSheetProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";

type PaneName = keyof typeof addFriendStage;
type Callback = "onTabChange" | "onIntroductionChange" | "onPeerIdChange" | "onSend" | "onNextAction";
type AddFriendScenarioArgs = Record<PaneName, AddFriendSheetProps["model"]> & {
  [Key in Callback as `${PaneName}.${Key}`]: AddFriendSheetProps[Key];
};

function sheetProps(args: AddFriendScenarioArgs, pane: PaneName): AddFriendSheetProps {
  return {
    model: args[pane],
    onTabChange: args[`${pane}.onTabChange`],
    onIntroductionChange: args[`${pane}.onIntroductionChange`],
    onPeerIdChange: args[`${pane}.onPeerIdChange`],
    onSend: args[`${pane}.onSend`],
    onNextAction: args[`${pane}.onNextAction`],
  };
}

const meta = {
  title: "Scenarios/Friends/Add a friend",
  parameters: {
    haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.profileDisclosure", "peer.retry"] },
    docs: { description: { story: "three fixture-driven panes; no peers or requests are running." } },
  },
  args: {
    ...addFriendStage,
    "nancy.onTabChange": fn(),
    "nancy.onIntroductionChange": fn(),
    "nancy.onPeerIdChange": fn(),
    "nancy.onSend": fn(),
    "nancy.onNextAction": fn(),
    "sluggo.onTabChange": fn(),
    "sluggo.onIntroductionChange": fn(),
    "sluggo.onPeerIdChange": fn(),
    "sluggo.onSend": fn(),
    "sluggo.onNextAction": fn(),
    "fritzi.onTabChange": fn(),
    "fritzi.onIntroductionChange": fn(),
    "fritzi.onPeerIdChange": fn(),
    "fritzi.onSend": fn(),
    "fritzi.onNextAction": fn(),
  },
  render: args => (
    <Stage ariaLabel="friend request examples">
      <Pane name="nancy">
        <AddFriendSheet {...sheetProps(args, "nancy")} ariaLabel="add a friend for nancy" navigationAriaLabel="ways to add a friend for nancy" />
      </Pane>
      <Pane name="sluggo">
        <AddFriendSheet {...sheetProps(args, "sluggo")} ariaLabel="add a friend for sluggo" navigationAriaLabel="ways to add a friend for sluggo" />
      </Pane>
      <Pane name="fritzi">
        <AddFriendSheet {...sheetProps(args, "fritzi")} ariaLabel="add a friend for fritzi" navigationAriaLabel="ways to add a friend for fritzi" />
      </Pane>
    </Stage>
  ),
} satisfies Meta<AddFriendScenarioArgs>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Static: Story = {
  name: "static stage",
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const pending = within(canvas.getByRole("region", { name: "add a friend for sluggo" }));
    await expect(pending.getByRole("textbox", { name: t("friends-add-their-id") })).toHaveAttribute("readonly");
    await expect(pending.getByRole("textbox", { name: `${t("friends-add-introduction")} ${t("friends-add-optional")}` })).toHaveAttribute("readonly");
    await expect(pending.getByRole("button", { name: t("friends-add-send") })).toBeDisabled();

    const offline = within(canvas.getByRole("region", { name: "add a friend for fritzi" }));
    await expect(offline.getByRole("status")).toHaveTextContent("queued offline");
    await userEvent.click(offline.getByRole("button", { name: "retry" }));
    await expect(args["fritzi.onNextAction"]).toHaveBeenCalledTimes(1);
    await expect(args["fritzi.onNextAction"]).toHaveBeenCalledWith("retry");
    await expect(args["nancy.onNextAction"]).not.toHaveBeenCalled();
    await expect(args["sluggo.onNextAction"]).not.toHaveBeenCalled();
  },
};

export const Outcomes: Story = {
  name: "request outcomes",
  args: {
    nancy: fixtures.accepted,
    sluggo: { ...fixtures.declined, person: storyPeople.fritzi },
    fritzi: { ...fixtures.expired, person: storyPeople.nancy },
  },
  parameters: { haruspex: { flow: "F2", needs: ["peer.addFriend", "peer.requestExpiry"] } },
};
