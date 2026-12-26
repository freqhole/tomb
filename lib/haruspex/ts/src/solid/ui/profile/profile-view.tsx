import { createUniqueId, Show, splitProps } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { HxPresentationCard, type PresentationCard } from "../presentation/index.js";
import { EmptyState } from "../shared/empty-state.jsx";

export type ProfileViewDetails = Partial<PresentationCard>;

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
  class?: string;
  classes?: ProfileViewClasses;
}

export function ProfileView(props: ProfileViewProps) {
  const t = useT();
  const headingId = createUniqueId();
  const disclosed = () => {
    const profile = props.profile;
    return profile?.name || profile?.bio || profile?.picture || profile?.accent ? profile : undefined;
  };
  return (
    <section class={joinClasses("hx-profile-view", props.classes?.root, props.class)} aria-labelledby={headingId}>
      <h2 id={headingId} class={props.classes?.heading}>{t("profile-view-title")}</h2>
      <Show when={disclosed()} fallback={<EmptyState title={t("profile-view-empty")} class={props.classes?.empty} />}>{profile => (
        <HxPresentationCard card={profile()} classes={splitProps(props.classes ?? {}, ["root", "heading", "empty", "accent"])[1]}>
          <Show when={profile().accent}>{accent => <span class={props.classes?.accent}>{t("profile-view-accent", { accent: accent() })}</span>}</Show>
        </HxPresentationCard>
      )}</Show>
    </section>
  );
}
