// virtualized video grid — mirrors VirtualAlbumGrid.tsx's structure
// (see components/virtualized/VirtualAlbumGrid.tsx) for the video domain.
// no context-menu / favorite-toggle props — not in scope for this pass.
import { createVirtualizer, type VirtualItem } from "@tanstack/solid-virtual";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  JSX,
  onCleanup,
  onMount,
  Show,
  type Accessor,
} from "solid-js";
import { useScrollRestore } from "../../utils/scrollRestore";
import { VideoCard } from "../../video/components/VideoCard";
import { VideoSeriesCard } from "../../video/components/VideoSeriesCard";
import { VideoAlbumItem } from "../../video/components/VideoAlbumItem";
import type { VideoSeries, VideoSummary } from "../../video/data/types";
import { videoBrowseItems, type VideoBrowseItem } from "../../video/utils/browseItems";
import { ContextMenu, type MenuAction } from "../overlays/ContextMenu";

export interface VirtualVideoGridProps {
  /** array of videos to display */
  videos: VideoSummary[];
  /** when supplied, series members collapse into one series card */
  series?: VideoSeries[];
  groupCollections?: boolean;
  onAlbumClick?: (albumId: string) => void;
  onSeriesClick?: (seriesId: string) => void;
  getSeriesContextMenuActions?: (series: VideoSeries) => Accessor<MenuAction[]>;
  favoriteSeriesIds?: Set<string>;
  onSeriesFavoriteToggle?: (seriesId: string, isFavorite: boolean) => void;
  /** number of columns in the grid */
  columns?: number;
  /** callback when a video card is clicked */
  onVideoClick?: (video: VideoSummary) => void;
  /** callback when play button is clicked */
  onVideoPlay?: (video: VideoSummary) => void;
  /** callback to get context menu actions for a video */
  getContextMenuActions?: (video: VideoSummary) => Accessor<MenuAction[]>;
  /** ids of favorited videos (omit to hide favorite hearts entirely) */
  favoriteVideoIds?: Set<string>;
  /** callback when a video's favorite heart is toggled */
  onVideoFavoriteToggle?: (videoId: string, isFavorite: boolean) => void;
  /** callback when user scrolls near end (for infinite scroll) */
  onNearEnd?: () => void;
  /** height of the container */
  height?: number;
  /** additional css classes */
  class?: string;
  /** unique key for scroll restoration (e.g. 'videos') */
  scrollRestoreKey?: string;
  /** top padding inside the scroll container (px) - content scrolls under this space */
  scrollPaddingTop?: number;
  /** fallback image url resolver - see VideoCard's `imageUrl` prop for why
   *  this exists (storybook/demo callers with no real blob to resolve). */
  getVideoImageUrl?: (video: VideoSummary) => string | undefined;
}

export function VirtualVideoGrid(props: VirtualVideoGridProps): JSX.Element {
  let parentRef: HTMLDivElement | undefined;
  const [containerWidth, setContainerWidth] = createSignal(0);
  const gap = 16;

  const { restoreScroll, saveScroll } = useScrollRestore(props.scrollRestoreKey || "video-grid");

  const getColumnsForWidth = (width: number): number => {
    if (props.columns) return props.columns;
    if (width < 480) return 2;
    if (width < 640) return 3;
    if (width < 768) return 4;
    if (width < 1024) return 5;
    if (width < 1280) return 6;
    return 7;
  };

  const columns = () => getColumnsForWidth(containerWidth());
  // preserve keyed card snapshots when paging only adds items.
  const items = createMemo<VideoBrowseItem[]>((previous = []) =>
    videoBrowseItems(props.videos, props.series, props.groupCollections).map((item, index) => {
      const existing = previous[index];
      if (existing?.kind === "video" && item.kind === "video" && existing.video === item.video) {
        return existing;
      }
      if (
        existing?.kind === "album" &&
        item.kind === "album" &&
        existing.albumId === item.albumId &&
        existing.video === item.video
      ) {
        return existing;
      }
      if (
        existing?.kind === "series" &&
        item.kind === "series" &&
        existing.seriesId === item.seriesId &&
        existing.series === item.series
      ) {
        return existing;
      }
      return item;
    })
  );

  const getCardHeight = () => {
    const width = containerWidth();
    if (width === 0) return 240;
    const cols = getColumnsForWidth(width);
    const effectiveWidth = width - gap * 2;
    const columnWidth = (effectiveWidth - gap * (cols - 1)) / cols;
    return columnWidth * 1.5;
  };

  onMount(() => {
    if (!parentRef) return;

    setContainerWidth(parentRef.clientWidth);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (parentRef) {
          restoreScroll(parentRef);
        }
      });
    });

    let timeoutId: number;
    const observer = new ResizeObserver((entries) => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        const width = entries[0]?.contentRect.width;
        if (width) setContainerWidth(width);
      }, 16) as unknown as number;
    });

    observer.observe(parentRef);

    const handleScroll = (e: Event) => {
      if (parentRef) {
        saveScroll(parentRef);

        if (props.onNearEnd) {
          const target = e.target as HTMLDivElement;
          const scrollTop = target.scrollTop;
          const scrollHeight = target.scrollHeight;
          const clientHeight = target.clientHeight;

          if (scrollHeight - scrollTop - clientHeight < 300) {
            props.onNearEnd();
          }
        }
      }
    };
    parentRef.addEventListener("scroll", handleScroll, { passive: true });

    onCleanup(() => {
      clearTimeout(timeoutId);
      observer.disconnect();
      if (parentRef) {
        parentRef.removeEventListener("scroll", handleScroll);
      }
    });
  });

  const rowCount = createMemo(() => Math.ceil(items().length / columns()));

  const rowVirtualizer = createVirtualizer({
    get count() {
      return rowCount();
    },
    getScrollElement: () => parentRef ?? null,
    estimateSize: () => getCardHeight() + gap,
    overscan: 2,
  });

  // the virtualizer can replace snapshots without changing their layout.
  const virtualRows = createMemo<VirtualItem[]>((previous = []) => {
    const byKey = new Map(previous.map((row) => [row.key, row]));
    return rowVirtualizer.getVirtualItems().map((row) => {
      const existing = byKey.get(row.key);
      return existing &&
        existing.index === row.index &&
        existing.start === row.start &&
        existing.size === row.size
        ? existing
        : row;
    });
  });

  createEffect(() => {
    columns(); // track
    rowVirtualizer.measure();
  });
  createEffect(() => {
    props.videos.length;
    items().length;
    containerWidth();
    queueMicrotask(() => {
      if (
        parentRef &&
        parentRef.scrollHeight - parentRef.scrollTop - parentRef.clientHeight < 300
      ) {
        props.onNearEnd?.();
      }
    });
  });

  // only apply scroll padding on wide viewports (narrow has its own fixed nav)
  const scrollPad = () => (props.scrollPaddingTop ? props.scrollPaddingTop : 0);

  return (
    <div
      ref={parentRef!}
      class={`overflow-auto bg-[var(--color-bg-primary)] ${props.class || ""}`}
      style={{
        height: `${props.height || 600}px`,
        "padding-top": scrollPad() ? `${scrollPad()}px` : undefined,
      }}
    >
      <div
        style={{
          height: `${rowVirtualizer.getTotalSize()}px`,
          width: "100%",
          position: "relative",
          padding: `${gap}px`,
        }}
      >
        <For each={virtualRows()}>
          {(virtualRow) => {
            const columnIndices = createMemo(() => {
              const startIndex = virtualRow.index * columns();
              return Array.from({ length: columns() }, (_, i) => startIndex + i);
            });

            return (
              <div
                data-index={virtualRow.index}
                ref={(element) => rowVirtualizer.measureElement(element)}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${virtualRow.start}px)`,
                  padding: `0 ${gap}px ${gap}px`,
                }}
              >
                <div
                  class="grid gap-4"
                  style={{
                    "grid-template-columns": `repeat(${columns()}, minmax(0, 1fr))`,
                  }}
                >
                  <Index each={columnIndices()}>
                    {(videoIndexAccessor) => {
                      const item = () => items()[videoIndexAccessor()];

                      return (
                        <div class={item() ? "" : "invisible"}>
                          {/* `keyed` hands the child a frozen snapshot instead of a
                              live getter, and properly disposes/recreates VideoCard
                              (incl. its own taxons/seasons/tags queries) whenever the
                              video changes or disappears. without it, `video={video()!}`
                              stayed live for this slot's whole lifetime (`<Index>` only
                              tears down on `columnIndices()` length changes, i.e. a
                              resize - never on `props.videos` shrinking), so an
                              in-flight sub-query from a card whose video just vanished
                              (e.g. a content-type filter) could still resolve later and
                              read `props.video.id`/`.series_id` as undefined, throwing
                              as an unhandled rejection well after the fact. */}
                          <Show when={item()} keyed>
                            {(entry) => {
                              if (entry.kind === "album") {
                                return (
                                  <VideoAlbumItem
                                    albumId={entry.albumId}
                                    video={entry.video}
                                    onClick={props.onAlbumClick}
                                  />
                                );
                              }
                              if (entry.kind === "series") {
                                const series = entry.series;
                                if (!series) {
                                  return (
                                    <button
                                      class="relative block w-full aspect-[2/3] overflow-hidden rounded-lg bg-[var(--color-bg-primary)] hover:bg-[var(--color-bg-elevated)] text-left"
                                      onClick={() => props.onSeriesClick?.(entry.seriesId)}
                                    >
                                      <div class="absolute inset-0 bg-[var(--color-bg-base)]" />
                                      <span class="absolute inset-x-0 bottom-0 bg-black/70 px-2 py-1.5 text-xs leading-tight text-white/75">
                                        series details
                                      </span>
                                    </button>
                                  );
                                }
                                const card = (
                                  <VideoSeriesCard
                                    series={series}
                                    onClick={() => props.onSeriesClick?.(series.id)}
                                    isFavorite={props.favoriteSeriesIds?.has(series.id)}
                                    onFavoriteToggle={props.onSeriesFavoriteToggle}
                                  />
                                );
                                return props.getSeriesContextMenuActions ? (
                                  <ContextMenu
                                    actions={props.getSeriesContextMenuActions(series)()}
                                  >
                                    {card}
                                  </ContextMenu>
                                ) : (
                                  card
                                );
                              }
                              const v = entry.video;
                              const card = (
                                <VideoCard
                                  video={v}
                                  onClick={props.onVideoClick}
                                  onPlay={props.onVideoPlay}
                                  imageUrl={props.getVideoImageUrl?.(v)}
                                  isFavorite={
                                    props.favoriteVideoIds
                                      ? props.favoriteVideoIds.has(v.id)
                                      : undefined
                                  }
                                  onFavoriteToggle={props.onVideoFavoriteToggle}
                                />
                              );

                              return props.getContextMenuActions ? (
                                <ContextMenu actions={props.getContextMenuActions(v)()}>
                                  {card}
                                </ContextMenu>
                              ) : (
                                card
                              );
                            }}
                          </Show>
                        </div>
                      );
                    }}
                  </Index>
                </div>
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}

export default VirtualVideoGrid;
