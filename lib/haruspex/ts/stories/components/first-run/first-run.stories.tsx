import { FirstRun, useT } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { expect, fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { firstRunFixtures as fixtures } from "./fixtures";

const meta = {
  title: "Components/First run/Identity setup",
  component: FirstRun,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F1" } },
  args: { model: fixtures.welcome, onNameChange: fn(), onProfileChange: fn(), onAudienceChange: fn(), onRequestsChange: fn(), onAction: fn() },
  play: async ({ canvasElement }) => {
    const pane = canvasElement.querySelector(".sb-stage-pane");
    const body = pane?.querySelector<HTMLElement>("[data-screen-body]");
    await expect(pane).not.toBeNull();
    await expect(body).not.toBeNull();
    await expect(Number.parseFloat(getComputedStyle(body!).paddingInlineStart)).toBeGreaterThan(0);
  },
  render: args => {
    const [, updateArgs] = useArgs();
    const t = useT();
    return (
      <Stage ariaLabel={t("first-run-story-stage")}>
        <Pane name={t("first-run-choice-title")}>
          <FirstRun {...args} onAudienceChange={audience => {
            args.onAudienceChange?.(audience);
            if (args.model.step === "presence") updateArgs({ model: { ...args.model, audience } });
          }} onRequestsChange={requests => {
            args.onRequestsChange?.(requests);
            if (args.model.step === "presence") updateArgs({ model: { ...args.model, requests } });
          }} onProfileChange={(field, value) => {
            args.onProfileChange?.(field, value);
            if (args.model.step === "name") updateArgs({ model: { ...args.model, [field]: value } });
          }} onNameChange={name => {
            args.onNameChange(name);
            if (args.model.step === "name") updateArgs({ model: { ...args.model, name } });
          }} />
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<typeof FirstRun>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Welcome: Story = {};
export const CreateIdentity: Story = {
  args: { model: fixtures.choice },
};
export const Checking: Story = { args: { model: fixtures.checking } };
export const Creating: Story = { args: { model: fixtures.creating } };
export const LinkExisting: Story = {
  args: { model: fixtures.choice, onLink: fn() },
  parameters: { haruspex: { flow: "F14" } },
};
export const NameIdentity: Story = { args: { model: fixtures.name } };
export const PresenceFriends: Story = { args: { model: fixtures.presence } };
export const PresenceEveryone: Story = {
  args: { model: { step: "presence", audience: "everyone" } },
};
export const PresenceNobody: Story = {
  args: { model: { step: "presence", audience: "nobody" } },
};
export const Fresh: Story = { args: { model: fixtures.fresh } };
export const BackupReminder: Story = { args: { model: fixtures.backup } };
export const Restoring: Story = {
  args: { model: fixtures.restoring },
  parameters: { haruspex: {} },
};
export const RestoreError: Story = {
  args: { model: fixtures.error },
  parameters: { haruspex: {} },
};
export const Done: Story = { args: { model: fixtures.done } };
