import type { ProfileAccentOption, ProfileDraft, ProfileEditorTranslate, ProfileViewDetails, ProfileViewTranslate } from "@freqhole/haruspex/solid/ui";
import { storyPeople } from "@freqhole/haruspex/testing";

const editorCopy = {
  title: "edit your profile",
  name: "display name",
  bio: "bio",
  avatar: "avatar reference",
  accent: "accent",
  "no-accent": "no accent",
  save: "save profile",
  saving: "saving your profile",
  saved: "profile saved",
} satisfies Record<Parameters<ProfileEditorTranslate>[0], string>;

const viewCopy = {
  title: "profile",
  empty: "no profile details to show",
  accent: "accent",
} satisfies Record<Parameters<ProfileViewTranslate>[0], string>;

export const translateProfileEditor: ProfileEditorTranslate = key => editorCopy[key];
export const translateProfileView: ProfileViewTranslate = key => viewCopy[key];

export const accentOptions = [
  { value: "pink", label: "pink" },
  { value: "violet", label: "violet" },
  { value: "blue", label: "blue" },
] satisfies readonly ProfileAccentOption[];

export const profileDrafts = {
  empty: { name: "", bio: "", avatar: "", accent: "" },
  filled: {
    name: storyPeople.nancy.name,
    bio: "record collector and occasional radio host.",
    avatar: "nancy-avatar",
    accent: storyPeople.nancy.tone,
  },
} satisfies Record<string, ProfileDraft>;

export const avatarReference = profileDrafts.filled.avatar;

export function NancyAvatar() {
  return (
    <span class={`hx-avatar hx-avatar--${storyPeople.nancy.tone}`} role="img" aria-label="nancy's avatar">
      {storyPeople.nancy.initials}
    </span>
  );
}

type ProfilePreview = { profile?: ProfileViewDetails; showAvatar?: boolean };

export const audiencePreviews: Record<"me" | "friend" | "stranger" | "requester", ProfilePreview> = {
  me: {
    profile: { name: profileDrafts.filled.name, bio: profileDrafts.filled.bio, accent: profileDrafts.filled.accent },
    showAvatar: true,
  },
  friend: { profile: { name: profileDrafts.filled.name, bio: profileDrafts.filled.bio }, showAvatar: true },
  stranger: {},
  requester: { profile: { name: profileDrafts.filled.name } },
};
