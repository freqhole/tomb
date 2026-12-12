// video series card — poster, title, collection counts, and favorite toggle.
import { Show, createSignal } from "solid-js";
import { FavoriteHeart } from "../../components/ratings/FavoriteHeart";
import { MediaImage } from "../../components/media/MediaImage";
import { MarqueeText } from "../../components/text/MarqueeText";
import { OfflineBadge } from "../../components/badges/OfflineBadge";
import type { VideoSeries } from "../data/types";
import { PosterArtwork } from "./PosterArtwork";

export interface VideoSeriesCardProps {
  series: VideoSeries;
  onClick?: (series: VideoSeries) => void;
  onContextMenu?: (e: MouseEvent, series: VideoSeries) => void;
  /** whether this series is favorited (omit to hide the heart entirely) */
  isFavorite?: boolean;
  onFavoriteToggle?: (seriesId: string, isFavorite: boolean) => void;
  /** fallback image url used when there's no real blob to resolve - see
   *  VideoCard's identically-named prop for why this exists. */
  imageUrl?: string;
}

export function VideoSeriesCard(props: VideoSeriesCardProps) {
  let caption: HTMLDivElement | undefined;
  const [isCardHovered, setIsCardHovered] = createSignal(false);
  const metadata = () => {
    const parts = ["series"];
    const { season_count, episode_count } = props.series;
    if (season_count != null) parts.push(`${season_count} ${season_count === 1 ? "sn" : "sns"}`);
    if (episode_count != null) parts.push(`${episode_count} ${episode_count === 1 ? "ep" : "eps"}`);
    return parts.join(" · ");
  };

  return (
    <div
      class="relative aspect-[2/3] overflow-hidden bg-[var(--color-bg-primary)] rounded-lg hover:bg-[var(--color-bg-elevated)] transition-colors cursor-pointer group"
      classList={{ "opacity-60": props.series.is_offline }}
      onClick={() => props.onClick?.(props.series)}
      onContextMenu={(e) => {
        // only intercept when a handler is actually wired up - otherwise
        // an unconditional preventDefault() here blocks an outer
        // ContextMenu wrapper's own listener from ever seeing the event
        // (mirrors VideoCard.tsx's guarded version of this same handler).
        if (!props.onContextMenu) return;
        e.preventDefault();
        props.onContextMenu(e, props.series);
      }}
      onMouseEnter={() => setIsCardHovered(true)}
      onMouseLeave={() => setIsCardHovered(false)}
    >
      <div class="absolute inset-0 bg-[var(--color-bg-elevated)]">
        <PosterArtwork caption={() => caption}>
          <MediaImage
            blobId={props.series.poster_blob_id}
            remoteBlobId={props.series.poster_blob_id}
            remoteServerId={props.series.remote_server_id}
            imageUrl={props.imageUrl}
            alt={props.series.title}
            showFallback={true}
            objectFit="contain"
            domainType="video_series"
            class="w-full h-full"
          />
        </PosterArtwork>
        <Show when={props.isFavorite !== undefined}>
          <div
            class="absolute top-2 right-2 z-40 transition-opacity duration-200"
            classList={{
              "opacity-100": props.isFavorite === true,
              "opacity-0 group-hover:opacity-100": props.isFavorite !== true,
            }}
          >
            <FavoriteHeart
              isFavorite={props.isFavorite ?? false}
              onToggle={(isFavorite) => {
                event?.stopPropagation();
                props.onFavoriteToggle?.(props.series.id, isFavorite);
              }}
              size="sm"
              class="bg-black/30 backdrop-blur-sm rounded-full hover:bg-black/50 transition-colors"
            />
          </div>
        </Show>
      </div>
      {/* overdraw only the background to avoid subpixel seams at the clipped tile edge. */}
      <div
        ref={caption}
        class="absolute inset-x-0 bottom-0 z-40 before:absolute before:-inset-x-px before:inset-y-0 before:-z-10 before:bg-black/70 before:content-[''] px-2 py-1.5 space-y-0.5 min-w-0"
      >
        <OfflineBadge isOffline={props.series.is_offline} />
        <MarqueeText
          text={props.series.title}
          class="text-white font-medium text-xs leading-tight group-hover:text-[var(--color-accent-500)] transition-colors"
          isHovering={isCardHovered}
        />
        <Show when={props.series.description}>
          <MarqueeText
            text={props.series.description!}
            class="text-xs leading-tight text-white/75 group-hover:text-white transition-colors"
            isHovering={isCardHovered}
          />
        </Show>
        <MarqueeText
          text={metadata()}
          class="text-xs leading-tight text-white/75 group-hover:text-white transition-colors"
          isHovering={isCardHovered}
        />
      </div>
    </div>
  );
}
