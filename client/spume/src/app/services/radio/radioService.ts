// radio service: tunes into a freqhole-radio/1 broadcaster via midden,
// pumps fMP4/AAC (or, for a video-carrying station, fMP4/AAC+H264) chunks
// into a MediaSource attached to a <video> element, and surfaces meta
// updates as solid signals.
//
// public API:
//   - tuneInto(peerAddr, opts?) → returns { audio, leave } + state signals
//   - currentSession() → currently-tuned session, if any
//   - leave() → tear down current session
//   - radioState() → coarse status signal: 'idle' | 'connecting' | 'playing' | 'error'

import { batch, createSignal } from "solid-js";
import type { PublicNowPlaying } from "@freqhole/api-client";
import type { RadioHandleLike, RadioResumeHint } from "@freqhole/api-client";
import { AppendedChunkLog } from "./radioResumePoint";
import { getMiddenNode, isCharnelAvailable } from "../../api/client";
import { tuneRadioCharnel, tuneRadioCharnelLocal } from "./charnelRadioAdapter";
import { registerStopRadio, registerVolumeMirror, stopMusicForRadio } from "../playbackCoordinator";
import {
  pause as pausePlayerAudio,
  currentTime as playerCurrentTime,
  duration as playerDuration,
} from "../../../music/services/audio/player";
import { recordHistoryEntry } from "./radioHistory";
import { RadioListenSession } from "./radioListenSession";
import { RadioVideoProgress } from "./radioVideoProgress";
import { RadioPlayAnalytics } from "./radioPlayAnalytics";
import { queueAnalyticsEvent } from "../../../music/services/analytics/analyticsQueue";
import {
  type RadioModeCapability,
  type RadioTimelineSnapshot,
  rawArtMetaFrom,
  artUrlFromRaw,
  coerceModeCapabilities,
  coerceTimelineSnapshot,
  coerceNowPlaying,
} from "./radioCoercion";
import {
  currentRadioStation,
  setCurrentRadioStationPersisted,
} from "../storage/currentRadioStation";
import { getRemoteByPeerAddr, getTauriManagedRemote } from "../remotes/remoteManager";
import { getClientForRemote } from "../../api/client";
import {
  currentFavorite,
  setCurrentFavorite,
  fetchRadioFavorite,
  setRadioFavoriteForPeer,
} from "./radioFavorite";
import {
  aheadOfPlayheadS,
  type BufferedRange,
  DeliveryRateTracker,
  holdIsWaitingOnAGap,
  isBenignStalledEvent,
  UnderrunRebufferPolicy,
} from "./radioUnderrunPolicy";

// queue-mode adapter api injected at module init via
// `registerQueueAdapter`. avoids a static import cycle
// (radioService imports adapter; adapter imports state/helpers from
// radioService). adapter calls `registerQueueAdapter` once at its
// module load; AppLayout's static import of the adapter ensures it
// loads.
interface QueueAdapterApi {
  acknowledgeTimelineUserStart: () => void;
  startQueueModeAdapter: () => void;
  stopQueueModeAdapter: () => void;
}
let queueAdapter: QueueAdapterApi | null = null;
export function registerQueueAdapter(api: QueueAdapterApi): void {
  queueAdapter = api;
}
function acknowledgeTimelineUserStart(): void {
  queueAdapter?.acknowledgeTimelineUserStart();
}
function startQueueModeAdapter(): void {
  queueAdapter?.startQueueModeAdapter();
}
function stopQueueModeAdapter(): void {
  queueAdapter?.stopQueueModeAdapter();
}

// periodic "[radio] session summary" console logging - flip to true only
// while actively chasing a buffering issue; noisy for normal listening.
const RADIO_DIAGNOSTICS_ENABLED = false;

// fallback only - the real codec for a SourceBuffer always comes from
// the station's own Hello.codec (see applyHello), which may differ for
// a video-carrying station. used only if Hello is somehow missing one.
const MSE_CODEC = 'audio/mp4; codecs="mp4a.40.2"';

type ManagedMediaSourceCtor = new () => MediaSource;

// safari (iOS 17.1+) added a separate, power-conscious `ManagedMediaSource`
// API alongside classic `MediaSource` - undetected by a `window.MediaSource`
// check alone, which would wrongly force those devices into timeline/queue
// mode even though they can chunk-stream. attach path is `srcObject` on our
// persistent <video> element (below) - confirmed working on a real iPhone
// (iOS 18.7), but only once `audio.disableRemotePlayback = true` is set
// before the `srcObject` assignment; without it, WebKit never fires
// `sourceopen` at all (see where `disableRemotePlayback` is set, below).
const managedMediaSourceCtor: ManagedMediaSourceCtor | null =
  typeof window !== "undefined" &&
  typeof (window as unknown as { ManagedMediaSource?: unknown }).ManagedMediaSource === "function"
    ? (window as unknown as { ManagedMediaSource: ManagedMediaSourceCtor }).ManagedMediaSource
    : null;

// detect MSE support once at module init. mobile safari and some other
// environments lack both MediaSource and ManagedMediaSource; those
// listeners must use timeline/queue mode.
const hasMSE =
  (typeof window !== "undefined" &&
    typeof (window as unknown as { MediaSource?: unknown }).MediaSource === "function") ||
  managedMediaSourceCtor !== null;

// dumps every disjoint buffered range (not just the overall first-start/
// last-end envelope) - a chronic-stall investigation found the recovery
// logic's "start(0)/end(length-1)" envelope assumption can badly
// misdescribe reality whenever `buffered` holds more than one range (a
// gap), so every stall/recovery/eviction log below includes this instead
// of guessing from the envelope alone.
function bufferedRangesOf(ranges: TimeRanges): BufferedRange[] {
  const out: BufferedRange[] = [];
  for (let i = 0; i < ranges.length; i++) {
    out.push([ranges.start(i), ranges.end(i)]);
  }
  return out;
}

function describeBufferedRanges(ranges: TimeRanges): string {
  if (ranges.length === 0) return "(empty)";
  const parts: string[] = [];
  for (let i = 0; i < ranges.length; i++) {
    parts.push(`${ranges.start(i).toFixed(2)}-${ranges.end(i).toFixed(2)}`);
  }
  return parts.join(",");
}

export type RadioStatus = "idle" | "connecting" | "playing" | "paused" | "error";

/** thrown by `tuneIntoRadio` when a newer tune replaced this attempt
 * mid-flight - not a real failure (the newer tune owns radio state now),
 * so callers that report tune errors can skip it via `instanceof`. */
export class RadioTuneSupersededError extends Error {
  constructor() {
    super("radio tune superseded by a newer attempt");
    this.name = "RadioTuneSupersededError";
  }
}

interface RadioSession {
  peerAddr: string;
  stationId: string | null;
  stationName: string | null;
  isLocal: boolean;
  // a <video> element regardless of station content_mode - an audio-only
  // station just never gets real frames painted to it. see getRadioVideoElement.
  audio: HTMLVideoElement;
  leave: () => void;
  /** the exact chunk being played right now (see radioResumePoint.ts),
   *  plus a best-effort track position for servers that can't resolve it. */
  resumePosition: () => Pick<
    RadioResumeHint,
    "init_seq" | "seq" | "offset_ms" | "position_seconds"
  > | null;
}

// when the user pauses radio we fully drop the iroh session (so the
// broadcaster decrements its listener count) but stash enough context to
// re-tune on resume. cleared by leaveRadio + by a successful resume.
interface PausedContext {
  peerAddr: string;
  stationId: string | null;
  stationName: string | null;
  isLocal: boolean;
  /** what to resume at, if the broadcaster already gave up on this
   *  track by the time we reconnect (see `TuneOptions.resumeHint`'s doc
   *  comment) - null when there was nothing playing yet to resume
   *  (an idle/interstitial card, or no now-playing at all). */
  resumeHint: RadioResumeHint | null;
}
let pausedContext: PausedContext | null = null;

// module-level singletons. only one radio session at a time.
const [status, setStatus] = createSignal<RadioStatus>("idle");
const [error, setError] = createSignal<string | null>(null);
// custom `equals`: several call sites below (applyHello/applyMeta's
// "refresh for the track already showing" branch in particular) call
// setNowPlaying(np) with a BRAND NEW parsed object on every periodic
// keepalive/refresh meta message, even when the track hasn't actually
// changed - without this, every downstream reader (barSong() -> PlayerBar
// -> MediaImage, radio history/queue rows, etc) sees a fresh reference on
// that same cadence and re-renders/re-resolves for no reason (the exact
// "flashes every few seconds while playing" bug already fixed once for
// the local queue's own equivalent churn - see
// /memories/repo/tomb-spume-appstate-identity-churn-flicker.md).
function sameNowPlaying(a: PublicNowPlaying | null, b: PublicNowPlaying | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.song_id === b.song_id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.album === b.album &&
    a.art_blob_id === b.art_blob_id &&
    a.waveform_blob_id === b.waveform_blob_id &&
    a.audio_blob_id === b.audio_blob_id &&
    a.duration_ms === b.duration_ms &&
    a.art_thumb_b64 === b.art_thumb_b64 &&
    a.art_thumb_mime === b.art_thumb_mime
  );
}
const [nowPlaying, setNowPlaying] = createSignal<PublicNowPlaying | null>(null, {
  equals: sameNowPlaying,
});
// blob URL for the current track's inline album art (Hello/Meta `art` field).
// null when the track has no art or it hasn't been received yet. revoked
// whenever a new url replaces it so we don't leak URL.createObjectURL refs.
const [artUrl, setArtUrl] = createSignal<string | null>(null);
const [listenerCount, setListenerCount] = createSignal<number>(0);
const [currentPeerAddr, setCurrentPeerAddr] = createSignal<string | null>(null);
const [currentStationId, setCurrentStationId] = createSignal<string | null>(null);
const [currentIsLocal, setCurrentIsLocal] = createSignal<boolean>(false);
// the station's negotiated MSE codec string from Hello (e.g. "video/mp4;
// codecs=...", "audio/mp4; codecs=..."). unlike `nowPlaying()?.kind`
// (which only updates once real-time playback crosses a potentially
// deep, deliberately-buffered-ahead track boundary - see
// `pendingTrackBoundaries`'s doc comment - up to ~60s after tuning in on
// a session with a large pre-buffered lead), this is known the instant
// Hello arrives and never changes for the life of a tune: a station's
// negotiated codec is fixed for the whole session (mirrors
// `charnel::radio_commands::maybe_spawn_mpv_sink`'s own `codec.starts_with
// ("video/")` gate, which correctly uses this same signal rather than
// per-track `kind` for the identical reason). UI that needs to know
// "should a video panel exist for this session" should read THIS, not
// `nowPlaying()?.kind` - the per-track kind is still correct for
// title/history display (which must track exactly what's audible right
// now), just wrong for "does this station have real video frames at
// all" (a mixed `audio_or_video` station synthesizes a still-image video
// track even for a plain song - see `broadcaster.rs`'s
// `synthesize_still_video` - so even a `kind: "song"` track still has
// real video frames worth showing).
const [negotiatedCodec, setNegotiatedCodec] = createSignal<string | null>(null);
// resolved remote_server_id for the currently-tuned peer (used by the player
// bar to fetch the waveform blob from the right backend). null while
// resolving or when no matching remote is configured locally.
const [currentRemoteServerId, setCurrentRemoteServerId] = createSignal<string | null>(null);
// human-readable sub-status for the "connecting" phase (player bar shows
// this instead of the listener count while tuning, since a raw "tuning"
// label with no further detail reads as stuck even when it's progressing
// normally - see `drain()`/`tuneIntoRadio` for where this gets updated).
const [connectPhase, setConnectPhase] = createSignal<string>("");
// detailed phases only show once a start has been slow for a moment -
// a quick start shows one generic "tuning…" label instead of flickering
// through several phases that are each on screen for a split second.
const CONNECT_DETAIL_DELAY_MS = 1500;
const [connectDetailVisible, setConnectDetailVisible] = createSignal(false);
let connectDetailTimer: ReturnType<typeof setTimeout> | null = null;
function resetConnectDetailDelay(restart: boolean) {
  if (connectDetailTimer !== null) clearTimeout(connectDetailTimer);
  connectDetailTimer = null;
  setConnectDetailVisible(false);
  if (restart) {
    connectDetailTimer = setTimeout(() => {
      connectDetailTimer = null;
      setConnectDetailVisible(true);
    }, CONNECT_DETAIL_DELAY_MS);
  }
}
// favorite state for the currently-playing radio track. mirrors the
// remote's `is_favorite` for the broadcasting peer + currently-logged-in
// user; reset on every track transition. null = unknown / not yet
// fetched (also covers "no registered remote for this peer" case where
// we can't talk to a favorites endpoint at all).
// conservative buffering (slower resync triggers, bigger initial-ready
// threshold - see `minReadyToStartMs()` below) defaults on now: nothing
// ever called setRadioStabilityMode to flip this true, so every
// listener has always run on the smaller/tighter baseline regardless of
// link quality.
const [stabilityMode, setStabilityMode] = createSignal<boolean>(true);
const [modeCapabilities, setModeCapabilities] = createSignal<RadioModeCapability[]>([]);
const [timelineSeedActive, setTimelineSeedActive] = createSignal<boolean>(false);
const [timelineSnapshot, setTimelineSnapshot] = createSignal<RadioTimelineSnapshot | null>(null);
// true when this client should use queue/timeline mode rather than MSE chunk
// streaming. auto-set when: MSE is unavailable (mobile safari), the
// broadcaster has forced timeline-only for this station, or the listener
// has experienced too many resyncs indicating a poor network.
const [useTimelineMode, setUseTimelineMode] = createSignal<boolean>(!hasMSE);

// listening elapsed time signal (milliseconds since this listener started
// hearing the current radio session). this is intentionally independent of
// track timing/seek position because live radio is not seekable.
const [elapsedMs, setElapsedMs] = createSignal<number>(0);
const [trackPositionMs, setTrackPositionMs] = createSignal<number>(0);
let listenStartedAtMs = 0;
let listenedAccumulatedMs = 0;
let elapsedTickHandle: number | null = null;
let lastConfirmedHistoryTrackKey: string | null = null;

const startElapsedTicker = () => {
  if (elapsedTickHandle !== null) return;
  elapsedTickHandle = window.setInterval(() => {
    const now = Date.now();
    const inFlight = listenStartedAtMs > 0 ? Math.max(0, now - listenStartedAtMs) : 0;
    setElapsedMs(listenedAccumulatedMs + inFlight);
  }, 250);
};
const stopElapsedTicker = (opts: { reset?: boolean } = {}) => {
  if (elapsedTickHandle !== null) {
    window.clearInterval(elapsedTickHandle);
    elapsedTickHandle = null;
  }
  if (opts.reset) {
    listenStartedAtMs = 0;
    listenedAccumulatedMs = 0;
    setElapsedMs(0);
    return;
  }
  if (listenStartedAtMs > 0) {
    listenedAccumulatedMs += Math.max(0, Date.now() - listenStartedAtMs);
    listenStartedAtMs = 0;
  }
};

let activeSession: RadioSession | null = null;
// optional persistent <video> element supplied by RadioAudioSink. when set,
// new tunes attach their MediaSource to it instead of creating a fresh
// element. keeps playback alive across navigation and gives the global
// player bar a stable target for volume + visibility, and (for a
// video-carrying station) a real surface to paint video frames onto.
let audioSink: HTMLVideoElement | null = null;

// active radio listen session — created on first playback start, closed on
// leaveRadio. confirmed history entries supply the played songs/videos.
let activeRadioListenSession: RadioListenSession | null = null;
const radioVideoProgress = new RadioVideoProgress();
const radioPlayAnalytics = new RadioPlayAnalytics();

async function stationRemoteFor(sess: RadioSession) {
  const remote = sess.isLocal
    ? await getTauriManagedRemote()
    : await getRemoteByPeerAddr(sess.peerAddr);
  if (!remote) throw new Error("no remote for radio station");
  return remote;
}

function stationClientFor(sess: RadioSession) {
  return async () => getClientForRemote(await stationRemoteFor(sess));
}

/** feeds series/video resume progress from the audible radio track. */
function observeRadioVideoProgress(
  sess: RadioSession,
  initSeq: number | null,
  positionS: number,
  playing: boolean
): void {
  const np = nowPlaying();
  const videoId = np?.kind === "video" ? np.song_id?.trim() || null : null;
  // the encoder seeks into requested/resumed items, so the client-side
  // playhead starts at 0 - shift it by the broadcast start offset.
  const startOffsetS = Math.max(0, (np?.start_offset_ms ?? 0) / 1000);
  radioVideoProgress.observe({
    initSeq,
    videoId,
    durationS: (np?.duration_ms ?? 0) / 1000,
    positionS: positionS + startOffsetS,
    playing,
    getClient: stationClientFor(sess),
    sessionId: () => activeRadioListenSession?.id ?? null,
  });
  const eventData = radioPlayAnalytics.observe({
    stationKey: `${sess.peerAddr}:${sess.stationId ?? currentStationId()}`,
    initSeq,
    entityId: np?.song_id ?? null,
    kind: np?.kind === "video" ? "video" : "song",
    durationS: (np?.duration_ms ?? 0) / 1000,
    positionS: positionS + startOffsetS,
    playing,
  });
  if (eventData && np?.song_id && np.audio_blob_id) {
    const kind = np.kind;
    const entityId = np.song_id;
    const blobId = np.audio_blob_id;
    const sessionId = activeRadioListenSession?.id ?? undefined;
    const stationId = sess.stationId ?? currentStationId();
    void stationRemoteFor(sess)
      .then((remote) =>
        queueAnalyticsEvent(kind === "video" ? "video_play_complete" : "play_complete", {
          media_blob_id: blobId,
          ...(kind === "video" ? { video_id: entityId } : { song_id: entityId }),
          target_remote_id: remote.remote_id,
          session_id: sessionId,
          event_data: { ...eventData, radio_station_id: stationId },
        })
      )
      .catch((error) => console.warn("[radio] failed to queue qualified play:", error));
  } else if (eventData) {
    console.warn("[radio] qualified play is missing its entity or media blob id");
  }
}

function getRadioListenSession(): RadioListenSession | null {
  if (activeRadioListenSession) return activeRadioListenSession;
  const sess = activeSession;
  if (!sess) return null;
  const stationId = sess.stationId ?? currentStationId();
  if (!stationId) return null;
  const label = sess.stationName?.trim() || "(untitled station)";
  activeRadioListenSession = new RadioListenSession(stationId, label, stationClientFor(sess));
  return activeRadioListenSession;
}

function ensureRadioListenSession(): void {
  const np = nowPlaying();
  getRadioListenSession()?.start(
    np?.song_id
      ? { entity_type: np.kind === "video" ? "video" : "song", entity_id: np.song_id }
      : undefined,
    np?.duration_ms ?? 0
  );
}

async function endRadioListenSession(
  status: "completed" | "abandoned" = "completed"
): Promise<void> {
  const sess = activeRadioListenSession;
  if (!sess) return;
  activeRadioListenSession = null;
  await sess.end(status);
}

export const radioStatus = status;
export const radioError = error;
export const radioNowPlaying = nowPlaying;
export const radioArtUrl = artUrl;
export const radioListenerCount = listenerCount;
export const radioCurrentPeerAddr = currentPeerAddr;
export const radioCurrentStationId = currentStationId;
export const radioCurrentIsLocal = currentIsLocal;
export const radioCurrentRemoteServerId = currentRemoteServerId;
export const radioConnectPhase = () => (connectDetailVisible() ? connectPhase() : "");
export const radioCurrentFavorite = currentFavorite;
export const radioElapsedMs = elapsedMs;
export const radioTrackPositionMs = () =>
  useTimelineMode() ? playerCurrentTime() * 1000 : trackPositionMs();
export const radioStabilityMode = stabilityMode;
export const radioModeCapabilities = modeCapabilities;
export const radioTimelineSeedActive = timelineSeedActive;
export const radioTimelineSnapshot = timelineSnapshot;
export const radioUseTimelineMode = useTimelineMode;
/** the current tune's negotiated MSE codec from Hello, or `null` before
 *  Hello arrives / when idle. `true` for `radioHasVideoCapability` below
 *  is the usual thing UI actually wants - see `negotiatedCodec`'s own
 *  doc comment for why this (not `radioNowPlaying()?.kind`) is the
 *  correct signal for "does this session have real video frames to
 *  show", and why it's available far sooner. */
export const radioNegotiatedCodec = negotiatedCodec;
/** true once this tune's Hello has confirmed a video-capable codec.
 *  `false` (not `null`/unknown) before Hello arrives or when idle - a UI
 *  gate reading this doesn't need a separate "codec not known yet"
 *  branch, since "no confirmed video capability" is the correct default
 *  either way. */
export const radioHasVideoCapability = (): boolean =>
  negotiatedCodec()?.startsWith("video/") ?? false;

// true whenever the player bar shows radio playback state (connecting,
// playing, paused, or a station queued up) - used by list views to reserve
// bottom space for the player bar even when the regular song queue is empty.
export function isRadioPlayerBarActive(): boolean {
  return status() !== "idle" || !!currentRadioStation();
}

export function recordCurrentRadioTrackHistory(track: {
  songId: string | null;
  kind: "song" | "video";
  title: string;
  artist?: string | null;
  album?: string | null;
  durationMs?: number | null;
  artBlobId?: string | null;
  artThumb?: { mime?: string; data?: string } | null;
  historyKey: string;
}): void {
  const songId = track.songId?.trim() ? track.songId.trim() : null;
  const np = {
    kind: track.kind,
    song_id: songId ?? "",
    title: track.title,
    artist: track.artist ?? null,
    album: track.album ?? null,
    art_blob_id: track.artBlobId ?? null,
    waveform_blob_id: null,
    duration_ms: track.durationMs ?? null,
    art_thumb_b64: track.artThumb?.data ?? null,
    art_thumb_mime: track.artThumb?.mime ?? null,
  } satisfies PublicNowPlaying;
  if (!shouldRecordRadioHistoryEntry(np, songId)) return;
  if (track.historyKey === lastConfirmedHistoryTrackKey) return;

  const peerAddr = currentPeerAddr() ?? activeSession?.peerAddr ?? pausedContext?.peerAddr ?? null;
  if (!peerAddr) return;

  lastConfirmedHistoryTrackKey = track.historyKey;
  if (songId) {
    getRadioListenSession()?.record(
      { entity_type: track.kind, entity_id: songId },
      track.historyKey,
      track.durationMs ?? 0
    );
  }
  setCurrentFavorite(null);
  if (songId && track.kind === "song") {
    void fetchRadioFavorite(songId, peerAddr);
  }

  void recordHistoryEntry({
    station_id: currentStationId(),
    station_name: activeSession?.stationName ?? pausedContext?.stationName ?? null,
    peer_addr: peerAddr,
    kind: track.kind,
    song_id: songId,
    title: track.title,
    artist: track.artist ?? null,
    album: track.album ?? null,
    duration_ms: track.durationMs ?? null,
    art_blob_id: track.artBlobId ?? null,
    art_thumb_b64: track.artThumb?.data ?? null,
    art_thumb_mime: track.artThumb?.mime ?? null,
  }).catch((e) => console.warn("[radio] history write failed:", e));
}

// keep radio metadata in sync during timeline-mode transitions even when
// the broadcaster emits sparse meta payloads (e.g. admin skip edges).
export function applyTimelineNowPlaying(track: {
  songId: string | null;
  audioBlobId?: string | null;
  title: string;
  artist?: string | null;
  album?: string | null;
  durationMs?: number | null;
  artBlobId?: string | null;
  artUrl?: string | null;
  artThumb?: { mime?: string; data?: string } | null;
}): void {
  const songId = track.songId?.trim() ? track.songId.trim() : "";

  console.info(
    "[radioService] applyTimelineNowPlaying — from:",
    nowPlaying()?.song_id?.trim() || "",
    "to:",
    songId,
    "title:",
    track.title
  );

  if (track.artUrl !== undefined) {
    swapArtUrl(track.artUrl ?? null);
  }
  setNowPlaying({
    // timeline/queue mode is song-only today - see plan doc.
    kind: "song",
    song_id: songId,
    audio_blob_id: track.audioBlobId ?? null,
    title: track.title,
    artist: track.artist ?? null,
    album: track.album ?? null,
    art_blob_id: track.artBlobId ?? null,
    waveform_blob_id: null,
    duration_ms: track.durationMs ?? null,
    art_thumb_b64: track.artThumb?.data ?? null,
    art_thumb_mime: track.artThumb?.mime ?? null,
  });
}

// timeline mode (no MSE or forced timeline-only) should only be marked
// "playing" after the queue adapter successfully starts local audio.
export function markTimelinePlaybackStarted(): void {
  if (listenStartedAtMs === 0) {
    listenStartedAtMs = Date.now();
  }
  batch(() => {
    setError(null);
    setStatus("playing");
  });
  startElapsedTicker();
  void ensureRadioListenSession();
}

export function markTimelinePlaybackBlocked(reason: string): void {
  // only treat this as a hard error while in timeline mode.
  if (!useTimelineMode()) return;
  stopElapsedTicker();
  batch(() => {
    setStatus("error");
    setError(reason);
  });
}

// iOS Safari can block async audio.play() in timeline mode even after a
// user tuned into a station. when that happens, pause the radio session
// immediately (to avoid background churn) and ask the user to tap play.
export function handleTimelineAutoplayBlocked(): void {
  if (!useTimelineMode()) return;
  // no autoplay UX: when platform blocks implicit play, keep session
  // paused and silent until the user explicitly presses play.
  setError(null);
  if (status() === "playing" || status() === "connecting") {
    radioPause();
    return;
  }
  setStatus("paused");
}

// monotonically increasing tune attempt id. async callbacks from older
// attempts no-op when their id no longer matches this value.
let activeTuneAttemptId = 0;

const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;
let reconnectTimer: number | null = null;
let reconnectDelayMs = RECONNECT_BASE_MS;

function bumpTuneAttemptId(): number {
  activeTuneAttemptId = (activeTuneAttemptId + 1) >>> 0;
  if (activeTuneAttemptId === 0) activeTuneAttemptId = 1;
  return activeTuneAttemptId;
}

function clearReconnect(): void {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectDelayMs = RECONNECT_BASE_MS;
}

// used by both timeline/queue mode (a clean "goodbye" control message) and
// chunk/MSE mode (a clean "goodbye", OR the dead-connection watchdog below
// noticing the control stream went silent - e.g. the remote process
// restarted without ever getting to send "goodbye") - reconnecting is the
// same re-tune-with-backoff regardless of which one triggered it.
function scheduleReconnect(peerAddr: string, opts: TuneOptions, reason: string): void {
  if (!peerAddr || reconnectTimer !== null) return;

  const delayMs = reconnectDelayMs;
  reconnectDelayMs = Math.min(RECONNECT_MAX_MS, Math.floor(reconnectDelayMs * 1.8));

  console.info(`[radio] session ended (${reason}); reconnecting in ${delayMs}ms`);

  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    void tuneIntoRadio(peerAddr, {
      ...opts,
      userInitiated: false,
      preservePlayback: true,
      autoReconnect: true,
    }).catch((e) => {
      console.warn("[radio] reconnect attempt failed:", e);
      // keep trying while this is still the selected station and the
      // user hasn't explicitly gone idle/paused.
      if (currentPeerAddr() !== peerAddr) return;
      if (status() === "idle" || status() === "paused") return;
      batch(() => {
        setStatus("connecting");
        setError(null);
      });
      scheduleReconnect(peerAddr, opts, "retry failed");
    });
  }, delayMs);
}

/**
 * enable/disable conservative buffering behavior for unstable links.
 */
export function setRadioStabilityMode(enabled: boolean): void {
  setStabilityMode(!!enabled);
}

export function currentRadioSession(): RadioSession | null {
  return activeSession;
}

// register our leave hook so the music player can interrupt us when
// the user starts playing local songs.
registerStopRadio(() => leaveRadio());

// mirror the master volume slider onto the radio sink. the html
// audio backend calls `mirrorVolumeToRadio` from its `setVolume`,
// which dispatches here without a static cycle.
registerVolumeMirror((vol) => setRadioVolume(vol));

/**
 * register a persistent <video> element to receive radio playback. pass
 * null to unregister. safe to call before any tune; tuneIntoRadio reads
 * the sink at call time.
 */
export function setRadioAudioSink(el: HTMLVideoElement | null): void {
  audioSink = el;
}

/**
 * the persistent sink element itself, for UI that wants to mount it
 * somewhere visible (e.g. a video-kind track's real frames) - mirrors
 * `music/services/audio/player.ts`'s `getVideoElement()`. null before
 * `setRadioAudioSink` has registered one (RadioAudioSink mounts at app
 * root, so in practice this is only null pre-mount).
 */
export function getRadioVideoElement(): HTMLVideoElement | null {
  return audioSink;
}

// the hidden default parent `RadioAudioSink` (AppLayout.tsx) appends the
// sink into - tracked here (not in AppLayout) so any surface that
// re-parents the element to show real frames (AppLayout's floating mini
// player, the cenotaph player route's inline now-playing slot) can hand it
// back without importing AppLayout itself.
let audioSinkHome: HTMLElement | null = null;

/** registers (or, with null, clears) the radio sink's hidden default parent. */
export function setRadioAudioSinkHome(el: HTMLElement | null): void {
  audioSinkHome = el;
}

/** moves the radio video element back into its hidden default parent -
 * meant as `VideoMiniPlayer`'s `onElementDetach` for radio, since the
 * MediaSource pipe needs the element to stay attached somewhere. */
export function reclaimRadioVideoElement(el: HTMLVideoElement): void {
  if (audioSinkHome && el.parentElement !== audioSinkHome) {
    audioSinkHome.appendChild(el);
  }
}

/**
 * set the radio sink's volume (0..1). no-op when no sink is registered
 * or the value is non-finite. clamps to [0,1].
 */
export function setRadioVolume(vol: number): void {
  if (!audioSink) return;
  if (!Number.isFinite(vol)) return;
  const clamped = Math.max(0, Math.min(1, vol));
  try {
    audioSink.volume = clamped;
  } catch (e) {
    console.warn("[radio] setRadioVolume failed:", e);
  }
}

/**
 * pause radio playback. fully drops the iroh session so the broadcaster
 * decrements its listener count ("pause as unlisten"). preserves the
 * displayed station + now-playing card so the player bar stays useful.
 * resume re-tunes from scratch and lands at the new live edge.
 */
export function radioPause(): void {
  if (status() !== "playing" && status() !== "connecting") return;
  if (!activeSession) return;
  clearReconnect();
  if (useTimelineMode()) {
    try {
      pausePlayerAudio();
    } catch (e) {
      console.warn("[radio] pause: player audio pause threw:", e);
    }
  }
  // remember enough to resume - including where to pick back up if the
  // broadcaster has already given up on this track by the time we
  // reconnect (see `TuneOptions.resumeHint`'s doc comment). no hint when
  // nothing real was actually playing (an idle/interstitial card has no
  // `song_id`) - there's nothing meaningful to resume into.
  const np = nowPlaying();
  const songId = np?.song_id?.trim();
  let position: ReturnType<RadioSession["resumePosition"]> = null;
  try {
    position = activeSession.resumePosition();
  } catch (e) {
    console.warn("[radio] pause: couldn't read the resume position:", e);
  }
  pausedContext = {
    peerAddr: activeSession.peerAddr,
    stationId: activeSession.stationId,
    stationName: activeSession.stationName,
    isLocal: activeSession.isLocal,
    resumeHint: songId
      ? {
          kind: np?.kind === "video" ? "video" : "song",
          item_id: songId,
          // `elapsedMs` is total listening time for the session, not a
          // track position - never send it here.
          position_seconds: position?.position_seconds ?? 0,
          ...(position?.seq !== undefined
            ? { init_seq: position.init_seq, seq: position.seq, offset_ms: position.offset_ms }
            : {}),
        }
      : null,
  };
  const session = activeSession;
  activeSession = null;
  void radioVideoProgress.flush();
  radioPlayAnalytics.pause();
  stopElapsedTicker();
  // flip status BEFORE tearing down the media element below - session.leave()
  // calls audio.pause()/audio.load(), which fire native media events
  // synchronously; doing that WHILE a Solid reactive update from setStatus
  // is still cascading (interleaving a raw DOM mutation with a Solid update
  // pass) was implicated in a `cleanNode`/`node.owned[i]` reentrant-dispose
  // crash. letting the reactive update settle first, then doing the
  // imperative teardown, avoids the overlap.
  setStatus("paused");
  // drop the iroh session entirely (this signals leave to the
  // broadcaster). we don't call leaveRadio() because that resets the
  // displayed metadata; we want the bar to keep showing the station so
  // the user knows what they paused.
  try {
    session.leave();
  } catch (e) {
    console.warn("[radio] pause: handle.leave threw:", e);
  }
}

/**
 * resume after `radioPause()`. re-tunes to the same station - if the
 * broadcaster is still within its short freeze window (or never lost
 * every listener in the first place), this lands exactly back where
 * playback was paused; if it already gave up and went idle, the
 * resume hint tells it to cold-start the same track at the same
 * position instead of picking something new (see `TuneOptions.
 * resumeHint`'s doc comment). no-op when not paused.
 */
export function radioResume(): void {
  if (status() !== "paused") return;
  const ctx = pausedContext;
  if (!ctx) {
    setStatus("idle");
    return;
  }
  pausedContext = null;
  void tuneIntoRadio(ctx.peerAddr, {
    stationId: ctx.stationId ?? undefined,
    stationName: ctx.stationName ?? undefined,
    isLocal: ctx.isLocal,
    resumeHint: ctx.resumeHint ?? undefined,
  }).catch((e) => {
    console.warn("[radio] resume re-tune failed:", e);
  });
}

/** stop the current radio session if any. safe to call when idle. */
export function leaveRadio(): void {
  // genuinely no-op when radio was never active - without this guard,
  // every call (e.g. `stopRadioForMusic()` on every plain music/video
  // play/pause toggle, not just actual radio teardown) unconditionally
  // rewrote `current_radio_station` to `null` via `setCurrentRadioStationPersisted`,
  // producing a brand-new `appState()` reference and re-triggering every
  // `appState()`-derived effect (mediaSessionBridge's metadata refetch,
  // etc.) even though nothing radio-related had changed.
  if (!activeSession && !isRadioPlayerBarActive()) return;
  clearReconnect();
  // invalidate async callbacks from any in-flight/old tune attempt.
  bumpTuneAttemptId();
  lastConfirmedHistoryTrackKey = null;
  pausedContext = null;
  void radioVideoProgress.flush();
  radioPlayAnalytics.reset();
  void endRadioListenSession("completed");
  if (activeSession) {
    try {
      activeSession.leave();
    } catch (e) {
      console.warn("[radio] leave threw:", e);
    }
    activeSession = null;
  }
  setStatus("idle");
  batch(() => {
    setError(null);
    setNowPlaying(null);
    setTrackPositionMs(0);
    swapArtUrl(null);
    lastArtRawKey = null;
    lastArtRawUrl = null;
    setListenerCount(0);
    setCurrentPeerAddr(null);
    setCurrentStationId(null);
    setCurrentIsLocal(false);
    setCurrentRemoteServerId(null);
    setCurrentFavorite(null);
    setConnectPhase("");
    resetConnectDetailDelay(false);
    setModeCapabilities([]);
    setTimelineSeedActive(false);
    setTimelineSnapshot(null);
    setNegotiatedCodec(null);
    // reset timeline mode back to the MSE-availability baseline so a
    // subsequent tune to a different station isn't stuck in timeline mode
    // just because the previous one had poor network or forced it.
    setUseTimelineMode(!hasMSE);
  });
  stopQueueModeAdapter();
  stopElapsedTicker({ reset: true });

  // clear persisted radio station
  void setCurrentRadioStationPersisted(null);
}

// replace the current art URL with a new one (or null), revoking the
// previous blob URL to release memory.
function swapArtUrl(next: string | null): void {
  const prev = artUrl();
  if (prev && prev !== next && prev.startsWith("blob:")) {
    try {
      URL.revokeObjectURL(prev);
    } catch {
      // ignore — best effort
    }
  }
  setArtUrl(next);
}

// `art_thumb_b64`/`art_thumb_mime` on `now_playing` get re-sent verbatim on
// every periodic keepalive/refresh meta message for the SAME track, not
// just on a real track change (see applyMeta's "refresh for the track
// already showing" branch) - `artUrlFromRaw` itself always mints a brand
// new `URL.createObjectURL()` string on every call, even for byte-for-byte
// identical art, so calling it unconditionally on every such refresh swaps
// `artUrl()` to a genuinely different (but visually identical) blob url
// each time, forcing every `<img src>` reader to reload - the "art
// thumbnail flashes every few seconds while playing" bug. this caches by
// the raw (mime, base64 data) pair and only mints a new object url when
// that pair actually changes.
let lastArtRawKey: string | null = null;
let lastArtRawUrl: string | null = null;
function resolveArtUrl(raw: unknown): string | null {
  const meta = rawArtMetaFrom(raw);
  if (!meta) {
    lastArtRawKey = null;
    lastArtRawUrl = null;
    return null;
  }
  const key = `${meta.mime}:${meta.data}`;
  if (key === lastArtRawKey && lastArtRawUrl) {
    return lastArtRawUrl;
  }
  const url = artUrlFromRaw(raw);
  lastArtRawKey = key;
  lastArtRawUrl = url;
  return url;
}

interface TuneOptions {
  /** station id to tune into; omit to use the broadcaster's default. */
  stationId?: string;
  /** display name to show while connecting (replaced by hello when it arrives). */
  stationName?: string;
  /**
   * skip the iroh dial and subscribe to the local broadcaster directly.
   * used by charnel when tuning into one of its own stations (iroh
   * refuses to dial yourself). requires `isCharnelMode()`.
   */
  isLocal?: boolean;
  /** when false, timeline mode waits for a separate explicit play action. */
  userInitiated?: boolean;
  /** internal: keep current timeline playback while reconnecting radio control. */
  preservePlayback?: boolean;
  /** internal: mark auto-reconnect retunes for diagnostics. */
  autoReconnect?: boolean;
  /** internal: allow only one fresh-media retry after a quota failure. */
  quotaRecoveryAttempted?: boolean;
  /** set by `radioResume()` - tells the broadcaster where this listener
   *  would like to pick back up, for the case where it already gave up
   *  on that track and went idle (see `ResumeHint`'s own doc comment in
   *  `@freqhole/api-client`). only honored server-side when the station
   *  is actually idle at this moment; otherwise ignored. */
  resumeHint?: RadioResumeHint;
  /** whether this station accepts listener requests - threaded through
   *  to the persisted `RadioStationRef` (see its own doc comment) purely
   *  so a later app startup can decide whether to auto-resume the
   *  "ready to resume" card for it. doesn't affect this tune itself. */
  acceptsRequests?: boolean;
}

function shouldRecordRadioHistoryEntry(np: PublicNowPlaying, songId: string | null): boolean {
  // ignore interstitial/placeholder cards emitted by broadcaster state
  // transitions; history should only contain real songs.
  if (!songId) return false;

  const title = (np.title ?? "").trim().toLowerCase();
  if (!title) return false;
  if (title.startsWith("[station id]")) return false;

  const interstitialTitles = new Set([
    "waiting for listeners…",
    "waiting for listeners...",
    "switching tracks…",
    "switching tracks...",
  ]);
  return !interstitialTitles.has(title);
}

function maybeRecordImmediateMetaHistory(
  np: PublicNowPlaying,
  previousSongId: string | null,
  initSeq: number | null,
  rawNowPlaying: unknown
): void {
  // timeline mode records through the queue adapter; skip here.
  if (useTimelineMode()) return;

  const songId = np.song_id?.trim() || null;
  if (!songId) return;
  if (songId === previousSongId) return;

  const rawArt = rawArtMetaFrom(rawNowPlaying);
  const historyKey =
    typeof initSeq === "number"
      ? `meta-init:${initSeq}:${songId}`
      : `meta-song:${songId}:${Date.now()}`;

  recordCurrentRadioTrackHistory({
    songId,
    kind: np.kind === "video" ? "video" : "song",
    title: np.title,
    artist: np.artist ?? null,
    album: np.album ?? null,
    durationMs: np.duration_ms ?? null,
    artBlobId: np.art_blob_id ?? null,
    artThumb: rawArt,
    historyKey,
  });
}

/**
 * connect to a radio broadcaster. returns the <video> element so views
 * can attach it to the dom (or to a layout-level player bar later) - used
 * for its audio output on every station, and for real video frames when
 * the station is currently playing a video-kind track.
 *
 * subsequent calls leave the previous session before starting the new one.
 */
export async function tuneIntoRadio(
  peerAddr: string,
  opts: TuneOptions = {}
): Promise<HTMLVideoElement> {
  clearReconnect();
  if (opts.preservePlayback) {
    // reconnect control stream without resetting timeline playback state.
    if (activeSession) {
      try {
        activeSession.leave();
      } catch (e) {
        console.warn("[radio] preservePlayback leave threw:", e);
      }
      activeSession = null;
    }
  } else {
    // full user-initiated tune: tear down any prior session.
    leaveRadio();
  }
  console.info(
    "[radio] tuneIntoRadio — hasMSE:",
    hasMSE,
    "useTimelineMode:",
    useTimelineMode(),
    "peerAddr:",
    peerAddr,
    "preservePlayback:",
    opts.preservePlayback === true,
    "autoReconnect:",
    opts.autoReconnect === true
  );
  const tuneAttemptId = bumpTuneAttemptId();
  const isActiveTune = () => tuneAttemptId === activeTuneAttemptId;
  setConnectPhase("connecting to peer\u2026");
  resetConnectDetailDelay(true);

  const guarded = (fn: () => void) => {
    if (!isActiveTune()) return;
    fn();
  };

  const expectedStationId = opts.stationId?.trim() || null;
  if (opts.userInitiated !== false) {
    acknowledgeTimelineUserStart();
  }

  // fallback sequencing when timeline snapshots are missing but
  // now_playing metadata is present (common during mixed-version rollout).
  let fallbackTimelineSeq = 0;
  const synthesizeTimelineFromNowPlaying = (np: PublicNowPlaying, source: "hello" | "meta") => {
    if (!isActiveTune() || !useTimelineMode()) return;
    const songId = (np.song_id ?? "").trim();
    if (!songId) return;

    const prev = timelineSnapshot();
    const sameSong = prev?.current?.song_id === songId;
    const now = Date.now();
    fallbackTimelineSeq += 1;

    const snapshot: RadioTimelineSnapshot = {
      station_id: currentStationId() ?? opts.stationId ?? "unknown_station",
      timeline_seq: (prev?.timeline_seq ?? 0) + 1,
      station_epoch_ms: prev?.station_epoch_ms ?? now,
      generated_at_ms: now,
      current: sameSong
        ? {
            timeline_item_id: prev!.current!.timeline_item_id,
            song_id: prev!.current!.song_id,
            start_at_ms: prev!.current!.start_at_ms,
            duration_ms: np.duration_ms ?? prev!.current!.duration_ms,
          }
        : {
            timeline_item_id: `fallback-${songId}-${fallbackTimelineSeq}`,
            song_id: songId,
            start_at_ms: now,
            duration_ms: np.duration_ms ?? null,
          },
      upcoming: [],
      lookahead_count: 0,
    };

    console.info(
      "[radio] synthesized timeline snapshot from",
      source,
      "song_id:",
      songId,
      "sameSong:",
      sameSong
    );
    setTimelineSnapshot(snapshot);
  };

  // make sure local music isn't competing for the speakers.
  if (!opts.preservePlayback) {
    await stopMusicForRadio();
    if (!isActiveTune()) {
      throw new RadioTuneSupersededError();
    }
  }

  // pick transport: charnel/tauri uses the iroh path via
  // `radio_tune` IPC commands (or `radio_tune_local` for self-listen);
  // everywhere else uses midden wasm.
  const useCharnel = isCharnelAvailable();
  const useLocal = !!opts.isLocal && useCharnel;
  batch(() => {
    setStatus("connecting");
    setCurrentPeerAddr(peerAddr);
    if (opts.stationId !== undefined) {
      setCurrentStationId(opts.stationId ?? null);
    }
    setCurrentIsLocal(useLocal);
  });
  if (useLocal) {
    // local self-listen has no peer-address match in remotes table.
    // pin the tauri-managed remote id for blob/waveform lookups.
    void getTauriManagedRemote()
      .then((r) => {
        guarded(() => setCurrentRemoteServerId(r?.remote_id ?? null));
      })
      .catch(() => {
        guarded(() => setCurrentRemoteServerId(null));
      });
  } else {
    // resolve the matching local remote (if any) so the player bar can
    // fetch waveform blobs from the right backend. fire-and-forget;
    // missing or pending remotes just leave the signal null.
    void getRemoteByPeerAddr(peerAddr)
      .then((r) => {
        guarded(() => setCurrentRemoteServerId(r?.remote_id ?? null));
      })
      .catch(() => {
        guarded(() => setCurrentRemoteServerId(null));
      });
  }
  let node: {
    tune_radio: NonNullable<Awaited<ReturnType<typeof getMiddenNode>>["tune_radio"]>;
  } | null = null;
  if (!useCharnel) {
    const middenNode = await getMiddenNode();
    if (!isActiveTune()) {
      throw new RadioTuneSupersededError();
    }
    if (typeof middenNode.tune_radio !== "function") {
      batch(() => {
        setStatus("error");
        setError("midden build missing tune_radio");
      });
      throw new Error("this midden build does not expose tune_radio (rebuild client/midden)");
    }
    node = { tune_radio: middenNode.tune_radio.bind(middenNode) };
  }

  // ---- mse setup -------------------------------------------------------
  // prefer a persistent sink (mounted in the global RadioAudioSink) so
  // navigation doesn't tear down the element. fall back to a transient
  // element for callers without a registered sink. always a <video>
  // element (even for an audio-only station) so a video-carrying station
  // never needs to swap elements mid-stream - see getRadioVideoElement.
  const audio = audioSink ?? document.createElement("video");
  const ownsAudio = audio !== audioSink;
  audio.autoplay = false;
  audio.preload = "auto";
  audio.playsInline = true;
  // a persistent sink could carry a stale mute from a session that ended
  // mid post-skip-mute window; always start a fresh tune unmuted.
  audio.muted = false;
  if (ownsAudio) {
    // only override volume on transient elements; the sink owns volume.
    audio.volume = 1.0;
  }

  // on environments without MediaSource (mobile safari, some webviews)
  // ms stays null and we rely entirely on the timeline/queue adapter.
  // prefer classic MediaSource when present; fall back to
  // ManagedMediaSource (see its doc comment above re: unverified-on-audio
  // caveat) so devices that only expose it aren't wrongly routed to
  // timeline/queue mode.
  const hasClassicMediaSource =
    typeof (window as unknown as { MediaSource?: unknown }).MediaSource === "function";
  const usingManagedMediaSource = !hasClassicMediaSource && managedMediaSourceCtor !== null;
  const ms: MediaSource | null = hasClassicMediaSource
    ? new (globalThis as unknown as { MediaSource: new () => MediaSource }).MediaSource()
    : usingManagedMediaSource
      ? new managedMediaSourceCtor!()
      : null;
  // ManagedMediaSource waits for an explicit `startstreaming` event before
  // it wants chunks pushed; classic MediaSource has no such signal, so it
  // stays permanently "streamable" from the caller's point of view.
  let canStream = !usingManagedMediaSource;
  console.info(
    "[radio] media source mode:",
    ms === null
      ? "none (timeline/queue fallback)"
      : usingManagedMediaSource
        ? "ManagedMediaSource"
        : "MediaSource"
  );
  // this attempt's OWN blob url (classic MediaSource path only) -
  // captured here rather than read back later via `audio.src`, since
  // `audio` is the shared, persistent sink element: by the time a
  // stale/superseded attempt's error-handling code runs (possibly a
  // long time later - see the `catch` block below), `audio.src` may
  // already belong to a NEWER attempt, and revoking/clearing THAT
  // would be the exact bug this capture avoids.
  let ownObjectUrl: string | null = null;
  if (ms) {
    if (usingManagedMediaSource) {
      // WebKit requires remote playback (AirPlay) be disabled - or an
      // AirPlay-compatible alternative source provided - or `sourceopen`
      // never fires at all. must be set before `srcObject` is assigned.
      audio.disableRemotePlayback = true;
      (audio as HTMLMediaElement & { srcObject?: MediaProvider | null }).srcObject = ms;
      ms.addEventListener("startstreaming", () => {
        canStream = true;
        drain();
      });
      ms.addEventListener("endstreaming", () => {
        canStream = false;
      });
    } else {
      ownObjectUrl = URL.createObjectURL(ms);
      audio.src = ownObjectUrl;
    }
  }

  /** cleans up this attempt's own MediaSource resources on any failure
   *  path (sourceopen timeout, superseded-while-waiting, tune_radio
   *  rejection, ...) - only touches the SHARED `audio` sink element
   *  when this attempt is still the active one. a stale/superseded
   *  attempt must never clear/reload it, since doing so tears down
   *  whatever NEWER, genuinely-active MediaSource/SourceBuffer the
   *  element is currently serving - confirmed as a real bug (an
   *  `InvalidStateError` flood that broke an otherwise-healthy,
   *  already-playing session; see docs/backlog-video.md's bugfix
   *  writeup). a stale attempt still revokes its OWN blob url (if
   *  any) - it was never visible to anything else, and leaving it
   *  un-revoked would leak for the rest of the document's lifetime
   *  (blob urls aren't garbage-collected on their own). shared by
   *  every failure path in this function rather than duplicated
   *  per-site. */
  const cleanupFailedTune = () => {
    if (isActiveTune()) {
      if (usingManagedMediaSource) {
        (audio as HTMLMediaElement & { srcObject?: MediaProvider | null }).srcObject = null;
      } else if (ms) {
        if (ownObjectUrl) URL.revokeObjectURL(ownObjectUrl);
        audio.removeAttribute("src");
      }
      audio.load();
    } else if (!usingManagedMediaSource && ownObjectUrl) {
      URL.revokeObjectURL(ownObjectUrl);
    }
  };

  let sb: SourceBuffer | null = null;
  // set by applyHello once the real Hello message arrives - the fallback
  // in rebuildSourceBuffer() uses this instead of the hardcoded default
  // so a video station's SourceBuffer never gets recreated with the
  // wrong (audio-only) codec after a lag resync.
  let helloCodec: string | null = null;
  // carries each chunk's own seq/isInit alongside its bytes so drain()
  // can look up `pendingMeta` and compute a track-boundary position at
  // the moment a chunk is ACTUALLY appended, not when it merely arrived
  // (arrival-time can have other not-yet-appended chunks still queued
  // ahead of it - see drain()'s doc comment on this).
  const queue: { bytes: Uint8Array; seq: number; isInit: boolean }[] = [];
  let seekedToLive = false;
  // which chunk sits where on the timeline, so a pause can report the
  // exact chunk being played (see radioResumePoint.ts).
  const appendedChunks = new AppendedChunkLog();
  let appendingInitSeq: number | null = null;
  // resuming into a still-frozen station replays from the paused chunk;
  // land at the paused offset inside it rather than its start.
  let resumeAnchor =
    opts.resumeHint?.init_seq != null && opts.resumeHint.seq != null
      ? {
          initSeq: opts.resumeHint.init_seq,
          seq: opts.resumeHint.seq,
          offsetMs: opts.resumeHint.offset_ms ?? 0,
        }
      : null;
  let resumeSeekTargetS: number | null = null;
  let chunkPlayStarted = false;
  let chunkAutoplayBlocked = false;

  // ---- diagnostics -----------------------------------------------------
  let sourceBufferResetCount = 0;
  // QuotaExceededError specifically, tracked apart from the generic
  // reset counter above - a distinct signal from codec mismatches/other
  // append failures, worth being able to tell apart at a glance in logs
  // now that clients routinely hold onto a much bigger buffered span by
  // design (see docs/radio-buffering-retune-plan.md's MSE quota notes).
  let quotaErrorCount = 0;
  let resyncCount = 0;
  // worst (smallest) ahead-of-playhead cushion observed at any stall -
  // a direct, honest measurement instead of a separately-tracked target.
  let minAheadS: number | null = null;
  const chunkGapSamplesMs: number[] = [];
  let chunkGapSumMs = 0;
  let lastChunkAtMs: number | null = null;
  // last time ANY inbound signal arrived on the control/chunk stream -
  // a real chunk, a hello, or a meta/control message (including the
  // broadcaster's own `chunk_ready` heartbeat, which arrives every ~5s
  // even when no track/meta changes are happening - see
  // grimoire/src/radio/handler.rs's HEARTBEAT_INTERVAL). the local
  // stall watchdog below only knows about the SourceBuffer/playhead, not
  // whether the network is still delivering anything at all - without
  // this, a truly dead connection (e.g. the remote process restarted)
  // just makes the watchdog re-seek forever within whatever's already
  // buffered, looping the same few seconds/minutes of stale audio
  // indefinitely instead of ever reconnecting.
  let lastControlActivityAtMs = Date.now();
  const markControlActivity = () => {
    lastControlActivityAtMs = Date.now();
  };
  // generous multiple of the server's own heartbeat cadence, so normal
  // network jitter (or a broadcaster briefly busy re-encoding) doesn't
  // false-positive as a dead connection.
  const CONNECTION_DEAD_AFTER_MS = 15_000;
  // media duration each non-init append actually contributed to
  // `sb.buffered.end()`, vs. the wall-clock gap since the previous chunk
  // (already tracked above). if this consistently runs BELOW the wall-
  // clock gap, each fragment represents less real playback time than
  // the server's pacing assumes (frag_ms) - which would explain the
  // ahead-of-playhead margin eroding over time even while chunks keep
  // arriving right on the server's real-time schedule (confirmed
  // separately via the server's own catchup-depth/warm-up logs) -
  // temporary, for tracking down the "stalls that never recover" report.
  const mediaGrowthSamplesMs: number[] = [];
  let mediaGrowthSumMs = 0;
  let pendingGrowthMeasurement: {
    bufferedEndBeforeS: number;
    seq: number;
    initSeq: number | null;
  } | null = null;
  let diagnosticsTick: number | null = null;
  const pushChunkGapSample = (gapMs: number) => {
    chunkGapSamplesMs.push(gapMs);
    chunkGapSumMs += gapMs;
    if (chunkGapSamplesMs.length > 240) {
      const dropped = chunkGapSamplesMs.shift();
      if (typeof dropped === "number") chunkGapSumMs -= dropped;
    }
  };
  const pushMediaGrowthSample = (growthMs: number) => {
    mediaGrowthSamplesMs.push(growthMs);
    mediaGrowthSumMs += growthMs;
    if (mediaGrowthSamplesMs.length > 240) {
      const dropped = mediaGrowthSamplesMs.shift();
      if (typeof dropped === "number") mediaGrowthSumMs -= dropped;
    }
  };
  const percentile = (samples: number[], p: number): number => {
    if (samples.length === 0) return 0;
    const sorted = [...samples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
    return sorted[idx];
  };
  const startDiagnostics = () => {
    if (diagnosticsTick !== null) return;
    diagnosticsTick = window.setInterval(() => {
      if (!isActiveTune()) return;
      const samples = chunkGapSamplesMs.length;
      const avgChunkGapMs = samples > 0 ? chunkGapSumMs / samples : 0;
      const p95ChunkGapMs = percentile(chunkGapSamplesMs, 0.95);
      const growthSamples = mediaGrowthSamplesMs.length;
      const avgMediaGrowthMs = growthSamples > 0 ? mediaGrowthSumMs / growthSamples : 0;
      const p95MediaGrowthMs = percentile(mediaGrowthSamplesMs, 0.95);
      // the actual thing this whole retune effort is trying to grow -
      // how far ahead of the playhead the buffered span currently
      // reaches. null when nothing's buffered yet (still connecting).
      const distanceFromLiveEdgeS =
        sb && sb.buffered.length > 0
          ? Math.round(sb.buffered.end(sb.buffered.length - 1) - audio.currentTime)
          : null;
      console.info(
        "[radio] session summary:",
        JSON.stringify({
          // video streams carry a much heavier per-fragment payload
          // (h264 frames vs AAC-only) and a slower/riskier server-side
          // encode - tagging every summary line by kind lets audio vs
          // video buffering behavior be told apart in the logs instead
          // of blending into one set of stats.
          kind: nowPlaying()?.kind ?? "unknown",
          stall_count: stallCount,
          underrun_hold_count: underrunHoldCount,
          delivery_ratio: (() => {
            const r = deliveryRate.ratio();
            return r === null ? null : Math.round(r * 100) / 100;
          })(),
          resync_count: resyncCount,
          sourcebuffer_reset_count: sourceBufferResetCount,
          quota_error_count: quotaErrorCount,
          min_ahead_s: minAheadS === null ? null : Math.round(minAheadS * 10) / 10,
          distance_from_live_edge_s: distanceFromLiveEdgeS,
          avg_chunk_gap_ms: Math.round(avgChunkGapMs),
          p95_chunk_gap_ms: Math.round(p95ChunkGapMs),
          avg_media_growth_per_chunk_ms: Math.round(avgMediaGrowthMs),
          p95_media_growth_per_chunk_ms: Math.round(p95MediaGrowthMs),
          queue_depth: queue.length,
          // ground truth for the "was this actually a thin-buffer stall,
          // a real gap in `buffered`, or a throttled/backgrounded tab"
          // question - see describeBufferedRanges' doc comment.
          buffered_ranges: sb ? describeBufferedRanges(sb.buffered) : "(no sb)",
          document_visibility: typeof document !== "undefined" ? document.visibilityState : "n/a",
          watchdog_tick_delay_ms: Date.now() - lastWatchdogWallClockMs,
        })
      );
    }, 30_000);
  };
  const stopDiagnostics = () => {
    if (diagnosticsTick !== null) {
      window.clearInterval(diagnosticsTick);
      diagnosticsTick = null;
    }
  };

  // diagnostic-only threshold - see the removed opportunistic-eviction
  // writeup in docs/radio-buffering-retune-plan.md for why this file no
  // longer calls `sb.remove()` on its own: the eviction diagnostics
  // added to chase chronic stalls showed every single stall in a real
  // session immediately followed one of these `remove()` calls, with a
  // consistent ~0.5s gap appearing right where the surviving range
  // should have continued - `remove()` on a "sequence"-mode SourceBuffer
  // appears to disrupt where the NEXT appended chunk gets placed. MSE
  // requires browsers to evict on their own before throwing
  // QuotaExceededError anyway, and an audio-only (or even video) radio
  // station's bitrate is nowhere near the quota that would require IT
  // to be evicted with tighter margins than the browser's own default -
  // so this is now purely informational (logs once if a session's
  // buffered span grows implausibly large; takes no action).
  const REASONABLE_BUFFER_SPAN_S = 1800; // 30 minutes
  let warnedOversizedBuffer = false;
  const drain = () => {
    if (!isActiveTune()) return;
    if (!canStream) return;
    if (!sb || sb.updating) return;
    // resolve the previous append's actual contribution to buffered
    // media duration - must happen BEFORE popping the next item, since
    // this is the one moment `sb.buffered.end()` reflects exactly what
    // the last append added and nothing else yet.
    if (pendingGrowthMeasurement && sb.buffered.length > 0) {
      const grownS =
        sb.buffered.end(sb.buffered.length - 1) - pendingGrowthMeasurement.bufferedEndBeforeS;
      pushMediaGrowthSample(grownS * 1000);
      if (pendingGrowthMeasurement.initSeq !== null) {
        appendedChunks.record({
          initSeq: pendingGrowthMeasurement.initSeq,
          seq: pendingGrowthMeasurement.seq,
          startS: pendingGrowthMeasurement.bufferedEndBeforeS,
          endS: sb.buffered.end(sb.buffered.length - 1),
        });
        if (resumeAnchor && resumeSeekTargetS === null) {
          resumeSeekTargetS = appendedChunks.seekTargetFor(resumeAnchor);
        }
      }
      // per-chunk (not just 30s-averaged) visibility into a single
      // short fragment - temporary, for tuning docs/radio-buffering-
      // retune-plan.md's chronic-stall investigation. `ASSUMED_FRAG_MS`
      // is the server's DEFAULT `frag_ms` (not fetched from the wire -
      // Hello doesn't carry it), so this is approximate for a station
      // with a non-default frag_ms override, but still meaningful:
      // logged unthrottled like other diagnostic warnings in this file
      // - volume itself is the signal (one short fragment now and then
      // is normal jitter; every fragment running short is the pattern
      // that would explain a margin that never stops eroding).
      const ASSUMED_FRAG_MS = 3000;
      if (grownS * 1000 < ASSUMED_FRAG_MS * 0.8) {
        console.warn(
          `[radio] short fragment: appended chunk only grew buffered media by ` +
            `${(grownS * 1000).toFixed(0)}ms (expected ~${ASSUMED_FRAG_MS}ms)`
        );
      }
      pendingGrowthMeasurement = null;
    }
    const next = queue.shift();
    if (next) {
      // a track-transition init chunk's boundary position must be
      // computed HERE, right before its own appendBuffer call - not at
      // onChunk/arrival time. `sb.buffered.end()` only reflects appends
      // that have already fully completed; since drain() only reaches
      // this point when nothing else is mid-append, it's guaranteed to
      // be exactly where THIS chunk's audio will start once appended
      // (sequence mode places it immediately after the current end).
      // computing it earlier (at arrival) could be wrong by however much
      // backlog was still queued ahead of this chunk at the time -
      // exactly the case a burst of catchup chunks creates.
      if (next.isInit) {
        appendingInitSeq = next.seq;
        const boundaryTime = sb.buffered.length > 0 ? sb.buffered.end(sb.buffered.length - 1) : 0;
        appendedChunks.recordTrackStart(next.seq, boundaryTime);
        initChunkBoundaries.set(next.seq, boundaryTime);
        if (initChunkBoundaries.size > 50) {
          const oldestKey = initChunkBoundaries.keys().next().value;
          if (oldestKey !== undefined) initChunkBoundaries.delete(oldestKey);
        }
        if (pendingMeta.has(next.seq)) {
          const m = pendingMeta.get(next.seq)!;
          pendingMeta.delete(next.seq);
          if (useTimelineMode() || sb.buffered.length === 0) {
            applyPendingTrackMeta(m, next.seq);
          } else {
            pendingTrackBoundaries.push({
              seq: next.seq,
              boundaryTime,
              data: m,
            });
          }
        }
      }
      // measure this specific append's real contribution to buffered
      // media duration (resolved at the top of the NEXT drain() call,
      // once this append actually completes) - skip init chunks, they
      // carry no real media duration of their own.
      if (!next.isInit) {
        pendingGrowthMeasurement = {
          bufferedEndBeforeS: sb.buffered.length > 0 ? sb.buffered.end(sb.buffered.length - 1) : 0,
          seq: next.seq,
          initSeq: appendingInitSeq,
        };
      }
      try {
        sb.appendBuffer(next.bytes as BufferSource);
      } catch (e) {
        // synchronous appendBuffer failure (quota exceeded, codec
        // mismatch on a fresh init, sourcebuffer in an invalid state).
        // the chunk is gone and `updateend` won't fire — without
        // recovery the queue would never drain again and the radio
        // session would silently freeze. trigger a SourceBuffer reset
        // and wait for the next init segment so we can resume cleanly.
        const isQuotaError =
          typeof e === "object" &&
          e !== null &&
          (e as { name?: unknown }).name === "QuotaExceededError";
        if (isQuotaError) {
          quotaErrorCount += 1;
          console.warn(
            "[radio] appendBuffer hit QuotaExceededError:",
            {
              bufferedSpanS:
                sb.buffered.length > 0
                  ? sb.buffered.end(sb.buffered.length - 1) - sb.buffered.start(0)
                  : 0,
              chunkBytes: next.bytes.byteLength,
            }
          );
          // an in-place reset discards the current init and waits for the
          // next song, potentially leaving minutes of silence. retune once
          // to obtain the current init and catchup media on a fresh MediaSource.
          if (opts.quotaRecoveryAttempted || !activeSession) {
            radioPause();
            bumpTuneAttemptId();
            batch(() => {
              setStatus("error");
              setError("radio buffer recovery failed; please reconnect");
            });
          } else {
            const recoveryPeer = activeSession.peerAddr;
            const recoveryOptions: TuneOptions = {
              ...opts,
              stationId: currentStationId() ?? opts.stationId,
              stationName: activeSession.stationName ?? opts.stationName,
              isLocal: activeSession.isLocal,
              resumeHint: undefined,
              preservePlayback: false,
              autoReconnect: true,
              userInitiated: false,
              quotaRecoveryAttempted: true,
            };
            void tuneIntoRadio(recoveryPeer, recoveryOptions).catch((error) => {
              console.warn("[radio] quota recovery retune failed:", error);
            });
          }
          return;
        } else {
          console.warn("[radio] appendBuffer failed; resetting SourceBuffer to recover:", e);
        }
        const nextResync = (lastAppliedInit ?? -1) + 1;
        // resetSourceBuffer rebuilds `sb` and waits for an init >= nextResync.
        resetSourceBuffer(nextResync);
      }
      return;
    }
    // no more proactive `sb.remove()` here - see REASONABLE_BUFFER_SPAN_S's
    // doc comment above for why. purely informational: flag (once) if a
    // session's buffered span grows implausibly large, without acting on it.
    if (
      !warnedOversizedBuffer &&
      sb.buffered.length > 0 &&
      sb.buffered.end(sb.buffered.length - 1) - sb.buffered.start(0) > REASONABLE_BUFFER_SPAN_S
    ) {
      warnedOversizedBuffer = true;
      console.warn(
        `[radio] buffered span exceeds ${REASONABLE_BUFFER_SPAN_S}s ` +
          `(${describeBufferedRanges(sb.buffered)}) - relying on the browser's own MSE quota eviction`
      );
    }
    // start as far from the live edge as whatever's already caught up
    // will allow, instead of anchoring a small fixed distance back from
    // the tail. a tune/lag-resync catchup burst can carry anywhere from
    // "barely anything" (just tuned in as a track started) up to a full
    // `buffer_seconds` worth of already-downloaded, already-decodable
    // media (joined well into a long track) - see "key finding" in
    // docs/radio-buffering-retune-plan.md. seeking to `start` uses
    // whichever of those actually happened, for free, rather than
    // discarding most of it and carving out a small fixed cushion near
    // `end` regardless. `minReadyToStartMs()` still sets a real floor on
    // how much must be buffered before we consider starting at all (see
    // its own doc comment for why that floor can't be trivial) - it
    // just doesn't ALSO dictate where we land once past it.
    //
    // once playing, real-time consumption and real-time chunk emission
    // both advance at 1x, so whatever gap this initial seek establishes
    // holds steady on its own rather than eroding - see the same doc's
    // steady-state argument. seek in either direction so a playhead
    // stranded ahead of a rebuilt (post-lag/post-skip) buffer also
    // re-anchors.
    if (!seekedToLive && sb.buffered.length > 0) {
      const start = sb.buffered.start(0);
      const end = sb.buffered.end(sb.buffered.length - 1);
      const targetS = minReadyToStartMs() / 1000;
      const bufferedS = end - start;
      const bufferedPct = targetS > 0 ? Math.min(99, Math.floor((bufferedS / targetS) * 100)) : 0;
      setConnectPhase(`buffering ${bufferedPct}%`);
      const ready = bufferedS >= targetS;
      if (ready) {
        const target =
          resumeSeekTargetS !== null && resumeSeekTargetS >= start && resumeSeekTargetS < end
            ? resumeSeekTargetS
            : start;
        // only the first landing after a resume uses the paused offset.
        resumeAnchor = null;
        resumeSeekTargetS = null;
        if (audio.currentTime < target || audio.currentTime > end) {
          audio.currentTime = target;
        }
        seekedToLive = true;
        // this is the SAME readiness gate a post-skip/post-lag rebuffer
        // uses (see flushForAdminSkip/resetSourceBuffer) - unmute here
        // rather than on a separate, smaller threshold.
        if (rebufferMuteActive) {
          audio.muted = false;
          rebufferMuteActive = false;
        }
      }
    }
    if (!useTimelineMode() && seekedToLive) {
      tryStartChunkPlayback("buffer ready");
    }
  };

  const tryStartChunkPlayback = (reason: string) => {
    if (!isActiveTune()) return;
    if (useTimelineMode()) return;
    if (chunkPlayStarted || chunkAutoplayBlocked) return;
    console.info(`[radio] attempting chunk playback (${reason})`);
    void audio
      .play()
      .then(() => markChunkPlaybackStarted())
      .catch((e) => {
        if (!isActiveTune()) return;
        const errName =
          typeof e === "object" && e !== null && "name" in e
            ? String((e as { name?: unknown }).name ?? "")
            : "";
        const errMessage =
          typeof e === "object" && e !== null && "message" in e
            ? String((e as { message?: unknown }).message ?? "")
            : String(e ?? "");
        const autoplayBlocked =
          errName === "NotAllowedError" ||
          /not allowed by the user agent|denied permission/i.test(errMessage);
        if (autoplayBlocked) {
          chunkAutoplayBlocked = true;
          stopElapsedTicker();
          setStatus("paused");
          setError("radio playback was blocked by browser autoplay policy; press play to retry");
          console.warn("[radio] chunk playback blocked by autoplay policy");
          return;
        }
        // WebKit can reject this promise with a bogus internal error
        // (`TypeError: null is not an object (evaluating 'node.owned[i]')`)
        // even though playback genuinely started - the media element's own
        // "playing" event still fires right alongside this rejection. don't
        // treat this as a real failure; leave status alone and let that
        // "playing" event listener (below) call markChunkPlaybackStarted()
        // instead, so a spurious rejection here doesn't strand the session
        // in "connecting" forever (which also left the player bar's
        // play/pause control dead, since it has no case for "connecting").
        if (!audio.paused) {
          console.warn(
            "[radio] chunk playback promise rejected but media element isn't paused - treating as started:",
            e
          );
          markChunkPlaybackStarted();
          return;
        }
        // keep session in connecting state for transient startup failures;
        // next buffered update may successfully start playback.
        console.warn("[radio] chunk playback attempt failed:", e);
      });
  };

  /** idempotent - flips status to "playing" + runs first-start bookkeeping.
   * called from the `.play()` success path AND from the media element's
   * own "playing" event (see its listener below) since WebKit can reject
   * the `.play()` promise with a bogus internal error even when playback
   * genuinely started - the "playing" event is the authoritative signal. */
  const markChunkPlaybackStarted = () => {
    if (!isActiveTune()) return;
    if (chunkPlayStarted) return;
    chunkPlayStarted = true;
    if (listenStartedAtMs === 0) {
      listenStartedAtMs = Date.now();
    }
    batch(() => {
      setConnectPhase("");
      if (pendingInitialNowPlaying) {
        setNowPlaying(pendingInitialNowPlaying.now_playing);
        swapArtUrl(pendingInitialNowPlaying.art_url);
        pendingInitialNowPlaying = null;
      }
      setError(null);
      setStatus("playing");
    });
    startElapsedTicker();
    void ensureRadioListenSession();
    console.info("[radio] chunk playback started");
  };

  // ---- recovery state ---------------------------------------------------
  if (ms) {
    const sourceopenStartedAtMs = Date.now();
    setConnectPhase("opening media pipeline\u2026");
    console.info("[radio] waiting for MediaSource sourceopen event...");
    // ManagedMediaSource attached via srcObject firing sourceopen has NOT
    // been confirmed on a real device - a 10s bound turns a silent
    // permanent hang into a clear, diagnosable error instead of a stuck
    // "connecting" spinner with zero further log output.
    const sourceopenFired = await Promise.race([
      new Promise<boolean>((resolve) => {
        ms.addEventListener("sourceopen", () => resolve(true), { once: true });
      }),
      new Promise<boolean>((resolve) => {
        window.setTimeout(() => resolve(false), 10_000);
      }),
    ]);
    console.info(
      `[radio] sourceopen ${sourceopenFired ? "fired" : "TIMED OUT waiting"} after ${Date.now() - sourceopenStartedAtMs}ms (usingManagedMediaSource: ${usingManagedMediaSource})`
    );
    if (!sourceopenFired) {
      if (isActiveTune()) {
        batch(() => {
          setStatus("error");
          setError("MediaSource never opened (sourceopen timed out) - see console");
        });
      }
      cleanupFailedTune();
      throw new Error("radio tune aborted: MediaSource sourceopen never fired");
    }
    if (!isActiveTune()) {
      cleanupFailedTune();
      throw new RadioTuneSupersededError();
    }
    // NOTE: addSourceBuffer is deliberately NOT called here - it needs the
    // station's actual codec string, which only arrives via Hello (see
    // applyHello below, which creates `sb` the first time it runs).
  }

  // server-driven resync: when the broadcaster sends ControlMessage::Lag
  // we tear down the SourceBuffer + queue and discard chunks until we
  // see `seq >= resyncAtSeq && isInit`. tracks rapid-resync as a UX
  // signal — ≥3 lags in 60s flips status to "error" so the user sees a
  // reconnect prompt instead of silent stuttering.
  let resyncAtSeq: number | null = null;
  // set while waiting for the first init chunk of the track that
  // follows an admin skip (as opposed to a network-lag resync). lets
  // `onChunk` flip the status signal back to "playing" once the cut
  // actually lands, without touching the lag-rate bookkeeping below.
  let awaitingSkipResync = false;
  // muted (not paused) while a buffer is being torn down and re-filled -
  // right after an admin skip OR a lag resync (both now share the exact
  // same "flush, then re-buffer using the standard readiness/anchor
  // logic" path, per explicit user direction: a full stop + genuine
  // re-buffer is fine and expected, not something to race past with a
  // separate smaller/faster cushion). relying on the browser's own
  // stall behavior for "silence" while a SourceBuffer is nearly empty
  // and being rapidly appended to isn't actually clean - in practice it
  // can sound like stutter/glitching rather than true silence. muting
  // guarantees a clean gap regardless of what the decoder does under
  // the hood, independent of the volume-slider-controlled `.volume`
  // property. unmuted the moment `drain()`'s normal `seekedToLive` gate
  // is satisfied again - the SAME gate a fresh tune uses.
  // `REBUFFER_MUTE_MAX_MS` is purely a safety net in case that never
  // happens for some reason.
  let rebufferMuteActive = false;
  let rebufferMuteDeadlineMs = 0;
  const REBUFFER_MUTE_MAX_MS = 8000;
  const recentLags: number[] = [];
  const RAPID_LAG_THRESHOLD = 3;
  const RAPID_LAG_WINDOW_MS = 60_000;
  let lastResyncAtMs = 0;
  let pendingLagResyncSeq: number | null = null;
  const recentLagSignals: number[] = [];
  const LAG_SIGNAL_WINDOW_MS = 8_000;
  const RESYNC_SIGNALS_REQUIRED = stabilityMode() ? 3 : 2;
  const RESYNC_COOLDOWN_MS = stabilityMode() ? 8_000 : 5_000;
  // minimum amount of real buffered media before we start playback at
  // all - decoupled from WHERE we then seek to (see drain()'s anchor
  // logic below), but NOT a trivial number: since drain() seeks to
  // buffered `start` rather than a fixed distance from `end`, this
  // floor IS the actual cushion size in the common shallow-catchup case
  // (tuned in right as a track started, so there's little/no catchup
  // burst to seek deep into yet) - it's not just "have we waited long
  // enough," it's "how much margin does the listener get once playback
  // begins." an earlier version of this shrunk it to a flat 3000ms on
  // the theory that a deep catchup burst arrives fast regardless, which
  // is true for the DEEP case but starves the SHALLOW case of any real
  // margin - confirmed by a real increase in reported stalls,
  // disproportionately for video (heavier per-fragment payload, a
  // slower/riskier server-side encode - see broadcaster.rs's real-time-
  // factor diagnostic - makes video more exposed to a stall when started
  // with too little cushion). when catchup happens to be deep, this
  // floor is still crossed almost instantly by the unpaced burst - it
  // only sets a MINIMUM, it doesn't cap how much cushion is actually
  // used once crossed.
  const minReadyToStartMs = (): number => {
    const kind = pendingInitialNowPlaying?.now_playing.kind ?? nowPlaying()?.kind;
    if (kind === "video") return stabilityMode() ? 20000 : 16000;
    return stabilityMode() ? 16000 : 12000;
  };
  // stall recovery reuses whatever's ALREADY buffered as the lead -
  // reusing `buffer_seconds`/the broadcaster's own catchup ring rather
  // than inventing a separate reactive target (a previous version grew
  // a `liveEdgeBufferMs` value on every stall, up to a fixed ceiling -
  // this doubled up with the same "how much lead should exist" question
  // `buffer_seconds` already answers server-side, and its own recovery
  // math actively fought the "anchor to buffered start, let the gap
  // hold steady" design used everywhere else in this file). see
  // `runWatchdog`'s two recovery branches below, both of which now just
  // re-anchor to `sb.buffered.start(0)`.
  let stallCount = 0;
  // underruns at the live edge are handled by holding playback until a
  // real lead has rebuffered (see radioUnderrunPolicy.ts) instead of
  // resuming the instant each fragment lands - which, with a broadcaster
  // delivering below real time, was an endless "play 3s, stall 3s" loop.
  const underrunPolicy = new UnderrunRebufferPolicy();
  const deliveryRate = new DeliveryRateTracker();
  let underrunHoldCount = 0;
  const onStall = (e: Event) => {
    if (!isActiveTune()) return;
    // buffer state at the EXACT moment of the stall - distinguishes
    // "stalled because the buffer was genuinely thin" (aheadS near 0)
    // from "stalled for some other reason despite plenty being
    // buffered" (aheadS healthy) - the 30s session summary only shows
    // this averaged out, not at the instant it actually happened.
    const aheadS =
      sb && sb.buffered.length > 0
        ? sb.buffered.end(sb.buffered.length - 1) - audio.currentTime
        : null;
    // `stalled` just means "no network bytes for ~3s", which a paced live
    // stream does between fragments all the time - not a playback stall.
    if (isBenignStalledEvent(e.type, aheadS, audio.readyState)) return;
    if (
      e.type === "waiting" &&
      lastAppliedInit !== null &&
      sb &&
      !sb.updating &&
      queue.length === 0
    ) {
      const end = appendedChunks.trackEndAt(lastAppliedInit);
      // decoders can stop just shy of the final sample's timestamp.
      if (
        end !== null &&
        aheadS !== null &&
        aheadS >= 0 &&
        aheadS <= 0.05 &&
        Math.abs(audio.currentTime - end) <= 0.05
      ) {
        applyInterstitialAtEnd(lastAppliedInit);
      }
    }
    stallCount += 1;
    if (aheadS !== null && (minAheadS === null || aheadS < minAheadS)) {
      minAheadS = aheadS;
    }
    console.info(
      `[radio] stall #${stallCount} at t=${audio.currentTime.toFixed(2)}s, ` +
        `aheadS=${aheadS === null ? "n/a" : aheadS.toFixed(2)}, rebufferMuteActive=${rebufferMuteActive}, ` +
        `readyState=${audio.readyState} networkState=${audio.networkState} ` +
        `visibility=${typeof document !== "undefined" ? document.visibilityState : "n/a"} ` +
        `buffered=${sb ? describeBufferedRanges(sb.buffered) : "(no sb)"}`
    );
  };

  // ---- stall watchdog --------------------------------------------------
  // the media element can wedge at the end of a buffered range during a
  // track transition (admin skip, ffmpeg cold start): the playhead reaches
  // the old track's end just before the next track's chunks land, fires
  // `waiting`, and the browser doesn't always auto-resume across the
  // micro-gap once data arrives. this periodic check re-anchors the
  // playhead onto buffered media and re-arms play() in place, recovering
  // without a full re-tune (which would cause an audible dropout).
  let lastWatchdogTime = 0;
  let lastWatchdogProgressMs = Date.now();
  let watchdogTick: number | null = null;
  // real wall-clock time of the previous tick - the interval is 500ms,
  // but a backgrounded tab's timers can be throttled to a tiny fraction
  // of their normal rate (chrome's background-tab throttling can stretch
  // this to tens of seconds), which would masquerade as a huge, sudden
  // stall right when the tab is foregrounded again. logging the REAL gap
  // between ticks tells the two apart instead of guessing.
  let lastWatchdogWallClockMs = Date.now();
  const STALL_RECOVERY_AFTER_MS = 1000;
  // don't force a corrective seek into a buffer that's barely ahead of the
  // playhead (e.g. right after an admin skip resets the buffer) — landing
  // right on the bleeding edge just re-stalls within a fraction of a
  // second and repeats the seek every watchdog tick, which is audible as
  // a stutter. wait for a small real cushion instead; a moment of silence
  // while the buffer fills is preferable to a string of tiny seeks.
  const MIN_RESUME_AHEAD_S = 1.5;
  // how far past the wedge point to jump when data exists ahead but the
  // playhead isn't advancing (see the `end - t > 0.25` branch below) -
  // deliberately small so a recovery preserves nearly all of the
  // already-buffered cushion instead of throwing most of it away.
  const STALL_RECOVERY_NUDGE_S = 1;
  // a gap jump past this size gets a brief protective mute (see the
  // `gapDetected` branch below) - small in-range nudges never cross
  // this and are inaudible on their own.
  const GAP_JUMP_MUTE_THRESHOLD_S = 3;
  // short on purpose - just long enough to mask the decoder resync pop
  // from an abrupt seek, not a full rebuild's worth of rebuffering.
  const GAP_JUMP_MUTE_MS = 1200;
  // the control/chunk stream has gone completely silent (no chunk, hello,
  // meta, or heartbeat for CONNECTION_DEAD_AFTER_MS) - unlike a stall
  // (data is still coming, just the playhead is momentarily wedged), no
  // amount of local re-seeking will ever fix this: the remote is gone
  // (process restarted, network dropped, etc). reconnect the same way a
  // clean "goodbye" does, rather than let the stall watchdog below keep
  // re-anchoring into the same stale buffered span forever.
  const handleDeadConnection = () => {
    if (!activeSession) return;
    console.warn(
      `[radio] no data or heartbeat for over ${CONNECTION_DEAD_AFTER_MS}ms - ` +
        "connection appears dead, reconnecting"
    );
    const reconnectPeer = activeSession.peerAddr;
    const reconnectOpts: TuneOptions = {
      stationId: currentStationId() ?? expectedStationId ?? opts.stationId,
      stationName: activeSession.stationName ?? opts.stationName,
      isLocal: activeSession.isLocal ?? opts.isLocal,
      userInitiated: false,
      preservePlayback: true,
      autoReconnect: true,
      quotaRecoveryAttempted: opts.quotaRecoveryAttempted,
    };
    try {
      activeSession.leave();
    } catch (e) {
      console.warn("[radio] dead-connection leave threw:", e);
    }
    activeSession = null;
    guarded(() => {
      stopElapsedTicker();
      batch(() => {
        setStatus("connecting");
        setError(null);
      });
    });
    scheduleReconnect(reconnectPeer, reconnectOpts, "no data received");
  };
  // the playhead caught up to the live edge: pause (quietly - see the
  // "pause" listener's hold check) until the policy's target lead has
  // rebuffered, rather than resuming on every fragment that lands.
  const beginUnderrunHold = (t: number, aheadS: number) => {
    const ratio = deliveryRate.ratio();
    const hold = underrunPolicy.beginHold(Date.now(), ratio);
    underrunHoldCount += 1;
    console.info(
      `[radio] underrun at the live edge (t=${t.toFixed(2)}s, aheadS=${aheadS.toFixed(2)}): ` +
        `holding playback until ${hold.targetS.toFixed(1)}s is buffered ` +
        `(underrun #${hold.underrunNumber} recently, delivery ` +
        `${ratio === null ? "unknown" : `~${ratio.toFixed(2)}x`} real time)`
    );
    try {
      audio.pause();
    } catch (e) {
      console.warn("[radio] underrun hold pause failed:", e);
      underrunPolicy.endHold();
    }
  };
  const runWatchdog = () => {
    if (!isActiveTune()) return;
    const wallClockNow = Date.now();
    const tickDelayMs = wallClockNow - lastWatchdogWallClockMs;
    lastWatchdogWallClockMs = wallClockNow;
    // expected gap is 500ms (this interval's own period) - a wildly
    // larger gap means the interval itself was starved (most likely
    // background-tab timer throttling), not a real playback stall.
    if (tickDelayMs > 2_000) {
      console.warn(
        `[radio] watchdog tick delayed by ${tickDelayMs}ms (expected ~500ms) - ` +
          `likely a throttled/backgrounded tab, not a genuine playback stall`
      );
    }
    if (Date.now() - lastControlActivityAtMs > CONNECTION_DEAD_AFTER_MS) {
      handleDeadConnection();
      return;
    }
    if (useTimelineMode()) {
      if (
        lastAppliedInit !== null &&
        playerDuration() > 0 &&
        playerCurrentTime() >= playerDuration()
      ) {
        radioVideoProgress.markEnded(lastAppliedInit);
        applyInterstitialAtEnd(lastAppliedInit);
      }
      if (activeSession) {
        observeRadioVideoProgress(
          activeSession,
          lastAppliedInit,
          playerCurrentTime(),
          status() === "playing"
        );
      }
      return;
    }
    if (!sb) return;
    // apply every boundary the playhead has already reached, in order -
    // not just the first one - so a run of several short tracks (or a
    // burst that queued multiple transitions) doesn't skip straight to
    // the latest one without ever showing/recording the ones in between.
    while (
      pendingTrackBoundaries.length > 0 &&
      audio.currentTime >= pendingTrackBoundaries[0].boundaryTime &&
      appendedChunks.trackEndAt(pendingTrackBoundaries[0].seq) !== null &&
      !audio.paused
    ) {
      const boundary = pendingTrackBoundaries.shift()!;
      radioVideoProgress.markEnded(lastAppliedInit);
      applyPendingTrackMeta(boundary.data, boundary.seq);
    }
    if (lastAppliedInit !== null) {
      setTrackPositionMs(appendedChunks.trackPositionAt(lastAppliedInit, audio.currentTime) * 1000);
      const end = appendedChunks.trackEndAt(lastAppliedInit);
      if (end !== null && audio.currentTime >= end && !sb.updating && queue.length === 0) {
        applyInterstitialAtEnd(lastAppliedInit);
      }
    }
    if (activeSession) {
      observeRadioVideoProgress(
        activeSession,
        lastAppliedInit,
        trackPositionMs() / 1000,
        chunkPlayStarted && !audio.paused && status() === "playing"
      );
    }
    // primary unmute path is drain()'s `seekedToLive` gate (the same
    // one a fresh tune uses) - this is purely a safety net in case that
    // never fires for some reason.
    if (rebufferMuteActive && Date.now() >= rebufferMuteDeadlineMs) {
      audio.muted = false;
      rebufferMuteActive = false;
    }
    if (!chunkPlayStarted || chunkAutoplayBlocked) return;
    const now = Date.now();
    const t = audio.currentTime;
    const ranges = bufferedRangesOf(sb.buffered);
    if (ranges.length > 0) deliveryRate.record(now, ranges[ranges.length - 1][1]);
    const hold = underrunPolicy.hold;
    if (hold) {
      if (holdIsWaitingOnAGap(ranges, t)) {
        // lead can never build "ahead of the playhead" from here - drop
        // the hold and let the gap recovery below relocate the playhead
        // (it re-arms play() on its way out).
        underrunPolicy.endHold();
      } else {
        const aheadS = aheadOfPlayheadS(ranges, t);
        if (!underrunPolicy.shouldResume(aheadS, now)) return;
        console.info(
          `[radio] underrun hold over: ${aheadS.toFixed(1)}s buffered ` +
            `(target ${hold.targetS.toFixed(1)}s) after ${((now - hold.startedAtMs) / 1000).toFixed(1)}s, resuming`
        );
        underrunPolicy.endHold();
        lastWatchdogTime = t;
        lastWatchdogProgressMs = now;
        void audio.play().catch(() => {});
        return;
      }
    }
    if (t > lastWatchdogTime + 0.02) {
      lastWatchdogTime = t;
      lastWatchdogProgressMs = now;
      return;
    }
    if (now - lastWatchdogProgressMs < STALL_RECOVERY_AFTER_MS) return;
    if (sb.buffered.length === 0) {
      if (audio.paused) void audio.play().catch(() => {});
      return;
    }
    // `sb.buffered` can hold more than one disjoint range (a genuine
    // gap - e.g. quota-driven eviction, or a browser-internal eviction
    // ahead of what our own opportunistic trim above would ever do).
    // assuming a single start(0)/end(length-1) envelope silently
    // mistakes "there's a huge amount of buffer ahead" for cases where
    // the playhead actually sits in a SEPARATE, much smaller range with
    // a real gap before the next one - so find the range that actually
    // CONTAINS the playhead (if any) and reason from that, not the
    // overall envelope.
    let containingStart: number | null = null;
    let containingEnd: number | null = null;
    for (let i = 0; i < sb.buffered.length; i++) {
      const rs = sb.buffered.start(i);
      const re = sb.buffered.end(i);
      if (t >= rs - 0.05 && t <= re + 0.05) {
        containingStart = rs;
        containingEnd = re;
        break; // ranges are sorted + non-overlapping - first match wins
      }
    }
    // smallest range start reachable from here: past the containing
    // range's own end when one was found (a real stall ALWAYS happens at
    // or near the end of whatever range currently holds the playhead, so
    // searching from `t` itself would just re-find the containing range
    // via the epsilon tolerance above and never see the gap after it),
    // otherwise the nearest range at/after the playhead itself.
    const searchFrom = containingEnd ?? t;
    let nextRangeStart: number | null = null;
    for (let i = 0; i < sb.buffered.length; i++) {
      const rs = sb.buffered.start(i);
      if (rs > searchFrom + 0.1 && (nextRangeStart === null || rs < nextRangeStart)) {
        nextRangeStart = rs;
      }
    }
    let seekTarget: number | null = null;
    let gapDetected = false;
    if (containingStart === null || containingEnd === null) {
      // playhead isn't inside ANY buffered range - either stranded
      // entirely outside the buffered span (e.g. after a buffer
      // rebuild) or stuck in a real gap between two ranges. prefer the
      // next reachable range ahead of us (skips straight over the gap);
      // fall back to the very first range's start only if nothing
      // exists at/after the playhead.
      gapDetected = true;
      seekTarget = nextRangeStart ?? sb.buffered.start(0);
    } else if (containingEnd - t > 0.25) {
      // data exists ahead WITHIN THIS SAME RANGE but the playhead is
      // wedged (track-boundary gap); nudge just past the wedge instead
      // of jumping toward the live edge. previously this computed
      // `headroomS = min(liveEdgeBufferMs, aheadS / 2)` and seeked to
      // `end - headroomS` - since aheadS/2 is almost always the smaller
      // operand, every recovery threw away HALF of whatever cushion
      // already existed, no matter how large `liveEdgeBufferMs` had
      // grown - which made that reactive buffer-growth mechanism
      // completely inert: the target kept growing but recovery never
      // used more than a shrinking fraction of the thin margin already
      // on hand, producing a permanent, self-inflicted oscillation
      // around a razor-thin cushion. a small fixed forward nudge
      // escapes the wedge while preserving virtually all of the
      // existing buffered margin for continued playback.
      const aheadS = containingEnd - t;
      if (aheadS < MIN_RESUME_AHEAD_S) {
        // not enough of a real cushion to resume without immediately
        // re-stalling - this is an underrun at the live edge, not a wedge.
        if (nextRangeStart === null) beginUnderrunHold(t, aheadS);
        return;
      }
      seekTarget = Math.min(containingEnd, t + STALL_RECOVERY_NUDGE_S);
    } else if (nextRangeStart !== null) {
      // playhead is genuinely at (or a hair from) the end of its
      // containing range AND a separate, later range already exists -
      // a real gap sits immediately ahead, not just "caught up to
      // whatever's been buffered so far". this is the exact case a
      // fully-stranded playhead is treated as above; a playhead stuck
      // right at its own range's edge needs the identical treatment,
      // not silence, or it never recovers (this range's own `aheadS` is
      // ~0 forever - nudging within it can't ever produce progress).
      gapDetected = true;
      seekTarget = nextRangeStart;
    }
    // else: genuinely caught up to the live edge with nothing else
    // buffered anywhere yet - hold until a real lead has rebuffered.
    if (seekTarget === null) {
      beginUnderrunHold(t, containingEnd !== null ? containingEnd - t : 0);
      return;
    }
    if (seekTarget !== null && Math.abs(seekTarget - t) > 0.05) {
      // small ahead-of-playhead margin (within the CONTAINING range,
      // not the overall envelope) means the buffer had genuinely run
      // thin by the time recovery kicked in, not just that playback
      // hiccuped with plenty of data still on hand.
      console.info(
        `[radio] watchdog recovering stall: ${t.toFixed(2)}s -> ${seekTarget.toFixed(2)}s ` +
          `(gapDetected=${gapDetected}, containing=${containingStart !== null ? `${containingStart.toFixed(2)}-${containingEnd!.toFixed(2)}` : "none"}, ` +
          `buffered=${describeBufferedRanges(sb.buffered)}, ` +
          `visibility=${typeof document !== "undefined" ? document.visibilityState : "n/a"}, ` +
          `tickDelayMs=${now - lastWatchdogWallClockMs})`
      );
      // a large gap jump (e.g. a browser evicting a huge lead while
      // backgrounded) abruptly relocates the decoder mid-track - brief
      // muting masks the resulting pop/glitch instead of exposing it,
      // the same way a full rebuffer already does. small in-range
      // nudges are inaudible on their own and skip this.
      if (gapDetected && Math.abs(seekTarget - t) > GAP_JUMP_MUTE_THRESHOLD_S) {
        audio.muted = true;
        rebufferMuteActive = true;
        rebufferMuteDeadlineMs = Date.now() + GAP_JUMP_MUTE_MS;
      }
      try {
        audio.currentTime = seekTarget;
      } catch (e) {
        console.warn("[radio] watchdog seek failed:", e);
      }
      lastWatchdogProgressMs = now; // grace period after the seek
    }
    if (audio.paused) void audio.play().catch(() => {});
  };
  const startWatchdog = () => {
    if (watchdogTick !== null) return;
    lastWatchdogTime = audio.currentTime;
    lastWatchdogProgressMs = Date.now();
    lastWatchdogWallClockMs = Date.now();
    watchdogTick = window.setInterval(runWatchdog, 500);
  };
  const stopWatchdog = () => {
    if (watchdogTick !== null) {
      window.clearInterval(watchdogTick);
      watchdogTick = null;
    }
  };

  startWatchdog();
  if (ms) {
    audio.addEventListener("waiting", onStall);
    audio.addEventListener("stalled", onStall);
    audio.addEventListener("playing", () => {
      console.info("[radio] media element event: playing");
      // authoritative signal that playback actually started - see
      // markChunkPlaybackStarted's doc comment for why this can't just
      // rely on the `.play()` promise resolving. deferred a microtask:
      // this native event can fire SYNCHRONOUSLY as a side effect of a
      // solid-driven DOM mutation (e.g. the video mini player's
      // `appendChild` re-parenting an already-playing MediaSource-backed
      // element), which reenters solid's own update loop mid-flight and
      // corrupts its owner-cleanup bookkeeping (`cleanNode`/
      // `node.owned[i]`/"Cannot read properties of null (reading '1')").
      // hopping through a microtask guarantees this signal write always
      // starts a fresh, top-level solid update instead of nesting inside
      // one that's still running.
      queueMicrotask(() => markChunkPlaybackStarted());
    });
    audio.addEventListener("pause", () => {
      console.info("[radio] media element event: pause");
      // our own underrun hold (see runWatchdog) - not an external pause.
      if (underrunPolicy.hold) return;
      // a genuine external pause (e.g. the native fullscreen video
      // overlay's own pause button, which calls `.pause()` on this
      // element directly - entirely bypassing radioPause()/the OS media
      // session action handler) leaves this tune attempt marked active,
      // so without this the stall watchdog below sees `audio.paused` and
      // force-resumes playback within ~1s - exactly the "pauses for a
      // moment then keeps playing" symptom. `isActiveTune()` already
      // goes false before OUR OWN teardown path reaches its own
      // `audio.pause()` call (see radioPause()/leaveRadio()), so it
      // stays a safe way to tell "we did this" from "something external
      // paused the element out from under us" apart.
      if (isActiveTune()) {
        radioPause();
      }
    });
    audio.addEventListener("error", () => {
      const mediaError = audio.error;
      console.warn(
        "[radio] media element error:",
        mediaError
          ? {
              code: mediaError.code,
              message: mediaError.message,
            }
          : "unknown"
      );
    });
  }

  /** reset `sb` in place: clear whatever media it has buffered and
   * rewind its sequence-mode timeline so the next appended segment
   * starts a fresh group, without ever recreating the SourceBuffer
   * object itself. shared by lag-resync and admin-skip flush — both
   * need a clean slate gated on the next init chunk arriving.
   *
   * deliberately does NOT call `removeSourceBuffer`/`addSourceBuffer`:
   * MediaSource enforces a small hard cap on how many SourceBuffer
   * objects it will ever create over its lifetime, so a long session
   * with repeated lag/skip resyncs eventually throws
   * `QuotaExceededError` on `addSourceBuffer` if we recreate one every
   * time. setting `timestampOffset` is the spec-sanctioned way to
   * restart a "sequence" mode SourceBuffer's timeline in place. */
  const rebuildSourceBuffer = () => {
    appendedChunks.clear();
    initChunkBoundaries.clear();
    pendingInterstitials.clear();
    setTrackPositionMs(0);
    appendingInitSeq = null;
    pendingGrowthMeasurement = null;
    // the buffered timeline is being torn down/reset, so every stored
    // boundary position no longer means anything - apply whatever "now
    // playing" swaps were waiting on them now, in order, rather than
    // losing them.
    while (pendingTrackBoundaries.length > 0) {
      const boundary = pendingTrackBoundaries.shift()!;
      applyPendingTrackMeta(boundary.data, boundary.seq);
    }
    if (!ms) return;
    if (!sb) {
      // only reached if the very first addSourceBuffer (during tune
      // bootstrap) never happened — fall back to creating one.
      try {
        sb = ms.addSourceBuffer(helloCodec ?? MSE_CODEC);
        sb.mode = "sequence";
        sb.addEventListener("updateend", drain);
      } catch (e) {
        console.error("[radio] addSourceBuffer fallback failed:", e);
        batch(() => {
          setStatus("error");
          setError("media source rebuild failed; please reconnect");
        });
      }
      return;
    }
    try {
      if (sb.updating) {
        try {
          sb.abort();
        } catch {
          // best effort
        }
      }
      // signal a new coded frame group starting at 0; must happen while
      // not updating (abort() above guarantees that).
      sb.timestampOffset = 0;
      if (sb.buffered.length > 0) {
        sb.remove(0, sb.buffered.end(sb.buffered.length - 1));
      }
      // the buffered timeline just restarted at 0, but the media
      // element's playhead is left wherever the outgoing track's
      // playback was (e.g. 40+ seconds in) — stranding it far outside
      // the fresh (empty) buffered range. left alone, this isn't
      // noticed until the watchdog's stall-recovery timeout fires and
      // has to do a large corrective jump; resetting it immediately
      // means the very first append lands the playhead in-range from
      // the start.
      audio.currentTime = 0;
      // the stall watchdog's progress tracker (`lastWatchdogTime`)
      // otherwise keeps comparing against the OUTGOING track's high
      // playhead value (e.g. 40+ seconds) — since the fresh playhead at
      // 0 will stay below that stale value for a long time, the "did we
      // make progress" check never re-arms, so every tick falls through
      // to the stall-recovery seek logic and re-seeks on every single
      // 500ms tick for as long as `end - t > 0.25` holds true (which is
      // most of the post-skip refill window). that's an unintentional
      // fast-forward through the freshly-buffered cushion — confirmed
      // by the logs showing seeks firing every 1-2 watchdog ticks right
      // after a skip. resetting the tracker here lets it correctly see
      // real (small, steady) progress again from the new position.
      lastWatchdogTime = 0;
      lastWatchdogProgressMs = Date.now();
    } catch (e) {
      console.error("[radio] SourceBuffer reset failed:", e);
      batch(() => {
        setStatus("error");
        setError("media source reset failed; please reconnect");
      });
    }
  };

  /** rebuild the SourceBuffer fresh — used after a Lag notice. */
  const resetSourceBuffer = (resyncSeq: number) => {
    if (!isActiveTune() || !ms) return;
    console.warn(`[radio] lag — resyncing at seq ${resyncSeq}`);
    resyncCount += 1;
    sourceBufferResetCount += 1;
    lastResyncAtMs = Date.now();
    resyncAtSeq = resyncSeq;
    queue.length = 0;
    seekedToLive = false;
    // same reasoning as flushForAdminSkip: a lag resync tears down and
    // re-fills the buffer from empty too, so it gets the identical
    // quiet-rebuffer treatment (mute now, unmute via drain()'s
    // seekedToLive gate) rather than letting the reset itself glitch
    // audibly - seekedToLive=false already makes drain() re-anchor to
    // whatever's freshly buffered once it arrives, no separate target
    // to reset here.
    audio.muted = true;
    rebufferMuteActive = true;
    rebufferMuteDeadlineMs = Date.now() + REBUFFER_MUTE_MAX_MS;
    rebuildSourceBuffer();
    // record + count this resync. when we churn faster than the user's
    // patience, surface as an error so they can take action.
    const now = Date.now();
    recentLags.push(now);
    while (recentLags.length > 0 && now - recentLags[0] > RAPID_LAG_WINDOW_MS) {
      recentLags.shift();
    }
    if (recentLags.length >= RAPID_LAG_THRESHOLD) {
      // if we have a timeline snapshot, switch to timeline/queue mode so
      // the listener keeps hearing music instead of seeing an error.
      // (poor network → prefer queue mode over repeated resync loops)
      if (timelineSnapshot() !== null && !useTimelineMode()) {
        console.info(
          `[radio] ${recentLags.length} resyncs in the last minute — falling back to timeline/queue mode`
        );
        setUseTimelineMode(true);
        // don't set error state; the queue adapter will take over.
      } else {
        batch(() => {
          setStatus("error");
          setError(`connection unstable — ${recentLags.length} resyncs in the last minute`);
        });
      }
    }
  };

  /** flush buffered audio the instant an admin skip is accepted, so the
   * outgoing track's already-buffered tail is silenced instead of
   * playing out. reuses the same teardown/rebuild + resync-gate
   * machinery as a lag resync, but skips the lag-rate bookkeeping (an
   * admin skip is intentional, not a sign of a flaky connection) and
   * surfaces a "connecting" status so the player bar shows a visible
   * transition until the next track's init chunk lands. */
  const flushForAdminSkip = () => {
    if (!isActiveTune()) return;
    pendingMeta.clear();
    pendingInterstitials.clear();
    pendingTrackBoundaries = [];
    pendingInitialNowPlaying = null;
    batch(() => {
      setNowPlaying(null);
      swapArtUrl(null);
      setTrackPositionMs(0);
      setTimelineSnapshot((previous) => previous ? {
        ...previous,
        timeline_seq: previous.timeline_seq + 1,
        current: null,
        upcoming: [],
      } : null);
    });
    if (!ms) return;
    console.info("[radio] admin skip accepted — flushing buffered audio for a silent cut");
    sourceBufferResetCount += 1;
    queue.length = 0;
    seekedToLive = false;
    awaitingSkipResync = true;
    resyncAtSeq = (lastAppliedInit ?? -1) + 1;
    // a fresh (empty) buffer follows this flush - a full stop + genuine
    // re-buffer here is expected and fine (per explicit user direction).
    // `seekedToLive = false` above already makes drain() re-anchor to
    // whatever's freshly buffered once it arrives, same as any other
    // fresh tune/resync - no separate target to reset here.
    // mute rather than pause: keeps the media element's playback state
    // machine (and the browser's own auto-resume-on-data behavior) alone,
    // it just silences whatever it produces until drain()'s normal
    // seekedToLive gate is satisfied again - the SAME gate a fresh tune
    // uses, not a separate faster/smaller one.
    audio.muted = true;
    rebufferMuteActive = true;
    rebufferMuteDeadlineMs = Date.now() + REBUFFER_MUTE_MAX_MS;
    rebuildSourceBuffer();
    guarded(() => {
      batch(() => {
        setStatus("connecting");
        setError(null);
      });
    });
  };

  const applyControlSpecial = (msg: { type?: unknown }): boolean => {
    if (!isActiveTune()) return true;
    if (typeof msg.type !== "string") return false;
    if (msg.type === "lag") {
      const at = (msg as { resync_at_seq?: unknown }).resync_at_seq;
      if (typeof at === "number") {
        if (pendingLagResyncSeq === null || at > pendingLagResyncSeq) {
          pendingLagResyncSeq = at;
        }
        const now = Date.now();
        recentLagSignals.push(now);
        while (recentLagSignals.length > 0 && now - recentLagSignals[0] > LAG_SIGNAL_WINDOW_MS) {
          recentLagSignals.shift();
        }
        if (now - lastResyncAtMs < RESYNC_COOLDOWN_MS) {
          console.info(
            `[radio] lag signal in cooldown (${now - lastResyncAtMs}ms < ${RESYNC_COOLDOWN_MS}ms); deferring resync`
          );
        } else if (recentLagSignals.length >= RESYNC_SIGNALS_REQUIRED) {
          resetSourceBuffer(pendingLagResyncSeq ?? at);
          pendingLagResyncSeq = null;
          recentLagSignals.length = 0;
        } else {
          console.info(
            `[radio] lag signal buffered (${recentLagSignals.length}/${RESYNC_SIGNALS_REQUIRED})`
          );
        }
      }
      return true;
    }
    if (msg.type === "skip") {
      // admin skip accepted server-side, before the next track's init
      // chunk even exists — flush now so the outgoing track's buffered
      // tail doesn't play out instead of going silent.
      flushForAdminSkip();
      return true;
    }
    if (msg.type === "warmup") {
      // only meaningful while first tuning in - a running session also
      // sees these at every track boundary, where they'd just be noise.
      const percent = (msg as { percent?: unknown }).percent;
      lastWarmupAtMs = Date.now();
      if (status() === "connecting" && !sawFirstChunk && typeof percent === "number") {
        setConnectPhase(percent > 0 ? `station warming up ${percent}%` : "station preparing stream\u2026");
      }
      return true;
    }
    if (msg.type === "chunk_ready") {
      const beat = msg as { listener_count?: unknown };
      if (typeof beat.listener_count === "number") {
        setListenerCount(beat.listener_count);
      }
      // heartbeat — future: compare seq to lastSeenSeq for hung stream
      // detection. for now it also refreshes listener_count.
      return true;
    }
    if (msg.type === "goodbye") {
      const bye = msg as { reason?: unknown };
      const reason =
        typeof bye.reason === "string" && bye.reason.trim().length > 0
          ? bye.reason
          : "radio session ended";

      // reconnect in the background rather than a full teardown (which
      // would revoke object urls / reset the displayed station+track and
      // cut off playback immediately) - same recovery path for both
      // timeline/queue mode and chunk/MSE mode (see the dead-connection
      // watchdog below, which reaches the same reconnect call when the
      // remote disappears WITHOUT ever getting to send "goodbye").
      const reconnectPeer = activeSession?.peerAddr ?? currentPeerAddr();
      const reconnectOpts: TuneOptions = {
        stationId: currentStationId() ?? expectedStationId ?? opts.stationId,
        stationName: activeSession?.stationName ?? opts.stationName,
        isLocal: activeSession?.isLocal ?? opts.isLocal,
        userInitiated: false,
        preservePlayback: true,
        autoReconnect: true,
        quotaRecoveryAttempted: opts.quotaRecoveryAttempted,
      };

      if (activeSession) {
        try {
          activeSession.leave();
        } catch (e) {
          console.warn("[radio] goodbye leave threw:", e);
        }
        activeSession = null;
      }

      guarded(() => {
        stopElapsedTicker();
        batch(() => {
          setStatus("connecting");
          setError(null);
        });
      });

      if (reconnectPeer) {
        scheduleReconnect(reconnectPeer, reconnectOpts, reason);
      } else {
        guarded(() => {
          batch(() => {
            setStatus("error");
            setError(reason);
          });
        });
      }
      return true;
    }
    if (msg.type === "timeline") {
      const snapshot = coerceTimelineSnapshot(msg);
      if (snapshot) {
        if (expectedStationId && snapshot.station_id !== expectedStationId) {
          console.error(
            `[radio] station mismatch: expected ${expectedStationId}, got timeline for ${snapshot.station_id}`
          );
          leaveRadio();
          guarded(() => {
            batch(() => {
              setStatus("error");
              setError(
                `station mismatch: expected ${expectedStationId}, got ${snapshot.station_id}`
              );
            });
          });
          return true;
        }
        if (!currentStationId()) {
          setCurrentStationId(snapshot.station_id);
        }
        console.info(
          "[radio] timeline snapshot received — seq:",
          snapshot.timeline_seq,
          "current:",
          snapshot.current?.song_id ?? "null",
          "upcoming:",
          snapshot.upcoming.length
        );
        setTimelineSnapshot(snapshot);
      } else {
        console.warn("[radio] timeline message failed to parse:", msg);
      }
      return true;
    }
    return false;
  };

  // ---- meta latching ---------------------------------------------------
  // pendingMeta keyed by init_seq; applied when the matching init chunk
  // is appended. avoids the ~12s drift between control-stream meta and
  // audio actually crossing into the new track.
  const pendingMeta = new Map<
    number,
    {
      now_playing: PublicNowPlaying;
      art_url: string | null;
      raw_art: { mime: string; data: string } | null;
      listener_count: number;
    }
  >();
  const pendingInterstitials = new Map<
    number,
    {
      now_playing: PublicNowPlaying;
      art_url: string | null;
      listener_count: number;
    }
  >();
  const applyInterstitialAtEnd = (seq: number) => {
    const data = pendingInterstitials.get(seq);
    if (!data) return;
    pendingInterstitials.delete(seq);
    // the outgoing media really played out - not a skip or retune.
    radioVideoProgress.markEnded(seq);
    batch(() => {
      setNowPlaying(data.now_playing);
      swapArtUrl(data.art_url);
      setListenerCount(data.listener_count);
    });
  };
  // records every init chunk's own append-time boundary position, keyed
  // by seq, REGARDLESS of whether `pendingMeta` already has a matching
  // entry - meta and chunks arrive on separate channels/tasks with no
  // cross-channel ordering guarantee (confirmed: the server sends meta
  // before its chunk, but the two are consumed by independent tokio
  // tasks on the client's transport, so either can win the race). when
  // the CHUNK wins (drains before its own meta arrives), the original
  // design - `pendingMeta` checked only once, at that exact drain() call
  // - silently and PERMANENTLY lost that track's metadata forever, since
  // no future chunk would ever carry the same seq again. `applyMeta`
  // consults this map when meta shows up "late" (after its chunk already
  // drained) instead of uselessly storing into `pendingMeta`, where
  // nothing would ever match it. bounded the same way `pendingMeta` is.
  const initChunkBoundaries = new Map<number, number>();
  // most recent init_seq whose media the playhead has actually reached.
  let lastAppliedInit: number | null = null;
  // an init chunk configures the stream but contains no playable media.
  let sawFirstChunk = false;
  let sawFirstMediaChunk = false;
  // last time the station reported warm-up progress (0 = never).
  let lastWarmupAtMs = 0;
  // the init chunk landing over the network says nothing about when the
  // listener actually *hears* that track — the SourceBuffer can still
  // hold many seconds of the outgoing track's tail waiting to play out.
  // `pendingTrackBoundaries` records where in the buffered timeline each
  // new track's audio actually begins, so the visible "now playing" swap
  // can wait for the playhead to really get there instead of jumping the
  // instant the bytes arrive. a QUEUE (not a single slot): two track
  // transitions can land before the playhead reaches the first one (e.g.
  // several short tracks, or a burst of catchup chunks) - a single
  // nullable slot would silently drop every boundary but the last one,
  // which is exactly what "now playing gets off at track start/end"
  // symptoms traced back to.
  let pendingTrackBoundaries: {
    seq: number;
    boundaryTime: number;
    data: {
      now_playing: PublicNowPlaying;
      art_url: string | null;
      raw_art: { mime: string; data: string } | null;
      listener_count: number;
    };
  }[] = [];
  // hello's now_playing reflects whatever the broadcaster considers
  // "current" the instant the listener subscribes — but a new listener
  // still has to drain however much catchup audio the broadcaster sent
  // before its own live-edge seek (see drain()'s seekedToLive) lands on
  // an actual starting position. stash it here and apply it once real
  // chunk playback actually begins instead of the moment the handshake
  // completed, so the UI doesn't show a track the listener won't
  // actually hear first.
  let pendingInitialNowPlaying: {
    now_playing: PublicNowPlaying;
    art_url: string | null;
  } | null = null;

  const applyPendingTrackMeta = (
    data: {
      now_playing: PublicNowPlaying;
      art_url: string | null;
      raw_art: { mime: string; data: string } | null;
      listener_count: number;
    },
    seq: number
  ) => {
    // this is the moment the track actually becomes audible (either
    // applied immediately by drain() when there was nothing buffered
    // yet, or once the watchdog's boundary-crossing loop confirms the
    // playhead reached it) - `lastAppliedInit` must track THIS moment,
    // not chunk arrival, or a same-track control message arriving
    // shortly after the chunk (before the playhead gets there) reads as
    // "for the current track" and jumps the visible now-playing early.
    lastAppliedInit = seq;
    pendingInitialNowPlaying = null;
    setTrackPositionMs(appendedChunks.trackPositionAt(seq, audio.currentTime) * 1000);
    setNowPlaying(data.now_playing);
    swapArtUrl(data.art_url ?? null);
    setListenerCount(data.listener_count);
    if (!useTimelineMode()) {
      recordCurrentRadioTrackHistory({
        songId: data.now_playing.song_id?.trim() || null,
        kind: data.now_playing.kind === "video" ? "video" : "song",
        title: data.now_playing.title,
        artist: data.now_playing.artist ?? null,
        album: data.now_playing.album ?? null,
        durationMs: data.now_playing.duration_ms ?? null,
        artBlobId: data.now_playing.art_blob_id ?? null,
        artThumb: data.raw_art,
        historyKey: `init:${seq}`,
      });
    }
  };

  const applyHello = (helloJson: string) => {
    if (!isActiveTune()) return;
    markControlActivity();
    try {
      const msg = JSON.parse(helloJson);
      // the station's real codec only arrives here - addSourceBuffer must
      // use it (a video station's codec differs from the audio-only
      // MSE_CODEC fallback), not the hardcoded constant.
      if (ms && !sb) {
        const codec =
          typeof msg?.codec === "string" && msg.codec.trim() ? msg.codec.trim() : MSE_CODEC;
        helloCodec = codec;
        setNegotiatedCodec(codec);
        try {
          sb = ms.addSourceBuffer(codec);
          // sequence mode rewrites segment timestamps so cross-track +
          // catchup chunks form a single contiguous buffered range.
          sb.mode = "sequence";
          sb.addEventListener("updateend", drain);
        } catch (e) {
          console.error(`[radio] addSourceBuffer(${codec}) failed:`, e);
          batch(() => {
            setStatus("error");
            setError(`unsupported codec: ${codec}`);
          });
          return;
        }
      }
      if (msg?.now_playing) {
        const helloStationId =
          typeof msg.now_playing.station_id === "string" &&
          msg.now_playing.station_id.trim().length > 0
            ? msg.now_playing.station_id.trim()
            : null;
        if (expectedStationId && helloStationId && helloStationId !== expectedStationId) {
          console.error(
            `[radio] station mismatch: expected ${expectedStationId}, got hello for ${helloStationId}`
          );
          leaveRadio();
          guarded(() => {
            batch(() => {
              setStatus("error");
              setError(`station mismatch: expected ${expectedStationId}, got ${helloStationId}`);
            });
          });
          return;
        }
        if (!currentStationId() && helloStationId) {
          setCurrentStationId(helloStationId);
        }
        const np = coerceNowPlaying(msg.now_playing);
        if (np) {
          if (useTimelineMode() || msg?.broadcaster_timeline_only === true) {
            // no buffered-timeline / live-edge-seek concept in queue
            // mode — apply right away. (broadcaster_timeline_only is
            // read here since the mode-switch below happens after this
            // block runs.)
            setNowPlaying(np);
            swapArtUrl(resolveArtUrl(msg.now_playing));
          } else {
            pendingInitialNowPlaying = {
              now_playing: np,
              art_url: resolveArtUrl(msg.now_playing),
            };
          }
          synthesizeTimelineFromNowPlaying(np, "hello");
        }
      }
      if (typeof msg?.listener_count === "number") {
        setListenerCount(msg.listener_count);
      }
      batch(() => {
        setModeCapabilities(coerceModeCapabilities(msg?.radio_mode_capabilities));
        setTimelineSeedActive(msg?.timeline_seed_active === true);
      });
      // broadcaster-forced timeline-only: server told us not to expect an
      // audio uni stream regardless of our own MSE capability.
      if (msg?.broadcaster_timeline_only === true) {
        if (!useTimelineMode()) {
          console.info("[radio] broadcaster_timeline_only: switching to timeline/queue mode");
          setUseTimelineMode(true);
        }
      }
      // seed the latch from the hello so any interstitial meta (init_seq
      // matching the current track) applies immediately even if it
      // arrives before the next chunk.
      if (typeof msg?.init_seq === "number") {
        lastAppliedInit = msg.init_seq;
      }
      const capabilities = coerceModeCapabilities(msg?.radio_mode_capabilities);
      const timelineModeActive = useTimelineMode() || msg?.broadcaster_timeline_only === true;
      console.info(
        "[radio] hello mode handshake:",
        JSON.stringify({
          use_timeline_mode: useTimelineMode(),
          broadcaster_timeline_only: msg?.broadcaster_timeline_only === true,
          capabilities,
          timeline_mode_active: timelineModeActive,
          init_seq: typeof msg?.init_seq === "number" ? msg.init_seq : null,
        })
      );
      if (timelineModeActive) {
        // wait for queue adapter playSong() success before reporting
        // "playing"; this avoids false-playing UI with silent audio.
        stopElapsedTicker();
        setStatus("connecting");
      } else {
        // chunk mode should only flip to "playing" after first media
        // bytes arrive. until then, keep the UI in a truthful connecting
        // state.
        stopElapsedTicker();
        setStatus("connecting");
      }
      // an idle station has to pick + encode a track before any media
      // exists (warm-up progress follows); a live one sends media now.
      const joiningLive =
        typeof msg?.current_track_elapsed_ms === "number" && msg.current_track_elapsed_ms > 0;
      setConnectPhase(
        joiningLive
          ? "connected \u2013 joining live\u2026"
          : "connected \u2013 station starting\u2026"
      );
      // periodic session-summary logging - flip RADIO_DIAGNOSTICS_ENABLED
      // to true when actively chasing a buffering issue; noisy in normal
      // use, so off by default (a `const` here, not a commented-out call,
      // so it stays referenced and doesn't trip noUnusedLocals).
      if (RADIO_DIAGNOSTICS_ENABLED) startDiagnostics();
    } catch (e) {
      console.warn("[radio] hello parse failed:", e);
    }
  };

  const applyMeta = (metaJson: string) => {
    if (!isActiveTune()) return;
    markControlActivity();
    try {
      const msg = JSON.parse(metaJson);
      // dispatch lag / chunk_ready first — these are not metadata
      // updates, they're recovery / heartbeat signals routed through
      // the same json callback.
      if (applyControlSpecial(msg)) return;
      // anything else that isn't a meta update is a message type this
      // build doesn't know yet (a newer server's addition) - ignore it.
      if (typeof msg?.type === "string" && msg.type !== "meta") return;
      const initSeq = msg?.init_seq;
      const np = coerceNowPlaying(msg?.now_playing);
      // the encoder can finish well ahead of the listener's buffered tail.
      // a banner belongs after that tail, never at control-message arrival.
      if (
        np &&
        !np.song_id?.trim() &&
        (nowPlaying()?.song_id?.trim() || pendingInitialNowPlaying?.now_playing.song_id?.trim())
      ) {
        const seq = typeof initSeq === "number" ? initSeq : lastAppliedInit;
        if (seq !== null) {
          pendingInterstitials.set(seq, {
            now_playing: np,
            art_url: resolveArtUrl(msg.now_playing),
            listener_count: msg.listener_count ?? listenerCount(),
          });
          if (pendingInterstitials.size > 50) {
            const oldest = pendingInterstitials.keys().next().value;
            if (oldest !== undefined) pendingInterstitials.delete(oldest);
          }
        }
        if (typeof msg?.listener_count === "number") setListenerCount(msg.listener_count);
        return;
      }
      // cold-start / fresh-join special case: the very first real meta
      // for a session can carry an init_seq that doesn't line up with
      // the init chunk's own seq number the client actually received
      // (hello's snapshot init_seq vs. this control message's init_seq
      // come from different counters at join time), so the normal
      // init_seq bookkeeping below (pendingMeta / "already applied")
      // never matches it and it would otherwise sit unapplied forever
      // — leaving the hello placeholder ("waiting for listeners…")
      // displayed indefinitely. as long as nothing real has been shown
      // yet this tune-in, any valid now_playing here is strictly better
      // than that placeholder, so apply it immediately and skip the
      // init_seq matching entirely.
      if (pendingInitialNowPlaying && np) {
        pendingInitialNowPlaying = null;
        setNowPlaying(np);
        synthesizeTimelineFromNowPlaying(np, "meta");
        swapArtUrl(resolveArtUrl(msg.now_playing));
        if (typeof msg?.listener_count === "number") {
          setListenerCount(msg.listener_count);
        }
        if (typeof initSeq === "number") {
          lastAppliedInit = initSeq;
        }
        return;
      }
      if (typeof initSeq === "number" && np) {
        const previousSongId = nowPlaying()?.song_id?.trim() || null;
        // timeline/queue mode has no init-chunk boundary to latch on,
        // so apply metadata updates immediately.
        if (useTimelineMode()) {
          pendingInitialNowPlaying = null;
          setNowPlaying(np);
          synthesizeTimelineFromNowPlaying(np, "meta");
          swapArtUrl(resolveArtUrl(msg.now_playing));
          if (typeof msg?.listener_count === "number") {
            setListenerCount(msg.listener_count);
          }
          lastAppliedInit = initSeq;
          return;
        }
        // decide immediate-apply vs defer using the DATA itself (song_id)
        // rather than the `initSeq <= lastAppliedInit` numbering - that
        // numeric comparison proved unreliable once gap-recovery seeks
        // (see docs/radio-buffering-retune-plan.md) can cross several
        // queued `pendingTrackBoundaries` in a single watchdog tick:
        // `lastAppliedInit` can land ahead of where audio has genuinely
        // reached, which previously caused a real, different track's
        // announcement to either get silently dropped forever (an
        // earlier bug) or applied far too early (this fix's own first,
        // now-reverted attempt), depending on which side of that race
        // won. interstitials while a real track is playing were deferred
        // above; only that track's own refresh can apply immediately.
        const incomingSongId = np.song_id?.trim() || null;
        if (!incomingSongId || (incomingSongId === previousSongId && initSeq === lastAppliedInit)) {
          // interstitial placeholder, or a refresh (art/listener_count)
          // for the track already showing - nothing the listener hasn't
          // already been told about changes here, safe to apply now.
          pendingInitialNowPlaying = null;
          setNowPlaying(np);
          synthesizeTimelineFromNowPlaying(np, "meta");
          swapArtUrl(resolveArtUrl(msg.now_playing));
          if (typeof msg?.listener_count === "number") {
            setListenerCount(msg.listener_count);
          }
          maybeRecordImmediateMetaHistory(np, previousSongId, initSeq, msg.now_playing);
        } else {
          // a genuinely different, not-yet-shown track. meta and chunks
          // arrive via separate channels/tasks with no ordering
          // guarantee between them - if this track's own init chunk
          // already drained before this meta arrived, `pendingMeta`
          // would never get matched again (drain()'s lookup is a
          // one-shot check made exactly once, at append time) and this
          // update would be lost forever. `initChunkBoundaries` records
          // every drained init chunk's boundary independent of whether
          // metadata for it existed yet, so a late-arriving meta can
          // still find where to attach instead of silently vanishing.
          const recordedBoundary = initChunkBoundaries.get(initSeq);
          if (recordedBoundary !== undefined) {
            initChunkBoundaries.delete(initSeq);
            const data = {
              now_playing: np,
              art_url: resolveArtUrl(msg.now_playing),
              raw_art: rawArtMetaFrom(msg.now_playing),
              listener_count: msg.listener_count ?? listenerCount(),
            };
            if (useTimelineMode() || !sb || sb.buffered.length === 0) {
              applyPendingTrackMeta(data, initSeq);
            } else {
              pendingTrackBoundaries.push({ seq: initSeq, boundaryTime: recordedBoundary, data });
            }
          } else {
            // normal case: the chunk hasn't arrived/drained yet - defer
            // to drain()/pendingTrackBoundaries so the swap waits for the
            // playhead to actually reach it.
            pendingMeta.set(initSeq, {
              now_playing: np,
              art_url: resolveArtUrl(msg.now_playing),
              raw_art: rawArtMetaFrom(msg.now_playing),
              listener_count: msg.listener_count ?? listenerCount(),
            });
            // bound growth: an entry only ever lingers unconsumed when
            // the corresponding chunk never actually shows up with this
            // exact seq (shouldn't normally happen, but not worth an
            // unbounded map over a very long session).
            if (pendingMeta.size > 50) {
              const oldestKey = pendingMeta.keys().next().value;
              if (oldestKey !== undefined) pendingMeta.delete(oldestKey);
            }
          }
        }
      } else if (np) {
        const previousSongId = nowPlaying()?.song_id?.trim() || null;
        // protocol drift: no init_seq → apply right away.
        pendingInitialNowPlaying = null;
        setNowPlaying(np);
        synthesizeTimelineFromNowPlaying(np, "meta");
        swapArtUrl(resolveArtUrl(msg.now_playing));
        if (typeof msg?.listener_count === "number") {
          setListenerCount(msg.listener_count);
        }
        maybeRecordImmediateMetaHistory(np, previousSongId, null, msg.now_playing);
      }
    } catch (e) {
      console.warn("[radio] meta parse failed:", e);
    }
  };

  const onChunk = (seq: number, isInit: boolean, bytes: Uint8Array) => {
    if (!isActiveTune() || !ms) return;
    markControlActivity();
    if (!sawFirstChunk) {
      sawFirstChunk = true;
      const media = radioHasVideoCapability() ? "video" : "audio";
      setConnectPhase(isInit ? `waiting for ${media} data\u2026` : `receiving ${media}\u2026`);
      if (!useTimelineMode() && !isInit) {
        tryStartChunkPlayback("first chunk");
      }
      console.info(
        `[radio] first chunk received (seq=${seq}, init=${isInit}, bytes=${bytes.byteLength})`
      );
    }
    if (!isInit && !sawFirstMediaChunk) {
      sawFirstMediaChunk = true;
      if (status() === "connecting") {
        setConnectPhase(`receiving ${radioHasVideoCapability() ? "video" : "audio"}\u2026`);
      }
    }
    const now = Date.now();
    const chunkGapMs = lastChunkAtMs !== null ? now - lastChunkAtMs : null;
    if (chunkGapMs !== null) {
      pushChunkGapSample(Math.max(0, chunkGapMs));
    }
    lastChunkAtMs = now;
    // post-Lag / post-skip: discard everything until we see the init
    // chunk the broadcaster told us (lag) or that we're waiting for
    // (admin skip) to resync on.
    if (resyncAtSeq !== null) {
      if (!isInit || seq < resyncAtSeq) {
        return;
      }
      resyncAtSeq = null;
      if (awaitingSkipResync) {
        awaitingSkipResync = false;
        guarded(() => {
          batch(() => {
            setStatus("playing");
            setError(null);
          });
        });
      }
    }
    // pendingMeta lookup + track-boundary scheduling now happens in
    // drain(), right before this exact chunk is actually appended - see
    // its doc comment for why that timing matters (arrival-time here can
    // have other not-yet-appended chunks still queued ahead of it).
    // NOTE: `lastAppliedInit` is deliberately NOT bumped here on chunk
    // arrival - it must only advance once this track's metadata is
    // actually applied (see applyPendingTrackMeta's doc comment), or a
    // same-track control message arriving shortly after this chunk
    // would misread as "for the current track" and jump the visible
    // now-playing before the playhead ever gets there.
    queue.push({ bytes, seq, isInit });
    drain();
  };

  // ---- iroh tune -------------------------------------------------------
  let handle: RadioHandleLike;
  let timelineBootstrapTimer: number | null = null;
  let chunkBootstrapTimer: number | null = null;
  const tuneCallStartedAtMs = Date.now();
  setConnectPhase("connecting to station\u2026");
  console.info(
    "[radio] calling tune_radio now — mode:",
    useLocal ? "charnel-local" : useCharnel ? "charnel" : "midden-wasm",
    "peerAddr:",
    peerAddr,
    "stationId:",
    opts.stationId ?? null
  );
  // heartbeat while the tune call is in flight - if this fires more than
  // once, the underlying call (native midden/iroh binding, or charnel IPC)
  // is genuinely hanging rather than erroring quickly, which rules out a
  // fast local failure and points at the network/peer/connection layer.
  const tuneHeartbeat = window.setInterval(() => {
    console.warn(
      `[radio] still waiting on tune_radio after ${Date.now() - tuneCallStartedAtMs}ms — no response yet`
    );
  }, 3000);
  try {
    handle = useLocal
      ? await tuneRadioCharnelLocal(opts.stationId, opts.resumeHint, applyHello, applyMeta, onChunk)
      : useCharnel
        ? await tuneRadioCharnel(
            peerAddr,
            opts.stationId,
            opts.resumeHint,
            applyHello,
            applyMeta,
            onChunk
          )
        : await node!.tune_radio(
            peerAddr,
            opts.stationId,
            opts.resumeHint ? JSON.stringify(opts.resumeHint) : undefined,
            applyHello,
            applyMeta,
            onChunk
          );
    console.info(`[radio] tune_radio resolved after ${Date.now() - tuneCallStartedAtMs}ms`);
    // hello (which arrives mid-call) normally already set a more
    // specific phase - only fall back when it didn't.
    if (connectPhase() === "connecting to station\u2026") {
      setConnectPhase("waiting for stream data\u2026");
    }
    if (!isActiveTune()) {
      try {
        handle.leave();
      } catch {
        // best effort
      }
      throw new RadioTuneSupersededError();
    }
  } catch (e) {
    console.error(`[radio] tune_radio rejected after ${Date.now() - tuneCallStartedAtMs}ms:`, e);
    if (isActiveTune()) {
      batch(() => {
        setStatus("error");
        setError(`tune failed: ${e}`);
      });
    }
    cleanupFailedTune();
    throw e;
  } finally {
    window.clearInterval(tuneHeartbeat);
  }

  const session: RadioSession = {
    peerAddr,
    stationId: opts.stationId ?? null,
    stationName: opts.stationName ?? null,
    isLocal: useLocal,
    audio,
    resumePosition: () => {
      const point = appendedChunks.resumePointAt(audio.currentTime);
      if (!point) return null;
      return {
        init_seq: point.initSeq,
        seq: point.seq,
        offset_ms: point.offsetMs,
        position_seconds: appendedChunks.trackPositionAt(point.initSeq, audio.currentTime),
      };
    },
    leave: () => {
      try {
        handle.leave();
      } catch (e) {
        console.warn("[radio] handle.leave threw:", e);
      }
      try {
        audio.removeEventListener("waiting", onStall);
        audio.removeEventListener("stalled", onStall);
      } catch {
        // best effort
      }
      stopDiagnostics();
      stopWatchdog();
      if (timelineBootstrapTimer !== null) {
        window.clearTimeout(timelineBootstrapTimer);
        timelineBootstrapTimer = null;
      }
      if (chunkBootstrapTimer !== null) {
        window.clearTimeout(chunkBootstrapTimer);
        chunkBootstrapTimer = null;
      }
      try {
        audio.muted = false;
        audio.pause();
        if (ms) URL.revokeObjectURL(audio.src);
        audio.removeAttribute("src");
        audio.load();
      } catch (e) {
        console.warn("[radio] audio teardown threw:", e);
      }
    },
  };
  activeSession = session;
  if (status() === "playing") ensureRadioListenSession();
  reconnectDelayMs = RECONNECT_BASE_MS;
  // the connect phase itself (dialing the peer, waiting on tune_radio,
  // etc.) can legitimately take a while and shouldn't count against the
  // dead-connection watchdog above - reset its clock right as the
  // session actually goes live.
  markControlActivity();

  // start the queue-mode adapter; it watches useTimelineMode() + the
  // timeline snapshot reactively and is a no-op when MSE streaming is
  // active. safe to call unconditionally — it only drives playback when
  // radioUseTimelineMode() is true.
  startQueueModeAdapter();

  // in timeline mode, fail fast if we never receive any timeline/metadata
  // signal capable of driving queue playback.
  if (useTimelineMode()) {
    timelineBootstrapTimer = window.setTimeout(() => {
      if (!isActiveTune()) return;
      if (!useTimelineMode()) return;
      if (timelineSnapshot() !== null) return;
      console.warn("[radio] timeline bootstrap timeout: no timeline snapshot received after 12s");
      batch(() => {
        setStatus("error");
        setError("timeline mode could not start: broadcaster did not provide timeline snapshots");
      });
    }, 12_000);
  } else if (ms) {
    // a station still reporting warm-up progress is alive, just slow -
    // keep waiting rather than failing a start that's genuinely underway.
    const armChunkBootstrapTimer = () => {
      chunkBootstrapTimer = window.setTimeout(() => {
        if (!isActiveTune()) return;
        if (useTimelineMode()) return;
        if (sawFirstChunk) return;
        if (Date.now() - lastWarmupAtMs < 12_000) {
          armChunkBootstrapTimer();
          return;
        }
        console.warn("[radio] chunk bootstrap timeout: no audio chunks received after 12s");
        batch(() => {
          setStatus("error");
          setError("radio audio stream did not start: no chunks received from broadcaster");
        });
      }, 12_000);
    };
    armChunkBootstrapTimer();
  }

  // persist the current radio station for resume on page reload
  const stationRef = {
    peer_addr: peerAddr,
    station_id: opts.stationId ?? undefined,
    station_name: opts.stationName ?? "(untitled station)",
    is_local: useLocal,
    accepts_requests: opts.acceptsRequests ?? false,
  };
  void setCurrentRadioStationPersisted(stationRef);

  return audio;
}

// favorite (broadcasting peer) toggling lives in radioFavorite.ts; this
// just supplies the currently-tuned peer, since only this module tracks it.
export async function setRadioFavorite(songId: string, isFavorite: boolean): Promise<void> {
  return setRadioFavoriteForPeer(songId, isFavorite, currentPeerAddr());
}
