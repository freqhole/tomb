import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { isKnownInboxKind, type PanelCard } from "../../../panel/view-model.js";
import { joinClasses } from "../join-classes.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { memorySource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { FilterChips } from "../list-tools/filter-chips.jsx";
import { ListSearch } from "../list-tools/list-search.jsx";
import { HxPresentationCard } from "../presentation/index.js";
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
  class?: string;
}

const UNREAD = "unread";

/** shares from other apps: search, app and unread chips, an incremental list and dismiss with undo. */
export function ShareList(props: ShareListProps) {
  const t = useT();
  const date = useDateFormatter();
  const [query, setQuery] = createSignal("");
  const [filter, setFilter] = createSignal<string[]>([]);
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

  const visible = createMemo(() => props.shares.filter(share => !hidden().has(share.id)));
  const apps = createMemo(() => [...new Set(visible().flatMap(share => share.app ? [share.app] : []))].sort((a, b) => a.localeCompare(b)));
  const rows = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    const [chip] = filter();
    return visible().filter(share =>
      (!needle || [share.title, share.subtitle, share.app].some(text => text?.toLocaleLowerCase().includes(needle)))
      && (!chip || (chip === UNREAD ? share.unread : share.app === chip)));
  });
  const received = (share: ShareItem) => {
    const when = share.receivedAt === undefined ? "" : date(share.receivedAt);
    return when ? t("inbox-share-received", { when }) : "";
  };
  const openable = (share: ShareItem) => share.safe && isKnownInboxKind(share.kind) && share.action === "open";
  // the kit moves focus between rows: enter and space open the focused share, delete dismisses it.
  const keys = (event: KeyboardEvent) => {
    const row = event.target as HTMLElement;
    if (!row.hasAttribute("data-index")) return;
    const target = event.key === "Delete" || event.key === "Backspace" ? "[data-dismiss]"
      : event.key === "Enter" || event.key === " " ? "[data-open]" : undefined;
    const button = target && row.querySelector<HTMLButtonElement>(target);
    if (!button) return;
    event.preventDefault();
    button.click();
  };
  const source = memorySource(rows, { chunk: 20 });

  return (
    <section class={joinClasses("hx-flow hx-share-list", props.class)} aria-label={t("inbox-shares")}>
      <h2>{t("inbox-shares")}</h2>
      <Show when={visible().length > 0} fallback={<EmptyState title={t("inbox-empty-shares")} detail={t("inbox-share-empty-detail")} />}>
        <ListSearch value={query()} onInput={setQuery} label={t("inbox-share-search")} />
        <FilterChips label={t("inbox-share-filter")} selected={filter()} onChange={setFilter} options={[
          { value: UNREAD, label: t("inbox-share-unread"), count: visible().filter(share => share.unread).length },
          ...apps().map(app => ({ value: app, label: app, count: visible().filter(share => share.app === app).length })),
        ]} />
        <div onKeyDown={keys}>
          <VirtualList source={source} key={share => share.id} label={t("inbox-shares")}
            estimateSize={60} empty={<EmptyState title={t("inbox-share-no-match")} />}>
            {row => {
              const share = row();
              return (
                <div class="hx-share-row" data-unread={share.unread ? "" : undefined}>
                  <HxPresentationCard card={{ name: share.title, bio: share.subtitle ?? "", initials: Array.from(share.app ?? share.title)[0]?.toLocaleUpperCase() ?? "" }}
                    class="hx-share-row__card" />
                  <span class="hx-share-row__meta">
                    <Show when={share.unread}><span class="hx-share-row__unread">{t("inbox-share-unread")}</span></Show>
                    <Show when={share.app}>{app => <span class="hx-share-row__app">{app()}</span>}</Show>
                    <Show when={received(share)}>{when => <span>{when()}</span>}</Show>
                  </span>
                  <Show when={openable(share) && props.onAction}>
                    <button type="button" class="hx-button hx-button--secondary" data-open tabIndex={-1}
                      aria-label={t("inbox-share-open", { title: share.title })} onClick={() => send(share, "open")}>{t("inbox-open")}</button>
                  </Show>
                  <button type="button" class="hx-share-row__dismiss" data-dismiss tabIndex={-1} aria-keyshortcuts="Delete"
                    aria-label={t("inbox-share-dismiss-item", { title: share.title })} title={t("inbox-action-dismiss")} onClick={() => dismiss(share)}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                      <path d="M6 6l12 12M18 6 6 18" />
                    </svg>
                  </button>
                </div>
              );
            }}
          </VirtualList>
        </div>
      </Show>
      <div class="hx-share-list__toast" role="status">
        <Show when={pending()}>{share => (
          <>
            <span>{t("inbox-share-dismissed", { title: share().title })}</span>
            <button type="button" class="hx-button hx-button--secondary" onClick={undo}>{t("inbox-share-undo")}</button>
          </>
        )}</Show>
      </div>
    </section>
  );
}
