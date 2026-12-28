import { AccentSwatchRow, AvatarPicker, ProfileEditor, type AvatarPickerProps, type ProfileDraft, type ProfileEditorProps } from "@freqhole/haruspex/solid/ui";
import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";
import { nancyAvatar, people } from "../../_data/cast";
import {
  accentOptions, avatarReference, NancyAvatar, profileDrafts as drafts, swatchOptions,
} from "./fixtures";

type EditorArgs = ProfileEditorProps & {
  onAvatarPick: AvatarPickerProps["onPick"];
  onAvatarSave: AvatarPickerProps["onSave"];
  onAvatarClear: AvatarPickerProps["onClear"];
};

// the editor with both picker slots filled; every edit goes to onFieldChange.
function Editor(args: EditorArgs) {
  return (
    <ProfileEditor
      {...args}
      accentPicker={
        <AccentSwatchRow
          options={swatchOptions} selected={args.draft.accent} allowNone
          onSelect={value => args.onFieldChange("accent", value)}
        />
      }
      avatarPicker={
        <AvatarPicker
          name={people.nancy.name} initials={people.nancy.initials} tone={people.nancy.tone}
          state={args.draft.avatar ? "preview" : "empty"} value={args.draft.avatar ? nancyAvatar : undefined}
          maxBytes={256 * 1024}
          onPick={args.onAvatarPick} onSave={args.onAvatarSave}
          onClear={() => { args.onAvatarClear(); args.onFieldChange("avatar", ""); }}
        />
      }
    />
  );
}

const meta = {
  title: "Components/Profile/Profile editor",
  component: ProfileEditor,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the editor with the accent swatch row and the avatar picker in its accentPicker and avatarPicker slots. without the slots it falls back to a select and a reference field." } },
    haruspex: { flow: "F5" },
  },
  args: {
    draft: drafts.empty,
    onFieldChange: fn(),
    onSave: fn(),
    onCancel: fn(),
    onAvatarPick: fn(),
    onAvatarSave: fn(),
    onAvatarClear: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <main>
        <Editor
          {...args}
          onFieldChange={(field: keyof ProfileDraft, value: string) => {
            args.onFieldChange(field, value);
            updateArgs({ draft: { ...args.draft, [field]: value } });
          }}
        />
      </main>
    );
  },
} satisfies Meta<EditorArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  filled: { caption: "a filled-in profile.", args: { draft: drafts.filled } },
  "name too long": {
    caption: "the display name is over the limit and the field says so.",
    args: { draft: { ...drafts.filled, name: "nancy from the late night record club" }, nameError: defaultUiTranslator("profile-error-display-name-too-long") },
  },
  saving: { caption: "the profile is being saved.", args: { draft: drafts.filled, status: "saving" } },
  saved: { caption: "the profile was saved.", args: { draft: drafts.filled, status: "saved" } },
  "without pickers": {
    caption: "with no slots the editor falls back to an accent select and an avatar reference field with a preview.",
    args: { draft: drafts.filled, accentOptions },
  },
} satisfies Record<string, { caption: string; args: Partial<EditorArgs> }>;

// only the "without pickers" state passes accentOptions, the fallback select's choices.
export const States: Story = statesStory(states, (args: EditorArgs) => args.accentOptions
  ? <ProfileEditor {...args} avatarPreview={args.draft.avatar === avatarReference ? <NancyAvatar /> : undefined} />
  : <Editor {...args} />);
