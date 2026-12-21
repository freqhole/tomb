import { AccentSwatchRow, AvatarPicker, ProfileEditor, type AvatarPickerProps, type ProfileDraft, type ProfileEditorProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import {
  accentOptions, avatarImageUrl, avatarReference, NancyAvatar, profileDrafts as drafts, swatchOptions,
  translateAccentSwatchRow, translateAvatarPicker, translateProfileEditor,
} from "./fixtures";

type EditorArgs = ProfileEditorProps & {
  onAvatarPick: AvatarPickerProps["onPick"];
  onAvatarSave: AvatarPickerProps["onSave"];
  onAvatarClear: AvatarPickerProps["onClear"];
};

const meta = {
  title: "Components/Profile/Profile editor",
  component: ProfileEditor,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the editor with the accent swatch row and the avatar picker in its accentPicker and avatarPicker slots. without the slots it falls back to a select and a reference field." } },
    haruspex: { flow: "F5", previewOnly: true, needs: ["peer.setProfile", "peer.avatarBlob"] },
  },
  args: {
    draft: drafts.empty,
    translate: translateProfileEditor,
    onFieldChange: fn(),
    onSave: fn(),
    onAvatarPick: fn(),
    onAvatarSave: fn(),
    onAvatarClear: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    const change = (field: keyof ProfileDraft, value: string) => {
      args.onFieldChange(field, value);
      updateArgs({ draft: { ...args.draft, [field]: value } });
    };
    return (
      <main>
        <ProfileEditor
          {...args}
          onFieldChange={change}
          accentPicker={
            <AccentSwatchRow
              label={translateProfileEditor("accent")} options={swatchOptions} selected={args.draft.accent} allowNone
              translate={translateAccentSwatchRow} onSelect={value => change("accent", value)}
            />
          }
          avatarPicker={
            <AvatarPicker
              name={people.nancy.name} initials={people.nancy.initials} tone={people.nancy.tone}
              state={args.draft.avatar ? "preview" : "empty"} value={args.draft.avatar ? avatarImageUrl : undefined}
              maxBytes={256 * 1024} translate={translateAvatarPicker}
              onPick={args.onAvatarPick} onSave={args.onAvatarSave}
              onClear={() => { args.onAvatarClear(); change("avatar", ""); }}
            />
          }
        />
      </main>
    );
  },
} satisfies Meta<EditorArgs>;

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

export const WithoutPickers: Story = {
  args: { draft: drafts.filled, accentOptions },
  render: args => (
    <main>
      <ProfileEditor {...args} avatarPreview={args.draft.avatar === avatarReference ? <NancyAvatar /> : undefined} />
    </main>
  ),
  parameters: { docs: { description: { story: "with no slots the editor falls back to an accent select and an avatar reference field with a preview." } } },
};
