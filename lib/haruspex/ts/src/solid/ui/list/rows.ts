import {
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
  type VirtualizerOptions,
} from "@tanstack/solid-virtual";
import { createComputed, createEffect, createMemo, createSignal, onCleanup, onMount, untrack, type Accessor } from "solid-js";
import { createStore, reconcile } from "solid-js/store";

// below this many items every row renders in normal flow, so small lists and tests need no layout.
export const DEFAULT_LIST_WINDOW_FROM = 100;
export const DEFAULT_LIST_OVERSCAN = 6;

export interface ListRow {
  key: string;
  index: number;
  start: number;
}

export interface ListRowsOptions<T> {
  items: Accessor<readonly T[]>;
  key(item: T): string;
  viewport: Accessor<HTMLElement | undefined>;
  estimateSize: number;
  overscan?: number;
  windowFrom?: number;
  // this index stays rendered while the window moves, for example the focused row.
  keep?: Accessor<number | undefined>;
  // keep the view on the same item when items are added before it, and follow appends at the end.
  bottomAnchored?: boolean;
  // pixels from the end that still count as at the end, for following appends.
  endThreshold?: number;
  paddingStart?: Accessor<number>;
  initialOffset?: () => number;
}

/*
 * one tanstack virtualizer wired to solid without the adapter's store: its items are reconciled by index,
 * which moves dom nodes between items after a prepend. here the rows are reconciled by item key, so `<For>`
 * keeps each item's node and only its position changes.
 */
export function createListRows<T>(options: ListRowsOptions<T>) {
  const [version, bump] = createSignal(undefined, { equals: false });
  const windowed = createMemo(() => options.items().length >= (options.windowFrom ?? DEFAULT_LIST_WINDOW_FROM));
  // a new function per item list, so a reorder with the same count is not read with stale keys.
  const keyAt = createMemo(() => {
    const items = options.items();
    return (index: number) => (index < items.length ? options.key(items[index]) : `#${index}`);
  });

  const config = (): VirtualizerOptions<HTMLElement, HTMLElement, string> => {
    const keep = options.keep?.();
    return {
      count: options.items().length,
      getItemKey: keyAt(),
      getScrollElement: () => options.viewport() ?? null,
      estimateSize: () => options.estimateSize,
      overscan: options.overscan ?? DEFAULT_LIST_OVERSCAN,
      paddingStart: options.paddingStart?.() ?? 0,
      rangeExtractor: range => {
        const indexes = defaultRangeExtractor(range);
        if (keep === undefined || keep >= range.count || indexes.includes(keep)) return indexes;
        return [...indexes, keep].sort((a, b) => a - b);
      },
      anchorTo: options.bottomAnchored ? "end" : "start",
      followOnAppend: options.bottomAnchored ?? false,
      scrollEndThreshold: options.endThreshold,
      initialOffset: options.initialOffset,
      scrollToFn: elementScroll,
      observeElementRect,
      observeElementOffset,
      onChange: () => bump(),
    };
  };

  const virtualizer = new Virtualizer<HTMLElement, HTMLElement, string>(untrack(config));
  const [configured, setConfigured] = createSignal(undefined, { equals: false });
  createComputed(() => {
    virtualizer.setOptions(config());
    setConfigured();
    bump();
  });
  // like a layout effect: scroll writes (anchoring, following) need the rows already in the dom, and the
  // viewport has no window until it is in the document, so the virtualizer attaches on mount.
  let mounted = false;
  onMount(() => {
    mounted = true;
    onCleanup(virtualizer._didMount());
  });
  createEffect(() => {
    configured();
    if (mounted) virtualizer._willUpdate();
  });

  const computed = createMemo<ListRow[]>(() => {
    if (!windowed()) {
      const key = keyAt();
      return options.items().map((_, index) => ({ key: key(index), index, start: 0 }));
    }
    version();
    return virtualizer.getVirtualItems().map(item => ({ key: item.key, index: item.index, start: item.start }));
  });
  const [state, setState] = createStore<{ rows: ListRow[] }>({ rows: [] });
  createComputed(() => setState("rows", reconcile(computed(), { key: "key" })));

  return {
    virtualizer,
    rows: () => state.rows,
    windowed,
    totalSize: () => {
      version();
      return virtualizer.getTotalSize();
    },
    measure: (element: HTMLElement) => virtualizer.measureElement(element),
    // every rendered row has its real size, so offsets match the layout.
    measured: () => {
      version();
      return state.rows.every(row => virtualizer.itemSizeCache.has(row.key));
    },
    // the last index in view (plus overscan); undefined while the viewport has no size.
    lastVisible: () => {
      version();
      return virtualizer.getVirtualItems().at(-1)?.index;
    },
  };
}
