import { createMemo, createSignal, Show } from "solid-js";
import type { FriendRequestListViewModel, FriendRequestView } from "../../../panel/view-models/friend-requests.js";
import { joinClasses } from "../join-classes.js";
import { memorySource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { FilterChips } from "../list-tools/filter-chips.jsx";
import { StatusBadge, type StatusBadgeClasses } from "../people/status-badge.jsx";
import { EmptyState, type EmptyStateClasses } from "../shared/empty-state.jsx";
import { RequestCard, type RequestCardClasses, type RequestCardProps } from "./request-card.jsx";
import { useT } from "../i18n/context.jsx";

export interface RequestListClasses {
  root?: string;
  heading?: string;
  badge?: StatusBadgeClasses;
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

type Direction = FriendRequestView["direction"];
type Filter = Direction | "expired";
type Row =
  | { kind: "heading"; direction: Direction }
  | { kind: "empty"; direction: Direction }
  | { kind: "request"; request: FriendRequestView };

const handledStatuses: ReadonlySet<string> = new Set(["accepted", "declined", "blocked", "ignored"]);
const handled = (request: FriendRequestView) => handledStatuses.has(request.status);

/** incoming then outgoing requests; handled ones wait behind a toggle and chips narrow the list. */
export function RequestList(props: RequestListProps) {
  const t = useT();
  const [filter, setFilter] = createSignal<Filter[]>([]);
  const [showHandled, setShowHandled] = createSignal(false);
  const all = () => [...props.model.incoming, ...props.model.outgoing];
  const handledCount = createMemo(() => all().filter(handled).length);
  const visible = (requests: readonly FriendRequestView[]) => requests.filter(request => showHandled() || !handled(request));

  const rows = createMemo<Row[]>(() => {
    const chosen = filter()[0];
    if (chosen === "expired") {
      return props.model.outgoing.filter(request => request.status === "expired").map(request => ({ kind: "request", request }));
    }
    return (["incoming", "outgoing"] as const).filter(direction => !chosen || chosen === direction).flatMap(direction => {
      const requests = visible(props.model[direction]);
      return [
        { kind: "heading" as const, direction },
        ...requests.length ? requests.map(request => ({ kind: "request" as const, request })) : [{ kind: "empty" as const, direction }],
      ];
    });
  });
  const source = memorySource(rows, { chunk: 30 });

  return (
    <section class={joinClasses("hx-request-list", props.classes?.root, props.class)} aria-label={props.ariaLabel ?? t("requests-list-title")}>
      <h3 class={joinClasses("hx-request-list__heading", props.classes?.heading)}>
        {t("requests-list-title")}
        <Show when={props.model.pendingCount > 0}>
          <StatusBadge text={t("requests-list-pending", { count: props.model.pendingCount })} classes={props.classes?.badge} />
        </Show>
      </h3>
      <Show when={all().length > 0} fallback={<EmptyState title={t("requests-list-empty")} detail={t("requests-list-empty-detail")} classes={props.classes?.empty} />}>
        <div class="hx-request-list__tools">
          <FilterChips label={t("requests-list-filter")} selected={filter()} onChange={setFilter} options={[
            { value: "incoming", label: t("requests-list-incoming"), count: visible(props.model.incoming).length },
            { value: "outgoing", label: t("requests-list-outgoing"), count: visible(props.model.outgoing).length },
            { value: "expired", label: t("requests-status-expired"), count: props.model.outgoing.filter(request => request.status === "expired").length },
          ]} />
          <Show when={handledCount() > 0}>
            <button type="button" class="hx-request-list__handled" onClick={() => setShowHandled(value => !value)}>
              {showHandled() ? t("requests-list-hide-handled") : t("requests-list-show-handled", { count: handledCount() })}
            </button>
          </Show>
        </div>
        <VirtualList
          source={source}
          key={row => row.kind === "request" ? `${row.request.direction}:${row.request.id}` : `${row.kind}:${row.direction}`}
          label={props.ariaLabel ?? t("requests-list-title")}
          estimateSize={120}
          empty={<EmptyState title={t("requests-list-empty-filtered")} classes={props.classes?.empty} />}
        >
          {row => {
            const current = row();
            if (current.kind === "heading") {
              return <h4 class="hx-request-list__section-heading">{t(current.direction === "incoming" ? "requests-list-incoming" : "requests-list-outgoing")}</h4>;
            }
            if (current.kind === "empty") {
              return <EmptyState title={t(current.direction === "incoming" ? "requests-list-empty-incoming" : "requests-list-empty-outgoing")} classes={props.classes?.empty} />;
            }
            return current.request.direction === "incoming"
              ? <RequestCard request={current.request} actions={props.actions} onAction={props.onAction} classes={props.classes?.card} />
              : <RequestCard request={current.request} classes={props.classes?.card} />;
          }}
        </VirtualList>
      </Show>
    </section>
  );
}
