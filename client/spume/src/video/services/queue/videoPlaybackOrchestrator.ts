// video playback orchestrator — mirrors
// `music/services/audio/playbackOrchestrator.ts`'s pattern for videos.
//
// **what**: subscribes to the shared playback progress signals
// (`currentTime`/`duration`, from `music/services/audio/playerState.ts`
// — video and song playback share these signals via `playerStateSync`,
// see `videoBackend.ts`'s header comment) and the active queue/current
// item, and runs the per-tick side effects that feed the already-built
// local watch-progress tracker (`videoListenProgress.ts`):
//
//   1. watch-history progress accumulation (`recordVideoTimeProgress`)
//   2. >90% actual watch-time completion detection (`markVideoCompleted`)
//   3. completion-on-advance/skip: unlike the song orchestrator (which
//      only marks a song completed at the 90% threshold), a video that
//      the queue advances away from before reaching 90% is still
//      treated as "done with this item" for history purposes.
//
// **why a separate module**: same rationale as the song orchestrator —
// this is queue/history bookkeeping, not playback mechanics, and stays
// independent of which concrete backend (currently only `VideoBackend`)
// is driving playback.
//
// remote/server progress sync (periodic + beforeunload) is a distinct,
// much-less-frequent concern — see `videoServerProgressSync.ts`.

import { createEffect, createRoot } from "solid-js";
import { appState } from "../../../app/services/storage/db";
import { videosOnly, type QueuedVideo } from "../../../app/services/storage/mediaItem";
import { currentTime, duration, isPlaying } from "../../../music/services/audio/playerState";
import {
  flushVideoProgress,
  markVideoCompleted,
  recordVideoTimeProgress,
} from "./videoListenProgress";
import { startVideoRemoteSync, syncVideoProgress } from "./videoServerProgressSync";
import { getSessionIdForRemote } from "../../../music/services/queue/serverSession";
import { queueAnalyticsEvent } from "../../../music/services/analytics/analyticsQueue";
import { PlayCompletion } from "../../../music/services/analytics/playCompletion";

// max delta (seconds) between consecutive ticks attributed to actual
// watching — anything larger is a seek, not watch time. mirrors the
// song orchestrator's MAX_DELTA_SECONDS.
const MAX_DELTA_SECONDS = 5;

let installed = false;
let lastTimeForId: string | null = null;
let lastTimeValue = 0;
let lastVideoIndex = -1;
let completionRecordedFor: string | null = null;
let completion = new PlayCompletion();
let lastSnapshot: {
  video: QueuedVideo;
  position: number;
  duration: number;
  sessionId?: string;
} | null = null;
let wasPlaying = false;

/**
 * install the video playback orchestrator. idempotent — subsequent
 * calls are no-ops. invoked from `videoBackend.ts` at module init (the
 * video-side counterpart of `player.ts`'s `installPlaybackOrchestrator()`
 * call, kept out of `music/services/**` per this feature's file scope).
 */
export function installVideoPlaybackOrchestrator(): void {
  if (installed) return;
  installed = true;

  createRoot(() => {
    createEffect(() => {
      const ct = currentTime();
      const dur = duration();
      const playing = isPlaying();
      const state = appState();
      const currentItemKey = state?.current_item_key ?? null;

      const queueVideos = videosOnly(state?.queue ?? []);
      const videoIdx = queueVideos.findIndex((v) => v.id === currentItemKey);
      const currentVideo = videoIdx >= 0 ? queueVideos[videoIdx] : null;
      const previouslyPlaying = wasPlaying;
      if (
        lastSnapshot &&
        (lastSnapshot.video.id !== currentVideo?.id || (wasPlaying && !playing))
      ) {
        void syncVideoProgress(
          lastSnapshot.video,
          lastSnapshot.position,
          lastSnapshot.duration,
          lastSnapshot.sessionId
        );
        void flushVideoProgress(true);
      }
      wasPlaying = playing;
      if (!currentVideo) {
        lastSnapshot = null;
        lastTimeForId = null;
        completion = new PlayCompletion();
        return;
      }

      // active item changed (initial load, or advanced/skipped to a
      // different video). if the outgoing video never hit the 90%
      // completion marker, treat leaving it as completion anyway.
      if (lastTimeForId !== currentItemKey) {
        if (
          lastTimeForId !== null &&
          completionRecordedFor !== lastTimeForId &&
          lastVideoIndex >= 0
        ) {
          markVideoCompleted(lastVideoIndex);
        }
        lastTimeForId = currentItemKey;
        lastTimeValue = ct;
        lastVideoIndex = videoIdx;
        completionRecordedFor = null;
        completion = new PlayCompletion();
        completion.observe(ct, dur, playing);
        lastSnapshot = null;
        startVideoRemoteSync();
        return;
      }
      lastVideoIndex = videoIdx;
      lastSnapshot = {
        video: currentVideo,
        position: ct,
        duration: dur,
        sessionId:
          getSessionIdForRemote(currentVideo.remote_server_id ?? "") ?? lastSnapshot?.sessionId,
      };

      // 1. watch-history progress accumulation, forward motion only.
      if (playing && previouslyPlaying && ct > lastTimeValue) {
        const delta = ct - lastTimeValue;
        if (delta > 0 && delta < MAX_DELTA_SECONDS) {
          recordVideoTimeProgress(delta, videoIdx, ct, currentVideo);
        }
      }
      lastTimeValue = ct;
      const qualified = completion.observe(ct, dur, playing);

      if (!Number.isFinite(dur) || dur <= 0) return;

      // 2. completion marker — fires once per video at the threshold.
      if (qualified) {
        completionRecordedFor = currentItemKey;
        void syncVideoProgress(currentVideo, ct, dur, lastSnapshot.sessionId);
        markVideoCompleted(videoIdx, currentVideo);

        void queueAnalyticsEvent("video_play_complete", {
          media_blob_id: currentVideo.media_blob_id,
          blake3s: [currentVideo.blake3, ...(currentVideo.renditions ?? []).map((r) => r.blake3)]
            .filter((hash): hash is string => !!hash),
          video_id: currentVideo.id,
          target_remote_id: currentVideo.source_type === "remote"
            ? currentVideo.remote_server_id ?? undefined
            : undefined,
          event_data: completion.eventData(dur),
        });
      }
    });
  });
}
