import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { isKnownInboxKind, type PanelCard } from "../../../panel/view-model.js";
import { joinClasses } from "../join-classes.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { memorySource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { FilterChips } from "../list-tools/filter-chips.jsx";
import { ListSearch } from "../list-tools/list-search.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import type { MenuAction } from "../patterns/menu/index.jsx";
import { activateRow } from "../patterns/row/activate-row.js";
import { Row } from "../patterns/row/index.jsx";
import { Icon, Tooltip } from "../primitives/index.js";
import { EmptyState } from "../shared/empty-state.jsx";

export interface ShareItem extends PanelCard {
  app?: string; // needs: inbox.shareApp
  unread?: boolean; // needs: inbox.readState
  /** unix ms or an ISO date. */
  receivedAt?: number | string; // needs: inbox.shareReceivedAt
}

export interface ShareListProps {
  shares: readonly ShareItem[];
  /** "dismiss" is sent once the undo window closes; the inbox's dismissed state is final. */
  onAction?(id: string, action: "open" | "dismiss", rev?: number): void;
  /** how long the undo toast stays, in ms. */
  undoMs?: number;
  /** offered beside the search while any share is unread. */
  onMarkAllRead?(): void;
  class?: string;
}

/** an icon button with a tooltip; hosts show it only while something is unread. */
export function MarkAllRead(props: { onClick: () => void }) {
  const t = useT();
  return <Tooltip description={t("inbox-mark-all-read")} variant="ghost" data-icon-only aria-label={t("inbox-mark-all-read")}
    onClick={event => {
      // the button leaves once nothing is unread, so hand focus to the search beside it instead of the page.
      let scope = event.currentTarget.parentElement;
      while (scope && !scope.querySelector('input[type="search"]')) scope = scope.parentElement;
      props.onClick();
      scope?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    }}><Icon name="check-all" /></Tooltip>;
}

const UNREAD = "unread";

/** dismiss with an undo window; "dismiss" reaches the host once the window closes. */
export function createShareDismissal(props: Pick<ShareListProps, "onAction" | "undoMs">) {
  const [hidden, setHidden] = createSignal<ReadonlySet<string>>(new Set());
  const [pending, setPending] = createSignal<ShareItem>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const send = (share: ShareItem, action: "open" | "dismiss") =>
    share.rev === undefined ? props.onAction?.(share.id, action) : props.onAction?.(share.id, action, share.rev);
  const commit = () => {
    clearTimeout(timer);
    const share = pending();
    setPending(undefined);
    if (share) send(share, "dismiss");
  };
  const dismiss = (share: ShareItem) => {
    commit();
    setHidden(set => new Set(set).add(share.id));
    setPending(share);
    timer = setTimeout(commit, props.undoMs ?? 5000);
  };
  const undo = () => {
    clearTimeout(timer);
    const share = pending();
    setPending(undefined);
    if (share) setHidden(set => { const next = new Set(set); next.delete(share.id); return next; });
  };
  onCleanup(commit);
  return { hidden, pending, send, dismiss, undo };
}

export type ShareDismissal = ReturnType<typeof createShareDismissal>;

/** one share: the row opens it, and dismiss sits in the context menu and behind a swipe. */
export function ShareRow(props: { share: ShareItem; dismissal: ShareDismissal; canOpen: boolean; tabIndex?: number }) {
  const t = useT();
  const date = useDateFormatter();
  const received = () => props.share.receivedAt === undefined ? "" : date(props.share.receivedAt);
  const openable = () => props.canOpen && props.share.safe && isKnownInboxKind(props.share.kind) && props.share.action === "open";
  const dismiss: MenuAction = {
    id: "dismiss",
    label: t("inbox-action-dismiss"),
    icon: "close",
    danger: true,
    get onSelect() { return () => props.dismissal.dismiss(props.share); },
  };
  return (
    <div class="hx-share-row" data-share-id={props.share.id} data-openable={openable() ? "" : undefined}>
      <Row
        tabIndex={props.tabIndex}
        unread={props.share.unread}
        label={openable() ? t("inbox-share-open", { title: props.share.title }) : props.share.title}
        actions={{
          primary: () => { if (openable()) props.dismissal.send(props.share, "open"); },
          swipe: dismiss,
          menu: openable() ? [{ id: "open", label: t("inbox-open"), onSelect: () => props.dismissal.send(props.share, "open") }, dismiss] : [dismiss],
        }}
        leading={<HxPresentationCard card={{ name: props.share.title, initials: Array.from(props.share.app ?? props.share.title)[0]?.toLocaleUpperCase() ?? "" }} avatarOnly />}
        title={<span class="hx-share-row__title">{props.share.title}</span>}
        subtitle={props.share.subtitle}
        trailing={<Show when={received() || props.share.app}><span class="hx-share-row__meta">
          <Show when={received()}>{when => <span>{when()}</span>}</Show>
          <Show when={props.share.app}>{app => <span class="hx-share-row__app">{app()}</span>}</Show>
        </span></Show>}
      />
    </div>
  );
}

/** virtual list keys: enter opens the focused share and delete dismisses it. */
export function shareRowKeys(dismissal: ShareDismissal, shares: () => readonly ShareItem[]) {
  return (event: KeyboardEvent) => {
    const row = event.target as HTMLElement;
    if (!row.hasAttribute("data-index")) return;
    if (event.key === "Delete" || event.key === "Backspace") {
      const id = row.querySelector<HTMLElement>("[data-share-id]")?.dataset.shareId;
      const share = shares().find(item => item.id === id);
      if (!share) return;
      event.preventDefault();
      dismissal.dismiss(share);
      return;
    }
    activateRow(event);
  };
}

/** the undo notice for the most recent dismissal. */
export function ShareUndoToast(props: { dismissal: ShareDismissal }) {
  const t = useT();
  return (
    <div class="hx-share-list__toast" role="status">
      <Show when={props.dismissal.pending()}>{share => (
        <>
          <span>{t("inbox-share-dismissed", { title: share().title })}</span>
          <button type="button" class="hx-button hx-button--secondary" onClick={props.dismissal.undo}>{t("inbox-share-undo")}</button>
        </>
      )}</Show>
    </div>
  );
}

/** shares from other apps: search, app and unread chips, an incremental list and dismiss with undo. */
export function ShareList(props: ShareListProps) {
  const t = useT();
  const [query, setQuery] = createSignal("");
  const [filter, setFilter] = createSignal<string[]>([]);
  const dismissal = createShareDismissal(props);
  const hidden = dismissal.hidden;

  const visible = createMemo(() => props.shares.filter(share => !hidden().has(share.id)));
  const apps = createMemo(() => [...new Set(visible().flatMap(share => share.app ? [share.app] : []))].sort((a, b) => a.localeCompare(b)));
  const rows = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    const [chip] = filter();
    return visible().filter(share =>
      (!needle || [share.title, share.subtitle, share.app].some(text => text?.toLocaleLowerCase().includes(needle)))
      && (!chip || (chip === UNREAD ? share.unread : share.app === chip)));
  });
  const keys = shareRowKeys(dismissal, () => props.shares);
  const source = memorySource(rows, { chunk: 20 });

  return (
    <section class={joinClasses("hx-flow hx-share-list", props.class)} aria-label={t("inbox-shares")}>
      <h2>{t("inbox-shares")}</h2>
      <Show when={visible().length > 0} fallback={<EmptyState title={t("inbox-empty-shares")} detail={t("inbox-share-empty-detail")} />}>
        <ListSearch value={query()} onInput={setQuery} label={t("inbox-share-search")}
          action={props.onMarkAllRead && visible().some(share => share.unread) ? <MarkAllRead onClick={props.onMarkAllRead} /> : undefined} />
        <FilterChips label={t("inbox-share-filter")} selected={filter()} onChange={setFilter} options={[
          { value: UNREAD, label: t("inbox-share-unread"), count: visible().filter(share => share.unread).length },
          ...apps().map(app => ({ value: app, label: app, count: visible().filter(share => share.app === app).length })),
        ]} />
        <div onKeyDown={keys}>
          <VirtualList source={source} key={share => share.id} label={t("inbox-shares")}
            estimateSize={60} empty={<EmptyState title={t("inbox-share-no-match")} />}>
            {row => <ShareRow share={row()} dismissal={dismissal} canOpen={!!props.onAction} tabIndex={-1} />}
          </VirtualList>
        </div>
      </Show>
      <ShareUndoToast dismissal={dismissal} />
    </section>
  );
}
