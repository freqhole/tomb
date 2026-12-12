import { Show } from "solid-js";
import { MediaImage } from "../../components/media/MediaImage";
import { MarqueeText } from "../../components/text/MarqueeText";
import { useAlbumQuery } from "../../music/queries/songs";
import type { VideoSummary } from "../data/types";
import { contentTypeLabel, defaultAlbumTitle } from "../utils/contentType";
import { PosterArtwork } from "./PosterArtwork";

export function VideoAlbumItem(props: {
  albumId: string;
  video: VideoSummary;
  onClick?: (albumId: string) => void;
  layout?: "card" | "row";
  showRating?: boolean;
  showFavorite?: boolean;
}) {
  let caption: HTMLDivElement | undefined;
  const albumQuery = useAlbumQuery(() => props.albumId);
  const title = () => albumQuery.data?.title ?? "album videos";
  const kind = () =>
    defaultAlbumTitle(props.video.content_type) ?? contentTypeLabel(props.video.content_type);
  const image = () =>
    albumQuery.data?.images?.find((item) => item.is_primary) ?? albumQuery.data?.images?.[0];
  const details = () =>
    albumQuery.isError || (!albumQuery.isPending && !albumQuery.data)
      ? "could not load album details"
      : (albumQuery.data?.artist_name ?? kind());
  const artwork = (className: string) => (
    <MediaImage
      blobId={
        image()?.local_blob_id ??
        (props.video.source_type !== "remote" ? props.video.poster_blob_id : undefined)
      }
      remoteBlobId={image()?.remote_blob_id ?? props.video.poster_blob_id}
      remoteServerId={image()?.remote_server_id ?? props.video.remote_server_id}
      imageUrl={image()?.remote_url}
      alt={title()}
      objectFit="contain"
      domainType="album"
      class={className}
    />
  );

  return (
    <Show
      when={props.layout === "row"}
      fallback={
        <button
          type="button"
          class="relative block w-full aspect-[2/3] overflow-hidden text-left bg-[var(--color-bg-primary)] rounded-lg hover:bg-[var(--color-bg-elevated)] transition-colors cursor-pointer group"
          onClick={() => props.onClick?.(props.albumId)}
        >
          <div class="absolute inset-0 bg-[var(--color-bg-elevated)]">
            <PosterArtwork caption={() => caption}>{artwork("w-full h-full")}</PosterArtwork>
          </div>
          <div
            ref={caption}
            class="absolute inset-x-0 bottom-0 z-40 before:absolute before:-inset-x-px before:inset-y-0 before:-z-10 before:bg-black/70 before:content-[''] px-2 py-1.5 space-y-0.5 min-w-0 text-xs leading-tight"
          >
            <MarqueeText text={title()} class="text-white font-medium" />
            <MarqueeText
              text={details()}
              class="text-white/75 group-hover:text-white transition-colors"
            />
            <MarqueeText
              text={kind()}
              class="text-white/75 group-hover:text-white transition-colors"
            />
          </div>
        </button>
      }
    >
      <tr
        class="border-b border-[var(--color-border-subtle)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
        tabIndex={0}
        onClick={() => props.onClick?.(props.albumId)}
        onKeyDown={(event) => {
          if (event.key === "Enter") props.onClick?.(props.albumId);
        }}
      >
        <td class="px-2 py-1">{artwork("w-8 h-12 rounded")}</td>
        <td class="px-2 py-1 text-[var(--color-text-primary)] max-w-[260px]">
          <MarqueeText text={title()} />
          <MarqueeText text={details()} class="text-[10px] text-[var(--color-text-secondary)]" />
        </td>
        <td colSpan={8} class="px-2 py-1 text-[var(--color-text-secondary)]">
          <MarqueeText text={contentTypeLabel(props.video.content_type)} />
        </td>
        <Show when={props.showRating}>
          <td />
        </Show>
        <Show when={props.showFavorite}>
          <td />
        </Show>
      </tr>
    </Show>
  );
}
