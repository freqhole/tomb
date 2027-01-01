import { Show, type JSX } from "solid-js";
import type { FriendPresence } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export type AvatarPresence = FriendPresence | "connecting";

export interface AvatarWithStatusProps {
  /** no dot without a presence: the avatar renders alone. */
  presence?: AvatarPresence;
  /** false when the surrounding control already names the status (the panel trigger's label does). */
  announce?: boolean;
  children: JSX.Element;
  class?: string;
  classes?: { root?: string; dot?: string };
}

/** any avatar with the presence dot in its corner, and the presence as text for screen readers. */
export function AvatarWithStatus(props: AvatarWithStatusProps) {
  const t = useT();
  return (
    <Show when={props.presence} fallback={props.children}>{presence => (
      <span class={joinClasses("hx-avatar-status", props.classes?.root, props.class)}>
        {props.children}
        <span class={joinClasses("hx-avatar-status__dot", props.classes?.dot)} data-presence={presence()} data-comet-head aria-hidden="true" />
        <Show when={props.announce !== false}>
          <span class="hx-avatar-status__text">
            {presence() === "connecting" ? t("panel-status-connecting") : t(`people-presence-${presence() as FriendPresence}`)}
          </span>
        </Show>
      </span>
    )}</Show>
  );
}
