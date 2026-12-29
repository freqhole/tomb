import { FirstRun, useT, type FirstRunModel, type FirstRunProps } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";
import { statesStory } from "../../_support/states";
import { firstRunFixtures as fixtures } from "./fixtures";

function FirstRunDemo(args: FirstRunProps) {
  const t = useT();
  const [model, setModel] = createSignal<FirstRunModel>(args.model);
  const update = (step: FirstRunModel["step"], change: object) => {
    if (model().step === step) setModel(current => ({ ...current, ...change }) as FirstRunModel);
  };
  return (
    <Stage ariaLabel={t("first-run-story-stage")}>
      <Pane name={t("first-run-choice-title")}>
        <FirstRun {...args} model={model()} onAudienceChange={audience => {
          args.onAudienceChange?.(audience);
          update("presence", { audience });
        }} onRequestsChange={requests => {
          args.onRequestsChange?.(requests);
          update("presence", { requests });
        }} onProfileChange={(field, value) => {
          args.onProfileChange?.(field, value);
          update("name", { [field]: value });
        }} onNameChange={name => {
          args.onNameChange(name);
          update("name", { name });
        }} />
      </Pane>
    </Stage>
  );
}

const meta = {
  title: "Components/First run/Identity setup",
  component: FirstRun,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F1" } },
  args: { model: fixtures.welcome, onNameChange: fn(), onProfileChange: fn(), onAudienceChange: fn(), onRequestsChange: fn(), onAction: fn() },
  render: FirstRunDemo,
} satisfies Meta<typeof FirstRun>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: autoplay(async ({ canvasElement }) => {
    const body = canvasElement.querySelector(".sb-stage-pane")?.querySelector<HTMLElement>("[data-screen-body]");
    await expect(body).not.toBeNull();
    await expect(Number.parseFloat(getComputedStyle(body!).paddingInlineStart)).toBeGreaterThan(0);
  }),
};

const states = {
  welcome: { caption: "the first screen.", args: {} },
  "create identity": { caption: "choose to create an identity.", args: { model: fixtures.choice } },
  "link existing": { caption: "with a link handler, the choice also offers linking an existing device.", args: { model: fixtures.choice, onLink: fn() } },
  "pending invite": { caption: "opened from an invite on a device with no identity: create or link, then the invite comes back.", args: { model: fixtures.choice, onLink: fn(), invite: { from: "nancy", to: "freqhole" } } },
  checking: { caption: "checking for an identity on this device.", args: { model: fixtures.checking } },
  creating: { caption: "the identity is being created.", args: { model: fixtures.creating } },
  "name identity": { caption: "name and profile for the new identity.", args: { model: fixtures.name } },
  presence: { caption: "who sees you online and who may send requests.", args: { model: fixtures.presence } },
  fresh: { caption: "a fresh identity is ready.", args: { model: fixtures.fresh } },
  "backup reminder": { caption: "a reminder to make a recovery backup.", args: { model: fixtures.backup } },
  restoring: { caption: "restoring from a backup.", args: { model: fixtures.restoring } },
  error: { caption: "setup failed; the message says why.", args: { model: fixtures.error } },
  done: { caption: "setup is done.", args: { model: fixtures.done } },
} satisfies Record<string, { caption: string; args: Partial<FirstRunProps> }>;

export const States: Story = statesStory(states, FirstRunDemo);
