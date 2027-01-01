// inbound share-link resolver.
//
// when the page loads with `#?share=<token>` in the url, App mounts this
// modal and hands it the token. the modal:
//   1. decodes + validates the token (errors → "invalid link" view)
//   2. looks up an existing remote whose peer_addr matches `s.n` (node id)
//   3. if found → navigates to the entity (album/playlist/artist) on that
//      remote, or to the remote's feed for kinds without a detail route
//   4. if not found → renders two ctas: "add remote" (opens AddRemoteModal
//      pre-filled with the node id) and "open in app" (deep link).
//
// in all paths the modal calls `onClose` so App can clear the share param
// from the url. resolution runs once per opened token.
//
// matches the visual language of TagSelectorModal / AddMusicModal via the
// shared `Modal` shell.

import { createResource, createSignal, onCleanup, Show, type Component } from "solid-js";
import { Modal } from "./Modal";
import { DEFAULT_SHARE_WEB_HOST, decodeShareToken, type SharePayloadV1 } from "../../utils/permalink";
import {
  getRemoteByPeerAddr,
  getTauriManagedRemote,
} from "../../app/services/remotes/remoteManager";
import { getDefaultRoute } from "../../music/utils/routing";
import { setHighlightedSongId } from "../../music/state/highlightedSong";
import { getLocalNodeId, isCharnelMode } from "../../app/services/charnel";
import { extractNodeIdStrict } from "../../app/services/remotes/peerAddr";
import { debug } from "../../utils/logger";
import { isIosUserAgent, tryOpenApp } from "../../utils/tryOpenApp";
import {
  ensurePendingRemoteForNode,
  startSharedRadioStation,
} from "../share/startSharedRadioStation";
import Button from "../buttons/Button";
import { CopyButton } from "../buttons/CopyButton";
import { Icon } from "../icons/registry";

export interface ResolveShareModalProps {
  /** the raw token from the share param. modal stays mounted until cleared. */
  token: string | null;
  /** called once the modal is dismissed (success or otherwise). */
  onClose: () => void;
  /** open AddRemoteModal pre-filled with the share's node id. */
  onAddRemote: (nodeId: string) => void;
  autoNavigate?: boolean;
}

type ResolveState =
  | { kind: "decoding" }
  | { kind: "invalid"; error: string }
  | { kind: "matched"; payload: SharePayloadV1; targetUrl: string }
  | { kind: "unmatched"; payload: SharePayloadV1 };

export const ResolveShareModal: Component<ResolveShareModalProps> = (props) => {
  const [navigated, setNavigated] = createSignal(false);
  const [appFallback, setAppFallback] = createSignal(false);
  let cancelAppAttempt: (() => void) | undefined;
  onCleanup(() => cancelAppAttempt?.());
  const isIos = typeof navigator !== "undefined" &&
    isIosUserAgent(navigator.userAgent, navigator.platform, navigator.maxTouchPoints);

  const [state] = createResource(
    () => props.token,
    async (token): Promise<ResolveState> => {
      if (!token) return { kind: "decoding" };
      let payload: SharePayloadV1;
      try {
        payload = decodeShareToken(token);
      } catch (e) {
        return { kind: "invalid", error: e instanceof Error ? e.message : String(e) };
      }
      // node-id match takes precedence — http origin matching could be a
      // future addition (would need to query remotes by base_url).
      const nodeId = payload.s.n ? extractNodeIdStrict(payload.s.n) : null;
      if (nodeId) {
        // the node id in the link might be our OWN local node id (e.g. a
        // link generated from this same device's library) - the local
        // charnel-managed remote has no peer_addr row to match against
        // (it's not a "remote" from its own point of view), so
        // getRemoteByPeerAddr can never find it. check that case first
        // instead of falling through to "unmatched".
        const remote =
          nodeId === getLocalNodeId()
            ? await getTauriManagedRemote()
            : await getRemoteByPeerAddr(nodeId);
        if (remote) {
          const targetUrl = entityRouteFor(payload, remote.remote_id);
          debug("ResolveShareModal", `matched remote ${remote.name} -> ${targetUrl}`);
          // for song shares with parent album id, prime the highlight signal
          // before navigating so AlbumDetailView picks it up on mount.
          if (payload.k === "song" && payload.p) {
            setHighlightedSongId(payload.i);
          }
          // auto-navigate. setting hash here triggers HashRouter; the modal
          // closes itself on the next tick via the effect below.
          if (props.autoNavigate !== false) {
            setTimeout(() => {
              window.location.hash = targetUrl;
              setNavigated(true);
              props.onClose();
            }, 250);
          }
          return { kind: "matched", payload, targetUrl };
        }
        // no remote for this node yet - persist a pending-remote row (for
        // every share kind, not just radio_station) so this node shows up
        // in the add-remote modal's "pending connections" list even if the
        // user dismisses this modal without acting on it right away.
        await ensurePendingRemoteForNode(nodeId);
      }
      return { kind: "unmatched", payload };
    }
  );

  const isOpen = () => props.token !== null && !navigated();

  return (
    <Modal
      isOpen={isOpen()}
      onClose={props.onClose}
      disableBackdropClose
      title="something nice for you!"
      size="md"
    >
      <div class="p-4 space-y-4">
        <Show when={state.loading || state()?.kind === "decoding"}>
          <p class="text-sm text-[var(--color-text-secondary)]">opening shared link…</p>
        </Show>

        <Show when={state()?.kind === "invalid"}>
          {(_) => {
            const s = state() as Extract<ResolveState, { kind: "invalid" }>;
            return (
              <>
                <p class="text-sm text-[var(--color-text-primary)]">
                  this share link lookz invalid? sorry about that.
                </p>
                <p class="text-xs font-mono text-[var(--color-text-tertiary)] break-all">
                  {s.error}
                </p>
                <div class="flex justify-end">
                  <button
                    type="button"
                    onClick={props.onClose}
                    class="px-3 py-1.5 text-sm rounded-md bg-[var(--color-bg-tertiary)] hover:bg-[var(--color-bg-hover)] text-[var(--color-text-primary)] border border-[var(--color-border-default)]"
                  >
                    close
                  </button>
                </div>
              </>
            );
          }}
        </Show>

        <Show when={state()?.kind === "matched"}>
          {(_) => {
            const s = state() as Extract<ResolveState, { kind: "matched" }>;
            return (
              <>
                <ShareEntityInfo payload={s.payload} />
                <Show when={props.autoNavigate !== false} fallback={
                  <Button variant="primary" onClick={() => {
                    window.location.hash = s.targetUrl;
                    props.onClose();
                  }}>
                    open shared item
                  </Button>
                }>
                  <p class="text-sm text-[var(--color-text-secondary)]">
                    one sec! opening {s.payload.k} on connected remote…
                  </p>
                </Show>
              </>
            );
          }}
        </Show>

        <Show when={state()?.kind === "unmatched"}>
          {(_) => {
            const s = state() as Extract<ResolveState, { kind: "unmatched" }>;
            const nodeId = s.payload.s.n ? extractNodeIdStrict(s.payload.s.n) : null;
            return (
              <>
                <ShareEntityInfo payload={s.payload} />

                <Show when={s.payload.k === "radio_station" && !!nodeId}>
                  <p>
                    <Button
                      variant="primary"
                      onClick={() => {
                        void startSharedRadioStation({
                          nodeId: nodeId!,
                          stationId: s.payload.i,
                          stationName: s.payload.t,
                        });
                        props.onClose();
                      }}
                    >
                      <Icon name="radioTower" size={24} />
                      play radio station
                    </Button>
                  </p>
                </Show>

                <p class="text-sm text-[var(--color-text-primary)] mt-6 p-2">
                  the shared {s.payload.k === "radio_station" ? "radio station" : s.payload.k} is on
                  a remote you haven't connected to yet; no worry! you can send an access request.{" "}
                  {s.payload.k === "radio_station" &&
                    "otherwise if the radio station is public you can listen without an account."}
                </p>

                <Show when={nodeId}>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      const id = extractNodeIdStrict(s.payload.s.n!) ?? s.payload.s.n!;
                      props.onAddRemote(id);
                      props.onClose();
                    }}
                  >
                    request access
                  </Button>
                </Show>
              </>
            );
          }}
        </Show>
        <Show when={state()?.kind === "matched" || state()?.kind === "unmatched"}>
          <CopyButton
            text={`${DEFAULT_SHARE_WEB_HOST}/?share=${encodeURIComponent(props.token ?? "")}#`}
            label="copy link"
            title="copy share link"
          />
        </Show>
        <Show when={!isCharnelMode() && (state()?.kind === "matched" || state()?.kind === "unmatched")}>
          <p class="text-sm text-[var(--color-text-primary)] mt-6 p-2">
            or open this in the freqhole app (note: you can paste the link into the search input).
          </p>
          <button
            type="button"
            onClick={() => {
              cancelAppAttempt?.();
              setAppFallback(false);
              cancelAppAttempt = tryOpenApp(`freqhole://o/${encodeURIComponent(props.token ?? "")}`, {
                onFallback: () => setAppFallback(true),
              });
            }}
            class="inline-block px-3 py-2 text-sm rounded-md bg-[var(--color-bg-tertiary)] hover:bg-[var(--color-bg-hover)] text-[var(--color-text-primary)] border border-[var(--color-border-default)]"
          >
            open in freqhole app
            <Icon name="externalLink" size={16} className="inline-block ml-2" />
          </button>
          <Show when={isIos}>
            <p class="text-sm text-[var(--color-text-secondary)]">
              on iOS, tap the button to open the app; your browser may show an alert if it isn't installed.
            </p>
          </Show>
          <Show when={appFallback()}>
            <p role="status" class="text-sm text-[var(--color-text-secondary)]">
              couldn't open the app; you can continue in the browser.
            </p>
          </Show>
        </Show>
      </div>
    </Modal>
  );
};

// ---- internal --------------------------------------------------------------

function entityRouteFor(payload: SharePayloadV1, remoteId: string): string {
  switch (payload.k) {
    case "album":
      return `/${remoteId}/albums/${encodeURIComponent(payload.i)}`;
    case "playlist":
      return `/${remoteId}/playlists/${encodeURIComponent(payload.i)}`;
    case "artist":
      return `/${remoteId}/artists/${encodeURIComponent(payload.i)}`;
    case "video":
      return `/${remoteId}/video/${encodeURIComponent(payload.i)}`;
    case "video_series":
      return `/${remoteId}/video/series/${encodeURIComponent(payload.i)}`;
    case "song":
      // song-detail route doesn't exist — land on the album page when we
      // know it (highlight is set separately), otherwise drop to feed.
      if (payload.p) {
        return `/${remoteId}/albums/${encodeURIComponent(payload.p)}`;
      }
      return getDefaultRoute(remoteId);
    case "radio_station": {
      const params = new URLSearchParams();
      // source identity is optional, but node id gives the radio view
      // enough context to discover the right peer automatically.
      if (payload.s.n) {
        params.append("node_id", extractNodeIdStrict(payload.s.n) ?? payload.s.n);
      } else if (payload.s.h) {
        params.append("node_id", payload.s.h);
      }
      params.append("station_id", payload.i);
      if (payload.t) params.append("station_name", payload.t);
      const q = params.toString();
      return q ? `/radio?${q}` : "/radio";
    }
    default:
      return getDefaultRoute(remoteId);
  }
}

// renders the title, artist, and album from a share payload.
// fields are display-only (not trusted) and all optional. for a
// radio_station share, `a` carries the station's description instead of
// an artist name (stations have no artist - see RadioView.tsx's
// openStationShare) so it renders as plain body text instead of the
// tertiary "artist" styling used for every other kind.
function ShareEntityInfo(props: { payload: SharePayloadV1 }) {
  const p = () => props.payload;
  const isRadioStation = () => p().k === "radio_station";
  return (
    <div class="mb-4 space-y-0.5">
      <Show when={p().t}>
        <p class="text-lg font-semibold text-[var(--color-text-primary)]">{p().t}</p>
      </Show>
      <Show when={p().al}>
        <p class="text-sm text-[var(--color-text-secondary)]">{p().al}</p>
      </Show>
      <Show when={p().a}>
        <p
          class={
            isRadioStation()
              ? "text-sm text-[var(--color-text-secondary)]"
              : "text-sm text-[var(--color-text-tertiary)]"
          }
        >
          {p().a}
        </p>
      </Show>
      <Show when={p().k === "video" && p().st}>
        <p class="text-sm text-[var(--color-text-tertiary)]">episode of {p().st}</p>
      </Show>
      <Show when={p().rn}>
        <p class="text-xs text-[var(--color-text-tertiary)]">from {p().rn}</p>
      </Show>
    </div>
  );
}
