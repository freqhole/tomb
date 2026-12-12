// sync-to-local for remote video playback — mirrors the essential shape of
// music/services/sync/syncSongToLocal.ts, including content-based (blake3)
// dedup: the SAME video synced in from two different remotes (two different
// `video.id`s, since each remote has its own db) collapses onto one local
// row rather than creating a duplicate - see `dedupByBlake3` below. plain
// http remotes stream straight to opfs with byte-range resume (see
// streamVideoToOPFSWithResume) so a large video that fails partway through
// picks back up where it left off instead of restarting from byte 0 on
// every retry/replay. P2P/charnel remotes still go through
// preCacheP2PBlob/getCachedBlob (iroh-blobs is already content-addressed
// and block-verified — a different resume story, out of scope here).
//
// fired (fire-and-forget) from VideoBackend.loadAndPlay whenever a remote
// video is played and the "sync queue to local" setting is on.

import { usesBlobResolver } from "../../../music/services/storage/blobResolver";
import { readTransportBlobUrl } from "../../../music/services/storage/blobs";
import { withLoadingProgress } from "../../../music/services/download";
import { getSyncQueueToLocal } from "../../../app/services/storage/db";
import { isCharnelMode } from "../../../app/services/charnel";
import { getRemoteById } from "../../../app/services/remotes/remoteManager";
import { getClientForRemote, getTransportForRemote } from "../../../app/api/client";
import type { Remote } from "../../../app/services/storage/schemas/remote";
import {
  addLocalVideo,
  getLocalVideoById,
  getVideoByBlake3,
  updateLocalVideo,
} from "../storage/db/videos";
import { deleteVideoFromOPFS } from "../opfs/helpers";
import { getOrCreateLocalVideoSeries, updateLocalVideoSeries } from "../storage/db/series";
import type { LocalVideoSeriesRow } from "../storage/db/series";
import { getOrCreateLocalVideoSeason, updateLocalVideoSeason } from "../storage/db/seasons";
import type { LocalVideoSeasonRow } from "../storage/db/seasons";
import { downloadAndStoreImages } from "../../../music/services/sync/syncSongToLocal";
import { pickBestImage, imagesAreStale, preservePrimarySelection } from "../../../utils/images";
import type { ImageMetadata } from "../../../music/services/storage/types";
import { invalidateVideoLibraryQueries } from "../../queries/cacheUpdates";
import { markVideoSynced } from "../syncState";
import {
  writeVideoPosterToOPFS,
  writeVideoToOPFS,
  streamVideoToOPFSWithResume,
  openVideoOPFSChunkSink,
} from "../opfs/helpers";
import { resolvePlaybackTarget } from "../playbackBlobId";
import { useVideoWindow } from "../../../music/services/audio/selectVideo";
import { syncVideoViaLocalGrimoire, type VideoSyncResult } from "./syncVideoViaLocalGrimoire";
import { extensionFromMime } from "../videoMime";
import type { QueuedVideo } from "../../../app/services/storage/mediaItem";
import type { BlobMetadataResponse } from "@freqhole/api-client";
import { debug, warn } from "../../../utils/logger";

/** look up size/mime/blake3 for a video's blob up front - lets the http
 *  download path pick the right (stable, resume-friendly) file extension
 *  and know the total size *before* fetching, and avoids a second
 *  metadata round-trip later just for blake3. best-effort: a failure here
 *  just means less metadata, never blocks the sync. */
async function fetchBlobMetadata(
  remoteId: string,
  blobId: string,
  remoteOverride?: Remote
): Promise<Partial<BlobMetadataResponse>> {
  try {
    const remote = remoteOverride ?? (await getRemoteById(remoteId));
    if (!remote) return {};
    const client = await getClientForRemote(remote);
    const metadataResult = await client.music.blobMetadata({ id: blobId });
    if (metadataResult.success && metadataResult.data) {
      return metadataResult.data;
    }
  } catch (err) {
    warn("videoSync", `failed to fetch blob metadata for ${blobId} (non-fatal):`, err);
  }
  return {};
}

/** fetch the full video blob via the P2P/charnel path, tracking download
 *  progress under `video.id`, and land it in OPFS.
 *
 *  prefers streaming chunks straight to the OPFS destination (P2P/wasm
 *  only, requires a blake3) over assembling a blob-url blob and re-reading
 *  it via fetch()+.blob(), which fully materializes the whole file in
 *  memory twice before it ever reaches disk - see
 *  docs/blob-transfer-opfs-and-sha256-refactor-plan.md phase 2. falls back
 *  to the older blob-url path for transports that don't support
 *  streamBlobToSink (or when there's no blake3 to verify against).
 *
 *  fetches with `cache: "skip"`: these bytes are headed for OPFS, and
 *  caching them on the way would store the video twice. */
async function fetchP2PVideoBlob(
  video: QueuedVideo,
  remoteId: string,
  blobId: string,
  meta: Partial<BlobMetadataResponse>,
  remoteOverride?: Remote
): Promise<{ opfsPath: string; size: number; mimeType: string }> {
  const remote = remoteOverride ?? (await getRemoteById(remoteId));
  if (!remote) throw new Error(`remote ${remoteId} not found`);
  const transport = await getTransportForRemote(remote);

  return withLoadingProgress(video.id, async (onProgress) => {
    onProgress(null);
    if (transport.streamBlobToSink && meta.blake3) {
      const mimeType = meta.mime ?? "video/mp4";
      const extension = extensionFromMime(mimeType);
      const sink = await openVideoOPFSChunkSink(video.id, extension);
      let result: { opfsPath: string; size: number };
      try {
        await transport.streamBlobToSink(
          blobId,
          (chunk) => sink.writeChunk(chunk),
          (received, total) => {
            if (total > 0) onProgress(received / total);
          },
          meta.blake3,
          meta.size ?? undefined,
          mimeType
        );
      } finally {
        result = await sink.finish();
      }
      return { ...result, mimeType };
    }

    if (transport.getBlobUrlWithProgress) {
      const url = await transport.getBlobUrlWithProgress(
        blobId,
        (received, total) => {
          if (total > 0) onProgress(received / total);
        },
        meta.blake3 ?? undefined,
        meta.size ?? undefined,
        meta.mime ?? undefined,
        { cache: "skip" }
      );
      const blob = await readTransportBlobUrl(url);
      const extension = extensionFromMime(blob.type);
      return {
        opfsPath: await writeVideoToOPFS(blob, video.id, extension),
        size: blob.size,
        mimeType: blob.type || "video/mp4",
      };
    }

    const blob = await readTransportBlobUrl(
      await transport.getBlobUrl(blobId, meta.blake3 ?? undefined, { cache: "skip" })
    );
    const extension = extensionFromMime(blob.type);
    return {
      opfsPath: await writeVideoToOPFS(blob, video.id, extension),
      size: blob.size,
      mimeType: blob.type || "video/mp4",
    };
  });
}

/** map the source remote's series/season onto local rows.
 *
 * grimoire matches series/season by title + number rather than by the source's
 * ids (see syncVideoViaLocalGrimoire's resolveSeriesContext) - the browser
 * library has to do the same, or a synced episode lands with no series and
 * shows up as a loose clip. */
async function resolveLocalSeriesContext(
  video: QueuedVideo,
  remoteOverride?: Remote
): Promise<{ seriesId: string | null; seasonId: string | null }> {
  if (!video.series_id || !video.remote_server_id) return { seriesId: null, seasonId: null };
  try {
    const remote = remoteOverride ?? (await getRemoteById(video.remote_server_id));
    if (!remote) return { seriesId: null, seasonId: null };
    const client = await getClientForRemote(remote);
    const result = await client.video.getVideoSeriesDetail({ id: video.series_id });
    if (!result.success || !result.data) return { seriesId: null, seasonId: null };

    const { series, seasons } = result.data;
    const localSeries = await getOrCreateLocalVideoSeries(series.title);

    // refresh artwork/description whenever the source has changed them - an
    // existing local row is not a reason to stop syncing, the remote may have
    // added or replaced its poster since.
    const existingSeries = localSeries as LocalVideoSeriesRow;
    const seriesUpdates: Parameters<typeof updateLocalVideoSeries>[1] = {};
    const seriesPosterIds = series.poster_blob_id ? [series.poster_blob_id] : [];
    if (seriesPosterIds.length && imagesAreStale(existingSeries.images, seriesPosterIds)) {
      const images = await downloadAndStoreImages(remote, [
        {
          remote_blob_id: series.poster_blob_id,
          remote_server_id: remote.remote_id,
          is_primary: true,
          blob_type: "thumbnail",
        } as ImageMetadata,
      ]);
      if (images.length > 0) {
        seriesUpdates.images = preservePrimarySelection(existingSeries.images, images);
        // grid tiles and detail panels read poster_blob_id, not the images
        // gallery - for a local row it holds the *local* blob id (same
        // convention as localSource.ts's uploadImage).
        seriesUpdates.poster_blob_id = pickBestImage(images)?.local_blob_id ?? null;
      }
    }
    if (series.description && series.description !== existingSeries.description) {
      seriesUpdates.description = series.description;
    }
    if (Object.keys(seriesUpdates).length > 0) {
      await updateLocalVideoSeries(localSeries.id, seriesUpdates);
      invalidateVideoLibraryQueries();
    }

    let seasonId: string | null = null;
    const sourceSeason = video.season_id
      ? seasons.find((s) => s.season.id === video.season_id)?.season
      : undefined;
    if (sourceSeason) {
      const localSeason = await getOrCreateLocalVideoSeason({
        series_id: localSeries.id,
        season_number: sourceSeason.season_number,
        title: sourceSeason.title ?? null,
        description: sourceSeason.description ?? null,
      });
      seasonId = localSeason.id;

      const existingSeason = localSeason as LocalVideoSeasonRow;
      const seasonPosterIds = sourceSeason.poster_blob_id ? [sourceSeason.poster_blob_id] : [];
      if (seasonPosterIds.length && imagesAreStale(existingSeason.images, seasonPosterIds)) {
        const seasonImages = await downloadAndStoreImages(remote, [
          {
            remote_blob_id: sourceSeason.poster_blob_id,
            remote_server_id: remote.remote_id,
            is_primary: true,
            blob_type: "thumbnail",
          } as ImageMetadata,
        ]);
        if (seasonImages.length > 0) {
          await updateLocalVideoSeason(localSeason.id, {
            images: preservePrimarySelection(existingSeason.images, seasonImages),
            poster_blob_id: pickBestImage(seasonImages)?.local_blob_id ?? null,
          });
          invalidateVideoLibraryQueries();
        }
      }
    }
    return { seriesId: localSeries.id, seasonId };
  } catch (err) {
    // a video with no resolvable series still syncs fine, just unattached
    warn("videoSync", `series lookup failed for video ${video.id} (non-fatal):`, err);
    return { seriesId: null, seasonId: null };
  }
}

/** check if a video can be synced (is remote and has required fields) —
 *  mirrors music's `canSyncSong` (syncSongToLocal.ts). */
export function canSyncVideo(video: QueuedVideo): boolean {
  return video.source_type === "remote" && !!video.remote_server_id && !!video.media_blob_id;
}

/** content-based dedup: if a local video with this blake3 already exists,
 *  reuse it (refreshing series/season linkage from the incoming queue
 *  item) instead of creating a second row for the same bytes - mirrors
 *  `getSongByBlake3`'s dedup role for music. returns the existing row's
 *  id on a match, so the caller can skip (or discard, if bytes were
 *  already fetched before the hash was known) the rest of the sync. */
async function dedupByBlake3(
  video: QueuedVideo,
  blake3: string | null | undefined,
  remoteOverride?: Remote
): Promise<string | null> {
  if (!blake3) return null;
  const existingByHash = await getVideoByBlake3(blake3);
  if (!existingByHash) return null;
  const { seriesId, seasonId } = await resolveLocalSeriesContext(video, remoteOverride);
  if (
    seriesId &&
    (existingByHash.series_id !== seriesId || existingByHash.season_id !== seasonId)
  ) {
    await updateLocalVideo(existingByHash.id, { series_id: seriesId, season_id: seasonId });
  }
  return existingByHash.id;
}

/** outcome of a sync. `void`-ing the promise stays valid for the
 * fire-and-forget callers; the play path uses it to build a url. */
export interface VideoSyncOutcome {
  success: boolean;
  /** id of the destination library's video row. */
  videoId?: string;
  /** charnel only — absolute fs path of the local copy. */
  localPath?: string;
  error?: string;
}

/** charnel/tauri: hand the sync off to the local grimoire, which pulls the
 * video bytes itself over iroh. progress is reported under the video's own id
 * so the queue row's indicator behaves the same as the browser path. */
async function syncVideoViaCharnel(
  video: QueuedVideo,
  remoteOverride?: Remote,
  originalOnly = false
): Promise<VideoSyncOutcome> {
  const remoteId = video.remote_server_id!;
  const remote = remoteOverride ?? (await getRemoteById(remoteId));
  if (!remote) {
    warn("videoSync", `remote ${remoteId} not found, skipping charnel sync for ${video.id}`);
    return { success: false, error: `remote ${remoteId} not found` };
  }

  const blobId = originalOnly
    ? video.media_blob_id
    : resolvePlaybackTarget(video, useVideoWindow()).blobId;

  // resolves+pulls a specific blob id - factored out so a rendition
  // attempt can fall back to the original (or vice versa) below without
  // duplicating the blake3-shortcut/metadata-fetch logic.
  const attemptSync = (id: string): Promise<VideoSyncResult> =>
    withLoadingProgress(
      video.id,
      async (onProgress) => {
        const meta = await fetchBlobMetadata(remoteId, id, remoteOverride);
        // prefer a blake3 the caller already knows (e.g. cenotaph's
        // mediaRefResolve.ts sets `video.blake3` directly from the wire
        // MediaRef's own hash, computed once by the peer that imported the
        // bytes) over re-deriving one from this metadata fetch - which is
        // explicitly best-effort and swallows ANY failure (unreachable peer,
        // timeout, etc.) into an empty `{}`. blindly trusting `meta.blake3`
        // meant a flaky/slow metadata round trip could throw away a
        // perfectly good, already-known hash and fail the whole sync with
        // "video blob has no blake3" even though one was known the entire
        // time - the actual root cause of "queue a video from a remote
        // controller" never resolving in charnel mode.
        //
        // BUT `video.blake3` is always the ORIGINAL blob's hash - if `id`
        // is a transcoded rendition instead (a different blob, almost
        // always a different size), pairing that rendition's blobId with
        // the original's blake3 pulls the ORIGINAL's bytes (iroh-blobs
        // fetches by blake3, not blobId) while validating against the
        // rendition's `meta.size` - a guaranteed size mismatch, and on
        // successful pulls (no size check) silently plays back the
        // original (often web-incompatible, e.g. raw DVD MPEG-2) file
        // instead of the compatible rendition. only take the shortcut
        // when `id` IS the original blob.
        const isOriginalBlob = id === video.media_blob_id;
        const blake3 = isOriginalBlob
          ? (video.blake3 ?? meta.blake3 ?? null)
          : (meta.blake3 ?? null);
        return syncVideoViaLocalGrimoire(
          video,
          remote,
          id,
          blake3,
          meta.size,
          meta.mime,
          (received, total) => {
            if (received > 0) onProgress(total > 0 ? received / total : null);
          }
        );
      },
      { deferUntilProgress: true }
    );

  let result = await attemptSync(blobId);
  if (!result.success && blobId !== video.media_blob_id) {
    // rendition unavailable (never transcoded on the source, or its
    // local_path file went missing on disk there) - fall back to the
    // original rather than failing the sync outright.
    warn(
      "videoSync",
      `rendition ${blobId} unavailable for video ${video.id} (${result.error}), falling back to original ${video.media_blob_id}`
    );
    result = await attemptSync(video.media_blob_id);
  } else if (!result.success && blobId === video.media_blob_id && !originalOnly) {
    // symmetric case (experimental player prefers the original): if
    // THAT'S unavailable but a rendition exists, it's still a better bet
    // than failing outright.
    const rendition = video.renditions?.[0];
    if (rendition?.blob_id) {
      warn(
        "videoSync",
        `original unavailable for video ${video.id} (${result.error}), falling back to rendition ${rendition.blob_id}`
      );
      result = await attemptSync(rendition.blob_id);
    }
  }

  if (!result.success) {
    warn("videoSync", `charnel sync failed for video ${video.id}: ${result.error}`);
    return { success: false, error: result.error };
  }
  markVideoSynced(video.id);
  debug(
    "videoSync",
    `synced video "${video.title}" (${video.id}) into the local library via grimoire (existing=${result.skipped})`
  );
  invalidateVideoLibraryQueries();
  return { success: true, videoId: result.videoId, localPath: result.localPath };
}

/** sync the currently-playing remote video to the local OPFS-backed video
 * library, if "sync queue to local" is enabled and it hasn't already been
 * synced. syncs whichever blob is actually being played (the selected
 * rendition, if any, else the original) — the same file downloaded to
 * play, per the user's own framing. never throws; failures are logged
 * and simply skip the sync so playback is never affected.
 *
 * @param remoteOverride - skip the internal `getRemoteById(remote_server_id)`
 *   lookup and use this instead - for callers with a peer that was never
 *   added as a persisted `Remote` (e.g. cenotaph's tier-2 sync-to-local).
 *   see syncSongToLocal.ts's identical param for the full rationale. */
export async function syncVideoToLocal(
  video: QueuedVideo,
  remoteOverride?: Remote,
  options?: { force?: boolean; originalOnly?: boolean }
): Promise<VideoSyncOutcome> {
  if (video.source_type !== "remote") return { success: false, error: "not a remote video" };
  if (!video.remote_server_id || !video.media_blob_id) {
    return { success: false, error: "video missing remote or blob id" };
  }
  // tauri's webview (WKWebView on macOS) supports OPFS getFileHandle/
  // getDirectoryHandle but not the async createWritable() writable-stream
  // api, so writeVideoToOPFS below would throw. charnel-mode syncs instead go
  // through the local grimoire, which pulls the bytes directly by blake3 -
  // same split music's syncSongToLocal.ts uses. charnel has no "stream
  // without persisting" alternative at all (see docs/
  // cenotaph-charnel-native-playback-rewire-plan.md's gst-window gap) and
  // must always persist (cenotaph queue pushes rely on this) - so the
  // `sync_queue_to_local` toggle check below is skipped for this branch,
  // matching syncSongToLocal.ts's convention (no internal gate at all -
  // the toggle is enforced at call sites instead, see videoBlobAccess.ts's
  // own `getSyncQueueToLocal() && canSyncVideo(video)` check).
  if (isCharnelMode()) {
    return syncVideoViaCharnel(video, remoteOverride, options?.originalOnly);
  }
  if (!options?.force && !getSyncQueueToLocal()) {
    return { success: false, error: "sync-to-local is off" };
  }

  try {
    const existing = await getLocalVideoById(video.id);
    if (existing) {
      if (options?.originalOnly && video.blake3 && existing.blake3 !== video.blake3) {
        return { success: false, error: "local video has different content from the original" };
      }
      // the video itself is already local, but the queued item is remote
      // (guarded above), so the source can still tell us about series
      // artwork/description changes - and about a series link this video
      // never got, if it was synced before series support existed.
      const { seriesId, seasonId } = await resolveLocalSeriesContext(video, remoteOverride);
      if (seriesId && (existing.series_id !== seriesId || existing.season_id !== seasonId)) {
        await updateLocalVideo(existing.id, { series_id: seriesId, season_id: seasonId });
      }
      invalidateVideoLibraryQueries();
      return { success: true, videoId: existing.id };
    }

    // content-based dedup, before spending any bandwidth: a video already
    // known by blake3 (item 1's wire-schema denormalization usually means
    // `video.blake3` is already populated here, without needing a fetch)
    // that was synced in from a DIFFERENT remote already exists locally
    // under a different `id` - reuse it rather than downloading a second
    // copy of the same bytes.
    const dedupedId = await dedupByBlake3(video, video.blake3, remoteOverride);
    if (dedupedId) {
      markVideoSynced(video.id);
      invalidateVideoLibraryQueries();
      debug(
        "videoSync",
        `video "${video.title}" (${video.id}) already synced locally as ${dedupedId} (same blake3) - skipped download`
      );
      return { success: true, videoId: dedupedId };
    }

    const blobId = options?.originalOnly
      ? video.media_blob_id
      : resolvePlaybackTarget(video, useVideoWindow()).blobId;

    // fetches bytes for a specific blob id into OPFS - factored out so a
    // rendition attempt can fall back to the original below. keyed by
    // `video.id` (not blob id) for the HTTP resume path, so a fallback
    // retry after a partial rendition download starts that resume state
    // over for the original's (likely different-sized) bytes - fine in
    // practice since renditions are a P2P/charnel-managed pairing today,
    // not a plain-HTTP one.
    const fetchVideoBytes = async (
      id: string
    ): Promise<
      | { ok: true; opfsPath: string; fileSize: number; mimeType: string; blake3: string | null }
      | { ok: false; error: string }
    > => {
      if (await usesBlobResolver(video.remote_server_id!)) {
        // P2P/charnel: fetch the bytes directly, without caching them.
        // metadata comes first so the fetch can report real progress
        // (blake3 + size) rather than sitting on an indeterminate indicator.
        const meta = await fetchBlobMetadata(video.remote_server_id!, id, remoteOverride);
        try {
          const result = await fetchP2PVideoBlob(
            video,
            video.remote_server_id!,
            id,
            meta,
            remoteOverride
          );
          return {
            ok: true,
            opfsPath: result.opfsPath,
            fileSize: result.size,
            mimeType: result.mimeType,
            blake3: meta.blake3 ?? null,
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      // plain http remote: stream straight to opfs, resuming a previously
      // interrupted download instead of restarting from byte 0 - critical
      // for large videos, which are otherwise prone to failing partway
      // through and starting over on every retry/replay.
      const remote = remoteOverride ?? (await getRemoteById(video.remote_server_id!));
      if (!remote?.base_url) {
        return { ok: false, error: "remote has no base_url" };
      }
      const meta = await fetchBlobMetadata(video.remote_server_id!, id, remoteOverride);
      const extension = extensionFromMime(meta.mime ?? "video/mp4");
      const mimeType = meta.mime ?? "video/mp4";
      const blake3 = meta.blake3 ?? null;

      const directUrl = `${remote.base_url}/api/blobs/${id}`;
      return withLoadingProgress(video.id, async (onProgress) => {
        onProgress(null);
        try {
          const result = await streamVideoToOPFSWithResume(
            directUrl,
            video.id,
            extension,
            meta.size ?? null,
            (received, total) => onProgress(total ? received / total : null)
          );
          return {
            ok: true as const,
            opfsPath: result.opfsPath,
            fileSize: result.size,
            mimeType,
            blake3,
          };
        } catch (err) {
          return {
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
    };

    let fetched = await fetchVideoBytes(blobId);
    if (!fetched.ok && blobId !== video.media_blob_id) {
      // rendition unavailable (never transcoded on the source, or its
      // local_path file went missing on disk there) - fall back to the
      // original rather than failing the sync outright.
      warn(
        "videoSync",
        `rendition ${blobId} unavailable for video ${video.id} (${fetched.error}), falling back to original ${video.media_blob_id}`
      );
      fetched = await fetchVideoBytes(video.media_blob_id);
    } else if (!fetched.ok && blobId === video.media_blob_id && !options?.originalOnly) {
      // symmetric case (experimental player prefers the original): if
      // THAT'S unavailable but a rendition exists, it's still a better
      // bet than failing outright.
      const rendition = video.renditions?.[0];
      if (rendition?.blob_id) {
        warn(
          "videoSync",
          `original unavailable for video ${video.id} (${fetched.error}), falling back to rendition ${rendition.blob_id}`
        );
        fetched = await fetchVideoBytes(rendition.blob_id);
      }
    }
    if (!fetched.ok) {
      warn(
        "videoSync",
        `fetch failed for video ${video.id}, skipping sync (bytes written so far, if any, are kept on disk for the next attempt to resume from): ${fetched.error}`
      );
      return { success: false, error: fetched.error };
    }
    const { opfsPath, fileSize, mimeType, blake3 } = fetched;

    // a video synced in from a remote already has a blake3 on its
    // media_blobz record there - never hash client-side for a remote video
    // (only local uploads need that, see video/import/localImport.ts). a
    // missing blake3 just means this synced copy won't be servable by
    // blake3 to a further peer, not a sync failure.

    // late dedup: `video.blake3` wasn't known before the download started
    // (the early check above only fires when it's already populated), but
    // the blob fetch just resolved one via metadata - if that now matches
    // an existing local row, the bytes just downloaded are a wasted
    // duplicate. discard them and reuse the existing row rather than
    // keeping two local copies of the same content.
    const dedupedIdAfterFetch = await dedupByBlake3(video, blake3, remoteOverride);
    if (dedupedIdAfterFetch) {
      await deleteVideoFromOPFS(opfsPath);
      markVideoSynced(video.id);
      invalidateVideoLibraryQueries();
      debug(
        "videoSync",
        `video "${video.title}" (${video.id}) matched existing local video ${dedupedIdAfterFetch} by blake3 after download - discarded duplicate bytes`
      );
      return { success: true, videoId: dedupedIdAfterFetch };
    }

    let posterOpfsPath: string | null = null;
    if (video.poster_blob_id) {
      try {
        // via the transport rather than resolveBlobUrl: these bytes go to
        // OPFS, and resolveBlobUrl has no way to opt out of caching them.
        const remote = remoteOverride ?? (await getRemoteById(video.remote_server_id));
        if (remote) {
          const transport = await getTransportForRemote(remote);
          const posterBlob = await readTransportBlobUrl(
            await transport.getBlobUrl(video.poster_blob_id, undefined, { cache: "skip" })
          );
          posterOpfsPath = await writeVideoPosterToOPFS(posterBlob, video.id);
        }
      } catch (err) {
        warn("videoSync", `poster sync failed for video ${video.id} (non-fatal):`, err);
      }
    }

    const { seriesId, seasonId } = await resolveLocalSeriesContext(video, remoteOverride);

    // the video's own artwork, beyond the poster already written to OPFS
    let videoImages: ImageMetadata[] = [];
    if (video.images?.length && video.remote_server_id) {
      const remote = remoteOverride ?? (await getRemoteById(video.remote_server_id));
      if (remote) {
        videoImages = await downloadAndStoreImages(
          remote,
          video.images.map(
            (img) =>
              ({
                remote_blob_id: img.blob_id,
                remote_server_id: video.remote_server_id,
                is_primary: !!img.is_primary,
                blob_type: img.blob_type,
              }) as ImageMetadata
          )
        );
      }
    }

    await addLocalVideo({
      id: video.id,
      title: video.title,
      opfs_path: opfsPath,
      poster_opfs_path: posterOpfsPath,
      file_name: opfsPath.split("/").pop()!,
      file_size: fileSize,
      mime_type: mimeType,
      duration_seconds: video.duration_seconds ?? null,
      blake3,
      series_id: seriesId,
      season_id: seasonId,
      episode_number: video.episode_number ?? null,
      content_type: video.content_type,
      description: video.description ?? null,
      images: videoImages,
      poster_blob_id: pickBestImage(videoImages)?.local_blob_id ?? null,
    });
    markVideoSynced(video.id);

    // the library views are query-backed; without this a video synced during
    // playback doesn't appear until something else invalidates.
    invalidateVideoLibraryQueries();

    debug("videoSync", `synced video "${video.title}" (${video.id}) to local library`);
    return { success: true, videoId: video.id };
  } catch (err) {
    warn("videoSync", `sync-to-local failed for video ${video.id}:`, err);
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}
