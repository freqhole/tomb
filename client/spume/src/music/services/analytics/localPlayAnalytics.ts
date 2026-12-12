import {
  getClientForRemote,
  httpRemote,
  type Remote,
  type RemoteLike,
} from "../../../app/api/client";
import { isCharnelMode } from "../../../app/services/charnel/mode";
import { getRemoteById, getTauriManagedRemote } from "../../../app/services/remotes/remoteManager";
import type { AnalyticsEvent } from "../../../app/services/storage/types";
import { initMusicDB } from "../storage/db/init";
import { getSongByBlake3, getSongById } from "../storage/db/songs";
import { STORE_SONGS, type Song } from "../storage/types";
import { getVideoDB, STORE_VIDEOS } from "../../../video/services/storage/db/init";
import {
  getLocalVideoById,
  getVideoByBlake3,
  type LocalVideoRow,
} from "../../../video/services/storage/db/videos";

export async function resolveAnalyticsRemote(
  payload: AnalyticsEvent["payload"]
): Promise<Remote | RemoteLike | null> {
  const remote = payload.target_remote_id ? await getRemoteById(payload.target_remote_id) : null;
  return remote ?? (payload.target_base_url ? httpRemote(payload.target_base_url) : null);
}

/** record once at enqueue, independently of remote delivery/retries.
 * content hashes also identify queue-synced copies with different local ids. */
export async function recordLocalPlay(event: AnalyticsEvent): Promise<void> {
  if (event.type !== "play_complete" && event.type !== "video_play_complete") return;
  const video = event.type === "video_play_complete";
  const payload = event.payload;
  const played = payload.event_data?.played_seconds;
  const duration = payload.event_data?.duration_seconds;
  if (
    typeof played !== "number" ||
    !Number.isFinite(played) ||
    typeof duration !== "number" ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    played / duration <= 0.9
  ) {
    throw new Error("local play requires more than 90% actual playback time");
  }
  const hasRemoteTarget = !!(payload.target_remote_id || payload.target_base_url);
  const charnel = isCharnelMode();
  const localRemote = charnel ? await getTauriManagedRemote() : null;
  if (charnel && !localRemote) throw new Error("local library remote unavailable");
  // the primary request already records plays originating from local grimoire.
  if (localRemote && payload.target_remote_id === localRemote.remote_id) return;

  const hashes = [...new Set(payload.blake3s?.filter(Boolean) ?? [])];
  // radio and older queue entries may carry only the source's blob id.
  if (hashes.length === 0 && hasRemoteTarget && payload.media_blob_id) {
    const remote = await resolveAnalyticsRemote(payload);
    if (remote) {
      const client = await getClientForRemote(remote);
      const metadata = await client.music.blobMetadata({ id: payload.media_blob_id });
      if (!metadata.success) throw new Error(metadata.error.message);
      if (metadata.data.blake3) hashes.push(metadata.data.blake3);
    }
  }

  if (localRemote) {
    if (hashes.length === 0) return;
    const client = await getClientForRemote(localRemote);
    const presence = await client.music.hasBlobs({ blake3s: hashes });
    if (!presence.success) throw new Error(presence.error.message);
    const match = hashes
      .map((blake3) =>
        presence.data.entities?.find((entity) =>
          entity.blake3 === blake3 && (video ? entity.video_id : entity.song_id)
        )
      )
      .find((entity) => entity !== undefined);
    const id = video ? match?.video_id : match?.song_id;
    if (!match || !id) return;
    const metadata = await client.music.blobMetadataByBlake3({ blake3: match.blake3 });
    if (!metadata.success) throw new Error(metadata.error.message);

    const eventData: Record<string, unknown> = {
      ...payload.event_data,
      skip_feed_events: true,
    };
    // a source station/session id does not identify a local station/session.
    delete eventData.radio_station_id;
    const request = {
      media_blob_id: metadata.data.id,
      session_id: null,
      event_data: eventData,
    };
    const result = video
      ? await client.music.recordVideoPlay({ ...request, video_id: id })
      : await client.music.recordPlay({ ...request, song_id: id });
    if (!result.success) throw new Error(result.error.message);
    return;
  }

  let media: Song | LocalVideoRow | null | undefined;
  for (const blake3 of hashes) {
    media = video ? await getVideoByBlake3(blake3) : await getSongByBlake3(blake3);
    if (media) break;
  }
  if (!media && !hasRemoteTarget) {
    const id = video ? payload.video_id : payload.song_id;
    if (id) media = video ? await getLocalVideoById(id) : await getSongById(id);
  }
  if (!media) return;

  const db = video ? await getVideoDB() : await initMusicDB();
  const tx = db.transaction(video ? STORE_VIDEOS : STORE_SONGS, "readwrite");
  const current: Song | LocalVideoRow | undefined = await tx.store.get(media.id);
  if (current && !("deleted_at" in current && current.deleted_at != null)) {
    await tx.store.put({ ...current, play_count: (current.play_count ?? 0) + 1 });
  }
  await tx.done;
}
