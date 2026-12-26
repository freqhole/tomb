import { createComputed, createEffect, createMemo, createSignal, For, Show, type Accessor, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { createListRows } from "./rows.js";
import { trackSource } from "./track-source.js";
import type { ListSource } from "./source.js";
import { Loading } from "../primitives/loading/index.jsx";

// loading more starts when the last rendered row is this many rows from the end of the loaded items.
export const DEFAULT_LIST_THRESHOLD = 10;

export interface VirtualListProps<T> {
  source: ListSource<T>;
  key(item: T): string;
  children(item: Accessor<T>, index: Accessor<number>): JSX.Element;
  // the accessible name of the list.
  label: string;
  // shown when the source has nothing and nothing more to load.
  empty?: JSX.Element;
  // a typical row height in pixels; rows are measured once rendered.
  estimateSize?: number;
  overscan?: number;
  threshold?: number;
  windowFrom?: number;
  class?: string;
}

const NAVIGATION_KEYS = new Set(["ArrowDown", "ArrowUp", "Home", "End", "PageDown", "PageUp"]);

/*
 * a vertical list in its own scroll area (height from --hx-list-height). one row is in the tab order; arrow
 * keys, page keys, home and end move focus between rows and the focused row stays rendered while the window
 * moves. more items load when the end nears.
 */
export function VirtualList<T>(props: VirtualListProps<T>) {
  const t = useT();
  const [viewport, setViewport] = createSignal<HTMLDivElement>();
  const [active, setActive] = createSignal(0);
  const { items, status, hasMore, failed, load, retry } = trackSource(() => props.source);
  const list = createListRows({
    items,
    key: item => props.key(item),
    viewport,
    estimateSize: props.estimateSize ?? 48,
    overscan: props.overscan,
    windowFrom: props.windowFrom,
    keep: active,
  });
  const total = createMemo(() => {
    items();
    return props.source.total?.() ?? (hasMore("end") ? undefined : items().length);
  });

  createEffect(() => {
    const count = items().length;
    if (status() !== "idle" || !hasMore("end")) return;
    const last = list.lastVisible() ?? count - 1;
    if (count - 1 - last <= (props.threshold ?? DEFAULT_LIST_THRESHOLD)) load("end");
  });

  createEffect(() => {
    const count = items().length;
    if (count > 0 && active() >= count) setActive(count - 1);
  });

  const rowAt = (index: number) => viewport()?.querySelector<HTMLElement>(`[data-index="${index}"]`);
  // moving a focused node while the window reorders rows drops focus. the computed runs before the dom
  // update and notes whether a row had focus; the effect runs after it and puts focus back on the active row.
  let hadFocus = false;
  const rowKeys = () => list.rows().map(row => row.key).join();
  createComputed(() => {
    rowKeys();
    const document = viewport()?.ownerDocument;
    hadFocus = !!document?.activeElement?.hasAttribute("data-index") && !!viewport()?.contains(document.activeElement);
  });
  createEffect(() => {
    rowKeys();
    const document = viewport()?.ownerDocument;
    if (!hadFocus || !document || (document.activeElement && document.activeElement !== document.body)) return;
    rowAt(active())?.focus({ preventScroll: true });
  });
  const focusRow = (index: number) => {
    setActive(index);
    list.virtualizer.scrollToIndex(index, { align: "auto" });
    rowAt(index)?.focus({ preventScroll: list.windowed() });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const row = event.target as HTMLElement;
    if (!NAVIGATION_KEYS.has(event.key) || !row.hasAttribute("data-index")) return;
    event.preventDefault();
    const last = items().length - 1;
    const page = Math.max(1, Math.floor((viewport()?.clientHeight ?? 0) / (props.estimateSize ?? 48)));
    const index = Number(row.dataset.index);
    const next = {
      ArrowDown: index + 1,
      ArrowUp: index - 1,
      Home: 0,
      End: last,
      PageDown: index + page,
      PageUp: index - page,
    }[event.key] ?? index;
    focusRow(Math.min(Math.max(next, 0), last));
  };

  const countLabel = () => {
    const count = items().length;
    const all = total();
    return all !== undefined && all > count ? t("list-count-of", { count, total: all }) : t("list-count", { count });
  };

  return (
    <div class={joinClasses("hx-list", props.class)}>
      <div ref={setViewport} class="hx-list__viewport" data-list-viewport>
        <Show when={items().length > 0 || status() !== "idle" || failed() || hasMore("end")} fallback={props.empty}>
          <div
            role="list"
            aria-label={props.label}
            class="hx-list__content"
            data-list-content
            data-windowed={list.windowed() ? "true" : undefined}
            style={list.windowed() ? { height: `${list.totalSize()}px` } : undefined}
            onKeyDown={onKeyDown}
          >
            <For each={list.rows()}>
              {row => {
                const item = createMemo<T>(previous => items()[row.index] ?? previous, items()[row.index]);
                return (
                  <div
                    ref={list.measure}
                    role="listitem"
                    class="hx-list__row"
                    data-index={row.index}
                    aria-posinset={row.index + 1}
                    aria-setsize={total() ?? -1}
                    tabIndex={row.index === active() ? 0 : -1}
                    style={list.windowed() ? { transform: `translateY(${row.start}px)` } : undefined}
                    onFocus={event => {
                      if (event.target === event.currentTarget) setActive(row.index);
                    }}
                  >
                    {props.children(item, () => row.index)}
                  </div>
                );
              }}
            </For>
          </div>
          <Show when={failed() || status() === "error"} fallback={
            <Show when={status() === "loading"}>
              <Show when={items().length === 0} fallback={<p class="hx-list__edge" data-state="loading"><Loading /></p>}>
                <Loading variant="skeleton" rows={3} />
              </Show>
            </Show>
          }>
            <p class="hx-list__edge" data-state="error">
              <span>{t("list-error")}</span>
              <button type="button" class="hx-list__retry" onClick={() => retry("end")}>{t("list-retry")}</button>
            </p>
          </Show>
        </Show>
      </div>
      <p class="hx-list__count" aria-live="polite">{countLabel()}</p>
    </div>
  );
}
