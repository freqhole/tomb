import type {
  AccentSwatchOption, ProfileAccentOption, ProfileDraft, ProfileViewDetails,
} from "@freqhole/haruspex/solid/ui";
import { nancyAvatar, people } from "../../_data/cast";

// a chosen accent is stored as a hex; this is the palette's pink.
export const nancyAccent = "#ff8fe0";

export const accentOptions = [
  { value: "pink", label: "pink" },
  { value: "violet", label: "violet" },
  { value: "blue", label: "blue" },
] satisfies readonly ProfileAccentOption[];


export const swatchOptions: readonly AccentSwatchOption[] = (["pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose"] as const)
  .map(tone => ({ value: tone, label: tone, tone }));

export const profileDrafts = {
  empty: { name: "", bio: "", avatar: "", accent: "" },
  filled: {
    name: people.nancy.name,
    bio: "record collector and occasional radio host.",
    avatar: "nancy-avatar",
    accent: nancyAccent,
  },
} satisfies Record<string, ProfileDraft>;

export const avatarReference = profileDrafts.filled.avatar;

export function NancyAvatar() {
  return (
    <span class={`hx-avatar hx-avatar--${people.nancy.tone}`}>
      <img class="hx-avatar-picker__image" src={nancyAvatar} alt="nancy's avatar" />
    </span>
  );
}

// a stand-in picture so the preview needs no image asset; literal colors are fine in stories
export const avatarImageUrl = `data:image/svg+xml;base64,${btoa(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff8fe0"/><stop offset="1" stop-color="#a7d6ff"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="26" r="11" fill="#101010" opacity="0.7"/><path d="M12 60c3-13 12-19 20-19s17 6 20 19z" fill="#101010" opacity="0.7"/></svg>',
)}`;

const disclosed = { name: profileDrafts.filled.name, bio: profileDrafts.filled.bio, picture: nancyAvatar };
export const audiencePreviews: Record<"me" | "friend" | "stranger" | "requester", ProfileViewDetails | undefined> = {
  me: { ...disclosed, accent: profileDrafts.filled.accent },
  friend: disclosed,
  stranger: undefined,
  requester: { name: disclosed.name },
};
