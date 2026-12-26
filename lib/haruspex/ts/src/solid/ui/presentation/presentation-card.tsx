import { createMemo, createSignal, Show, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { PersonView, PresentationCard } from "../../../panel/view-models/add-friend.js";
import { statusLine } from "../../../panel/view-models/status.js";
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
import { useDateFormatter, useNow, useT } from "../i18n/context.jsx";
import { AvatarWithStatus, type AvatarPresence } from "./avatar-with-status.jsx";

function boundedText(value: string | null | undefined, maxChars: number, maxLines: number): string {
  const lines = value?.split("\n", maxLines + 1) ?? [];
  const text = lines.slice(0, maxLines).join("\n");
  const chars = Array.from(text);
  return lines.length > maxLines || chars.length > maxChars
    ? `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`
    : text;
}

export function statusLineText(person: Pick<PersonView, "status" | "bio">) {
  const line = statusLine(person);
  return line?.emoji ? [line.emoji, line.text].filter(Boolean).join(" ") : line?.text;
}

/** a person's status (with when it clears) and bio, each only when set; detail views show both in full. */
export function HxPersonAbout(props: { person: Pick<PersonView, "status" | "bio">; class?: string }) {
  const t = useT();
  const date = useDateFormatter();
  const now = useNow();
  const status = () => props.person.status;
  // a plain span rather than a countdown: "for 1 hour", "today", "this week", else the day it clears.
  const clears = () => {
    const at = status()?.clearAt;
    if (!at) return "";
    const left = at - now();
    if (left <= 60 * 60_000) return t("profile-status-for-hour");
    if (date(at, "day") === date(now(), "day")) return t("profile-status-for-today");
    if (left <= 7 * 24 * 60 * 60_000) return t("profile-status-for-week");
    return t("profile-status-for-until", { date: date(at, "day") });
  };
  return (
    <Show when={status() || props.person.bio}>
      <span class={joinClasses("hx-person-about", props.class)}>
        <Show when={status()}>{current => (
          <span class="hx-person-about__status">
            {[current().emoji, current().text].filter(Boolean).join(" ")}
            <Show when={clears()}>{span => <> <em class="hx-person-about__clears">{span()}</em></>}</Show>
          </span>
        )}</Show>
        <Show when={props.person.bio}>{bio => <span class="hx-person-about__bio">{bio()}</span>}</Show>
      </span>
    </Show>
  );
}

export function HxPresentationCard(props: {
  card: Partial<PresentationCard & Pick<PersonView, "initials" | "tone" | "description" | "status"> & Pick<ContactProfile, "avatar">>;
  kindLabel?: string;
  heading?: boolean;
  avatarOnly?: boolean;
  nameId?: string;
  nameSuffix?: JSX.Element;
  /** false leaves out the status-or-bio line, for views that show HxPersonAbout instead. */
  summary?: false;
  /** draws the presence dot on the avatar, with its text alternative. */
  presence?: AvatarPresence;
  children?: JSX.Element;
  class?: string;
  classes?: Partial<Record<"root" | "avatar" | "presence" | "copy" | "name" | "bio" | "description" | "kindLabel", string>>;
}) {
  const [failedPicture, setFailedPicture] = createSignal<string>();
  const name = createMemo(() => boundedText(props.card.name, PROFILE_DISPLAY_NAME_MAX_CHARS, 1));
  const bio = createMemo(() => props.summary === false ? "" : boundedText(statusLineText(props.card) ?? props.card.bio ?? props.card.description, PROFILE_BIO_MAX_CHARS, PROFILE_BIO_MAX_LINES));
  const picture = createMemo(() => avatarPicture(props.card));
  const shownPicture = () => picture() !== failedPicture() && picture();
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
            {/* initials come from css so they never count as the visible text of a labelled trigger. */}
            <span class={joinClasses("hx-avatar", "hx-person__avatar", tone() && `hx-avatar--${tone()}`, props.classes?.avatar)}
              style={avatarAccentStyle(accent())} data-glyph={shownPicture() ? undefined : props.card.initials ?? memberInitial(name())}>
              <Show keyed when={shownPicture()}>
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
