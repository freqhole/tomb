import { createUniqueId, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { EmptyState } from "../shared/empty-state.jsx";

export interface ProfileViewDetails {
  name?: string;
  bio?: string;
  accent?: string;
}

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
  class?: string;
  classes?: ProfileViewClasses;
}

export function ProfileView(props: ProfileViewProps) {
  const t = useT();
  const headingId = createUniqueId();
  return (
    <section class={joinClasses("hx-profile-view", props.classes?.root, props.class)} aria-labelledby={headingId}>
      <h2 id={headingId} class={props.classes?.heading}>{t("profile-view-title")}</h2>
      <Show
        when={props.profile?.name || props.profile?.bio || props.profile?.accent || props.avatar}
        fallback={<EmptyState title={t("profile-view-empty")} class={props.classes?.empty} />}
      >
        <Show when={props.avatar}><div class={props.classes?.avatar}>{props.avatar}</div></Show>
        <Show when={props.profile?.name}><p class={joinClasses("hx-profile-view__name", props.classes?.name)}>{props.profile?.name}</p></Show>
        <Show when={props.profile?.bio}><p class={joinClasses("hx-profile-view__bio", props.classes?.bio)}>{props.profile?.bio}</p></Show>
        <Show when={props.profile?.accent}>{accent => <p class={props.classes?.accent}>{t("profile-view-accent", { accent: accent() })}</p>}</Show>
      </Show>
    </section>
  );
}
