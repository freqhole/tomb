// /radio root view (two-column layout).
//
// left column: discovered station list (rows with thumb, name, listener
// count). selecting a station tunes the audio service into it and
// surfaces detail in the right column. groups by source label.
//
// right column: tuned-station detail — large art, now-playing meta,
// description, and infinite-scrolling track history (RadioHistoryList).
//
// stop control lives in the player bar (see 2c-iii); this view never
// renders one.

import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { toast } from "../../components/feedback/Toast";
import { TwoColumnLayout } from "../../components/layout/TwoColumnLayout";
import { MediaThumbnail } from "../../components/media/MediaThumbnail";
import { ContextMenu, type MenuAction } from "../../components/overlays/ContextMenu";
import { isNarrowViewport } from "../../config/breakpoints";
import {
  discoverStations,
  sourceToRemoteRef,
  type DiscoveredStation,
  type SourceRef,
} from "../../app/services/radio/radioDiscovery";
import {
  radioArtUrl,
  radioCurrentPeerAddr,
  radioCurrentStationId,
  radioError,
  radioListenerCount,
  radioNowPlaying,
  radioStatus,
} from "../../app/services/radio/radioService";
import { tuneRadio } from "../../app/services/players/playerRadio";
import { openRadioImageCarousel } from "../../app/services/radio/radioImageCarousel";
import {
  createPendingRemote,
  deletePendingRemoteByPeerAddr,
  getPendingRemoteByPeerAddr,
} from "../../app/services/storage/db";
import { createRemote, getAllRemotes } from "../../app/services/remotes/remoteManager";
import { isCharnelMode } from "../../app/services/charnel";
import { debug } from "../../utils/logger";
import { RadioHistoryList } from "./RadioHistoryList";
import { RadioQueueList } from "./RadioQueueList";
import { showShareModal } from "../hooks/modals";
import { addRadioStationHistoryEntry } from "../services/queue/queueHistory";
import {
  type Remote,
  type RemoteRef,
  isHttpRemote,
  isP2PRemote,
} from "../../app/services/storage/types";
import type { ImageMetadata } from "../services/storage/types";
import { Icon } from "../../components/icons/registry";
import { useTopNavSlots } from "../../app/shell/topNavSlots";
import { CrossRemoteTopNavSearch } from "../../library/views/graph/CrossRemoteTopNavSearch";

/** history/queue tabs for a specific station's detail panel - the queue
 * tab (pending member requests) only makes sense for a station that
 * actually accepts requests; every other station just shows history,
 * unchanged from before this existed. */
function StationDetailPanel(props: {
  stationId: string | null | undefined;
  remoteRef: RemoteRef;
  remoteId?: string;
  acceptsRequests: boolean;
  awaitingRequest: boolean;
}) {
  const [tab, setTab] = createSignal<"history" | "queue">("history");
  const showTabs = () => props.acceptsRequests && !!props.stationId;

  return (
    <div>
      <Show when={showTabs()}>
        <div class="flex items-center gap-1 mb-3 px-1 text-xs">
          <button
            class="px-2 py-1 rounded-t border-b-2 transition-colors"
            classList={{
              "border-fuchsia-500 text-neutral-100": tab() === "history",
              "border-transparent text-neutral-500 hover:text-neutral-300": tab() !== "history",
            }}
            onClick={() => setTab("history")}
          >
            history
          </button>
          <button
            class="px-2 py-1 rounded-t border-b-2 transition-colors"
            classList={{
              "border-fuchsia-500 text-neutral-100": tab() === "queue",
              "border-transparent text-neutral-500 hover:text-neutral-300": tab() !== "queue",
            }}
            onClick={() => setTab("queue")}
          >
            queue
          </button>
        </div>
      </Show>
      <Show when={!showTabs() || tab() === "history"}>
        <RadioHistoryList
          stationId={props.stationId}
          remoteRef={props.remoteRef}
          remoteId={props.remoteId}
          awaitingRequest={props.awaitingRequest}
        />
      </Show>
      <Show when={showTabs() && tab() === "queue"}>
        <RadioQueueList
          stationId={props.stationId!}
          remoteRef={props.remoteRef}
          remoteId={props.remoteId}
        />
      </Show>
    </div>
  );
}

export function RadioView() {
  const MIN_HISTORY_SCROLL_HEIGHT = 220;
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  // peer addrs passed via ?node_id=... or ?node_id=a&node_id=b
  const queryPeerAddrs = createMemo<string[]>(() => {
    const raw = searchParams.node_id;
    if (!raw) return [];
    return Array.isArray(raw) ? raw.filter(Boolean) : [raw];
  });

  const queryStationId = createMemo<string | null>(() => {
    const raw = searchParams.station_id;
    if (!raw) return null;
    if (Array.isArray(raw)) return raw[0] ?? null;
    return raw;
  });

  // record any query-param peers as pending remotes so they survive
  // a page refresh and can be promoted to full remotes from settings.
  onMount(async () => {
    const addrs = queryPeerAddrs();
    let inserted = false;
    for (const addr of addrs) {
      try {
        const existing = await getPendingRemoteByPeerAddr(addr);
        if (existing) continue;
        await createPendingRemote({
          peer_addr: addr,
          transport: addr.startsWith("http") ? "http" : isCharnelMode() ? "app" : "wasm",
          stage: "connected",
          server_name: null,
          server_description: null,
          server_version: null,
          server_image_data: null,
          server_image_type: null,
          knock_username: null,
          knock_message: null,
          error_message: null,
        });
        inserted = true;
        debug("radio-view", `recorded ?node_id pending remote: ${addr}`);
      } catch (e) {
        console.warn("[radio-view] could not save pending remote:", e);
      }
    }
    if (inserted) refetch();
  });

  const [stations, setStations] = createSignal<DiscoveredStation[]>([]);
  const [sweeping, setSweeping] = createSignal(false);
  const [knownRemotes, setKnownRemotes] = createSignal<Remote[]>([]);

  // mount the cross-remote global search into the topnav's search slot -
  // radio is a global (not per-source) view, so there's no single remote
  // to scope a search to. no pivot handler: row click / enter navigates
  // straight to the picked item's detail view (see CrossRemoteTopNavSearch).
  // reuses knownRemotes (already kept fresh for image-fallback lookups
  // below) rather than fetching a second, separate remote list.
  const slots = useTopNavSlots();
  createEffect(() => {
    slots.setHideSearch(false);
    slots.setSearchContent(
      <CrossRemoteTopNavSearch
        remotes={knownRemotes}
        onNavigate={(path) => navigate(path)}
        onExpandedChange={(expanded) => slots.setSearchExpanded(expanded)}
      />
    );
  });

  const BASE_POLL_MS = 30_000;
  const MAX_POLL_MS = 120_000;
  const STATION_STALE_GRACE_MS = 2 * 60_000;
  let nextPollMs = BASE_POLL_MS;
  let emptyDiscoveryStreak = 0;
  let lastNonEmptyAtMs = 0;
  let lastNonEmptyStations: DiscoveredStation[] = [];

  const hasRecentStations = () =>
    stations().length > 0 ||
    (lastNonEmptyStations.length > 0 && Date.now() - lastNonEmptyAtMs < STATION_STALE_GRACE_MS);

  const stationKey = (s: DiscoveredStation) => `${s.source.kind}:${s.source.id}:${s.station_id}`;

  const nowPlayingEqual = (
    a: DiscoveredStation["now_playing"],
    b: DiscoveredStation["now_playing"]
  ) =>
    a.song_id === b.song_id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.album === b.album &&
    a.art_blob_id === b.art_blob_id &&
    a.art_thumb_b64 === b.art_thumb_b64 &&
    a.art_thumb_mime === b.art_thumb_mime &&
    a.duration_ms === b.duration_ms;

  const stationsEqual = (a: DiscoveredStation, b: DiscoveredStation) =>
    a.name === b.name &&
    a.description === b.description &&
    a.listener_count === b.listener_count &&
    a.is_default === b.is_default &&
    a.is_public === b.is_public &&
    a.is_running === b.is_running &&
    a.accepts_requests === b.accepts_requests &&
    a.source.label === b.source.label &&
    a.source.peer_addr === b.source.peer_addr &&
    a.source.base_url === b.source.base_url &&
    nowPlayingEqual(a.now_playing, b.now_playing);

  // discovery sweeps produce brand-new object references every time even
  // when nothing actually changed, which would make solid's <For> treat
  // every row (and every group — see groupLabels below) as removed +
  // re-added on every poll tick or manual refresh click, visibly
  // flashing the whole view. reuse the previous reference for any
  // station whose rendered fields are unchanged so <For> only re-renders
  // what actually moved.
  const stabilizeStations = (
    prev: DiscoveredStation[],
    next: DiscoveredStation[]
  ): DiscoveredStation[] => {
    const prevByKey = new Map(prev.map((s) => [stationKey(s), s]));
    return next.map((s) => {
      const old = prevByKey.get(stationKey(s));
      return old && stationsEqual(old, s) ? old : s;
    });
  };

  const setStationsStable = (next: DiscoveredStation[]) => {
    setStations((prev) => stabilizeStations(prev, next));
  };

  const applyDiscoveredStations = (next: DiscoveredStation[]) => {
    if (next.length > 0) {
      emptyDiscoveryStreak = 0;
      lastNonEmptyAtMs = Date.now();
      lastNonEmptyStations = next;
      setStationsStable(next);
      return;
    }

    // avoid blanking the UI on transient empty/cooldown sweeps.
    if (next.length === 0 && stations().length > 0) {
      emptyDiscoveryStreak += 1;
      if (emptyDiscoveryStreak < 3) return;
      // if we had good results recently, keep showing the previous list.
      if (Date.now() - lastNonEmptyAtMs < STATION_STALE_GRACE_MS) {
        setStationsStable(lastNonEmptyStations);
        return;
      }
    }

    if (stations().length === 0 && Date.now() - lastNonEmptyAtMs < STATION_STALE_GRACE_MS) {
      setStationsStable(lastNonEmptyStations);
      return;
    }

    setStationsStable(next);
  };

  const refetch = async (opts: { forceProbeAll?: boolean } = {}) => {
    setSweeping(true);
    try {
      const final = await discoverStations({
        extraPeerAddrs: queryPeerAddrs(),
        onPartial: (s) => applyDiscoveredStations(s),
        forceProbeAll: opts.forceProbeAll ?? false,
      });
      applyDiscoveredStations(final);
    } catch (e) {
      console.warn("[radio-view] discovery failed:", e);
    } finally {
      setSweeping(false);
    }
  };

  // quiet refresh — re-runs discovery without flashing the "scanning…"
  // indicator or clearing the existing list. used by the polling timer
  // so the listener counts in the left column stay live.
  const quietRefresh = async (): Promise<boolean> => {
    try {
      const final = await discoverStations({
        extraPeerAddrs: queryPeerAddrs(),
      });
      applyDiscoveredStations(final);
      return true;
    } catch (e) {
      debug("radio-view", "quiet refresh failed:", e);
      return false;
    }
  };

  onMount(() => {
    refetch();
    // adaptive poll loop: start at 30s, back off up to 120s on failures.
    let disposed = false;
    let timer: number | null = null;

    const isStationListVisible = () => {
      // on mobile/narrow layout, discovery polling is only useful while
      // the station list is actually on screen. when detail is full-screen,
      // pause polling to reduce network + CPU load.
      if (!isNarrowViewport()) return true;
      return !showDetail();
    };

    const shouldPoll = () =>
      !sweeping() && document.visibilityState !== "hidden" && isStationListVisible();

    const cancelTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleNext = (delayMs: number) => {
      if (disposed) return;
      cancelTimer();
      timer = window.setTimeout(async () => {
        if (disposed) return;
        if (!shouldPoll()) {
          // skip this cycle but reschedule — the visibilitychange handler
          // will also kick off a fresh cycle when the page comes back into view.
          scheduleNext(nextPollMs);
          return;
        }
        const ok = await quietRefresh();
        nextPollMs = ok ? BASE_POLL_MS : Math.min(MAX_POLL_MS, Math.floor(nextPollMs * 1.8));
        scheduleNext(nextPollMs);
      }, delayMs);
    };

    // when the page returns to the foreground, run a discovery sweep
    // immediately rather than waiting for the next scheduled tick.
    const onVisibilityChange = () => {
      if (disposed) return;
      if (document.visibilityState === "visible" && isStationListVisible()) {
        cancelTimer();
        void quietRefresh().then((ok) => {
          if (disposed) return;
          nextPollMs = ok ? BASE_POLL_MS : Math.min(MAX_POLL_MS, Math.floor(nextPollMs * 1.8));
          scheduleNext(nextPollMs);
        });
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    scheduleNext(nextPollMs);
    onCleanup(() => {
      disposed = true;
      cancelTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    });
  });

  onMount(async () => {
    try {
      setKnownRemotes(await getAllRemotes());
    } catch (e) {
      debug("radio-view", "failed to load remotes for image fallback:", e);
    }
  });

  // keep knownRemotes fresh whenever the station list changes. discovery
  // can promote a pending remote to a real one (or the user might add a
  // remote in another tab) between mount and a share click; without this
  // refresh remoteForSource would miss the new row and the share button
  // would fail with "could not resolve source for sharing".
  //
  // stations() polls every 30-120s (see the adaptive poll loop above), so
  // this effect re-runs on the same cadence. getAllRemotes() always
  // returns a fresh array reference even when the underlying remotes
  // haven't actually changed — pushing that straight into setKnownRemotes
  // made every knownRemotes() consumer re-render on every poll tick, which
  // is what caused the view to visibly flash. only replace the signal
  // when the remote id list actually changed.
  createEffect(() => {
    stations();
    void getAllRemotes()
      .then((next) => {
        setKnownRemotes((prev) => {
          const prevKey = prev.map((r) => r.remote_id).join(",");
          const nextKey = next.map((r) => r.remote_id).join(",");
          return prevKey === nextKey ? prev : next;
        });
      })
      .catch((e) => debug("radio-view", "failed to refresh remotes:", e));
  });

  onMount(() => {
    const onResize = () => {
      setIsNarrow(isNarrowViewport());
      recomputeDetailLayout();
    };
    window.addEventListener("resize", onResize);
    onCleanup(() => window.removeEventListener("resize", onResize));
  });

  // grouped as a Map (memoized) + a separate primitive-string key array —
  // <For> reconciles primitives by value, so keying the outer iteration
  // on label strings (rather than freshly-allocated [label, stations]
  // tuples) keeps unchanged group sections mounted across every
  // discovery refresh instead of remounting the entire station list.
  const groupedMap = createMemo(() => {
    const map = new Map<string, DiscoveredStation[]>();
    for (const s of stations()) {
      const key = s.source.label;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(s);
    }
    return map;
  });
  const groupLabels = createMemo(() => [...groupedMap().keys()].sort((a, b) => a.localeCompare(b)));

  const remoteForSource = (source: SourceRef): Remote | null => {
    if (source.kind === "self") {
      return knownRemotes().find((r) => r.is_charnel_managed) ?? null;
    }
    if (source.kind === "remote") {
      return knownRemotes().find((r) => r.remote_id === source.id) ?? null;
    }
    const addr = source.peer_addr ?? source.base_url;
    if (!addr) return null;
    return (
      knownRemotes().find((r) => {
        if (isP2PRemote(r)) return r.peer_addr === addr;
        if (isHttpRemote(r)) return r.base_url === addr;
        return false;
      }) ?? null
    );
  };

  const remoteImageMetaForSource = (source: SourceRef): ImageMetadata | undefined => {
    const remote = remoteForSource(source);
    if (!remote) return undefined;
    const raw = remote.image_url ?? undefined;
    const remoteUrl = raw
      ? raw.startsWith("asset://") || raw.startsWith("http://") || raw.startsWith("https://")
        ? raw
        : isHttpRemote(remote) && remote.base_url
          ? `${remote.base_url}${raw}`
          : undefined
      : undefined;
    if (!remote.image_blob_id && !remoteUrl) return undefined;
    return {
      remote_blob_id: remote.image_blob_id ?? undefined,
      remote_server_id: remote.remote_id,
      remote_url: remoteUrl,
      blob_type: "thumbnail",
      is_primary: true,
    };
  };

  // narrow-mode detail toggle.
  const [isNarrow, setIsNarrow] = createSignal(isNarrowViewport());
  const [showDetail, setShowDetail] = createSignal(false);
  // explicit "selected for preview" station. set by row clicks so the
  // detail view can show the station's metadata + a "listen" button
  // without auto-tuning. cleared once the user actually tunes in.
  const [previewSelection, setPreviewStation] = createSignal<DiscoveredStation | null>(null);
  const previewStation = createMemo(() => {
    const selected = previewSelection();
    return selected
      ? (stations().find((station) => stationKey(station) === stationKey(selected)) ?? selected)
      : null;
  });
  const [useStickyDetailLayout, setUseStickyDetailLayout] = createSignal(false);
  let detailViewportRef: HTMLDivElement | undefined;
  let detailHeaderRef: HTMLDivElement | undefined;

  const recomputeDetailLayout = () => {
    window.requestAnimationFrame(() => {
      if (!detailViewportRef || !detailHeaderRef || radioStatus() === "idle") {
        setUseStickyDetailLayout(false);
        return;
      }
      const remainingHeight = detailViewportRef.clientHeight - detailHeaderRef.offsetHeight - 24;
      setUseStickyDetailLayout(remainingHeight >= MIN_HISTORY_SCROLL_HEIGHT);
    });
  };

  const handleTune = async (station: DiscoveredStation) => {
    const isLocal = station.source.kind === "self";
    // self source has no peer_addr — local tune subscribes in-process.
    const peer = isLocal
      ? station.source.id || "self"
      : (station.source.peer_addr ?? station.source.base_url);
    if (!peer) {
      console.warn("[radio-view] station has no peer addr", station);
      return;
    }

    const matchesCurrentStation = (
      peerToCheck: string,
      stationIdToCheck: string | null | undefined
    ) => {
      if (radioStatus() === "idle") return false;
      if (radioCurrentPeerAddr() !== peerToCheck) return false;
      const currentId = radioCurrentStationId();
      if (currentId !== null) return currentId === (stationIdToCheck ?? null);
      return (stationIdToCheck ?? null) === null;
    };

    const alreadyCurrent = matchesCurrentStation(peer, station.station_id);
    if (alreadyCurrent) {
      if (isNarrowViewport()) setShowDetail(true);
      return;
    }

    try {
      await tuneRadio(peer, {
        stationId: station.station_id,
        stationName: station.name,
        isLocal,
        acceptsRequests: station.accepts_requests,
      });
      // we're now actually tuned to this station — clear any preview
      // selection so the detail view flips to the live tuned content.
      setPreviewStation(null);
      if (isNarrowViewport()) setShowDetail(true);
    } catch (e) {
      console.error("[radio-view] tune failed:", e);
    }
  };

  // row click handler — selects a station for preview in the detail
  // view without starting playback. "listen" button in the preview
  // card actually starts the tune.
  const handleSelectStation = (station: DiscoveredStation) => {
    setPreviewStation(station);
    if (isNarrowViewport()) setShowDetail(true);
  };

  // is the previewed station different from (or in place of) the
  // currently-tuned one? when true, the detail view renders a preview
  // card instead of the live tuned-station card.
  const showPreviewCard = createMemo(() => {
    const p = previewStation();
    if (!p) return false;
    const c = currentStationObj();
    if (!c) return true;
    const sameStation = c.station_id === p.station_id && c.source.id === p.source.id;
    return !sameStation;
  });

  // no autoplay: shared/deep-linked stations select for preview only —
  // tuning always requires explicit user action (the "listen" button).
  const [attemptedSharedTune, setAttemptedSharedTune] = createSignal(false);
  createEffect(() => {
    const stationId = queryStationId();
    const candidates = stations();
    if (!stationId || candidates.length === 0 || attemptedSharedTune()) return;

    const expectedSources = new Set(queryPeerAddrs());
    const match = candidates.find((s) => {
      if (s.station_id !== stationId) return false;
      if (expectedSources.size === 0) return true;
      const sourceId = s.source.peer_addr ?? s.source.base_url ?? s.source.id;
      return expectedSources.has(sourceId);
    });

    setAttemptedSharedTune(true);
    if (match) {
      debug(
        "radio-view",
        "deep-linked station discovered, selecting for preview:",
        match.station_id
      );
      handleSelectStation(match);
    }
    // the params have done their job (register pending remote + locate
    // the station) — drop them so a refresh/back doesn't re-trigger this.
    setSearchParams({ node_id: undefined, station_id: undefined, station_name: undefined });
  });

  const isCurrent = (s: DiscoveredStation) => {
    const peer =
      s.source.kind === "self" ? s.source.id || "self" : (s.source.peer_addr ?? s.source.base_url);
    if (radioStatus() === "idle") return false;
    if (radioCurrentPeerAddr() !== peer) return false;
    const currentId = radioCurrentStationId();
    if (currentId !== null) return currentId === (s.station_id ?? null);
    return (s.station_id ?? null) === null;
  };

  const [promoting, setPromoting] = createSignal<string | null>(null);
  const promoteToRemote = async (src: SourceRef, suggestedName: string) => {
    const peer = src.peer_addr ?? src.base_url;
    if (!peer) return;
    setPromoting(src.id);
    try {
      await createRemote({
        name: suggestedName,
        peer_addr: src.base_url ? undefined : peer,
        base_url: src.base_url,
      });
      try {
        await deletePendingRemoteByPeerAddr(peer);
      } catch (e) {
        debug("radio-view", "no pending row to clean up:", e);
      }
      refetch();
    } catch (e) {
      console.error("[radio-view] promote failed:", e);
      alert(`could not save remote: ${e instanceof Error ? e.message : e}`);
    } finally {
      setPromoting(null);
    }
  };

  const currentStationObj = createMemo(() => stations().find((s) => isCurrent(s)) ?? null);

  createEffect(() => {
    radioStatus();
    radioNowPlaying()?.title;
    currentStationObj()?.station_id;
    showDetail();
    recomputeDetailLayout();
  });

  const canShowStationNowPlaying = (station: DiscoveredStation): boolean => {
    const peer =
      station.source.kind === "self"
        ? station.source.id || "self"
        : (station.source.peer_addr ?? station.source.base_url ?? "");
    if (!peer) return !!station.now_playing;
    if (radioStatus() === "idle") return !!station.now_playing;
    const samePeerAsCurrent = radioCurrentPeerAddr() === peer;
    if (!samePeerAsCurrent) return !!station.now_playing;
    return isCurrent(station) && !!station.now_playing;
  };

  const bookmarkStation = async (station: DiscoveredStation) => {
    const isLocal = station.source.kind === "self";
    const peer = isLocal
      ? station.source.id || "self"
      : (station.source.peer_addr ?? station.source.base_url ?? "");
    if (!peer) return;
    try {
      const current = currentStationObj();
      const currentNp = radioNowPlaying();
      const isCurrentStation =
        !!current &&
        current.station_id === station.station_id &&
        current.source.id === station.source.id;
      const np = isCurrentStation ? currentNp : station.now_playing;
      await addRadioStationHistoryEntry({
        peer_addr: peer,
        station_id: station.station_id,
        station_name: station.name,
        is_local: isLocal,
        art_thumb_b64: np?.art_thumb_b64 ?? undefined,
        art_thumb_mime: np?.art_thumb_mime ?? undefined,
      });
      toast.success("saved station to history");
    } catch (e) {
      console.warn("[radio-view] bookmark failed:", e);
      toast.error("failed to save station");
    }
  };

  const openStationShare = (station: DiscoveredStation) => {
    if (!station.station_id) {
      toast.error("this station cannot be shared yet");
      return;
    }
    let source = remoteForSource(station.source);
    if (!source && station.source.kind !== "self") {
      const identity = {
        remote_id: station.source.id,
        name: station.source.label,
        is_active: false,
        last_connected_at: null,
        created_at: Date.now(),
        updated_at: Date.now(),
        description: null,
        image_url: null,
        image_blob_id: null,
        version: null,
        last_info_check: null,
      };
      // sharing only needs the source identity, not a saved address-book entry.
      if (station.source.peer_addr) {
        source = {
          ...identity,
          transport: "wasm",
          peer_addr: station.source.peer_addr,
          base_url: station.source.base_url,
        };
      } else if (station.source.base_url) {
        source = { ...identity, transport: "http", base_url: station.source.base_url };
      }
    }
    if (!source) {
      toast.error("could not resolve source for sharing");
      return;
    }
    showShareModal({
      target: {
        kind: "radio_station",
        id: station.station_id,
        displayTitle: station.name,
        // stations have no "artist" of their own - reuse this generic,
        // not-trusted display-only slot to carry the description instead,
        // so a recipient who can't see this (non-public, unknown-peer)
        // station in any discovery listing still gets a nice preview
        // straight from the link (see ResolveShareModal.tsx's
        // ShareEntityInfo, which renders it as a description for this
        // kind). actually tuning in still goes through the existing
        // peer-list gate regardless of what the link carries.
        artistName: station.description ?? undefined,
      },
      source: () => source,
    });
  };

  const stationMenuActions = (station: DiscoveredStation): MenuAction[] => [
    {
      label: isCurrent(station) ? "resume" : "tune in",
      icon: "play",
      onClick: () => {
        void handleTune(station);
      },
    },
    {
      label: "save to history",
      icon: "recent",
      onClick: () => {
        void bookmarkStation(station);
      },
    },
    {
      type: "separator",
    },
    {
      label: "share...",
      icon: "share",
      disabled: !station.station_id,
      onClick: () => openStationShare(station),
    },
  ];

  // ---------------------------------------------------------------------
  // left column — station list
  // ---------------------------------------------------------------------
  const leftColumn = (
    <div class="flex flex-col h-full min-h-0 pt-[var(--nav-height,42px)] wide:pt-[100px]">
      <header class="flex items-center justify-between gap-2 px-3 py-3 border-b border-neutral-800">
        <h1 class="text-lg font-bold">
          radio station<span class="text-magenta-500">z</span>
        </h1>
        <button
          class="text-xs px-2 py-1 rounded bg-neutral-800 hover:bg-neutral-700"
          onClick={() => refetch({ forceProbeAll: true })}
          disabled={sweeping()}
        >
          {sweeping() ? "scanning…" : "refresh"}
        </button>
      </header>

      <div
        class="flex-1 min-h-0 overflow-y-auto p-2"
        style={{
          // --player-height already bakes in --safe-area-bottom (see
          // theme.css + PlayerBar.tsx's own fix for this same double-
          // counting pattern) - adding it again here would over-reserve
          // space above the fixed player bar by a second inset's worth.
          "padding-bottom": "calc(var(--player-height) + 0.75rem)",
        }}
      >
        <Show
          when={stations().length > 0}
          fallback={
            <div class="text-sm text-neutral-400 p-3">
              <Show
                when={sweeping() || hasRecentStations()}
                fallback={
                  <Show
                    when={queryPeerAddrs().length === 0}
                    fallback={<span>no stations found on those peers.</span>}
                  >
                    no stations found.
                  </Show>
                }
              >
                scanning remotes…
              </Show>
            </div>
          }
        >
          <For each={groupLabels()}>
            {(label) => {
              const stns = createMemo(() =>
                [...(groupedMap().get(label) ?? [])].sort(
                  (a, b) => Number(b.accepts_requests) - Number(a.accepts_requests)
                )
              );
              const src = createMemo(() => stns()[0]?.source);
              const isTransient = createMemo(() => {
                const s = src();
                return !!s && (s.kind === "pending" || s.kind === "query_param");
              });
              return (
                <section class="mb-4">
                  <div class="flex items-center justify-between px-2 mb-1">
                    <h2 class="text-[11px] uppercase tracking-wide text-neutral-500 truncate">
                      {label}
                    </h2>
                    <Show when={isTransient() && src()}>
                      <button
                        class="text-[10px] px-1.5 py-0.5 rounded border border-neutral-700 hover:border-neutral-500"
                        onClick={() => promoteToRemote(src()!, label)}
                        disabled={promoting() === src()!.id}
                      >
                        {promoting() === src()!.id ? "saving…" : "save"}
                      </button>
                    </Show>
                  </div>
                  <ul>
                    <For each={stns()}>
                      {(station, index) => (
                        <li>
                          <Show
                            when={
                              index() === 0
                                ? station.accepts_requests
                                : stns()[index() - 1]?.accepts_requests !== station.accepts_requests
                            }
                          >
                            <div class="px-2 pt-2 pb-1 text-[10px] uppercase tracking-wide text-neutral-500">
                              {station.accepts_requests ? "request stations" : "stations"}
                            </div>
                          </Show>
                          <ContextMenu actions={stationMenuActions(station)}>
                            <button
                              class="w-full text-left flex items-center gap-2 p-2 rounded transition border"
                              classList={{
                                "bg-fuchsia-900/40 border-fuchsia-700": isCurrent(station),
                                "bg-neutral-900 border-neutral-700":
                                  !isCurrent(station) &&
                                  previewStation()?.station_id === station.station_id &&
                                  previewStation()?.source.id === station.source.id,
                                "hover:bg-neutral-900 border-transparent":
                                  !isCurrent(station) &&
                                  !(
                                    previewStation()?.station_id === station.station_id &&
                                    previewStation()?.source.id === station.source.id
                                  ),
                              }}
                              onClick={() => handleSelectStation(station)}
                            >
                              <div
                                class={`flex-shrink-0 w-10 h-10 rounded overflow-hidden bg-gradient-to-br flex items-center justify-center ${
                                  station.accepts_requests
                                    ? "from-emerald-700 to-teal-900"
                                    : "from-purple-700 to-indigo-900"
                                }`}
                              >
                                <Show
                                  when={isCurrent(station) && radioArtUrl()}
                                  fallback={
                                    <Show
                                      when={
                                        canShowStationNowPlaying(station) &&
                                        station.now_playing?.art_thumb_b64
                                      }
                                      fallback={
                                        <Show
                                          when={remoteImageMetaForSource(station.source)}
                                          fallback={
                                            <span class="text-[8px] font-bold tracking-widest opacity-60 text-white">
                                              radio
                                            </span>
                                          }
                                        >
                                          {(img) => (
                                            <MediaThumbnail
                                              images={[img()]}
                                              size={40}
                                              showPlayIcon={false}
                                              enablePlayClick={false}
                                              hideIndex
                                            />
                                          )}
                                        </Show>
                                      }
                                    >
                                      {(b64) => (
                                        <img
                                          src={`data:${
                                            station.now_playing?.art_thumb_mime ?? "image/jpeg"
                                          };base64,${b64()}`}
                                          alt=""
                                          class="w-full h-full object-cover"
                                        />
                                      )}
                                    </Show>
                                  }
                                >
                                  {(url) => (
                                    <img src={url()} alt="" class="w-full h-full object-cover" />
                                  )}
                                </Show>
                              </div>
                              <div class="flex-1 min-w-0">
                                <div class="flex items-center gap-2 min-w-0">
                                  <span class="text-sm font-medium truncate">{station.name}</span>
                                  <Show when={station.accepts_requests}>
                                    <span class="text-[10px] text-emerald-400 flex-shrink-0">
                                      request
                                    </span>
                                  </Show>
                                </div>
                                {(() => {
                                  const listeners = () =>
                                    isCurrent(station)
                                      ? radioListenerCount()
                                      : station.listener_count;
                                  const title = () =>
                                    station.is_running && canShowStationNowPlaying(station)
                                      ? station.now_playing?.title
                                      : "";
                                  return (
                                    <Show when={station.is_running && (listeners() > 0 || title())}>
                                      <div class="text-[11px] text-neutral-400 truncate">
                                        <Show when={listeners() > 0}>{listeners()} listening</Show>
                                        <Show when={title()}>
                                          {listeners() > 0 ? " · " : ""}
                                          {title()}
                                        </Show>
                                      </div>
                                    </Show>
                                  );
                                })()}
                              </div>
                            </button>
                          </ContextMenu>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>
              );
            }}
          </For>
        </Show>
      </div>
    </div>
  );

  // ---------------------------------------------------------------------
  // right column — tuned-station detail + history
  // ---------------------------------------------------------------------
  const rightColumn = (
    <div
      class="flex flex-col h-full min-h-0"
      style={{
        // --player-height already bakes in --safe-area-bottom (see
        // theme.css + PlayerBar.tsx's own fix for this same double-
        // counting pattern) - adding it again here would over-reserve
        // space above the fixed player bar by a second inset's worth.
        "padding-bottom": "calc(var(--player-height) + 0.75rem)",
      }}
    >
      <Show
        when={!showPreviewCard()}
        fallback={
          <div class="flex-1 overflow-y-auto p-6">
            {(() => {
              const station = previewStation()!;
              const np = station.now_playing;
              const awaitingRequest =
                station.accepts_requests && (!station.is_running || !np?.song_id);
              return (
                <div class="max-w-3xl mx-auto">
                  <div class="flex items-center justify-between mb-4">
                    <Show when={isNarrow()}>
                      <button
                        class="text-xs px-2 py-1 rounded bg-neutral-800 hover:bg-neutral-700 flex items-center gap-1 flex-shrink-0"
                        onClick={() => {
                          setShowDetail(false);
                          setPreviewStation(null);
                        }}
                        aria-label="back to station list"
                      >
                        <span aria-hidden="true">←</span> back
                      </button>
                    </Show>
                  </div>
                  <header class="flex items-center gap-4 mb-6">
                    <div class="flex-shrink-0 w-32 h-32 sm:w-40 sm:h-40 rounded-lg overflow-hidden bg-gradient-to-br from-purple-700 to-indigo-900 flex items-center justify-center">
                      <Show
                        when={np?.art_thumb_b64}
                        fallback={
                          <Show
                            when={remoteImageMetaForSource(station.source)}
                            fallback={
                              <span class="text-sm font-bold tracking-widest opacity-60 text-white">
                                radio
                              </span>
                            }
                          >
                            {(img) => (
                              <MediaThumbnail
                                images={[img()]}
                                size={160}
                                showPlayIcon={false}
                                enablePlayClick={false}
                                hideIndex
                              />
                            )}
                          </Show>
                        }
                      >
                        {(b64) => (
                          <img
                            src={`data:${np?.art_thumb_mime ?? "image/jpeg"};base64,${b64()}`}
                            alt=""
                            class="w-full h-full object-cover"
                          />
                        )}
                      </Show>
                    </div>
                    <div class="flex-1 min-w-0">
                      <div class="text-2xl font-bold truncate">{station.name}</div>
                      <Show when={station.accepts_requests || station.is_public}>
                        <div class="flex items-center gap-2 text-xs">
                          <Show when={station.accepts_requests}>
                            <span class="text-emerald-400">request station</span>
                          </Show>
                          <Show when={station.is_public}>
                            <span class="text-neutral-400">public</span>
                          </Show>
                        </div>
                      </Show>
                      <Show when={station.description}>
                        <div class="text-sm text-neutral-300 truncate">{station.description}</div>
                      </Show>
                      <Show when={station.is_running && !awaitingRequest && np?.title}>
                        <div class="mt-2 text-sm text-neutral-400 truncate">
                          now playing: {np.title}
                          <Show when={np.artist}> — {np.artist}</Show>
                        </div>
                      </Show>
                      <Show when={station.is_running && station.listener_count > 0}>
                        <div class="text-xs text-neutral-500 mt-1">
                          {station.listener_count} listener
                          {station.listener_count === 1 ? "" : "s"}
                        </div>
                      </Show>
                      <Show when={awaitingRequest}>
                        <div class="text-xs text-neutral-400 mt-2">
                          nothing playing right now — add a song or video to this request station.
                        </div>
                      </Show>
                      <div class="mt-3 flex items-center gap-2">
                        <button
                          class={`text-sm px-3 py-1.5 rounded font-medium transition-colors ${
                            awaitingRequest
                              ? "bg-neutral-800 hover:bg-neutral-700 text-neutral-400 hover:text-neutral-200"
                              : "bg-fuchsia-700 hover:bg-fuchsia-600 text-white"
                          }`}
                          onClick={() => void handleTune(station)}
                          title={
                            awaitingRequest
                              ? "nothing playing right now; listen anyway"
                              : "start playing this station"
                          }
                        >
                          listen
                        </button>
                        <button
                          class="text-sm px-3 py-1.5 rounded border border-neutral-700 hover:border-neutral-500 hover:text-neutral-200 transition-colors"
                          onClick={() => openStationShare(station)}
                          disabled={!station.station_id}
                          title="share station"
                        >
                          share
                        </button>
                      </div>
                    </div>
                  </header>
                  <Show when={station.station_id}>
                    <div class="mt-6">
                      <StationDetailPanel
                        stationId={station.station_id}
                        remoteRef={sourceToRemoteRef(station.source)}
                        remoteId={remoteForSource(station.source)?.remote_id}
                        acceptsRequests={station.accepts_requests}
                        awaitingRequest={awaitingRequest}
                      />
                    </div>
                  </Show>
                </div>
              );
            })()}
          </div>
        }
      >
        <Show
          when={radioStatus() !== "idle"}
          fallback={
            <div class="flex-1 overflow-y-auto flex flex-col items-center text-center p-8 text-neutral-400">
              <div class="w-32 h-32 rounded-lg bg-gradient-to-tr from-magenta-900 to-purple-700 flex items-center justify-center mb-4">
                <span class="text-xs font-bold tracking-widest opacity-60 text-white">
                  <Icon name="radioTower" size={64} />R A D I O
                </span>
              </div>
              <p class="text-sm max-w-xs mb-8">
                pick a station from the list to tune in && tune out.
              </p>
              <div class="w-full max-w-md">
                <RadioHistoryList />
              </div>
            </div>
          }
        >
          <div
            ref={detailViewportRef}
            class="flex-1 min-h-0"
            classList={{
              "overflow-hidden": useStickyDetailLayout(),
              "overflow-y-auto": !useStickyDetailLayout(),
            }}
          >
            <div class="px-6 pb-6 pt-3 wide:pt-6 max-w-3xl mx-auto w-full h-full min-h-0 flex flex-col">
              <div
                ref={detailHeaderRef}
                classList={{
                  "sticky top-0 z-10 pb-4 mb-2": useStickyDetailLayout(),
                }}
                style={
                  useStickyDetailLayout()
                    ? {
                        background:
                          "linear-gradient(to bottom, rgba(10, 10, 10, 0.98), rgba(10, 10, 10, 0.92) 82%, rgba(10, 10, 10, 0))",
                        "backdrop-filter": "blur(10px)",
                      }
                    : undefined
                }
              >
                <header class="flex items-center gap-4 mb-6">
                  <div class="flex-shrink-0">
                    <button
                      type="button"
                      class="w-32 h-32 sm:w-40 sm:h-40 rounded-lg overflow-hidden bg-gradient-to-br from-purple-700 to-indigo-900 flex items-center justify-center"
                      classList={{ "cursor-pointer": !!radioArtUrl() }}
                      disabled={!radioArtUrl()}
                      onClick={() => {
                        void openRadioImageCarousel();
                      }}
                      aria-label="view station artwork"
                    >
                      <Show
                        when={radioArtUrl()}
                        fallback={
                          <Show
                            when={
                              currentStationObj() &&
                              remoteImageMetaForSource(currentStationObj()!.source)
                            }
                            fallback={
                              <span class="text-sm font-bold tracking-widest opacity-60 text-white">
                                radio
                              </span>
                            }
                          >
                            {(img) => (
                              <MediaThumbnail
                                images={[img()]}
                                size={160}
                                showPlayIcon={false}
                                enablePlayClick={false}
                                hideIndex
                              />
                            )}
                          </Show>
                        }
                      >
                        {(url) => <img src={url()} alt="" class="w-full h-full object-cover" />}
                      </Show>
                    </button>
                  </div>
                  <div class="flex-1 min-w-0">
                    <div class="flex items-center justify-between gap-3 mb-1 min-h-8">
                      <div class="text-xs uppercase tracking-wide text-neutral-500">
                        {radioStatus() === "connecting" ? "connecting…" : "now playing"}
                      </div>
                      <Show when={isNarrow()}>
                        <button
                          class="text-xs px-2 py-1 rounded bg-neutral-800 hover:bg-neutral-700 flex items-center gap-1 flex-shrink-0"
                          onClick={() => setShowDetail(false)}
                          aria-label="back to station list"
                        >
                          <span aria-hidden="true">←</span> back
                        </button>
                      </Show>
                    </div>
                    <Show when={radioNowPlaying()} fallback={<div>—</div>}>
                      {(np) => (
                        <>
                          <div class="text-2xl font-bold truncate">{np().title}</div>
                          <div class="text-base text-neutral-300 truncate">
                            {np().artist ?? "unknown artist"}
                            <Show when={np().album}> — {np().album}</Show>
                          </div>
                        </>
                      )}
                    </Show>
                    <Show when={currentStationObj()}>
                      {(s) => (
                        <div class="mt-3 text-sm text-neutral-400">
                          <div class="flex items-center gap-2">
                            <span class="font-medium">{s().name}</span>
                            <Show when={s().is_public}>
                              <span class="text-xs text-neutral-400">public</span>
                            </Show>
                          </div>
                          <Show when={s().description}>
                            <div class="text-xs">{s().description}</div>
                          </Show>
                          <Show when={radioListenerCount() > 0}>
                            <div class="text-xs mt-1">
                              {radioListenerCount()} listener
                              {radioListenerCount() === 1 ? "" : "s"}
                            </div>
                          </Show>
                          {/* <button
                          class={`mt-2 text-xs px-2 py-1 rounded border transition-colors ${
                            bookmarked()
                              ? "border-emerald-700 text-emerald-400 bg-emerald-900/30 cursor-default"
                              : "border-neutral-700 hover:border-neutral-500 hover:text-neutral-200"
                          }`}
                          onClick={handleBookmark}
                          disabled={bookmarking() || bookmarked()}
                          title="save station to queue history"
                        >
                          {bookmarked()
                            ? "saved to history"
                            : bookmarking()
                              ? "saving…"
                              : "save to history"}
                        </button> */}
                          <button
                            class="mt-2 ml-2 text-xs px-2 py-1 rounded border border-neutral-700 hover:border-neutral-500 hover:text-neutral-200 transition-colors"
                            onClick={() => openStationShare(s())}
                            disabled={!s().station_id}
                            title="share station"
                          >
                            share
                          </button>
                        </div>
                      )}
                    </Show>
                    <Show when={radioError()}>
                      <div class="mt-2 text-xs text-red-400">{radioError()}</div>
                    </Show>
                  </div>
                </header>
              </div>

              <div
                classList={{
                  "flex-1 min-h-0 overflow-y-auto": useStickyDetailLayout(),
                  "pb-6": useStickyDetailLayout(),
                }}
              >
                <StationDetailPanel
                  stationId={currentStationObj()?.station_id ?? radioCurrentStationId() ?? null}
                  remoteRef={
                    currentStationObj()
                      ? sourceToRemoteRef(currentStationObj()!.source)
                      : { transport: "http", is_charnel_managed: true }
                  }
                  remoteId={
                    currentStationObj()
                      ? remoteForSource(currentStationObj()!.source)?.remote_id
                      : undefined
                  }
                  acceptsRequests={currentStationObj()?.accepts_requests ?? false}
                  awaitingRequest={
                    !!currentStationObj()?.accepts_requests && !radioNowPlaying()?.song_id
                  }
                />
              </div>
            </div>
          </div>
        </Show>
      </Show>
    </div>
  );

  return (
    <TwoColumnLayout
      leftColumn={leftColumn}
      rightColumn={rightColumn}
      leftColumnWidth={320}
      showDetail={showDetail()}
      onBack={() => setShowDetail(false)}
    />
  );
}
