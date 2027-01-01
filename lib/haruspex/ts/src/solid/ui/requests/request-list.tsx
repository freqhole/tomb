import { createMemo, createSignal, Show, type JSX } from "solid-js";
import type { FriendRequestListViewModel, FriendRequestView } from "../../../panel/view-models/friend-requests.js";
import { joinClasses } from "../join-classes.js";
import { memorySource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { FilterChips } from "../list-tools/filter-chips.jsx";
import { SearchField } from "../patterns/search-field/index.jsx";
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

/** a host-owned inbox entry mixed into the request list, such as a group invitation or a share. */
export interface RequestListEntry {
  id: string;
  /** unix ms; the list is newest first. */
  at?: number;
  /** what the inbox search matches. */
  text?: string;
  /** the app this entry came from; apps with entries get their own filter pills. */
  app?: string;
  render: () => JSX.Element;
}

/** one filter pill and the entries it narrows to. */
export interface RequestListExtra {
  kind: string;
  label: string;
  entries: readonly RequestListEntry[];
}

export interface RequestListProps {
  model: FriendRequestListViewModel;
  ariaLabel?: string;
  actions?: RequestCardProps["actions"];
  onAction?: RequestCardProps["onAction"];
  /** more inbox entries; each kind adds a filter pill. */
  extras?: readonly RequestListExtra[];
  /** a control beside the search field. */
  searchAction?: JSX.Element;
  class?: string;
  classes?: RequestListClasses;
}

const RESOLVED = "resolved";
const resolvedStatuses: ReadonlySet<string> = new Set(["accepted", "declined", "blocked", "ignored", "expired"]);

interface Item {
  key: string;
  kind: string;
  at: number;
  resolved: boolean;
  text: string;
  app?: string;
  render: () => JSX.Element;
}

// app pills share the kind pills' row, so their values carry a prefix no kind uses.
const APP = "app:";

const requestTime = (request: FriendRequestView) =>
  (request.direction === "incoming" ? request.receivedAt : request.sentAt) ?? Number.NEGATIVE_INFINITY;

/** one newest-first inbox; pills narrow it by kind and resolved entries wait behind their own pill. */
export function RequestList(props: RequestListProps) {
  const t = useT();
  const [filter, setFilter] = createSignal<string[]>([]);
  const [query, setQuery] = createSignal("");
  const [appFilter, setAppFilter] = createSignal<string[]>([]);

  const items = createMemo<Item[]>(() => {
    const card = (request: FriendRequestView) => () => request.direction === "incoming"
      ? <RequestCard request={request} actions={props.actions} onAction={props.onAction} classes={props.classes?.card} />
      : <RequestCard request={request} classes={props.classes?.card} />;
    const requests = [...props.model.incoming, ...props.model.outgoing].map(request => ({
      key: `${request.direction}:${request.id}`,
      kind: request.direction,
      at: requestTime(request),
      resolved: resolvedStatuses.has(request.status),
      text: [request.person.name, request.introduction].filter(Boolean).join(" "),
      render: card(request),
    }));
    const extras = (props.extras ?? []).flatMap(extra => extra.entries.map(entry => ({
      key: `${extra.kind}:${entry.id}`,
      kind: extra.kind,
      at: entry.at ?? Number.NEGATIVE_INFINITY,
      resolved: false,
      text: entry.text ?? "",
      app: entry.app,
      render: entry.render,
    })));
    return [...requests, ...extras].map((item, order) => ({ item, order }))
      .sort((a, b) => b.item.at - a.item.at || a.order - b.order)
      .map(({ item }) => item);
  });
  const showResolved = () => filter().includes(RESOLVED);
  const kinds = () => filter().filter(value => value !== RESOLVED);
  const open = () => items().filter(item => showResolved() || !item.resolved);
  const filtered = createMemo(() => {
    const picked = appFilter().filter(app => apps().some(option => option.value === app));
    return open().filter(item => (!kinds().length || kinds().includes(item.kind))
      && (!picked.length || (item.app !== undefined && picked.includes(item.app))));
  });
  const rows = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    return needle ? filtered().filter(item => item.text.toLocaleLowerCase().includes(needle)) : filtered();
  });
  const resolvedCount = () => items().filter(item => item.resolved).length;
  const count = (kind: string) => open().filter(item => item.kind === kind).length;
  const pills = () => [
    { value: "incoming", label: t("requests-list-incoming") },
    { value: "outgoing", label: t("requests-list-outgoing") },
    ...(props.extras ?? []).map(extra => ({ value: extra.kind, label: extra.label })),
  ].filter(pill => items().some(item => item.kind === pill.value))
    .map(pill => ({ ...pill, count: count(pill.value) }))
    .concat(resolvedCount() ? [{ value: RESOLVED, label: t("requests-list-resolved"), count: resolvedCount() }] : []);
  // only apps that actually have open entries get a pill.
  const apps = createMemo(() => {
    const counts = new Map<string, number>();
    for (const item of open()) if (item.app) counts.set(item.app, (counts.get(item.app) ?? 0) + 1);
    return Array.from(counts, ([value, count]) => ({ value, label: value, count }))
      .sort((a, b) => a.label.localeCompare(b.label));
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
      <Show when={items().length > 0} fallback={<EmptyState title={t("requests-list-empty")} detail={t("requests-list-empty-detail")} classes={props.classes?.empty} />}>
        <SearchField value={query()} onValueChange={setQuery} label={t("requests-list-search")} hideClearWhenEmpty action={props.searchAction} />
        <FilterChips multiple label={t("requests-list-filter")} selected={[...filter(), ...appFilter().map(app => APP + app)]}
          onChange={picked => {
            setFilter(picked.filter(value => !value.startsWith(APP)));
            setAppFilter(picked.filter(value => value.startsWith(APP)).map(value => value.slice(APP.length)));
          }}
          options={[...pills(), ...apps().map(app => ({ ...app, value: APP + app.value }))]} />
        <VirtualList
          source={source}
          key={item => item.key}
          label={props.ariaLabel ?? t("requests-list-title")}
          estimateSize={120}
          empty={<EmptyState title={t(filtered().length ? "requests-list-empty-filtered" : "requests-list-empty")} classes={props.classes?.empty} />}
        >
          {item => item().render()}
        </VirtualList>
      </Show>
    </section>
  );
}
