import { AvatarPicker, ProfileEditor } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { accentOptions, avatarImageUrl, avatarReference, NancyAvatar, profileDrafts as drafts, translateAvatarPicker, translateProfileEditor } from "./fixtures";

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

const picker = { onPick: fn(), onSave: fn(), onClear: fn() };

export const WithAvatarPicker: Story = {
  args: { draft: drafts.filled },
  render: args => (
    <main>
      <ProfileEditor
        {...args}
        avatarPreview={
          <AvatarPicker
            name={people.nancy.name} initials={people.nancy.initials} tone={people.nancy.tone}
            state="preview" value={avatarImageUrl} maxBytes={256 * 1024} translate={translateAvatarPicker}
            onPick={picker.onPick} onSave={picker.onSave} onClear={picker.onClear}
          />
        }
      />
    </main>
  ),
  parameters: {
    docs: { description: { story: "the avatar picker composed into the editor's avatar preview slot." } },
    haruspex: { flow: "F5", previewOnly: true, needs: ["peer.setProfile", "peer.avatarBlob"] },
  },
};
