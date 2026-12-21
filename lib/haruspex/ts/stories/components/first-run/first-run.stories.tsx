import { FirstRun } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { firstRunFixtures as fixtures } from "./fixtures";

const meta = {
  title: "Components/First run/Identity setup",
  component: FirstRun,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F1", previewOnly: true, needs: ["identity.onboarding"] } },
  args: { model: fixtures.welcome, onNameChange: fn(), onAudienceChange: fn(), onAction: fn() },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <main>
        <FirstRun {...args} onAudienceChange={audience => {
          args.onAudienceChange?.(audience);
          if (args.model.step === "presence") updateArgs({ model: { ...args.model, audience } });
        }} onNameChange={name => {
          args.onNameChange(name);
          if (args.model.step === "name") updateArgs({
            model: {
              ...args.model,
              name,
              preview: name.trim() ? {
                person: { ...fixtures.name.preview.person, name, initials: name.trim().slice(0, 1).toUpperCase() },
              } : undefined,
            },
          });
        }} />
      </main>
    );
  },
} satisfies Meta<typeof FirstRun>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Welcome: Story = {};
export const CreateOrRestore: Story = {
  args: { model: fixtures.choice },
  parameters: { haruspex: { needs: ["identity.onboarding", "identity.restore"] } },
};
export const LinkExisting: Story = {
  args: { model: fixtures.choice, onLink: fn() },
  parameters: { haruspex: { flow: "F14", needs: ["peer.deviceLink"], milestone: "DEV1" } },
};
export const NameIdentity: Story = { args: { model: fixtures.name } };
const presenceNeeds = { haruspex: { needs: ["identity.onboarding", "peer.presence"] } };
export const PresenceFriends: Story = { args: { model: fixtures.presence }, parameters: presenceNeeds };
export const PresenceEveryone: Story = {
  args: { model: { step: "presence", audience: "everyone" } },
  parameters: presenceNeeds,
};
export const PresenceNobody: Story = {
  args: { model: { step: "presence", audience: "nobody" } },
  parameters: presenceNeeds,
};
export const Fresh: Story = { args: { model: fixtures.fresh } };
export const BackupReminder: Story = { args: { model: fixtures.backup } };
export const Restoring: Story = {
  args: { model: fixtures.restoring },
  parameters: { haruspex: { needs: ["identity.restore"] } },
};
export const RestoreError: Story = {
  args: { model: fixtures.error },
  parameters: { haruspex: { needs: ["identity.restore"] } },
};
export const Done: Story = { args: { model: fixtures.done } };
