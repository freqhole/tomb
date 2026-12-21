import { ProfileEditor } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { accentOptions, avatarReference, NancyAvatar, profileDrafts as drafts, translateProfileEditor } from "./fixtures";

const meta = {
  title: "Components/Profile/Profile editor",
  component: ProfileEditor,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F5", previewOnly: true, needs: ["peer.setProfile"] } },
  args: {
    draft: drafts.empty,
    accentOptions,
    translate: translateProfileEditor,
    onFieldChange: fn(),
    onSave: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <main>
        <ProfileEditor
          {...args}
          avatarPreview={args.draft.avatar === avatarReference ? <NancyAvatar /> : undefined}
          onFieldChange={(field, value) => {
            args.onFieldChange(field, value);
            updateArgs({ draft: { ...args.draft, [field]: value } });
          }}
        />
      </main>
    );
  },
} satisfies Meta<typeof ProfileEditor>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {};
export const Filled: Story = { args: { draft: drafts.filled } };
export const NameTooLong: Story = {
  args: {
    draft: { ...drafts.filled, name: "nancy from the late night record club" },
    nameError: "display name must be 24 characters or fewer.",
  },
};
export const Saving: Story = { args: { draft: drafts.filled, status: "saving" } };
export const Saved: Story = { args: { draft: drafts.filled, status: "saved" } };
