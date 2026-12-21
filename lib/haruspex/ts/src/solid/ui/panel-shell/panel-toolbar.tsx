import { Show } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendPresence } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";

export type PanelToolbarTranslate = (key: "add" | "requests" | "requests-count" | "transfers" | "profile") => string;

export type PanelToolbarItem = "add" | "requests" | "transfers" | "profile";

export interface PanelToolbarClasses {
  root?: string;
  button?: string;
  add?: string;
  badge?: string;
  avatar?: string;
  presence?: string;
}

export interface PanelToolbarProps {
  me: PersonView;
  presence: FriendPresence; // needs: peer.presence
  requestCount: number; // needs: peer.requestInbox
  transfersActive?: boolean; // needs: peer.transfers
  active?: PanelToolbarItem;
  onAdd: () => void;
  onRequests: () => void;
  onTransfers: () => void;
  onProfile: () => void;
  translate: PanelToolbarTranslate;
  class?: string;
  classes?: PanelToolbarClasses;
}

export function PanelToolbar(props: PanelToolbarProps) {
  const pressed = (item: PanelToolbarItem) => (props.active === item ? "true" : "false");
  const buttonClass = (...extra: Array<string | undefined>) => joinClasses("hx-panel-toolbar__button", props.classes?.button, ...extra);
  const badge = () => (props.requestCount > 99 ? "99+" : String(props.requestCount));

  return (
    <div class={joinClasses("hx-panel-toolbar", props.classes?.root, props.class)}>
      <button
        type="button"
        class={buttonClass("hx-panel-toolbar__add", props.classes?.add)}
        aria-label={props.translate("add")}
        aria-pressed={pressed("add")}
        onClick={() => props.onAdd()}
      >
        <span aria-hidden="true">+</span>
      </button>
      <button
        type="button"
        class={buttonClass()}
        aria-label={props.requestCount > 0 ? `${props.translate("requests")} (${props.translate("requests-count")}: ${props.requestCount})` : props.translate("requests")}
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
      <button
        type="button"
        class={buttonClass()}
        aria-label={props.translate("transfers")}
        aria-pressed={pressed("transfers")}
        data-active={props.transfersActive ? "true" : undefined}
        onClick={() => props.onTransfers()}
      >
        <svg class="hx-panel-toolbar__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M8 20V4m0 0L4 8m4-4 4 4" />
          <path d="M16 4v16m0 0 4-4m-4 4-4-4" />
        </svg>
      </button>
      <button
        type="button"
        class={buttonClass("hx-panel-toolbar__profile")}
        aria-label={`${props.translate("profile")}: ${props.me.name}`}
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
