import { For, Show } from "solid-js";
import type { FriendAction, FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";
import { PersonRow, type PersonRowClasses } from "../people/person-row.jsx";
import { PresenceDot, type PresenceDotClasses } from "../people/presence-dot.jsx";
import { EmptyState, type EmptyStateClasses } from "../shared/empty-state.jsx";
import { useT } from "../i18n/context.jsx";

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
  menu?: string;
  menuToggle?: string;
  menuActions?: string;
  menuAction?: string;
  empty?: EmptyStateClasses;
}

export interface FriendListProps {
  model: FriendListViewModel;
  /** a tag name to section by (that tag first, everyone else under "other"), or "none" to keep the model's sections. */
  groupBy?: string; // needs: peer.friendTags
  ariaLabel?: string;
  onAction?(action: FriendAction, personId: string): void; // needs: peer.friendManagement
  class?: string;
  classes?: FriendListClasses;
}

const actions = ["alias", "block", "remove"] as const;

function sections(model: FriendListViewModel, tag = "none"): FriendListViewModel["groups"] {
  if (tag === "none") return model.groups;
  const friends = model.groups.flatMap(group => group.friends);
  const tagged = (friend: FriendView) => friend.tags?.includes(tag) ?? false;
  return [
    { id: `tag:${tag}`, heading: tag, friends: friends.filter(tagged) },
    { id: "other", heading: "other", friends: friends.filter(friend => !tagged(friend)) },
  ];
}

export function FriendList(props: FriendListProps) {
  const t = useT();
  return (
    <section class={joinClasses("hx-friend-list", props.classes?.root, props.class)} aria-label={props.ariaLabel ?? t("friends-list-title")}>
      <h3 class={joinClasses("hx-friend-list__heading", props.classes?.heading)}>{t("friends-list-title")}</h3>
      <Show when={props.model.groups.some(group => group.friends.length)} fallback={<EmptyState title={t("friends-list-empty")} detail={t("friends-list-empty-detail")} classes={props.classes?.empty} />}>
        <For each={sections(props.model, props.groupBy)}>{group => (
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
                        <Show when={friend.presence === "online" && friend.onlineOn}>
                          {device => <span>{t("friends-online-on", { device: device() })}</span>}
                        </Show>
                        <Show when={friend.lastSeen}>
                          {time => <span class={joinClasses("hx-friend-list__last-seen", props.classes?.lastSeen)}>{t("friends-list-last-seen", { time: time() })}</span>}
                        </Show>
                      </div>
                    </div>
                    <details class={props.classes?.menu}>
                      <summary class={joinClasses("hx-friend-list__menu-toggle", props.classes?.menuToggle)} aria-label={t("friends-list-actions-for", { name: friend.alias || friend.person.name })}>{t("friends-list-actions")}</summary>
                      <div class={joinClasses("hx-friend-list__menu-actions", props.classes?.menuActions)}>
                        <For each={actions}>{action => (
                          <button
                            type="button"
                            class={joinClasses("hx-button", "hx-button--secondary", props.classes?.menuAction)}
                            disabled={!props.onAction}
                            onClick={() => props.onAction?.(action, friend.person.id)}
                          >{t(`friends-list-${action}`)}</button>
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
