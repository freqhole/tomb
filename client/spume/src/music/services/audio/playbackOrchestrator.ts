// playback orchestrator.
//
// **what**: subscribes to the playback progress signals
// (`currentTime`/`duration`) and the active song, and runs the
// per-tick app-level side effects that used to live inside
// `HtmlAudioBackend`'s `timeupdate` handler:
//
//   1. listen-history progress accumulation (`recordTimeProgress`)
//   2. per-queue-row progress fill (`updateQueueItemProgress`)
//   3. >90% actual listening-time completion detection (`markSongCompleted` +
//      `queueAnalyticsEvent("play_complete")`)
//
// **why a separate module**: these are queue/analytics concerns,
// not playback concerns. extracting them lets both the html and
// libmpv backends benefit from the same orchestration without
// duplicating logic in each backend's event handlers. when the
// libmpv backend is active, it emits `progress` PlayerEvents which
// `playerStateSync` mirrors onto the same signals this orchestrator
// observes, so everything just works.
//
// **per-song debounce**: tracks `completionRecordedFor` so each song
// fires the >90% events at most once. resets on song change.
//
// **delta filtering**: only records listen progress for forward
// time deltas in (0, 5)s — large jumps are seek operations, not
// listening time.

import { createEffect, createRoot } from "solid-js";
import { appState } from "../../../app/services/storage/db";
import { mediaItemKey, songsOnly } from "../../../app/services/storage/mediaItem";
import { songIdentityKey } from "../storage/types";
import {
  activeHistoryEntryId,
  consumePendingServerReconnect,
  markSongCompleted,
  recordTimeProgress,
} from "../queue/listenProgress";
import { updateQueueItemProgress } from "../queue/queueProgress";
import { queueAnalyticsEvent } from "../analytics/analyticsQueue";
import { PlayCompletion } from "../analytics/playCompletion";
import { currentTime, duration, isPlaying } from "./playerState";

// max delta (seconds) between consecutive ticks that we'll attribute
// to actual listening. anything above this is almost certainly a
// seek and shouldn't be added to the user's listen-time tally.
const MAX_DELTA_SECONDS = 5;

let installed = false;
let lastTimeForItemKey: string | null = null;
let lastTimeValue = 0;
let completion = new PlayCompletion();
let wasPlaying = false;

/**
 * install the playback orchestrator. idempotent — subsequent calls
 * are no-ops. invoked from the player facade at module init.
 */
export function installPlaybackOrchestrator(): void {
  if (installed) return;
  installed = true;

  createRoot(() => {
    createEffect(() => {
      const ct = currentTime();
      const dur = duration();
      const playing = isPlaying();
      const state = appState();
      if (!state?.current_item_key) {
        lastTimeForItemKey = null;
        completion = new PlayCompletion();
        wasPlaying = false;
        return;
      }
      const { queue, current_item_key: currentItemKey } = state;

      // reset per-song bookkeeping when the active song changes.
      if (lastTimeForItemKey !== currentItemKey) {
        lastTimeForItemKey = currentItemKey;
        lastTimeValue = ct;
        completion = new PlayCompletion();
        completion.observe(ct, dur, playing);
        wasPlaying = playing;
        return;
      }

      // song-only listen-history/analytics tracking (phase 9 MVP scope
      // note) - resolved against the song-only subset; null for a
      // currently-playing video, which just skips section 1 and 3 below.
      const queueSongs = songsOnly(queue);
      const songIdx = queueSongs.findIndex((s) => songIdentityKey(s) === currentItemKey);
      const currentSong = songIdx >= 0 ? queueSongs[songIdx] : null;

      // 1. listen-history progress accumulation. only counts forward
      //    motion within the small-delta window so seeks don't pad
      //    the listen tally.
      if (playing && wasPlaying && currentSong && activeHistoryEntryId() && ct > lastTimeValue) {
        // a reconnected-on-boot entry's remote session reconnect was
        // deferred until now - this is the first real forward tick,
        // proof the user is actually playing, not just that the queue
        // was restored (see listenProgress.ts's pendingServerReconnect).
        consumePendingServerReconnect(activeHistoryEntryId()!);
        const delta = ct - lastTimeValue;
        if (delta > 0 && delta < MAX_DELTA_SECONDS) {
          recordTimeProgress(delta, songIdx >= 0 ? songIdx : 0, ct, currentSong);
        }
      }
      lastTimeValue = ct;
      wasPlaying = playing;
      const qualified = completion.observe(ct, dur, playing);

      // need a meaningful duration for the rest.
      if (!Number.isFinite(dur) || dur <= 0) return;

      const progress = ct / dur;

      // 2. per-queue-row visual fill - songs and videos both participate
      //    (queue_entry_id is assigned to every queue item regardless of
      //    kind; see withQueueEntryId in db.ts).
      const currentItem = queue.find((i) => mediaItemKey(i) === currentItemKey);
      const currentQueueEntryId =
        currentItem?.kind === "song"
          ? currentItem.song.queue_entry_id
          : currentItem?.video.queue_entry_id;
      if (currentQueueEntryId) {
        updateQueueItemProgress(currentQueueEntryId, progress);
      }

      // 3. completion marker — fires once per song at the threshold.
      //    `markSongCompleted` requires an active listen-history
      //    entry (server session progress, queue history accumulator)
      //    so it stays gated. the analytics `play_complete` event
      //    is independent — single-song playback (no album/playlist
      //    queue context, so no history entry) should still record
      //    a play. this used to be inside the same gate, which
      //    silently dropped analytics for single-song listens.
      //    video completion isn't tracked here yet - videos have their
      //    own history/completion mechanism (videoListenProgress.ts).
      if (currentSong && qualified) {
        if (activeHistoryEntryId()) {
          markSongCompleted(songIdx >= 0 ? songIdx : 0, currentSong);
        }

        if (currentSong) {
          let targetBaseUrl: string | undefined;
          try {
            if (currentSong.source_url) {
              targetBaseUrl = new URL(currentSong.source_url).origin;
            }
          } catch {
            // non-parseable url, skip base_url routing.
          }
          void queueAnalyticsEvent("play_complete", {
            media_blob_id: currentSong.media_blob_id ?? undefined,
            blake3s: currentSong.blake3 ? [currentSong.blake3] : undefined,
            song_id: currentSong.id,
            target_remote_id: currentSong.remote_server_id ?? undefined,
            target_base_url: targetBaseUrl,
            event_data: completion.eventData(dur),
          });
        }
      }
    });
  });
}
