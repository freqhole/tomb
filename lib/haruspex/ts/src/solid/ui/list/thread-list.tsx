import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, untrack, type Accessor, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { createListRows } from "./rows.js";
import type { ListSource } from "./source.js";
import { trackSource } from "./track-source.js";
import { Loading } from "../primitives/loading/index.jsx";

// older items load when the reader is this close to the top.
export const DEFAULT_THREAD_TOP_THRESHOLD_PX = 100;
// the reader counts as at the latest item within this distance from the bottom.
export const DEFAULT_THREAD_END_THRESHOLD_PX = 100;

// where a thread opens: a saved scroll offset, the item with this key at the top, or (without one) the latest item.
export type ThreadStart = { offset: number } | { key: string };

export interface ThreadListProps<T> {
  // newest first: index 0 is the latest item and loadMore("end") brings older ones.
  source: ListSource<T>;
  key(item: T): string;
  children(item: Accessor<T>): JSX.Element;
  // the accessible name of the scroll region.
  label: string;
  listLabel?: string;
  empty?: JSX.Element;
  estimateSize?: number;
  overscan?: number;
  windowFrom?: number;
  // read once, when the first items render.
  startAt?: ThreadStart;
  // new items that always bring the reader to the latest item, for example their own messages.
  follows?(item: T): boolean;
  // new items counted on the jump control while the reader is scrolled up; all count by default.
  counts?(item: T): boolean;
  threshold?: number;
  endThreshold?: number;
  onEndChange?(atEnd: boolean): void;
  onOffsetChange?(offset: number): void;
  // called once with imperative controls, for example to jump to a quoted message.
  controls?(controls: ThreadListControls): void;
  class?: string;
}

export interface ThreadListControls {
  // scrolls a loaded item to the middle of the view; false when it is not loaded.
  scrollToKey(key: string): boolean;
}

/*
 * a bottom-anchored list on the same virtualizer as VirtualList. older items added above keep the visible item
 * where it was, rows that grow after measuring (late images) do not move the view, and new items follow the
 * reader only when they are at the latest item; otherwise a jump control counts them. the top edge row has a
 * fixed height, so its loading and start text never shifts the rows below it.
 */
export function ThreadList<T>(props: ThreadListProps<T>) {
  const t = useT();
  const [viewport, setViewport] = createSignal<HTMLDivElement>();
  const [edgeSize, setEdgeSize] = createSignal(0);
  const [atEnd, setAtEnd] = createSignal(true);
  const [far, setFar] = createSignal(false);
  const [unseen, setUnseen] = createSignal(0);
  const [positioned, setPositioned] = createSignal(false);
  const { items: newest, status, hasMore, failed, load, retry } = trackSource(() => props.source);
  const items = createMemo(() => newest().slice().reverse());
  const endThreshold = () => props.endThreshold ?? DEFAULT_THREAD_END_THRESHOLD_PX;
  const list = createListRows({
    items,
    key: item => props.key(item),
    viewport,
    estimateSize: props.estimateSize ?? 72,
    overscan: props.overscan,
    windowFrom: props.windowFrom,
    bottomAnchored: true,
    endThreshold: endThreshold(),
    paddingStart: edgeSize,
  });

  let edge: HTMLDivElement | undefined;
  onMount(() => {
    const update = () => setEdgeSize(edge?.offsetHeight ?? 0);
    update();
    if (typeof ResizeObserver === "undefined" || !edge) return;
    const observer = new ResizeObserver(update);
    observer.observe(edge);
    onCleanup(() => observer.disconnect());
  });

  const loadOlder = () => {
    const element = viewport();
    if (!positioned() || !element || status() !== "idle" || !hasMore("end")) return;
    if (element.scrollTop < (props.threshold ?? DEFAULT_THREAD_TOP_THRESHOLD_PX)) load("end");
  };
  const sync = () => {
    const element = viewport();
    if (!element || !positioned()) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    setAtEnd(distance <= endThreshold());
    setFar(distance > element.clientHeight * 2);
    if (atEnd()) setUnseen(0);
    loadOlder();
  };
  const toEnd = () => {
    setUnseen(0);
    list.virtualizer.scrollToEnd();
  };
  props.controls?.({
    scrollToKey: key => {
      const index = items().findIndex(item => props.key(item) === key);
      if (index < 0) return false;
      list.virtualizer.scrollToIndex(index, { align: "center" });
      return true;
    },
  });
  createEffect(() => {
    if (positioned() || !viewport() || items().length === 0 || !list.measured()) return;
    untrack(() => {
      const start = props.startAt;
      const index = start && "key" in start ? items().findIndex(item => props.key(item) === start.key) : -1;
      if (start && "offset" in start) list.virtualizer.scrollToOffset(start.offset);
      else if (index >= 0) list.virtualizer.scrollToIndex(index, { align: "start" });
      else list.virtualizer.scrollToEnd();
      setPositioned(true);
      sync();
    });
  });

  createEffect(on(atEnd, end => {
    if (positioned()) props.onEndChange?.(end);
  }));
  createEffect(on(positioned, ready => {
    if (ready) props.onEndChange?.(untrack(atEnd));
  }, { defer: true }));

  let latest: string | undefined;
  createEffect(on(newest, list => {
    const previous = latest;
    latest = list.length > 0 ? props.key(list[0]) : undefined;
    if (!untrack(positioned) || previous === undefined || previous === latest) return;
    const count = list.findIndex(item => props.key(item) === previous);
    if (count <= 0) return;
    const arrivals = list.slice(0, count);
    if (arrivals.some(item => props.follows?.(item) ?? false)) toEnd();
    else if (!untrack(atEnd)) setUnseen(seen => seen + arrivals.filter(item => props.counts?.(item) ?? true).length);
  }));

  createEffect(() => {
    items();
    status();
    hasMore("end");
    untrack(loadOlder);
  });

  return (
    <div class={joinClasses("hx-thread-list", props.class)}>
      <div
        ref={setViewport}
        class="hx-thread-list__viewport"
        data-list-viewport
        role="region"
        aria-label={props.label}
        tabIndex={0}
        onScroll={event => {
          props.onOffsetChange?.(event.currentTarget.scrollTop);
          sync();
        }}
      >
        <div class="hx-thread-list__body">
          <div ref={el => (edge = el)} class="hx-thread-list__edge" data-list-edge hidden={items().length === 0} aria-live="polite">
            <Switch>
              <Match when={failed() || status() === "error"}>
                <span data-edge="error">{t("list-error")}</span>
                <button type="button" class="hx-thread-list__retry" onClick={() => retry("end")}>{t("list-retry")}</button>
              </Match>
              <Match when={status() === "loading"}>
                <span data-edge="loading"><Loading /></span>
              </Match>
              <Match when={!hasMore("end")}>
                <span data-edge="start">{t("chat-start")}</span>
              </Match>
            </Switch>
          </div>
          <Show when={items().length > 0} fallback={
            status() === "loading" ? <Loading variant="skeleton" rows={3} /> : props.empty
          }>
            <div
              role="list"
              aria-label={props.listLabel}
              class="hx-thread-list__content"
              data-list-content
              data-windowed={list.windowed() ? "true" : undefined}
              style={list.windowed() ? { height: `${list.totalSize() - edgeSize()}px` } : undefined}
            >
              <For each={list.rows()}>
                {row => {
                  const item = createMemo<T>(previous => items()[row.index] ?? previous, items()[row.index]);
                  return (
                    <div
                      ref={list.measure}
                      role="listitem"
                      class="hx-thread-list__row"
                      data-index={row.index}
                      style={list.windowed() ? { transform: `translateY(${row.start - edgeSize()}px)` } : undefined}
                    >
                      {props.children(item)}
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>
      </div>
      <Show when={positioned() && (unseen() > 0 || far())}>
        <button type="button" class="hx-thread-list__jump" data-count={unseen() > 0 ? unseen() : undefined} onClick={toEnd}>
          {t("chat-jump-to-latest", { count: unseen() })}
        </button>
      </Show>
    </div>
  );
}
