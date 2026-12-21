import { Show } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendPresence, FriendView } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export interface FriendRowClasses {
  root?: string;
  avatar?: string;
  presence?: string;
  copy?: string;
  name?: string;
  alias?: string;
  description?: string;
  marker?: string;
  chevron?: string;
}

export interface FriendRowProps extends Pick<FriendView, "onlineOn"> {
  person: PersonView; // needs: peer.friendDirectory
  presence: FriendPresence; // needs: peer.presence
  alias?: string; // needs: peer.friendManagement
  marker?: "relayed" | "hub"; // needs: peer.relayMarker
  selected?: boolean;
  onSelect: (personId: string) => void;
  class?: string;
  classes?: FriendRowClasses;
}

export function FriendRow(props: FriendRowProps) {
  const t = useT();
  const deviceStatus = () => props.presence === "online" && props.onlineOn ? t("friends-online-on", { device: props.onlineOn }) : undefined;
  return (
    <button
      type="button"
      class={joinClasses("hx-friend-row", props.classes?.root, props.class)}
      aria-label={t("friends-open-details-for", { name: props.person.name })}
      aria-description={deviceStatus()}
      aria-current={props.selected ? "true" : undefined}
      onClick={() => props.onSelect(props.person.id)}
    >
      <span class="hx-friend-row__avatar-wrap" aria-hidden="true">
        <span class={joinClasses("hx-avatar", `hx-avatar--${props.person.tone}`, "hx-friend-row__avatar", props.classes?.avatar)}>{props.person.initials}</span>
        <span class={joinClasses("hx-friend-row__presence", props.classes?.presence)} data-presence={props.presence} />
      </span>
      <span class={joinClasses("hx-friend-row__copy", props.classes?.copy)}>
        <span class="hx-friend-row__title">
          <strong class={joinClasses("hx-friend-row__name", props.classes?.name)}>{props.person.name}</strong>
          <Show when={props.alias}>
            <em class={joinClasses("hx-friend-row__alias", props.classes?.alias)}>({props.alias})</em>
          </Show>
        </span>
        <span class={joinClasses("hx-friend-row__description", props.classes?.description)}>{props.person.description}</span>
        <Show when={deviceStatus()}>{status => (
          <span class={joinClasses("hx-friend-row__description", props.classes?.description)}>{status()}</span>
        )}</Show>
      </span>
      <Show when={props.marker}>
        {marker => <span class={joinClasses("hx-friend-row__marker", props.classes?.marker)} data-marker={marker()}>{t(`friends-row-${marker()}`)}</span>}
      </Show>
      <svg class={joinClasses("hx-friend-row__chevron", props.classes?.chevron)} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m9 6 6 6-6 6" />
      </svg>
    </button>
  );
}
