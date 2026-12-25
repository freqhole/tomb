import { For, Show, useContext } from "solid-js";
import type { FriendRequestAction, FriendRequestView } from "../../../panel/view-models/friend-requests.js";
import { joinClasses } from "../join-classes.js";
import { PersonRow, type PersonRowClasses } from "../people/person-row.jsx";
import { PersonProfiles } from "../people/person-profile-ref.jsx";
import { StatusBadge, type StatusBadgeClasses } from "../people/status-badge.jsx";
import { useT } from "../i18n/context.jsx";

export interface RequestCardClasses {
  root?: string;
  header?: string;
  person?: PersonRowClasses;
  status?: StatusBadgeClasses;
  introduction?: string;
  mutualFriends?: string;
  actions?: string;
  action?: string;
}

export interface RequestCardProps {
  request: FriendRequestView;
  actions?: readonly FriendRequestAction[];
  onAction?(action: FriendRequestAction, requestId: string): void;
  profileRef?: boolean;
  class?: string;
  classes?: RequestCardClasses;
}

const actions: readonly FriendRequestAction[] = ["accept", "decline", "block", "ignore"]; // needs: peer.ignoreRequest

export function RequestCard(props: RequestCardProps) {
  const t = useT();
  const profiles = useContext(PersonProfiles);
  const status = () => props.request.status === "queued offline" ? "queued-offline" : props.request.status;
  const mutualFriends = () => props.request.direction === "incoming" ? props.request.mutualFriends : undefined;
  return (
    <article class={joinClasses("hx-request-card", props.classes?.root, props.class)} aria-label={t(`requests-card-${props.request.direction}`, { name: props.request.person.name })}>
      <header class={joinClasses("hx-request-card__header", props.classes?.header)}>
        <PersonRow person={props.request.person} classes={props.classes?.person} profileRef={props.profileRef ?? Boolean(profiles)} />
        <StatusBadge text={t(`requests-status-${status()}`)} classes={props.classes?.status} />
      </header>
      <Show when={props.request.introduction}>
        <blockquote class={joinClasses("hx-request-card__detail", props.classes?.introduction)}>{props.request.introduction}</blockquote>
      </Show>
      <Show when={mutualFriends()?.length ? mutualFriends() : undefined}>
        {names => <p class={joinClasses("hx-request-card__detail", props.classes?.mutualFriends)}>{t("requests-card-mutual-friends", { names: names().join(", ") })}</p>}
      </Show>
      <Show when={props.request.direction === "incoming" && props.request.status === "pending"}>
        <div class={joinClasses("hx-request-card__actions", props.classes?.actions)}>
          <For each={props.actions ?? actions}>{action => (
            <button
              type="button"
              class={joinClasses("hx-button", action === "accept" ? "hx-button--primary" : "hx-button--secondary", props.classes?.action)}
              disabled={!props.onAction}
              onClick={() => props.onAction?.(action, props.request.id)}
            >{t(`requests-action-${action}`)}</button>
          )}</For>
        </div>
      </Show>
    </article>
  );
}
