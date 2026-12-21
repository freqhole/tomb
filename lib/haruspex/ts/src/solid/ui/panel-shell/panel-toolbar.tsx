import { Show, type JSX } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendPresence } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export type PanelToolbarItem = "requests" | "profile";

export interface PanelToolbarClasses {
  root?: string;
  button?: string;
  badge?: string;
  avatar?: string;
  presence?: string;
  extra?: string;
}

export interface PanelToolbarProps {
  me: PersonView;
  presence: FriendPresence; // needs: peer.presence
  requestCount: number; // needs: peer.requestInbox
  active?: PanelToolbarItem;
  onRequests: () => void;
  onProfile: () => void;
  // host-supplied controls drawn before the avatar; nothing by default
  extra?: JSX.Element;
  class?: string;
  classes?: PanelToolbarClasses;
}

export function PanelToolbar(props: PanelToolbarProps) {
  const t = useT();
  const pressed = (item: PanelToolbarItem) => (props.active === item ? "true" : "false");
  const buttonClass = (...extra: Array<string | undefined>) => joinClasses("hx-panel-toolbar__button", props.classes?.button, ...extra);
  const badge = () => (props.requestCount > 99 ? "99+" : String(props.requestCount));

  return (
    <div class={joinClasses("hx-panel-toolbar", props.classes?.root, props.class)}>
      <button
        type="button"
        class={buttonClass()}
        aria-label={props.requestCount > 0 ? t("panel-toolbar-requests-count", { count: String(props.requestCount) }) : t("panel-toolbar-requests")}
        aria-pressed={pressed("requests")}
        onClick={() => props.onRequests()}
      >
        <svg class="hx-panel-toolbar__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="m3 7 9 6 9-6" />
        </svg>
        <Show when={props.requestCount > 0}>
          <span class={joinClasses("hx-panel-toolbar__badge", props.classes?.badge)} aria-hidden="true">{badge()}</span>
        </Show>
      </button>
      <Show when={props.extra}>
        <div class={joinClasses("hx-panel-toolbar__extra", props.classes?.extra)}>{props.extra}</div>
      </Show>
      <button
        type="button"
        class={buttonClass("hx-panel-toolbar__profile")}
        aria-label={t("panel-toolbar-profile", { name: props.me.name })}
        aria-pressed={pressed("profile")}
        onClick={() => props.onProfile()}
      >
        <span class={joinClasses("hx-avatar", `hx-avatar--${props.me.tone}`, "hx-panel-toolbar__avatar", props.classes?.avatar)} aria-hidden="true">
          {props.me.initials}
        </span>
        <span class={joinClasses("hx-panel-toolbar__presence", props.classes?.presence)} data-presence={props.presence} aria-hidden="true" />
      </button>
    </div>
  );
}
