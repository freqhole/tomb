import { createVirtualizer } from "@tanstack/solid-virtual";
import { createMemo, createSignal, JSX, onMount, onCleanup, Show, type Accessor } from "solid-js";
import { useScrollRestore } from "../../utils/scrollRestore";
import { getBackgroundConfig } from "../../app/services/backgroundImage";
import { ContextMenu, type MenuAction } from "../overlays/ContextMenu";
import { MarqueeText } from "../text/MarqueeText";
import { OfflineBadge } from "../badges/OfflineBadge";
import { MediaImage } from "../media/MediaImage";
import type { ImageMetadata } from "../../music/services/storage/types";

export interface ListItem {
  isOffline?: boolean;
  id: string;
  title: string;
  subtitle?: string;
  metadata?: string;
  images?: ImageMetadata[];
  thumbnailUrl?: string | null;
  /** local blob id (reliquary store) - resolves through MediaImage's
   *  `blobId` prop before falling back to remoteBlobId/remoteServerId. */
  blobId?: string | null;
  /** blob id + owning remote, for entities (e.g. video series/seasons)
   *  whose poster isn't exposed via `images`/`thumbnailUrl` - resolves
   *  through the same transport MediaImage's `remoteBlobId` prop uses. */
  remoteBlobId?: string | null;
  remoteServerId?: string | null;
  /** domain type for appropriate fallback icon */
  domainType?:
    "song" | "album" | "artist" | "genre" | "playlist" | "video" | "video_series" | "video_season";
  /** custom fallback text when no image (e.g., artist abbreviation) */
  fallbackText?: string;
}

/** unwraps `getContextMenuActions`'s result - most callers return a plain
 *  array, video callers return an Accessor (see the prop's own doc
 *  comment). called inline from JSX (not hoisted to a local const) so
 *  reading the accessor here still participates in that JSX attribute's
 *  own reactive tracking. */
function normalizeContextMenuActions(
  result: MenuAction[] | Accessor<MenuAction[]>
): MenuAction[] {
  return typeof result === "function" ? result() : result;
}

export interface VirtualItemListProps {
  /** array of items to display */
  items: ListItem[];
  /** currently selected item id */
  selectedId?: string | null;
  /** callback when an item is clicked */
  onItemClick?: (item: ListItem) => void;
  /** callback when user scrolls near end (for infinite scroll) */
  onEndReached?: () => void;
  /** callback when virtualizer is ready, provides scrollToIndex function */
  onVirtualizerReady?: (scrollToIndex: (index: number) => void) => void;
  /** callback to get context menu actions for an item - most callers
   *  return a plain array; video callers return an Accessor instead (so
   *  a "stream on X" entry spliced in after an async station lookup
   *  resolves can propagate - see useVideoStreamContextMenuActions.ts),
   *  normalized at the render site below. */
  getContextMenuActions?: (item: ListItem, index: number) => MenuAction[] | Accessor<MenuAction[]>;
  /** height of the container in pixels (defaults to 100% of parent) */
  height?: number;
  /** top padding inside the scroll container (px) - content scrolls under this space */
  scrollPaddingTop?: number;
  /** bottom padding inside the scroll container (px) - extra space so last items can scroll up */
  scrollPaddingBottom?: number;
  /** hide image/thumbnail for all items */
  hideImage?: boolean;
  /** compact mode - hides images between wide and lg breakpoints to save space */
  compactMode?: boolean;
  /** additional CSS classes */
  class?: string;
  /** unique key for scroll restoration (e.g., 'artists', 'genres-list') */
  scrollRestoreKey?: string;
}

/**
 * virtualized list component for artists, genres, playlists
 *
 * - displays items in a scrollable list with virtualization
 * - supports selection highlighting
 * - shows title, subtitle, and optional metadata
 * - efficient rendering for large lists
 */
export function VirtualItemList(props: VirtualItemListProps): JSX.Element {
  let parentRef: HTMLDivElement | undefined;
  const [savedScrollOffset, setSavedScrollOffset] = createSignal(0);

  const heightStyle = () => (props.height ? `${props.height}px` : "100%");

  // scroll restoration using browser history state
  const { restoreScroll, saveScroll } = useScrollRestore(props.scrollRestoreKey || "item-list");

  // only apply scroll padding on wide viewports (narrow has its own fixed nav)
  const scrollPad = () => (props.scrollPaddingTop ? props.scrollPaddingTop : 0);

  // bottom padding is always applied when specified
  const scrollPadBottom = () => props.scrollPaddingBottom || 0;

  // stable count accessor - only updates when length actually changes
  const count = createMemo(() => props.items.length);

  // single stable virtualizer instance - uses reactive getter for count
  const rowVirtualizer = createVirtualizer({
    get count() {
      return count();
    },
    getScrollElement: () => parentRef ?? null,
    estimateSize: () => 80,
    overscan: 5,
  });

  // expose scrollToIndex via callback when virtualizer is ready
  onMount(() => {
    if (props.onVirtualizerReady) {
      props.onVirtualizerReady((index: number) => {
        rowVirtualizer.scrollToIndex(index, { align: "start" });
      });
    }
  });

  // detect when container becomes visible again (for mobile back navigation)
  // and force virtualizer to remeasure using ResizeObserver
  onMount(() => {
    if (!parentRef) return;

    let lastWidth = parentRef.offsetWidth;
    let lastHeight = parentRef.offsetHeight;

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;

      const newWidth = entry.contentRect.width;
      const newHeight = entry.contentRect.height;

      // if container is going from visible to hidden, save scroll position
      const becomingHidden = lastWidth > 0 && lastHeight > 0 && (newWidth === 0 || newHeight === 0);
      if (becomingHidden && parentRef) {
        setSavedScrollOffset(parentRef.scrollTop);
      }

      // if container went from 0 to non-zero dimensions, it just became visible
      const becameVisible = (lastWidth === 0 || lastHeight === 0) && newWidth > 0 && newHeight > 0;

      if (becameVisible) {
        // force virtualizer to remeasure and restore scroll position
        queueMicrotask(() => {
          // restore saved scroll position first
          if (savedScrollOffset() > 0 && parentRef) {
            parentRef.scrollTop = savedScrollOffset();
          }
          // then remeasure
          rowVirtualizer.measure();
          // dispatch scroll event to trigger virtualizer recalculation
          if (parentRef) {
            parentRef.dispatchEvent(new Event("scroll"));
          }
        });
      } else if (newWidth > 0 && newHeight > 0) {
        // for any other size change while visible, also remeasure
        rowVirtualizer.measure();
      }

      lastWidth = newWidth;
      lastHeight = newHeight;
    });

    resizeObserver.observe(parentRef);

    onCleanup(() => {
      resizeObserver.disconnect();
    });

    // restore scroll position (use double RAF to ensure virtualizer has calculated sizes HACK THE PLANET)
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (parentRef) {
          restoreScroll(parentRef);
        }
      });
    });
  });

  const handleItemClick = (item: ListItem) => {
    props.onItemClick?.(item);
  };

  const handleScroll = (e: Event) => {
    if (!parentRef) return;

    // save scroll position to history state
    saveScroll(parentRef);

    // check for infinite scroll trigger
    if (!props.onEndReached) return;

    const target = e.target as HTMLDivElement;
    const scrollTop = target.scrollTop;
    const scrollHeight = target.scrollHeight;
    const clientHeight = target.clientHeight;

    // trigger when scrolled to within 200px of bottom
    if (scrollHeight - scrollTop - clientHeight < 200) {
      props.onEndReached();
    }
  };

  const hasBackground = () => !!getBackgroundConfig();

  return (
    <div
      ref={parentRef!}
      class={`overflow-auto ${hasBackground() ? "bg-transparent" : "bg-[var(--color-bg-primary)]"} ${props.class || ""}`}
      style={{
        height: heightStyle(),
        "padding-top": scrollPad() ? `${scrollPad()}px` : undefined,
      }}
      onScroll={handleScroll}
    >
      {/* virtual list container */}
      <div
        style={{
          height: `${rowVirtualizer.getTotalSize() + scrollPadBottom()}px`,
          width: "100%",
          position: "relative",
        }}
      >
        {/* eslint-disable-next-line solid/prefer-for -- virtualizer drives this imperatively; <For> would fight its own keying/reordering */}
        {rowVirtualizer.getVirtualItems().map((virtualRow) => {
          const item = props.items[virtualRow.index];
          if (!item) return null;

          const hasImage =
            item.images?.length || item.thumbnailUrl || item.remoteBlobId || !item.fallbackText;

          const itemButton = (
            <button
              class={`
                w-full h-full text-left transition-colors border-l-2 flex items-center
                ${props.compactMode ? "px-2 lg:px-4 xl:px-6 py-2 lg:py-3 gap-2 lg:gap-3" : "px-6 py-3 gap-3"}
                ${hasBackground() ? "text-shadow-glow" : ""}
                ${
                  props.selectedId === item.id
                    ? hasBackground()
                      ? "bg-black/50 text-[var(--color-text-primary)] border-[var(--color-accent-500)]"
                      : "bg-[var(--color-bg-primary)]/20 text-[var(--color-text-primary)] border-[var(--color-accent-500)]"
                    : hasBackground()
                      ? "bg-black/30 hover:bg-black/40 text-[var(--color-text-primary)] border-transparent"
                      : "hover:bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)] border-transparent"
                }
              `}
              onClick={() => handleItemClick(item)}
            >
              <Show when={!props.hideImage}>
                <div class={props.compactMode ? "wide:hidden xl:flex" : "flex"}>
                  {hasImage ? (
                    <MediaImage
                      images={item.images}
                      imageUrl={item.thumbnailUrl || null}
                      blobId={item.blobId}
                      remoteBlobId={item.remoteBlobId}
                      remoteServerId={item.remoteServerId}
                      alt={item.title}
                      class={`${item.domainType === "video_series" || item.domainType === "video_season" ? "w-8 h-12" : "w-12 h-12"} flex-shrink-0 ${item.domainType === "artist" ? "rounded-full" : "rounded"}`}
                      objectFit={item.domainType === "video_series" || item.domainType === "video_season" ? "contain" : "cover"}
                      domainType={item.domainType || "playlist"}
                    />
                  ) : (
                    <div class="w-12 h-12 rounded-full flex-shrink-0 bg-[var(--color-bg-elevated)] flex items-center justify-center">
                      <span class="text-sm font-bold text-[var(--color-text-tertiary)]">
                        {item.fallbackText}
                      </span>
                    </div>
                  )}
                </div>
              </Show>
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-2 font-medium text-base">
                  <div class="min-w-0 flex-1">
                    <MarqueeText text={item.title} hoverOnly={true} />
                  </div>
                  <OfflineBadge isOffline={item.isOffline} />
                </div>
                {item.subtitle && (
                  <div class="text-xs text-[var(--color-text-tertiary)] line-clamp-2">
                    {item.subtitle}
                  </div>
                )}
                {item.metadata && (
                  <div class="text-xs text-[var(--color-text-muted)]">{item.metadata}</div>
                )}
              </div>
            </button>
          );

          return (
            <div
              data-index={virtualRow.index}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: `${virtualRow.size}px`,
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {props.getContextMenuActions ? (
                // triggerClass h-full: the trigger wrapper sits between the
                // fixed-height row slot and the button's own h-full, so
                // without it rows collapse to their content height (rows
                // with a subtitle came out taller than title-only rows).
                <ContextMenu
                  actions={normalizeContextMenuActions(
                    props.getContextMenuActions(item, virtualRow.index)
                  )}
                  triggerClass="h-full"
                >
                  {itemButton}
                </ContextMenu>
              ) : (
                itemButton
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default VirtualItemList;
