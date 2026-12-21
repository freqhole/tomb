import { createUniqueId, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { EmptyState } from "../shared/empty-state.jsx";

export interface ProfileViewDetails {
  name?: string;
  bio?: string;
  accent?: string;
}

export type ProfileViewTranslate = (key: "title" | "empty" | "accent") => string;

export interface ProfileViewClasses {
  root?: string;
  heading?: string;
  avatar?: string;
  name?: string;
  bio?: string;
  accent?: string;
  empty?: string;
}

export interface ProfileViewProps {
  profile?: ProfileViewDetails;
  avatar?: JSX.Element;
  translate: ProfileViewTranslate;
  class?: string;
  classes?: ProfileViewClasses;
}

export function ProfileView(props: ProfileViewProps) {
  const headingId = createUniqueId();
  return (
    <section class={joinClasses("hx-profile-view", props.classes?.root, props.class)} aria-labelledby={headingId}>
      <h2 id={headingId} class={props.classes?.heading}>{props.translate("title")}</h2>
      <Show
        when={props.profile?.name || props.profile?.bio || props.profile?.accent || props.avatar}
        fallback={<EmptyState title={props.translate("empty")} class={props.classes?.empty} />}
      >
        <Show when={props.avatar}><div class={props.classes?.avatar}>{props.avatar}</div></Show>
        <Show when={props.profile?.name}><p class={joinClasses("hx-profile-view__name", props.classes?.name)}>{props.profile?.name}</p></Show>
        <Show when={props.profile?.bio}><p class={joinClasses("hx-profile-view__bio", props.classes?.bio)}>{props.profile?.bio}</p></Show>
        <Show when={props.profile?.accent}><p class={props.classes?.accent}>{props.translate("accent")}: {props.profile?.accent}</p></Show>
      </Show>
    </section>
  );
}
