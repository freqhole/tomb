// video card — mirrors CollectionCard's shape (see
// components/cards/CollectionCard.tsx) but simplified for the video MVP:
// poster thumbnail, title, duration, an "E{n}" episode badge when
// available, a favorite toggle, and a right-click context menu.
import {
  createEffect,
  createMemo,
  createSignal,
  JSX,
  onCleanup,
  Show,
  type Accessor,
} from "solid-js";
import { PlayIcon } from "../../components/icons/registry";
import { MediaImage } from "../../components/media/MediaImage";
import { PosterArtwork } from "./PosterArtwork";
import { MarqueeText } from "../../components/text/MarqueeText";
import { TaxonChipList } from "../../components/badges/TaxonChips";
import { OfflineBadge } from "../../components/badges/OfflineBadge";
import { FavoriteHeart } from "../../components/ratings/FavoriteHeart";
import { formatDuration } from "../../utils/formatDuration";
import { readVideoPosterFromOPFS } from "../services/opfs/helpers";
import { useVideoTaxonsQuery } from "../queries/taxons";
import { useVideoSeriesListQuery, useVideoSeasonsQuery } from "../queries/series";
import { useVideoEntityTagsQuery } from "../queries/tags";
import { formatSeasonLabel } from "../../components/forms/VideoSeasonAutocomplete";
import type { VideoSummary } from "../data/types";
import { contentTypeLabel as formatContentType } from "../utils/contentType";
import { ClickDropdownMenu } from "../../components/overlays/ContextMenu";
import { createShareSourceRemote } from "../../app/services/remotes/shareSource";
import { useVideoStreamContextMenuActions } from "../hooks/useVideoStreamContextMenuActions";

// video-only taxon kinds; music-only kinds (genre/mood/style/era/label)
// don't apply to video and are excluded everywhere video renders taxons.
const VIDEO_EXCLUDED_TAXON_KINDS = ["genre", "mood", "style", "era", "label"];

/** resolves a local (opfs-backed) poster path to an object url, revoking
 * the previous url whenever the path changes or the component unmounts. */
export function useLocalVideoPosterUrl(
  path: Accessor<string | null | undefined>
): Accessor<string | null> {
  const [url, setUrl] = createSignal<string | null>(null);

  createEffect(() => {
    const p = path();
    if (!p) {
      setUrl(null);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    void readVideoPosterFromOPFS(p)
      .then((file) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(file);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setUrl(null);
      });
    onCleanup(() => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    });
  });

  return url;
}

export interface VideoCardProps {
  video: VideoSummary;
  size?: "small" | "medium" | "large";
  onClick?: (video: VideoSummary) => void;
  onPlay?: (video: VideoSummary) => void;
  onContextMenu?: (e: MouseEvent, video: VideoSummary) => void;
  /** whether this video is favorited (omit to hide the heart entirely) */
  isFavorite?: boolean;
  onFavoriteToggle?: (videoId: string, isFavorite: boolean) => void;
  class?: string;
  /** fallback image url used when there's no real blob to resolve (the
   *  wire `Video.images` entries carry no `remote_url`, unlike Song/Album -
   *  storybook/demo callers pass a placeholder here instead). ignored
   *  whenever a real local/remote poster resolves. */
  imageUrl?: string;
}

export function VideoCard(props: VideoCardProps): JSX.Element {
  let caption: HTMLDivElement | undefined;
  const localPosterUrl = useLocalVideoPosterUrl(() =>
    props.video.source_type === "local" ? props.video.poster_opfs_path : null
  );

  const taxonsQuery = useVideoTaxonsQuery(() => props.video.id);

  // self-contained series/season/tag lookups - mirrors VideosTable's
  // per-row pattern. `useVideoSeriesListQuery` fetches the whole (small)
  // series list once and is shared/cached across every card instance via
  // TanStack Query's queryKey deduping, so this doesn't cost one request
  // per visible card.
  const seriesListQuery = useVideoSeriesListQuery({ pageSize: 500 });
  const seriesTitle = () => {
    if (!props.video.series_id) return null;
    const pages = seriesListQuery.data?.pages ?? [];
    const series = pages.flatMap((p) => p.items).find((s) => s.id === props.video.series_id);
    return series?.title ?? null;
  };

  const seasonsQuery = useVideoSeasonsQuery(() => props.video.series_id ?? undefined);
  const seasonLabel = () => {
    if (!props.video.season_id) return null;
    const season = (seasonsQuery.data ?? []).find((s) => s.id === props.video.season_id);
    return season ? formatSeasonLabel(season.season_number, season.title) : null;
  };

  const tagsQuery = useVideoEntityTagsQuery("video", () => props.video.id);

  const contentTypeLabel = () => formatContentType(props.video.content_type) || null;

  // subtitle line: content type + series name (when this episode belongs
  // to a series) - e.g. "series · Voyager"; standalone movies/clips just
  // show their content type.
  const subtitleLine = createMemo(() => {
    const parts = [contentTypeLabel(), seriesTitle()].filter(Boolean);
    return parts.length > 0 ? parts.join(" · ") : null;
  });

  // season + episode line - e.g. "season 2 · episode 5"
  const seasonEpisodeLine = createMemo(() => {
    const parts: string[] = [];
    const season = seasonLabel();
    if (season) parts.push(season);
    if (props.video.episode_number != null) parts.push(`episode ${props.video.episode_number}`);
    return parts.length > 0 ? parts.join(" · ") : null;
  });

  const badge = () =>
    props.video.episode_number != null ? `E${props.video.episode_number}` : null;

  const titleClass = () =>
    props.size === "large"
      ? "text-sm font-medium leading-tight"
      : "text-xs font-medium leading-tight";
  const metaClass = "text-xs leading-tight";

  const handleClick = () => props.onClick?.(props.video);
  const handlePlay = (e: MouseEvent) => {
    e.stopPropagation();
    if (!props.video.is_offline) props.onPlay?.(props.video);
  };
  // self-contained "stream to a radio station" flyout for this card's
  // own hover play button - mirrors VideoListRow.tsx's identical pattern.
  const streamRemote = createShareSourceRemote();
  const playFlyout = useVideoStreamContextMenuActions(props.video, streamRemote);

  return (
    <div
      class={`relative aspect-[2/3] overflow-hidden bg-[var(--color-bg-primary)] rounded-lg hover:bg-[var(--color-bg-elevated)] transition-colors cursor-pointer group ${props.class || ""}`}
      classList={{ "opacity-60": props.video.is_offline }}
      onClick={handleClick}
      onContextMenu={(e) => {
        if (!props.onContextMenu) return;
        e.preventDefault();
        props.onContextMenu(e, props.video);
      }}
    >
      {/* poster area */}
      <div class="absolute inset-0 bg-[var(--color-bg-base)]">
        <PosterArtwork caption={() => caption}>
          <Show
            when={props.video.source_type === "remote"}
            fallback={
              <Show
                when={localPosterUrl()}
                fallback={
                  <div class="w-full h-full flex items-center justify-center text-[var(--color-text-tertiary)]">
                    <PlayIcon size={28} />
                  </div>
                }
              >
                {(url) => (
                  <img src={url()} alt={props.video.title} class="w-full h-full object-contain" />
                )}
              </Show>
            }
          >
            <MediaImage
              remoteBlobId={props.video.poster_blob_id}
              remoteServerId={props.video.remote_server_id}
              imageUrl={props.imageUrl}
              alt={props.video.title}
              showFallback={true}
              objectFit="contain"
              class="w-full h-full rounded-lg group-hover:rounded-none"
            />
          </Show>
        </PosterArtwork>
        <Show when={badge()}>
          <span class="absolute top-2 left-2 z-40 px-1.5 py-0.5 text-[10px] font-medium rounded bg-black/60 text-white">
            {badge()}
          </span>
        </Show>

        <Show when={props.isFavorite !== undefined}>
          <div
            class="absolute top-2 right-2 z-[60] transition-opacity duration-200"
            classList={{
              "opacity-100": props.isFavorite === true,
              "opacity-0 group-hover:opacity-100": props.isFavorite !== true,
            }}
          >
            <FavoriteHeart
              isFavorite={props.isFavorite ?? false}
              onToggle={(isFavorite) => {
                event?.stopPropagation();
                props.onFavoriteToggle?.(props.video.id, isFavorite);
              }}
              size="sm"
              class="bg-black/30 backdrop-blur-sm rounded-full hover:bg-black/50 transition-colors"
            />
          </div>
        </Show>

        {/* hover overlay with play button stays above artwork and metadata. pointer-events-none
            on the container (with pointer-events-auto on the button itself) keeps its
            empty inset-0 area from swallowing clicks meant for the heart above. */}
        <div class="absolute inset-0 z-50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
          <Show
            when={!props.video.is_offline && playFlyout.showCaret()}
            fallback={
              <button
                class="w-12 h-12 rounded-full bg-[var(--color-accent-500)] hover:bg-[var(--color-accent-400)] text-[var(--color-text-on-accent)] flex items-center justify-center transition-colors pointer-events-auto"
                onClick={handlePlay}
                disabled={props.video.is_offline}
                title={props.video.is_offline ? "media is on offline storage" : "play video"}
              >
                <PlayIcon size={24} className="ml-1" />
              </button>
            }
          >
            <div class="pointer-events-auto" onClick={(e) => e.stopPropagation()}>
              <ClickDropdownMenu
                trigger={
                  <button
                    class="w-12 h-12 rounded-full bg-[var(--color-accent-500)] hover:bg-[var(--color-accent-400)] text-[var(--color-text-on-accent)] flex items-center justify-center transition-colors"
                    title="play video"
                  >
                    <PlayIcon size={24} className="ml-1" />
                  </button>
                }
                actions={[
                  { label: "play", icon: "play", onClick: () => props.onPlay?.(props.video) },
                  ...playFlyout.menuActions(),
                ]}
              />
            </div>
          </Show>
        </div>
      </div>

      {/* title + subtitle + metadata + taxons + tags */}
      <div
        ref={caption}
        class="absolute inset-x-0 bottom-0 z-40 before:absolute before:-inset-x-px before:inset-y-0 before:-z-10 before:bg-black/70 before:content-[''] px-2 py-1.5 space-y-0.5 min-w-0"
      >
        <OfflineBadge isOffline={props.video.is_offline} />
        <MarqueeText
          text={props.video.title}
          class={`text-white ${titleClass()} group-hover:text-[var(--color-accent-500)] transition-colors`}
        />

        {/* content type + series name */}
        <Show when={subtitleLine()}>
          <MarqueeText
            text={subtitleLine()!}
            class={`text-white/75 ${metaClass} group-hover:text-white transition-colors`}
          />
        </Show>

        {/* season/episode + duration + release date */}
        <div class={`text-white/70 ${metaClass}`}>
          <div class="flex items-center gap-2 flex-wrap">
            <Show when={seasonEpisodeLine()}>
              <span>{seasonEpisodeLine()}</span>
            </Show>
            <Show when={props.video.duration_seconds != null}>
              <span>{formatDuration(props.video.duration_seconds)}</span>
            </Show>
            <Show when={props.video.release_date}>
              <span>{props.video.release_date}</span>
            </Show>
          </div>
        </div>

        <Show when={(taxonsQuery.data?.length ?? 0) > 0}>
          <MarqueeText class={`${metaClass} text-white/70`}>
            <div class="flex flex-nowrap gap-1 w-max">
              <TaxonChipList taxons={taxonsQuery.data} excludeKinds={VIDEO_EXCLUDED_TAXON_KINDS} />
            </div>
          </MarqueeText>
        </Show>

        {/* tags — single-row marquee, mirrors CollectionCard's tags row */}
        <Show when={(tagsQuery.data?.length ?? 0) > 0}>
          <MarqueeText
            text={(tagsQuery.data ?? []).map((t) => `#${t}`).join(" • ")}
            class={`${metaClass} text-white/70 group-hover:text-white transition-colors`}
          />
        </Show>
      </div>
    </div>
  );
}

export default VideoCard;
