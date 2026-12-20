import { For, Show } from "solid-js";
import type { FriendRequestListViewModel } from "../../../panel/view-models/friend-requests.js";
import { joinClasses } from "../join-classes.js";
import { StatusBadge, type StatusBadgeClasses } from "../people/status-badge.jsx";
import { EmptyState, type EmptyStateClasses } from "../shared/empty-state.jsx";
import { RequestCard, type RequestCardClasses, type RequestCardProps } from "./request-card.jsx";

export interface RequestListClasses {
  root?: string;
  heading?: string;
  badge?: StatusBadgeClasses;
  section?: string;
  sectionHeading?: string;
  list?: string;
  card?: RequestCardClasses;
  empty?: EmptyStateClasses;
}

export interface RequestListProps {
  model: FriendRequestListViewModel;
  ariaLabel?: string;
  onAction?: RequestCardProps["onAction"];
  class?: string;
  classes?: RequestListClasses;
}

export function RequestList(props: RequestListProps) {
  return (
    <section class={joinClasses("hx-request-list", props.classes?.root, props.class)} aria-label={props.ariaLabel ?? "requests"}>
      <h3 class={joinClasses("hx-request-list__heading", props.classes?.heading)}>
        requests
        <Show when={props.model.pendingCount > 0}>
          <StatusBadge text={`${props.model.pendingCount} pending`} classes={props.classes?.badge} />
        </Show>
      </h3>
      <Show when={props.model.incoming.length || props.model.outgoing.length} fallback={<EmptyState title="no requests" detail="friend requests and their outcomes will appear here." classes={props.classes?.empty} />}>
        <Show when={props.model.incoming.length}>
          <div class={joinClasses("hx-request-list__section", props.classes?.section)}>
            <h4 class={joinClasses("hx-request-list__section-heading", props.classes?.sectionHeading)}>incoming</h4>
            <ul role="list" class={joinClasses("hx-request-list__items", props.classes?.list)}>
              <For each={props.model.incoming}>{request => <li><RequestCard request={request} onAction={props.onAction} classes={props.classes?.card} /></li>}</For>
            </ul>
          </div>
        </Show>
        <Show when={props.model.outgoing.length}>
          <div class={joinClasses("hx-request-list__section", props.classes?.section)}>
            <h4 class={joinClasses("hx-request-list__section-heading", props.classes?.sectionHeading)}>my requests</h4>
            <ul role="list" class={joinClasses("hx-request-list__items", props.classes?.list)}>
              <For each={props.model.outgoing}>{request => <li><RequestCard request={request} classes={props.classes?.card} /></li>}</For>
            </ul>
          </div>
        </Show>
      </Show>
    </section>
  );
}
