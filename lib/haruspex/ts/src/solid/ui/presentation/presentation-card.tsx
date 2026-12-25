import { createMemo, createSignal, Show, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { PersonView, PresentationCard } from "../../../panel/view-models/add-friend.js";
import type { ContactProfile } from "../../../social/profile/contact-profile.js";
import {
  PROFILE_BIO_MAX_CHARS,
  PROFILE_BIO_MAX_LINES,
  PROFILE_DISPLAY_NAME_MAX_CHARS,
} from "../../../social/profile/values.js";
import { joinClasses } from "../join-classes.js";
import { avatarAccent, avatarAccentStyle } from "../people/avatar-accent.js";
import { avatarPicture } from "../people/avatar-picture.js";
import { memberInitial } from "../people/member-avatar-stack.jsx";
import { AvatarWithStatus, type AvatarPresence } from "./avatar-with-status.jsx";

function boundedText(value: string | null | undefined, maxChars: number, maxLines: number): string {
  const lines = value?.split("\n", maxLines + 1) ?? [];
  const text = lines.slice(0, maxLines).join("\n");
  const chars = Array.from(text);
  return lines.length > maxLines || chars.length > maxChars
    ? `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`
    : text;
}

export function HxPresentationCard(props: {
  card: Partial<PresentationCard & Pick<PersonView, "initials" | "tone" | "description"> & Pick<ContactProfile, "avatar">>;
  kindLabel?: string;
  heading?: boolean;
  avatarOnly?: boolean;
  nameId?: string;
  nameSuffix?: JSX.Element;
  /** draws the presence dot on the avatar, with its text alternative. */
  presence?: AvatarPresence;
  children?: JSX.Element;
  class?: string;
  classes?: Partial<Record<"root" | "avatar" | "presence" | "copy" | "name" | "bio" | "description" | "kindLabel", string>>;
}) {
  const [failedPicture, setFailedPicture] = createSignal<string>();
  const name = createMemo(() => boundedText(props.card.name, PROFILE_DISPLAY_NAME_MAX_CHARS, 1));
  const bio = createMemo(() => boundedText(props.card.bio === undefined ? props.card.description : props.card.bio, PROFILE_BIO_MAX_CHARS, PROFILE_BIO_MAX_LINES));
  const picture = createMemo(() => avatarPicture(props.card));
  const accent = () => avatarAccent(props.card.accent);
  const tone = () => {
    const value = props.card.accent;
    return typeof value === "string" && /^(pink|violet|blue|green|orange|yellow|teal|rose)$/u.test(value) ? value : props.card.tone;
  };

  return (
    <Dynamic component={props.heading ? "div" : "span"} class={joinClasses("hx-person", props.classes?.root, props.class)}>
      <Show when={name() || picture() || props.card.initials}>
        <AvatarWithStatus presence={props.presence} classes={{ dot: props.classes?.presence }}>
          <span class="hx-person__avatar-wrap" aria-hidden="true">
            <span class={joinClasses("hx-avatar", "hx-person__avatar", tone() && `hx-avatar--${tone()}`, props.classes?.avatar)}
              style={{ "--hx-picture-accent": accent() ?? (tone() ? `var(--hx-avatar-${tone()})` : undefined), ...avatarAccentStyle(accent()) }}>
              <Show keyed when={picture() !== failedPicture() && picture()} fallback={props.card.initials ?? memberInitial(name())}>
                {src => <img src={src} alt="" width={48} height={48} onError={() => setFailedPicture(src)} />}
              </Show>
            </span>
          </span>
        </AvatarWithStatus>
      </Show>
      <Show when={!props.avatarOnly}><Dynamic component={props.heading ? "div" : "span"} class={joinClasses("hx-person__copy", props.classes?.copy)}>
        <Show when={props.kindLabel}><span class={joinClasses("hx-eyebrow", props.classes?.kindLabel)}>{props.kindLabel}</span></Show>
        <Show when={name()}>
          <Dynamic component={props.heading ? "h2" : "span"} id={props.nameId} class="hx-person__title">
            <strong class={joinClasses("hx-person__name", props.classes?.name)}>{name()}</strong>
            {props.nameSuffix}
          </Dynamic>
        </Show>
        <Show when={bio()}><span class={joinClasses("hx-person__bio", props.classes?.bio ?? props.classes?.description)}>{bio()}</span></Show>
        {props.children}
      </Dynamic></Show>
    </Dynamic>
  );
}
