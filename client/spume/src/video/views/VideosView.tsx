// videos view - simple clone of AlbumsView.tsx's grid/table shape for
// videos (see music/views/AlbumsView.tsx). deliberately minimal per
// docs/video-domain-plan.md's MVP scope: no bulk select/edit,
// no musicbrainz-style enrichment. tag filtering mirrors AlbumsView's
// topnav TagFilterPicker wiring.
import { useNavigate, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show } from "solid-js";
import { setPageInfo, clearPageInfo } from "../../app/services/pageInfo";
import { useAvailabilityFilter } from "../../utils/useAvailabilityFilter";
import type { StatusFilter } from "../../app/services/pageInfo";
import { useHistoryState } from "../../utils/historyState";
import { isNarrowViewport, getPlayerBarHeightPx } from "../../config/breakpoints";
import { useViewportHeight, getNavHeight } from "../../utils/viewport";
import { Button } from "../../components/buttons/Button";
import { LoadingState, LoadingMoreIndicator } from "../../components/feedback";
import { VirtualVideoGrid } from "../../components/virtualized/VirtualVideoGrid";
import { VideosTable } from "../../library/components/VideosTable";
import { appState } from "../../app/services/storage/db";
import { isRadioPlayerBarActive } from "../../app/services/radio/radioService";
import { useVideosQuery } from "../queries/videos";
import { useVideoSeriesListQuery } from "../queries/series";
import { useVideoTagsQuery } from "../queries/tags";
import type { TagFilter } from "../../components/forms/TagFilterPicker";
import { playVideoQueue } from "../services/queue/playVideoQueue";
import { buildRoute } from "../../music/utils/routing";
import { Icon } from "../../components/icons/registry";
import { useToggleFavoriteMutation } from "../../music/queries/favorites";
import { useSetRatingMutation } from "../../music/queries/ratings";
import { useVideoFavoriteStatuses } from "../hooks/useVideoFavoriteStatuses";
import { useVideoSeriesFavoriteStatuses } from "../hooks/useVideoSeriesFavoriteStatuses";
import { useVideoRatingStatuses } from "../hooks/useVideoRatingStatuses";
import { useVideoContextMenu, useVideoSeriesContextMenu } from "../hooks/contextMenu";
import {
  useVideoStreamContextMenuActions,
  useSeriesStreamContextMenuActions,
  withStreamMenuActions,
} from "../hooks/useVideoStreamContextMenuActions";
import { createShareSourceRemote } from "../../app/services/remotes/shareSource";
import { useQueryClient } from "@tanstack/solid-query";
import { videoQueryKeys } from "../queries/queryKeys";
import type { VideoQueryParams, VideoSeries, VideoSummary } from "../data/types";
import { videoBrowseItems } from "../utils/browseItems";
import { videoSortFields } from "../utils/videoSort";
import { getMediaFilters, mediaFilterOptions } from "../../utils/mediaFilters";
import type { TableSortDirection } from "../../components/controls/SortableTableHeader";

export interface VideosViewProps {
  onAddMedia?: () => void;
}

type VideoSortField = NonNullable<VideoQueryParams["sort_by"]>;

// fixed, closed set of video content types - reuses pageInfo's generic
// statusFilterOptions/selectedStatusFilters mechanism (built for the
// library/table view's mb_lookup_status picker, styled identically to
// the tag filter picker) rather than adding a brand new component.
const contentTypeOptions = [
  { value: "series", label: "series" },
  { value: "movie", label: "movie" },
  { value: "clip", label: "clip" },
  { value: "karaoke", label: "karaoke" },
  { value: "music_video", label: "music video" },
];
const ALL_CONTENT_TYPES = contentTypeOptions.map((o) => o.value);

export function VideosView(props: VideosViewProps) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  // responsive grid height — reactive to safari toolbar changes
  const viewportHeight = useViewportHeight();
  const playerBarHeight = () =>
    getPlayerBarHeightPx(
      isNarrowViewport(),
      (appState()?.queue.length || 0) > 0 || isRadioPlayerBarActive()
    );
  const gridHeight = () => viewportHeight() - playerBarHeight();

  onMount(() => {
    onCleanup(() => {
      clearPageInfo();
    });
  });

  // track query changes to force grid reset
  const [isResetting, setIsResetting] = createSignal(false);

  // sorting state (persisted in browser history)
  const [sortField, setSortField] = useHistoryState<VideoSortField>("videos.sortField", "added_at");
  const [sortDirection, setSortDirection] = useHistoryState<"asc" | "desc">(
    "videos.sortDirection",
    "desc"
  );
  const [activeSortField, setActiveSortField] = createSignal<VideoSortField | undefined>(
    sortField() === "added_at" && sortDirection() === "desc" ? undefined : sortField()
  );
  const headerSortState = () => {
    const field = activeSortField();
    return field ? { field, direction: sortDirection() } : undefined;
  };
  const handleHeaderSort = (field: VideoSortField, direction: TableSortDirection) => {
    setActiveSortField(direction ? field : undefined);
    setSortField(direction ? field : "added_at");
    setSortDirection(direction ?? "desc");
  };

  // top-nav search wiring: read the same `q` query param AlbumsView reads
  // (VideosView was never wired up to it, unlike VideoSeriesView).
  const searchQuery = () => {
    const q = searchParams.q;
    return Array.isArray(q) ? q[0] : q;
  };

  // tag filtering state (persisted in browser history) + available tags.
  // declared before `videosQuery` since its options reference `tagFilters()`.
  const [tagFilters, setTagFilters] = useHistoryState<TagFilter[]>("videos.tagFilters", []);
  const tagsQuery = useVideoTagsQuery();

  // content-type filter state (persisted in browser history) - reuses the
  // same include/exclude `StatusFilter` shape as pageInfo's status filter
  // slot; the set of types is fixed (series/movie/clip), so there's no
  // query needed for "available" values.
  const [contentTypeFilters, setContentTypeFilters] = useHistoryState<StatusFilter[]>(
    "videos.contentTypeFilters",
    []
  );
  const effectiveContentTypes = createMemo(() => {
    const filters = contentTypeFilters().filter((filter) =>
      ALL_CONTENT_TYPES.includes(filter.value)
    );
    if (filters.length === 0) return undefined;
    const included = filters.filter((f) => f.mode === "include").map((f) => f.value);
    const excluded = new Set(filters.filter((f) => f.mode === "exclude").map((f) => f.value));
    const base = included.length > 0 ? included : ALL_CONTENT_TYPES;
    return base.filter((t) => !excluded.has(t));
  });

  const availability = useAvailabilityFilter("videos");
  const [viewMode, setViewMode] = createSignal<"grid" | "table">("grid");
  const [groupTable, setGroupTable] = useHistoryState("videos.groupTable", true);
  const groupCollections = () => viewMode() === "grid" || groupTable();
  const videosQuery = useVideosQuery({
    mediaFilters: () => getMediaFilters(contentTypeFilters()),
    groupCollections,
    hideOffline: availability.hideOffline,
    search: searchQuery,
    tagFilters: () => tagFilters(),
    sortField: () => sortField(),
    sortDirection: () => sortDirection(),
    contentTypes: () => effectiveContentTypes(),
  });

  const availableTags = createMemo(() =>
    (tagsQuery.data || []).map((tag) => ({ value: tag.name, label: tag.name }))
  );

  const handleAddTag = (tag: string) => {
    setTagFilters([...tagFilters(), { tag, mode: "include" }]);
  };
  const handleRemoveTag = (tag: string) => {
    setTagFilters(tagFilters().filter((f) => f.tag !== tag));
  };
  const handleToggleTagMode = (tag: string) => {
    setTagFilters(
      tagFilters().map((f) =>
        f.tag === tag
          ? {
              tag: f.tag,
              mode: (f.mode === "include" ? "exclude" : "include") as "include" | "exclude",
            }
          : f
      )
    );
  };
  const handleClearAllTags = () => setTagFilters([]);

  // content-type filter handlers - mirror the tag filter handlers above
  const handleAddContentType = (value: string) => {
    if (contentTypeFilters().some((f) => f.value === value)) return;
    setContentTypeFilters([...contentTypeFilters(), { value, mode: "include" }]);
  };
  const handleRemoveContentType = (value: string) => {
    setContentTypeFilters(contentTypeFilters().filter((f) => f.value !== value));
  };
  const handleToggleContentTypeMode = (value: string) => {
    setContentTypeFilters(
      contentTypeFilters().map((f) =>
        f.value === value
          ? {
              value: f.value,
              mode: (f.mode === "include" ? "exclude" : "include") as "include" | "exclude",
            }
          : f
      )
    );
  };
  const handleClearContentTypeFilters = () => setContentTypeFilters([]);

  // reset virtual grid when sort or search query changes
  createEffect(
    on(
      () =>
        [
          searchQuery(),
          tagFilters(),
          sortField(),
          sortDirection(),
          contentTypeFilters(),
          availability.hideOffline(),
          groupCollections(),
        ] as const,
      () => {
        setIsResetting(true);
        setTimeout(() => setIsResetting(false), 0);
      },
      { defer: true }
    )
  );

  const loadMore = () => {
    if (videosQuery.hasNextPage && !videosQuery.isFetching && !videosQuery.isError) {
      videosQuery.fetchNextPage();
    }
  };

  // flatten all pages into a flat videos list
  const videos = createMemo((): VideoSummary[] => {
    const pages = videosQuery.data?.pages ?? [];
    return pages.flatMap((page) => page.items);
  });
  const seriesQuery = useVideoSeriesListQuery({ pageSize: 500 });
  const series = createMemo(() => seriesQuery.data?.pages.flatMap((page) => page.items) ?? []);
  createEffect(() => {
    if (seriesQuery.hasNextPage && !seriesQuery.isFetching && !seriesQuery.isError) {
      void seriesQuery.fetchNextPage();
    }
  });
  const browseItems = createMemo(() => videoBrowseItems(videos(), series(), groupCollections()));

  // extract video ids for favorite status query
  const videoIds = createMemo(() => videos().map((v) => v.id));

  // fetch favorite statuses for all visible videos
  const favoriteStatusesQuery = useVideoFavoriteStatuses(videoIds);
  const favoriteVideoIds = createMemo(() => favoriteStatusesQuery.data ?? new Set<string>());

  // favorite toggle mutation
  const toggleFavoriteMutation = useToggleFavoriteMutation();
  const seriesIds = createMemo(() =>
    browseItems().flatMap((item) => (item.kind === "series" ? [item.seriesId] : []))
  );
  const seriesFavoriteStatusesQuery = useVideoSeriesFavoriteStatuses(seriesIds);
  const favoriteSeriesIds = createMemo(() => seriesFavoriteStatusesQuery.data ?? new Set<string>());
  const handleSeriesFavoriteToggle = (seriesId: string, isFavorite: boolean) => {
    toggleFavoriteMutation.mutate({ targetType: "video_series", targetId: seriesId, isFavorite });
  };

  // handle favorite toggle
  const handleVideoFavoriteToggle = (videoId: string, isFavorite: boolean) => {
    toggleFavoriteMutation.mutate({
      targetType: "video",
      targetId: videoId,
      isFavorite,
    });
  };

  // fetch the caller's own rating for all visible videos (mirrors the
  // favorites wiring above) so the table's rating column can render it.
  const ratingStatusesQuery = useVideoRatingStatuses(videoIds);
  const videoRatings = createMemo(() => ratingStatusesQuery.data ?? new Map<string, number>());
  const setRatingMutation = useSetRatingMutation();
  const handleVideoRatingChange = (videoId: string, rating: number) => {
    setRatingMutation.mutate({ targetType: "video", targetId: videoId, rating });
  };

  const queryClient = useQueryClient();
  const streamRemote = createShareSourceRemote();
  const getSeriesContextMenuActions = (item: VideoSeries) =>
    withStreamMenuActions(
      useVideoSeriesContextMenu(item, [], {
        isFavorite: favoriteSeriesIds().has(item.id),
      }),
      useSeriesStreamContextMenuActions(item, [], streamRemote).menuActions
    );
  const handleSeriesClick = (seriesId: string) => navigate(buildRoute(`/video/series/${seriesId}`));
  const handleAlbumClick = (albumId: string) => navigate(buildRoute(`/albums/${albumId}`));

  // context menu actions for a video — mirrors AlbumsView's
  // getContextMenuActions, passed down to the grid/table which render
  // the actual menu via the shared ContextMenu component. returns an
  // Accessor so the "stream on X" entry (spliced in reactively, since
  // its station lookup resolves async) propagates once it's ready - see
  // useVideoStreamContextMenuActions.ts.
  const getContextMenuActions = (video: VideoSummary) => {
    const base = useVideoContextMenu(video, {
      showPlayActions: true,
      isFavorite: favoriteVideoIds().has(video.id),
      onSave: () => {
        // a context-menu "tags"/"edit info" save may have added a brand
        // new tag or changed this video's own tags - invalidate so the
        // top-nav tag filter picker's available-tags list (and any
        // per-video tag displays) pick up the change.
        void queryClient.invalidateQueries({ queryKey: videoQueryKeys.tags.all() });
      },
    });
    const { menuActions } = useVideoStreamContextMenuActions(video, streamRemote);
    return withStreamMenuActions(base, menuActions);
  };

  // update page info for TopNav
  createEffect(() => {
    setPageInfo({
      ...availability.pageInfo(),
      title: "videos",
      count: videosQuery.data?.pages[0]?.total_count ?? 0,
      sortFields: [...videoSortFields],
      sortBy: sortField(),
      sortDirection: sortDirection(),
      defaultSortBy: "added_at",
      defaultSortDirection: "desc",
      onSortChange: (field, direction) => {
        setSortField(field as VideoSortField);
        setSortDirection(direction);
        setActiveSortField(
          field === "added_at" && direction === "desc" ? undefined : (field as VideoSortField)
        );
      },
      availableTags: availableTags(),
      selectedTagFilters: tagFilters(),
      tagsLoading: tagsQuery.isLoading,
      onAddTag: handleAddTag,
      onRemoveTag: handleRemoveTag,
      onToggleTagMode: handleToggleTagMode,
      onClearAllTags: handleClearAllTags,
      statusFilterOptions: [...contentTypeOptions, ...mediaFilterOptions],
      selectedStatusFilters: contentTypeFilters(),
      statusFilterLabel: "filter",
      onAddStatusFilter: handleAddContentType,
      onRemoveStatusFilter: handleRemoveContentType,
      onToggleStatusFilterMode: handleToggleContentTypeMode,
      onClearStatusFilters: handleClearContentTypeFilters,
    });
  });

  // play the clicked video immediately (mirrors SongsView's handlePlayClick,
  // which also only queues the single clicked item, not the whole loaded list).
  // always pass a source so a history entry is created and watch-progress
  // tracking starts (without it, position never resumes on reload).
  const handleVideoPlay = (video: VideoSummary) => {
    void playVideoQueue([video], 0, { type: "video", label: video.title, entity_id: video.id });
  };

  const handleVideoClick = (video: VideoSummary) => {
    navigate(buildRoute(`/video/${video.id}`));
  };

  const viewModeSwitcher = () => (
    <div
      class="inline-flex items-center gap-1 p-1 rounded-md bg-[var(--color-bg-elevated)] border border-[var(--color-border-subtle)]"
      role="tablist"
      aria-label="videos view"
    >
      <button
        type="button"
        role="tab"
        aria-selected={viewMode() === "grid"}
        class="flex items-center gap-1.5 px-2.5 py-1 text-xs rounded transition-colors border-none cursor-pointer"
        classList={{
          "bg-[var(--color-accent-500)]/15 text-[var(--color-accent-500)]": viewMode() === "grid",
          "bg-transparent text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]":
            viewMode() !== "grid",
        }}
        onClick={() => setViewMode("grid")}
      >
        <Icon name="grid" size={12} />
        <span>grid</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={viewMode() === "table"}
        class="flex items-center gap-1.5 px-2.5 py-1 text-xs rounded transition-colors border-none cursor-pointer"
        classList={{
          "bg-[var(--color-accent-500)]/15 text-[var(--color-accent-500)]": viewMode() === "table",
          "bg-transparent text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]":
            viewMode() !== "table",
        }}
        onClick={() => setViewMode("table")}
      >
        <Icon name="list" size={12} />
        <span>table</span>
      </button>
    </div>
  );

  return (
    <div class="flex flex-col h-full">
      {/* video grid or table */}
      <div class="flex-1 min-h-0 overflow-hidden relative">
        <Show when={seriesQuery.isError}>
          <p class="absolute top-[calc(var(--nav-height,42px)+3rem)] wide:top-12 left-4 z-[110] text-xs text-[var(--color-error)]">
            could not load series titles and artwork; series links are still available
          </p>
        </Show>
        {/* floating switcher overlay - both grid and table modes, so rows
            (like grid cards) can scroll all the way up under the title bar
            instead of being pushed down by a permanent header strip. */}
        <div class="absolute top-[calc(var(--nav-height,42px)+0.5rem)] wide:top-2 right-4 z-[110]">
          {viewModeSwitcher()}
        </div>
        <Show when={viewMode() === "table"}>
          <div class="absolute left-4 z-[110] flex items-center gap-3 bg-black/40 backdrop-blur-sm px-3 py-1.5 rounded-lg border border-white/10 shadow-lg top-[calc(var(--nav-height,42px)+44px)]">
            <span class="text-xs text-[var(--color-text-secondary)]">
              {videosQuery.data?.pages[0]?.total_count ?? 0} {groupTable() ? "items" : "videos"}
            </span>
            <Button
              variant="secondary"
              size="sm"
              aria-pressed={groupTable()}
              onClick={() => setGroupTable(!groupTable())}
              title="group series episodes and music / karaoke videos by album"
            >
              {groupTable() ? "grouped by series / album" : "individual videos"}
            </Button>
          </div>
        </Show>
        <Show
          when={viewMode() === "grid"}
          fallback={
            <Show
              when={!videosQuery.isLoading && !videosQuery.isError && !isResetting()}
              fallback={
                <div class="flex items-center justify-center h-full">
                  <Show
                    when={videosQuery.isError}
                    fallback={<LoadingState text="loading videos..." />}
                  >
                    <p role="alert" class="text-[var(--color-error)]">
                      failed to load videos
                    </p>
                  </Show>
                </div>
              }
            >
              <VideosTable
                sortState={headerSortState()}
                onSortChange={handleHeaderSort}
                videos={videos()}
                series={series()}
                groupCollections={groupCollections()}
                onAlbumClick={handleAlbumClick}
                onSeriesClick={handleSeriesClick}
                getSeriesContextMenuActions={getSeriesContextMenuActions}
                favoriteSeriesIds={favoriteSeriesIds()}
                onSeriesFavoriteToggle={handleSeriesFavoriteToggle}
                onNearEnd={loadMore}
                onVideoPlay={handleVideoPlay}
                getContextMenuActions={getContextMenuActions}
                favoriteVideoIds={favoriteVideoIds()}
                onVideoFavoriteToggle={handleVideoFavoriteToggle}
                videoRatings={videoRatings()}
                onVideoRatingChange={handleVideoRatingChange}
              />
            </Show>
          }
        >
          <div class="h-full overflow-hidden">
            {videosQuery.isLoading || isResetting() ? (
              <div class="flex items-center justify-center h-full">
                <LoadingState text="loading videos..." />
              </div>
            ) : videosQuery.isError ? (
              <div class="flex flex-col items-center justify-center h-full gap-4 p-8">
                <div class="text-center max-w-md">
                  <p class="text-lg text-[var(--color-text-secondary)] mb-2">
                    failed to load videos
                  </p>
                </div>
              </div>
            ) : videos().length === 0 ? (
              <div class="flex flex-col items-center justify-center h-full gap-4 p-8">
                <div class="text-center max-w-md">
                  <p class="text-lg text-[var(--color-text-secondary)] mb-2">no videos found!</p>
                  <p class="text-sm text-[var(--color-text-tertiary)] mb-6">
                    add videos to import local video files
                  </p>
                  <Show when={props.onAddMedia}>
                    <Button variant="primary" onClick={props.onAddMedia}>
                      add video
                    </Button>
                  </Show>
                </div>
              </div>
            ) : (
              <>
                <VirtualVideoGrid
                  videos={videos()}
                  series={series()}
                  groupCollections={true}
                  onAlbumClick={handleAlbumClick}
                  onSeriesClick={handleSeriesClick}
                  getSeriesContextMenuActions={getSeriesContextMenuActions}
                  favoriteSeriesIds={favoriteSeriesIds()}
                  onSeriesFavoriteToggle={handleSeriesFavoriteToggle}
                  onVideoClick={handleVideoClick}
                  onVideoPlay={handleVideoPlay}
                  getContextMenuActions={getContextMenuActions}
                  favoriteVideoIds={favoriteVideoIds()}
                  onVideoFavoriteToggle={handleVideoFavoriteToggle}
                  onNearEnd={loadMore}
                  height={gridHeight()}
                  scrollRestoreKey="videos-grid"
                  scrollPaddingTop={isNarrowViewport() ? getNavHeight() : 100}
                />
                <LoadingMoreIndicator isLoading={videosQuery.isFetchingNextPage} />
              </>
            )}
          </div>
        </Show>
      </div>
    </div>
  );
}

export default VideosView;
