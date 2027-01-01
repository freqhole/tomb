// remotes settings view - displays configured remotes and allows deletion
import { createSignal, createResource, onMount, Show, For } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { buildNodeShareUrl } from "@freqhole/haruspex/share";
import {
  getAllRemotes,
  deleteRemote,
  checkRemoteHealth,
} from "../../app/services/remotes/remoteManager";
import { logout } from "../../app/services/remotes/authService";
import {
  getAuthStatus,
  refreshAll as refreshAllAuthStatus,
  refreshOne as refreshOneAuthStatus,
  setLoggedOut as setAuthStatusLoggedOut,
} from "../../app/services/remotes/authStatusStore";
import { initAppDB } from "../../app/services/storage/db";
import {
  STORE_QUEUE_HISTORY,
  type QueueHistoryEntry,
  type Remote,
  isHttpRemote,
  isP2PRemote,
} from "../../app/services/storage/types";
import { debug } from "../../utils/logger";
import { toast } from "../../components/feedback/Toast";
import { isCharnelMode } from "../../app/services/charnel";
import { Icon } from "../../components/icons/registry";
import { ReauthModal } from "../../components/auth/ReauthModal";
import { CopyButton } from "../../components/buttons/CopyButton";
import { QrCodeModal } from "../../components/modals/QrCodeModal";
import { DEFAULT_SHARE_WEB_HOST } from "../../utils/permalink";
import { formatDate } from "../../utils/dateTime";
import { truncateMiddle } from "../../utils/truncate";
import { resolveBlobUrl } from "../../music/services/storage/blobResolver";
import {
  getRemoteCacheStats,
  clearBlobCache,
  type RemoteCacheStats,
} from "../../music/services/cache/blobCache";
import { formatBytes } from "../services/storageManager";

import { extractNodeId } from "../../app/services/remotes/peerAddr";
import { useVisualViewportStyle } from "../../components/overlays/visualViewport";

// confirmation dialog component
function ConfirmDialog(props: {
  isOpen: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const viewportStyle = useVisualViewportStyle();
  return (
    <Show when={props.isOpen}>
      <div style={viewportStyle()} class="z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
        <div class="bg-[var(--color-bg-elevated)] border border-[var(--color-border-default)] rounded-lg p-6 max-w-md w-full mx-4 shadow-xl max-h-full overflow-y-auto">
          <h3 class="text-lg font-semibold text-[var(--color-text-primary)] mb-2">{props.title}</h3>
          <p class="text-sm text-[var(--color-text-secondary)] mb-6">{props.message}</p>
          <div class="flex gap-3 justify-end">
            <button
              class="px-4 py-2 text-sm font-medium rounded-lg border border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)] transition-colors"
              onClick={props.onCancel}
            >
              cancel
            </button>
            <button
              class="px-4 py-2 text-sm font-medium rounded-lg bg-red-600 hover:bg-red-700 text-white transition-colors"
              onClick={props.onConfirm}
            >
              {props.confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
}

// remote image component that handles P2P blob resolution
function RemoteImage(props: { remote: Remote }) {
  // for P2P remotes with image_blob_id, resolve via blob resolver
  const isP2P = () => isP2PRemote(props.remote);

  const [resolvedUrl] = createResource(
    () =>
      isP2P() && props.remote.image_blob_id
        ? { blobId: props.remote.image_blob_id, remoteId: props.remote.remote_id }
        : null,
    async (params) => {
      if (!params) return null;
      try {
        return await resolveBlobUrl(params.blobId, params.remoteId);
      } catch (e) {
        debug("RemoteImage", `failed to resolve blob: ${e}`);
        return null;
      }
    }
  );

  // for HTTP remotes, use direct URL
  const httpImageUrl = () =>
    isHttpRemote(props.remote) && props.remote.image_url
      ? `${props.remote.base_url}${props.remote.image_url}`
      : null;

  const imageUrl = () => (isP2P() ? resolvedUrl() : httpImageUrl());

  return (
    <Show
      when={imageUrl() || (isP2P() && props.remote.image_blob_id && resolvedUrl.loading)}
      fallback={
        <div class="w-12 h-12 rounded-lg bg-[var(--color-bg-tertiary)] flex items-center justify-center shrink-0">
          <span class="text-xl">🌐</span>
        </div>
      }
    >
      <Show
        when={resolvedUrl.loading}
        fallback={
          <img
            src={imageUrl()!}
            alt={props.remote.name}
            class="w-12 h-12 rounded-lg object-cover shrink-0"
            onError={(e) => {
              e.currentTarget.style.display = "none";
            }}
          />
        }
      >
        <div class="w-12 h-12 rounded-lg bg-[var(--color-bg-tertiary)] flex items-center justify-center shrink-0 animate-pulse">
          <span class="text-xl opacity-50">🌐</span>
        </div>
      </Show>
    </Show>
  );
}

// delete queue history entries associated with a remote
async function deleteQueueHistoryForRemote(remoteId: string): Promise<number> {
  const db = await initAppDB();
  const allEntries = await db.getAll(STORE_QUEUE_HISTORY);

  // filter entries that belong to this remote (by server_remote_id)
  const entriesToDelete = allEntries.filter(
    (entry: QueueHistoryEntry) => entry.server_remote_id === remoteId
  );

  // delete each matching entry
  for (const entry of entriesToDelete) {
    await db.delete(STORE_QUEUE_HISTORY, entry.id);
  }

  return entriesToDelete.length;
}

export function RemotesSettingsView() {
  const navigate = useNavigate();
  const [remotes, setRemotes] = createSignal<Remote[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [deleting, setDeleting] = createSignal<string | null>(null);
  const [loggingOut, setLoggingOut] = createSignal<string | null>(null);
  const [rechecking, setRechecking] = createSignal<string | null>(null);
  // qr modal state
  const [qrPayload, setQrPayload] = createSignal<{
    payload: string;
    name: string;
  } | null>(null);
  // auth status per remote: null = checking, AuthInfo = resolved.
  // sourced from the global authStatusStore so other views (share modal,
  // eligible-remotes service, etc.) see the same data.
  const authStatus = getAuthStatus();
  // reauth modal state
  const [reauthRemote, setReauthRemote] = createSignal<Remote | null>(null);
  // cache stats per remote
  const [cacheStats, setCacheStats] = createSignal<Map<string, RemoteCacheStats>>(new Map());
  const [clearingCache, setClearingCache] = createSignal<string | null>(null);

  // confirmation dialog state
  const [confirmDialog, setConfirmDialog] = createSignal<{
    isOpen: boolean;
    remote: Remote | null;
  }>({
    isOpen: false,
    remote: null,
  });

  const refreshRemotes = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await getAllRemotes();
      setRemotes(data);
      // check auth status for each remote (fire-and-forget; store updates
      // are reactive)
      void refreshAllAuthStatus(data);
      // fetch cache stats for each remote
      refreshCacheStats(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to load remotes");
    } finally {
      setLoading(false);
    }
  };

  const refreshCacheStats = async (remoteList: Remote[]) => {
    const statsMap = new Map<string, RemoteCacheStats>();
    await Promise.all(
      remoteList.map(async (remote) => {
        try {
          const stats = await getRemoteCacheStats(remote.remote_id);
          statsMap.set(remote.remote_id, stats);
        } catch {
          // ignore errors, just don't show stats for this remote
        }
      })
    );
    setCacheStats(statsMap);
  };

  onMount(() => {
    refreshRemotes();
  });

  const showDeleteConfirm = (remote: Remote) => {
    setConfirmDialog({
      isOpen: true,
      remote,
    });
  };

  const handleConfirmDelete = async () => {
    const dialog = confirmDialog();
    if (!dialog.remote) return;

    setConfirmDialog({ isOpen: false, remote: null });
    setDeleting(dialog.remote.remote_id);

    try {
      // delete associated queue history entries first
      const deletedCount = await deleteQueueHistoryForRemote(dialog.remote.remote_id);
      debug(
        "RemotesSettings",
        `deleted ${deletedCount} queue history entries for remote ${dialog.remote.name}`
      );

      // clear cached blobs for this remote
      await clearBlobCache(dialog.remote.remote_id);
      debug("RemotesSettings", `cleared blob cache for remote ${dialog.remote.name}`);

      // then delete the remote itself
      await deleteRemote(dialog.remote.remote_id);
      await refreshRemotes();
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to delete remote");
    } finally {
      setDeleting(null);
    }
  };

  const handleClearCache = async (remote: Remote) => {
    setClearingCache(remote.remote_id);
    try {
      await clearBlobCache(remote.remote_id);
      toast.success(`cleared cache for ${remote.name}`);
      // refresh stats
      const stats = await getRemoteCacheStats(remote.remote_id);
      setCacheStats((prev) => {
        const next = new Map(prev);
        next.set(remote.remote_id, stats);
        return next;
      });
    } catch (err) {
      toast.error("failed to clear cache");
    } finally {
      setClearingCache(null);
    }
  };

  const handleCancel = () => {
    setConfirmDialog({ isOpen: false, remote: null });
  };

  const handleLogout = async (remote: Remote) => {
    // P2P and charnel-managed remotes don't use HTTP auth
    if (!isHttpRemote(remote) || remote.is_charnel_managed || !remote.base_url) {
      toast.info("this remote doesn't use HTTP auth");
      return;
    }
    setLoggingOut(remote.remote_id);
    try {
      // call the logout endpoint to clear session cookie
      const result = await logout(remote.base_url);
      if (!result.success) {
        toast.error(result.error || "logout failed");
        return;
      }

      toast.success(`logged out from ${remote.name}`);
      // update auth status
      setAuthStatusLoggedOut(remote.remote_id);

      // refresh remotes list
      const updated = await getAllRemotes();
      setRemotes(updated);
    } catch (err) {
      toast.error("logout failed");
    } finally {
      setLoggingOut(null);
    }
  };

  const handleLogin = (remote: Remote) => {
    // P2P and charnel-managed remotes don't use HTTP auth
    if (!isHttpRemote(remote) || remote.is_charnel_managed || !remote.base_url) return;
    setReauthRemote(remote);
  };

  const handleRecheckStatus = async (remote: Remote) => {
    setRechecking(remote.remote_id);
    // use a fresh remote ref after health check - the captured `remote` may
    // have is_offline:true, which causes resolveOne to bail immediately
    let freshRemote = remote;
    try {
      const isOnline = await checkRemoteHealth(remote);
      // refresh remote list to pick up updated is_offline flag
      const updated = await getAllRemotes();
      setRemotes(updated);
      freshRemote = updated.find((r) => r.remote_id === remote.remote_id) ?? remote;
      debug(
        "remotes-settings",
        "check status: isOnline=%s is_offline=%s",
        isOnline,
        freshRemote.is_offline
      );
      if (isOnline) {
        toast.success(`${remote.name} is online`);
      }
    } catch (err) {
      debug("remotes-settings", "check status: health check threw", err);
      toast.error("failed to check server status");
    }
    // always refresh auth regardless of health check outcome, using
    // the fresh remote so is_offline is current.
    try {
      debug(
        "remotes-settings",
        "check status: refreshing auth for %s (is_offline=%s)",
        freshRemote.remote_id,
        freshRemote.is_offline
      );
      await refreshOneAuthStatus(freshRemote);
      debug(
        "remotes-settings",
        "check status: auth refreshed → %o",
        authStatus().get(remote.remote_id)
      );
    } finally {
      setRechecking(null);
    }
  };

  const handleReauthSuccess = async () => {
    const remote = reauthRemote();
    if (remote) {
      toast.success(`signed in to ${remote.name}`);
      // re-fetch auth status to get username/role
      await refreshOneAuthStatus(remote);
    }
    setReauthRemote(null);
  };

  return (
    <div class="p-4 wide:p-6">
      <div class="mb-6">
        <h1 class="text-xl font-semibold text-[var(--color-text-primary)] mb-1">remotes</h1>
        <p class="text-sm text-[var(--color-text-muted)]">manage connected music servers</p>
      </div>

      <Show when={loading()}>
        <div class="flex items-center justify-center py-12">
          <div class="animate-spin rounded-full h-8 w-8 border-2 border-[var(--color-accent-500)] border-t-transparent" />
        </div>
      </Show>

      <Show when={error()}>
        <div class="bg-red-600/20 border border-red-600/30 rounded-lg p-4 mb-4">
          <p class="text-sm text-red-400">{error()}</p>
        </div>
      </Show>

      <Show when={!loading() && !error()}>
        <Show
          when={remotes().length > 0}
          fallback={
            <div class="text-center py-12">
              <div class="text-4xl mb-3">🌐</div>
              <p class="text-[var(--color-text-muted)] text-sm">no remotes configured</p>
              <p class="text-[var(--color-text-muted)] text-xs mt-1">
                add a remote server from the main menu to get started
              </p>
            </div>
          }
        >
          <div class="space-y-3">
            <For each={remotes()}>
              {(remote) => {
                const isLocal = () => {
                  // charnel-managed remotes are always local
                  if (remote.is_charnel_managed) return true;
                  if (!isHttpRemote(remote) || !remote.base_url) return false;
                  const url = remote.base_url.toLowerCase();
                  return (
                    url.includes("localhost") || url.includes("127.0.0.1") || url.includes("[::1]")
                  );
                };
                const isP2P = () => isP2PRemote(remote);
                return (
                  <div class="bg-[var(--color-bg-secondary)] border border-[var(--color-border-subtle)] rounded-lg p-4">
                    <div class="flex items-start gap-4">
                      {/* server image or home icon for tauri-managed */}
                      <Show
                        when={remote.is_charnel_managed}
                        fallback={<RemoteImage remote={remote} />}
                      >
                        <div class="w-12 h-12 rounded-lg bg-[var(--color-bg-tertiary)] flex items-center justify-center shrink-0">
                          <Icon name="home" size={24} color="var(--color-accent-500)" />
                        </div>
                      </Show>

                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-2 mb-1 flex-wrap">
                          <h3 class="text-sm font-medium text-[var(--color-text-primary)] truncate">
                            {remote.name}
                          </h3>
                          <Show when={remote.is_charnel_managed}>
                            <span class="px-1.5 py-0.5 text-xs font-medium bg-[var(--color-accent-500)]/20 text-[var(--color-accent-500)] rounded">
                              embedded
                            </span>
                          </Show>
                          <Show when={isP2P()}>
                            <span class="px-1.5 py-0.5 text-xs font-medium bg-purple-600/20 text-purple-400 rounded">
                              p2p
                            </span>
                          </Show>
                          <Show when={isLocal() && !remote.is_charnel_managed}>
                            <span class="px-1.5 py-0.5 text-xs font-medium bg-blue-600/20 text-blue-400 rounded">
                              local
                            </span>
                          </Show>
                          <Show when={remote.is_active}>
                            <span class="px-1.5 py-0.5 text-xs font-medium bg-green-600/20 text-green-400 rounded">
                              active
                            </span>
                          </Show>
                          <Show when={remote.is_offline}>
                            <span class="px-1.5 py-0.5 text-xs font-medium bg-red-600/20 text-red-400 rounded">
                              offline
                            </span>
                          </Show>
                          <Show when={remote.is_offline === false}>
                            <span class="px-1.5 py-0.5 text-xs font-medium bg-green-600/20 text-green-400 rounded">
                              online
                            </span>
                          </Show>
                        </div>
                        <Show when={remote.base_url}>
                          <div class="flex flex-wrap items-center gap-2 mb-2">
                            <p
                              class="text-xs text-[var(--color-text-muted)] truncate"
                              title={remote.base_url}
                            >
                              {remote.base_url}
                            </p>
                            <CopyButton
                              text={remote.base_url!}
                              label="copy"
                              copiedLabel="copied!"
                              title="copy url"
                            />
                            <button
                              type="button"
                              class="text-xs px-2 py-0.5 rounded bg-[var(--color-bg-tertiary)] hover:bg-[var(--color-bg-quaternary)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] border border-[var(--color-border-default)] transition-colors"
                              onClick={() =>
                                setQrPayload({
                                  payload: remote.base_url!,
                                  name: remote.name,
                                })
                              }
                              title="show qr code"
                            >
                              qr code
                            </button>
                          </div>
                        </Show>
                        <Show when={remote.peer_addr}>
                          <div class="flex flex-wrap items-center gap-2 mb-2">
                            <p
                              class="text-xs text-[var(--color-text-muted)] font-mono truncate"
                              title={extractNodeId(remote.peer_addr!)}
                            >
                              node id: {truncateMiddle(extractNodeId(remote.peer_addr!), 24)}
                            </p>
                            <CopyButton
                              text={extractNodeId(remote.peer_addr!)}
                              label="copy"
                              copiedLabel="copied!"
                              title="copy node id"
                            />
                            <button
                              type="button"
                              class="text-xs px-2 py-0.5 rounded bg-[var(--color-bg-tertiary)] hover:bg-[var(--color-bg-quaternary)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] border border-[var(--color-border-default)] transition-colors"
                              onClick={() =>
                                setQrPayload({
                                  payload: buildNodeShareUrl(remote.peer_addr!, DEFAULT_SHARE_WEB_HOST),
                                  name: remote.name,
                                })
                              }
                              title="show qr code"
                            >
                              qr code
                            </button>
                          </div>
                        </Show>
                        {/* logged in user info */}
                        {(() => {
                          const info = authStatus().get(remote.remote_id);
                          if (info?.loggedIn && info.username) {
                            return (
                              <p class="text-xs text-[var(--color-text-secondary)] mb-2">
                                signed in as{" "}
                                <span class="font-medium text-[var(--color-text-primary)]">
                                  {info.username}
                                </span>
                                <Show when={info.role}>
                                  <span class="text-[var(--color-text-muted)]"> ({info.role})</span>
                                </Show>
                              </p>
                            );
                          }
                          return null;
                        })()}
                        <div class="flex items-center gap-4 text-xs text-[var(--color-text-muted)]">
                          <span>added {formatDate(remote.created_at)}</span>
                          <Show when={remote.last_connected_at}>
                            <span>last connected {formatDate(remote.last_connected_at!)}</span>
                          </Show>
                        </div>
                        {/* cache stats */}
                        {(() => {
                          const stats = cacheStats().get(remote.remote_id);
                          if (!stats || stats.totalSize === 0) return null;
                          return (
                            <div class="flex items-center gap-3 mt-2 text-xs">
                              <span class="text-[var(--color-text-muted)]">
                                cache: {formatBytes(stats.totalSize)}
                                {(stats.audioCount > 0 || stats.imageCount > 0) && " ("}
                                {stats.audioCount > 0 && `${stats.audioCount} audio`}
                                {stats.audioCount > 0 && stats.imageCount > 0 && ", "}
                                {stats.imageCount > 0 && `${stats.imageCount} images`}
                                {(stats.audioCount > 0 || stats.imageCount > 0) && ")"}
                              </span>
                              <button
                                class="text-[var(--color-accent-500)] hover:text-[var(--color-accent-400)] disabled:opacity-50"
                                onClick={() => handleClearCache(remote)}
                                disabled={clearingCache() === remote.remote_id}
                              >
                                {clearingCache() === remote.remote_id ? "clearing..." : "clear"}
                              </button>
                            </div>
                          );
                        })()}
                      </div>
                    </div>

                    {/* action buttons - wrapping row */}
                    <div class="flex flex-wrap gap-2 mt-3">
                      {/* profile button: P2P remotes (including charnel) where the caller is logged in */}
                      <Show
                        when={isP2PRemote(remote) && authStatus().get(remote.remote_id)?.loggedIn}
                      >
                        <button
                          class="px-3 py-1.5 text-xs font-medium rounded-lg bg-[var(--color-accent-500)] hover:bg-[var(--color-accent-600)] text-white transition-colors"
                          onClick={() => navigate(`/settings/remotes/${remote.remote_id}/profile`)}
                        >
                          profile
                        </button>
                      </Show>
                      {/* auth status indicator + login/logout button (HTTP remotes only) */}
                      <Show when={!isP2P()}>
                        {(() => {
                          const info = authStatus().get(remote.remote_id);
                          const isChecking = info === null;
                          const isLoggedIn = info?.loggedIn === true;

                          if (isChecking) {
                            return (
                              <button
                                class="px-3 py-1.5 text-xs font-medium rounded-lg bg-[var(--color-bg-tertiary)] text-[var(--color-text-muted)] border border-[var(--color-border-subtle)] cursor-default"
                                disabled
                              >
                                checking...
                              </button>
                            );
                          }

                          if (isLoggedIn) {
                            return (
                              <button
                                class="px-3 py-1.5 text-xs font-medium rounded-lg bg-[var(--color-bg-tertiary)] hover:bg-[var(--color-bg-quaternary)] text-[var(--color-text-secondary)] border border-[var(--color-border-subtle)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                                onClick={() => handleLogout(remote)}
                                disabled={loggingOut() === remote.remote_id}
                              >
                                {loggingOut() === remote.remote_id ? "logging out..." : "logout"}
                              </button>
                            );
                          }

                          // not logged in
                          return (
                            <button
                              class="px-3 py-1.5 text-xs font-medium rounded-lg bg-[var(--color-accent-500)] hover:bg-[var(--color-accent-600)] text-white transition-colors"
                              onClick={() => handleLogin(remote)}
                            >
                              sign in
                            </button>
                          );
                        })()}
                      </Show>
                      <button
                        class="px-3 py-1.5 text-xs font-medium rounded-lg bg-[var(--color-bg-tertiary)] hover:bg-[var(--color-bg-quaternary)] text-[var(--color-text-secondary)] border border-[var(--color-border-subtle)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        onClick={() => handleRecheckStatus(remote)}
                        disabled={rechecking() === remote.remote_id}
                      >
                        {rechecking() === remote.remote_id ? "checking..." : "check status"}
                      </button>
                      {/* admin button: P2P remotes where the caller is an admin */}
                      <Show
                        when={
                          isP2PRemote(remote) &&
                          authStatus().get(remote.remote_id)?.role === "admin"
                        }
                      >
                        <button
                          class="px-3 py-1.5 text-xs font-medium rounded-lg bg-[var(--color-bg-tertiary)] hover:bg-[var(--color-bg-quaternary)] text-[var(--color-text-secondary)] border border-[var(--color-border-subtle)] transition-colors"
                          onClick={() => navigate(`/settings/remotes/${remote.remote_id}/admin`)}
                        >
                          admin
                        </button>
                        <Show when={!isCharnelMode()}>
                          <button
                            class="px-3 py-1.5 text-xs font-medium rounded-lg bg-[var(--color-bg-tertiary)] hover:bg-[var(--color-bg-quaternary)] text-[var(--color-text-secondary)] border border-[var(--color-border-subtle)] transition-colors"
                            onClick={() => navigate(`/settings/remotes/${remote.remote_id}/radio`)}
                            title="manage radio stations on this remote"
                          >
                            radio
                          </button>
                        </Show>
                      </Show>
                      <button
                        class="px-3 py-1.5 text-xs font-medium rounded-lg bg-red-600/20 hover:bg-red-600/30 text-red-400 border border-red-600/30 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        onClick={() => showDeleteConfirm(remote)}
                        disabled={deleting() === remote.remote_id}
                      >
                        {deleting() === remote.remote_id ? "deleting..." : "delete"}
                      </button>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </Show>

      <ConfirmDialog
        isOpen={confirmDialog().isOpen}
        title={`delete ${confirmDialog().remote?.name || "remote"}?`}
        message={`this will remove the remote server "${confirmDialog().remote?.name || ""}" and delete any associated queue history. you'll need to re-add it to access its music again.`}
        confirmLabel="delete"
        onConfirm={handleConfirmDelete}
        onCancel={handleCancel}
      />

      <Show when={reauthRemote()}>
        {(remote) => {
          const r = remote();
          // charnel-managed remotes don't use reauth
          if (r.is_charnel_managed) return null;
          return (
            <ReauthModal
              isOpen={true}
              onClose={() => setReauthRemote(null)}
              onSuccess={handleReauthSuccess}
              baseUrl={isHttpRemote(r) ? (r.base_url ?? "") : ""}
              remoteName={r.name}
            />
          );
        }}
      </Show>

      {/* qr code modal */}
      <QrCodeModal
        isOpen={qrPayload() !== null}
        onClose={() => setQrPayload(null)}
        payload={qrPayload()?.payload ?? ""}
        title={qrPayload() ? `qr code: ${qrPayload()!.name}` : "qr code"}
        subtitle="scan to open this source"
      />
    </div>
  );
}
