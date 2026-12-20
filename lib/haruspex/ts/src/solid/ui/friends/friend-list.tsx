import { For, Show } from "solid-js";
import type { FriendAction, FriendListViewModel } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";
import { PersonRow, type PersonRowClasses } from "../people/person-row.jsx";
import { PresenceDot, type PresenceDotClasses } from "../people/presence-dot.jsx";
import { StatusBadge } from "../people/status-badge.jsx";
import { EmptyState, type EmptyStateClasses } from "../shared/empty-state.jsx";

export interface FriendListClasses {
  root?: string;
  heading?: string;
  group?: string;
  groupHeading?: string;
  list?: string;
  row?: string;
  person?: PersonRowClasses;
  details?: string;
  status?: string;
  presence?: PresenceDotClasses;
  lastSeen?: string;
  muted?: string;
  menu?: string;
  menuToggle?: string;
  menuActions?: string;
  menuAction?: string;
  empty?: EmptyStateClasses;
}

export interface FriendListProps {
  model: FriendListViewModel;
  ariaLabel?: string;
  onAction?(action: FriendAction, personId: string): void; // needs: peer.friendManagement
  class?: string;
  classes?: FriendListClasses;
}

const actions: readonly FriendAction[] = ["alias", "mute", "block", "remove"];

export function FriendList(props: FriendListProps) {
  return (
    <section class={joinClasses("hx-friend-list", props.classes?.root, props.class)} aria-label={props.ariaLabel ?? "friends"}>
      <h3 class={joinClasses("hx-friend-list__heading", props.classes?.heading)}>friends</h3>
      <Show when={props.model.groups.some(group => group.friends.length)} fallback={<EmptyState title="no friends yet" detail="accepted friend requests will appear here." classes={props.classes?.empty} />}>
        <For each={props.model.groups}>{group => (
          <Show when={group.friends.length}>
            <div class={joinClasses("hx-friend-list__group", props.classes?.group)}>
              <h4 class={joinClasses("hx-friend-list__heading", props.classes?.groupHeading)}>{group.heading}</h4>
              <ul role="list" class={joinClasses("hx-friend-list__items", props.classes?.list)}>
                <For each={group.friends}>{friend => (
                  <li class={joinClasses("hx-friend-list__row", props.classes?.row)}>
                    <div class={joinClasses("hx-friend-list__details", props.classes?.details)}>
                      <PersonRow person={friend.alias ? { ...friend.person, name: friend.alias } : friend.person} classes={props.classes?.person} />
                      <div class={joinClasses("hx-friend-list__status", props.classes?.status)}>
                        <PresenceDot presence={friend.presence} classes={props.classes?.presence} />
                        <Show when={friend.lastSeen}>
                          <span class={joinClasses("hx-friend-list__last-seen", props.classes?.lastSeen)}>last seen {friend.lastSeen}</span>
                        </Show>
                        <Show when={friend.muted}><StatusBadge text="muted" class={props.classes?.muted} /></Show>
                      </div>
                    </div>
                    <details class={props.classes?.menu}>
                      <summary class={joinClasses("hx-friend-list__menu-toggle", props.classes?.menuToggle)} aria-label={`actions for ${friend.alias || friend.person.name}`}>actions</summary>
                      <div class={joinClasses("hx-friend-list__menu-actions", props.classes?.menuActions)}>
                        <For each={actions}>{action => (
                          <button
                            type="button"
                            class={joinClasses("hx-button", "hx-button--secondary", props.classes?.menuAction)}
                            disabled={!props.onAction}
                            onClick={() => props.onAction?.(action, friend.person.id)}
                          >{action}</button>
                        )}</For>
                      </div>
                    </details>
                  </li>
                )}</For>
              </ul>
            </div>
          </Show>
        )}</For>
      </Show>
    </section>
  );
}
