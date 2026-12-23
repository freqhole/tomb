import { For, Show } from "solid-js";
import type { FriendRequestListViewModel } from "../../../panel/view-models/friend-requests.js";
import { joinClasses } from "../join-classes.js";
import { StatusBadge, type StatusBadgeClasses } from "../people/status-badge.jsx";
import { EmptyState, type EmptyStateClasses } from "../shared/empty-state.jsx";
import { RequestCard, type RequestCardClasses, type RequestCardProps } from "./request-card.jsx";
import { useT } from "../i18n/context.jsx";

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
  actions?: RequestCardProps["actions"];
  onAction?: RequestCardProps["onAction"];
  class?: string;
  classes?: RequestListClasses;
}

export function RequestList(props: RequestListProps) {
  const t = useT();
  return (
    <section class={joinClasses("hx-request-list", props.classes?.root, props.class)} aria-label={props.ariaLabel ?? t("requests-list-title")}>
      <h3 class={joinClasses("hx-request-list__heading", props.classes?.heading)}>
        {t("requests-list-title")}
        <Show when={props.model.pendingCount > 0}>
          <StatusBadge text={t("requests-list-pending", { count: props.model.pendingCount })} classes={props.classes?.badge} />
        </Show>
      </h3>
      <Show when={props.model.incoming.length || props.model.outgoing.length} fallback={<EmptyState title={t("requests-list-empty")} detail={t("requests-list-empty-detail")} classes={props.classes?.empty} />}>
        <div class={joinClasses("hx-request-list__section", props.classes?.section)}>
          <h4 class={joinClasses("hx-request-list__section-heading", props.classes?.sectionHeading)}>{t("requests-list-incoming")}</h4>
          <Show when={props.model.incoming.length} fallback={<EmptyState title={t("requests-list-empty-incoming")} classes={props.classes?.empty} />}>
            <ul role="list" class={joinClasses("hx-request-list__items", props.classes?.list)}>
              <For each={props.model.incoming}>{request => <li><RequestCard request={request} actions={props.actions} onAction={props.onAction} classes={props.classes?.card} /></li>}</For>
            </ul>
          </Show>
        </div>
        <div class={joinClasses("hx-request-list__section", props.classes?.section)}>
          <h4 class={joinClasses("hx-request-list__section-heading", props.classes?.sectionHeading)}>{t("requests-list-outgoing")}</h4>
          <Show when={props.model.outgoing.length} fallback={<EmptyState title={t("requests-list-empty-outgoing")} classes={props.classes?.empty} />}>
            <ul role="list" class={joinClasses("hx-request-list__items", props.classes?.list)}>
              <For each={props.model.outgoing}>{request => <li><RequestCard request={request} classes={props.classes?.card} /></li>}</For>
            </ul>
          </Show>
        </div>
      </Show>
    </section>
  );
}
