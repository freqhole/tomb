import { FirstRun, type FirstRunProps } from "@freqhole/haruspex/solid/ui";
import { storyTranslator } from "../../_support/pseudo";
import { storyPeople } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { firstRunFixtures as fixtures } from "../../components/first-run/fixtures";

type PaneName = "nancy" | "sluggo" | "fritzi";
type ScenarioArgs = Record<PaneName, FirstRunProps["model"]> & {
  [Callback in "onAction" | "onNameChange" | "onAudienceChange" as `${PaneName}.${Callback}`]: FirstRunProps[Callback];
};

function paneProps(args: ScenarioArgs, pane: PaneName): FirstRunProps {
  return {
    model: args[pane],
    onAction: args[`${pane}.onAction`],
    onNameChange: args[`${pane}.onNameChange`],
    onAudienceChange: args[`${pane}.onAudienceChange`],
  };
}

const meta = {
  title: "Scenarios/First run/Identity setup",
  parameters: { haruspex: { flow: "F1", previewOnly: true, needs: ["identity.onboarding", "identity.restore"] } },
  args: {
    nancy: fixtures.choice,
    sluggo: {
      ...fixtures.name,
      name: storyPeople.sluggo.name,
      preview: { person: storyPeople.sluggo },
    },
    fritzi: fixtures.error,
    "nancy.onAction": fn(),
    "nancy.onNameChange": fn(),
    "nancy.onAudienceChange": fn(),
    "sluggo.onAction": fn(),
    "sluggo.onNameChange": fn(),
    "sluggo.onAudienceChange": fn(),
    "fritzi.onAction": fn(),
    "fritzi.onNameChange": fn(),
    "fritzi.onAudienceChange": fn(),
  },
  render: args => (
    <Stage ariaLabel="three identity setup examples">
      <Pane name={storyPeople.nancy.name}><FirstRun {...paneProps(args, "nancy")} /></Pane>
      <Pane name={storyPeople.sluggo.name}><FirstRun {...paneProps(args, "sluggo")} /></Pane>
      <Pane name={storyPeople.fritzi.name}><FirstRun {...paneProps(args, "fritzi")} /></Pane>
    </Stage>
  ),
} satisfies Meta<ScenarioArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SetupChoices: Story = {
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const choice = within(canvas.getByRole("region", { name: t("first-run-choice-title") }));
    const failure = within(canvas.getByRole("region", { name: t("first-run-error-title") }));
    await userEvent.click(choice.getByRole("button", { name: t("first-run-action-restore") }));
    await userEvent.click(failure.getByRole("button", { name: t("first-run-action-retry") }));
    await expect(args["nancy.onAction"]).toHaveBeenCalledTimes(1);
    await expect(args["nancy.onAction"]).toHaveBeenCalledWith("restore");
    await expect(args["fritzi.onAction"]).toHaveBeenCalledTimes(1);
    await expect(args["fritzi.onAction"]).toHaveBeenCalledWith("retry");
    await expect(args["sluggo.onAction"]).not.toHaveBeenCalled();
  },
};

export const PresenceChoices: Story = {
  args: {
    nancy: fixtures.presence,
    sluggo: { step: "presence", audience: "everyone" },
    fritzi: { step: "presence", audience: "nobody" },
  },
  parameters: { haruspex: { needs: ["identity.onboarding", "peer.presence"] } },
  play: async ({ canvasElement, args, globals }) => {
    const canvas = within(canvasElement);
    const [nancy] = canvas.getAllByRole("radiogroup", { name: "who can see me online" });
    await userEvent.click(within(nancy).getByRole("radio", { name: storyTranslator(globals.locale)("first-run-audience-nobody") }));
    await expect(args["nancy.onAudienceChange"]).toHaveBeenCalledWith("nobody");
    await userEvent.click(canvas.getAllByRole("button", { name: "continue" })[0]);
    await expect(args["nancy.onAction"]).toHaveBeenCalledWith("confirm-presence");
  },
};
