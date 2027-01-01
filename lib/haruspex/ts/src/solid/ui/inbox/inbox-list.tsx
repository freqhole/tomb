import { createMemo, createSignal, onCleanup, Show, type Accessor } from "solid-js";
import type { MessageKey, MessageParameters } from "../../../i18n/index.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendRequestView } from "../../../panel/view-models/friend-requests.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import type { ListSource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { Menu, type MenuAction } from "../patterns/menu/index.jsx";
import { PillBar, type PillBarOption } from "../patterns/pill-bar/index.jsx";
import { activateRow } from "../patterns/row/activate-row.js";
import { Row } from "../patterns/row/index.jsx";
import { Emphasis } from "../shared/emphasis.jsx";
import { Screen } from "../patterns/screen/index.jsx";
import { PersonProfileRef } from "../people/person-profile-ref.jsx";
import { BadgeCount, Button, Toast } from "../primitives/index.js";
import { RequestCard, type RequestCardProps } from "../requests/request-card.jsx";
import { EmptyState } from "../shared/empty-state.jsx";
import { LimitNotice } from "../shared/limit-notice.jsx";

type InboxMessage = { [Key in MessageKey]: { key: Key } &
  (keyof MessageParameters[Key] extends never ? { values?: never } : { values: MessageParameters[Key] })
}[MessageKey];

const categories = ["incoming", "outgoing", "shares"] as const;
type Category = typeof categories[number];
const pillKeys = {
  incoming: "inbox-filter-incoming", outgoing: "inbox-filter-outgoing", shares: "inbox-shares",
  handled: "inbox-filter-handled", unread: "inbox-share-unread",
} as const;
type Pill = keyof typeof pillKeys;

export interface InboxFilter {
  categories: readonly Category[];
  apps: readonly string[];
  handled: boolean;
  unread: boolean;
}

export interface InboxRowView {
  id: string;
  kind: string;
  category: Category;
  app?: string;
  from?: PersonView;
  summary: InboxMessage;
  createdAt: number;
  state: "unread" | "read" | "resolved" | "ignored" | "dismissed";
  target?: { id: string; kind?: string };
  request?: FriendRequestView;
  outbox?: {
    target: PersonView;
    status: "pending" | "waiting" | "delivered" | "failed" | "cancelled";
    firstSentAt: number;
    attempts: number;
    nextAttemptAt?: number;
  };
}

type Command = void | Promise<void>;

export interface InboxListProps {
  entry?: InboxRowView;
  onBack?: () => void;
  /** a newest-first source; the same filter is passed to the bulk command, including unloaded rows. */
  list(filter: InboxFilter): ListSource<InboxRowView>;
  apps?: readonly PillBarOption[];
  actionable: number;
  /** effective inbox quota and current unfiltered usage, from the host's snapshot. */
  limits?: { effective: { inboxItems: number }; current: { inboxItems: number } };
  onOpen(entry: InboxRowView): Command;
  act(id: string, action: string): Command;
  setState(id: string, state: "read" | "dismissed"): Command;
  dismissAll(filter: InboxFilter): { undo: () => Command; undoMs: number } | Promise<{ undo: () => Command; undoMs: number }>;
  outbox?: { retry(id: string): Command; cancel(id: string): Command };
}

// app pills share the category pills' row, so their ids carry a prefix no category uses.
const APP = "app:";

export function InboxList(props: InboxListProps) {
  const t = useT();
  const date = useDateFormatter();
  const translate = t as (key: MessageKey, values?: MessageParameters[MessageKey]) => string;
  const [pills, setPills] = createSignal<Pill[]>([]);
  const [apps, setApps] = createSignal<string[]>([]);
  const [localReview, setReview] = createSignal<FriendRequestView>();
  const review = () => props.entry?.request ?? localReview();
  const [confirm, setConfirm] = createSignal<InboxFilter>();
  const [undo, setUndo] = createSignal<() => Command>();
  const [failed, setFailed] = createSignal(false);
  const [bulkPending, setBulkPending] = createSignal(false);
  let undoTimer: ReturnType<typeof setTimeout> | undefined;
  let reviewTrigger: HTMLElement | undefined;
  let reviewScreen: HTMLDivElement | undefined;
  let listScreen: HTMLDivElement | undefined;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    clearTimeout(undoTimer);
  });

  const options = () => ([...categories, "handled", "unread"] as const).map(id => ({ id, label: t(pillKeys[id]) }));
  const filter = createMemo<InboxFilter>(() => ({
    categories: categories.filter(kind => pills().includes(kind)),
    apps: apps().filter(id => props.apps?.some(app => app.id === id)),
    handled: pills().includes("handled"),
    unread: pills().includes("unread"),
  }));
  const emptyKey = () => {
    const { categories, apps, handled, unread } = filter();
    if (apps.length) return "inbox-empty-filtered";
    if (unread && !categories.length && !handled) return "inbox-empty-unread";
    if (handled && !categories.length && !unread) return "inbox-empty-handled";
    if (!handled && !unread && categories.length === 1) return `inbox-empty-${categories[0]!}` as const;
    return categories.length || unread || handled ? "inbox-empty-filtered" : "inbox-empty-all";
  };
  const ask = () => setConfirm(filter());
  const bulkAction = (): MenuAction => ({ id: "dismiss-all", label: t("inbox-dismiss-filter"), onSelect: ask, danger: true, disabled: bulkPending() || !!confirm() });
  const run = async (command: () => Command) => {
    setFailed(false);
    try { await command(); return true; }
    catch { setFailed(true); return false; }
  };
  const clearUndo = () => {
    clearTimeout(undoTimer);
    setUndo(undefined);
  };
  const dismissAll = async (selected: InboxFilter) => {
    setConfirm(undefined);
    setBulkPending(true);
    clearUndo();
    await run(async () => {
      const result = await props.dismissAll(selected);
      if (disposed) return;
      setUndo(() => result.undo);
      undoTimer = setTimeout(clearUndo, result.undoMs);
    });
    setBulkPending(false);
  };
  const closeReview = () => {
    if (props.entry) return props.onBack?.();
    setReview(undefined);
    queueMicrotask(() => {
      const target = reviewTrigger?.isConnected ? reviewTrigger : listScreen?.querySelector("button");
      target?.focus();
    });
  };
  const requestAction: NonNullable<RequestCardProps["onAction"]> = (action, id) => {
    void run(() => props.act(id, action)).then(ok => { if (ok && !disposed && review()?.id === id) closeReview(); });
  };

  const renderRow = (entry: Accessor<InboxRowView>) => {
    let row: HTMLDivElement | undefined;
    const outbox = () => entry().outbox;
    const person = () => outbox()?.target ?? entry().from;
    const retryable = () => outbox()?.status === "pending" || outbox()?.status === "waiting" || outbox()?.status === "failed";
    const retry = () => void run(() => props.outbox?.retry(entry().id));
    const open = () => {
      const item = entry();
      if (item.request && !item.target) {
        reviewTrigger = row?.closest<HTMLElement>("[data-index]") ?? undefined;
        setReview(item.request);
        queueMicrotask(() => reviewScreen?.querySelector("button")?.focus());
      }
      void run(async () => {
        if (!item.request || item.target) await props.onOpen(item);
        if (item.state === "unread") await props.setState(item.id, "read");
      });
    };
    const dismiss = (): MenuAction => ({ id: "dismiss", label: t("inbox-action-dismiss"), danger: true,
      onSelect: () => void run(() => props.setState(entry().id, "dismissed")) });
    const menu = () => [
      { id: "open", label: t("inbox-open"), onSelect: open },
      ...props.outbox && retryable() ? [
        { id: "retry", label: t("inbox-outbox-retry"), onSelect: retry },
        { id: "cancel", label: t("inbox-outbox-cancel"), onSelect: () => void run(() => props.outbox?.cancel(entry().id)), danger: true },
      ] : [],
      dismiss(), ...props.entry ? [] : [bulkAction()],
    ];
    const details = () => {
      const item = outbox();
      if (!item) return undefined;
      return [
        t("inbox-outbox-attempts", { count: item.attempts }),
        item.status === "waiting" && item.nextAttemptAt !== undefined
          ? t("inbox-outbox-next", { when: date(item.nextAttemptAt) })
          : t(`inbox-outbox-${item.status}`),
      ].join(" · ");
    };
    // an app named in the summary stands out, as on the request it opens.
    const summary = () => {
      const { key, values } = entry().summary;
      const app = (values as { app?: unknown } | undefined)?.app;
      return typeof app === "string"
        ? <Emphasis text={marker => translate(key, { ...values, app: marker } as MessageParameters[MessageKey])} value={app} />
        : translate(key, values);
    };
    return <div ref={element => { row = element; }}><Row tabIndex={props.entry ? undefined : -1} unread={entry().state === "unread"} title={summary()}
      subtitle={<Show when={person()}>{value => <PersonProfileRef person={value()} showDetail={!!value().profile} />}</Show>}
      detail={details()} meta={outbox() ? t("inbox-outbox-sent", { when: date(outbox()!.firstSentAt) }) : date(entry().createdAt)}
      trailing={<Show when={props.outbox && retryable()}><Button variant="secondary" onClick={retry}>
        {t("inbox-outbox-retry")}
      </Button></Show>} actions={{ primary: open, menu: menu(), swipe: dismiss() }} /></div>;
  };

  return <>
    <Show when={props.entry} fallback={<div hidden={!!review()} ref={element => { listScreen = element; }}>
      <Screen title={<BadgeCount count={props.actionable} label={t("inbox-actionable", { count: props.actionable })}>
        {t("panel-inbox")}
      </BadgeCount>} actions={<Menu label={t("inbox-menu")} icon="more" items={[bulkAction()]} />}>
        <LimitNotice limit="inboxItems" limits={props.limits} />
        <PillBar<string> label={t("requests-list-filter")} multiple
          options={[...options(), ...(props.apps ?? []).map(app => ({ ...app, id: APP + app.id }))]}
          selected={[...pills(), ...apps().map(id => APP + id)]}
          onSelectionChange={picked => {
            setPills(picked.filter((id): id is Pill => !id.startsWith(APP)));
            setApps(picked.filter(id => id.startsWith(APP)).map(id => id.slice(APP.length)));
          }} />
        <Show when={confirm()}>{selected => <Toast message={t("inbox-dismiss-confirm")} onDismiss={() => setConfirm(undefined)}
          action={<Button variant="danger" onClick={() => void dismissAll(selected())}>{t("inbox-dismiss-filter")}</Button>} />}</Show>
        <Show when={undo()}><Toast message={t("inbox-dismissed-filter")} onDismiss={clearUndo}
          action={<Button variant="secondary" onClick={() => {
            const restore = undo();
            clearUndo();
            if (restore) void run(restore);
          }}>{t("inbox-share-undo")}</Button>} /></Show>
        <div class="hx-inbox-entries" onKeyDown={activateRow}><Show when={filter()} keyed>{selected => {
          const source = props.list(selected);
          return <VirtualList source={source} key={entry => entry.id}
            estimateSize={64} windowFrom={20} label={t("panel-inbox")} empty={<EmptyState title={t(emptyKey())} />}>
            {renderRow}
          </VirtualList>;
        }}</Show></div>
      </Screen>
    </div>}>{entry => <Show when={!review()}>
      <Screen title={t(entry().outbox ? "inbox-filter-outgoing" : "panel-inbox")} onBack={props.onBack}>
        {renderRow(entry)}
      </Screen>
    </Show>}</Show>
    <Show when={review()}>{request => <div ref={element => { reviewScreen = element; }}><Screen title={t("inbox-review-request")} onBack={closeReview}>
      <RequestCard request={request()} profileRef actions={["accept", "decline", "ignore"]} onAction={requestAction} />
    </Screen></div>}</Show>
    <Show when={failed()}><Toast tone="danger" message={t("inbox-command-error")} onDismiss={() => setFailed(false)} /></Show>
  </>;
}
