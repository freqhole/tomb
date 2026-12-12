import { createQuery, useQueryClient, type QueryClient } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js";
import {
  getClientForRemote,
  subscribeLibraryAvailabilityRevisions,
  type ApiClient,
  type RemoteLike,
} from "../app/api/client";
import { getCurrentRemote } from "../music/data/currentState";
import { error } from "./logger";
import { refreshQueuedAvailability } from "../music/services/queue/refreshAvailability";
import { appState } from "../app/services/storage/db";

const MEDIA_QUERY_ROOTS = new Set([
  "songs", "albums", "album", "artists", "artist", "playlists",
  "videos", "video-series", "playlist-video-items", "search", "favorites",
  "library-albums", "album-status-counts", "known-offline-media",
  "offline-media-summary",
]);

interface Subscription {
  references: number;
  revision: Accessor<string | undefined>;
  release: () => void;
}
const subscriptions = new WeakMap<QueryClient, Map<string, Subscription>>();

function acquire(cache: QueryClient, remote: RemoteLike & { remote_id: string }): Subscription {
  let remotes = subscriptions.get(cache);
  if (!remotes) subscriptions.set(cache, remotes = new Map());
  const existing = remotes.get(remote.remote_id);
  if (existing) {
    existing.references++;
    return existing;
  }
  const [revision, setRevision] = createSignal(
    cache.getQueryData<string>(["library-availability-revision", remote.remote_id]),
  );
  const controller = new AbortController();
  let streaming = false;
  let observedAt = -Infinity;

  const apply = (next: string, requestedAt: number) => {
    if (controller.signal.aborted || requestedAt <= observedAt) return;
    observedAt = requestedAt;
    if (revision() === next) return;
    setRevision(next);
    cache.setQueryData(["library-availability-revision", remote.remote_id], next);
    void cache.invalidateQueries({
      predicate: (query) => {
        const root = query.queryKey[0];
        if (typeof root !== "string" || !MEDIA_QUERY_ROOTS.has(root)) return false;
        if (query.queryKey.includes(remote.remote_id)) return true;
        // these legacy detail keys don't carry a source; scoped list keys do.
        return getCurrentRemote()?.remote_id === remote.remote_id &&
          (root === "artist" ||
            (root === "album" && query.queryKey.length === 2) ||
            (root === "playlists" && query.queryKey[2] === "songs"));
      },
    }).catch((cause) => error("availability", "failed to refresh library queries", cause));
  };

  const start = async (target: RemoteLike) => {
    if (streaming || controller.signal.aborted) return;
    streaming = true;
    const requestedAt = performance.now();
    try {
      const client: ApiClient = await getClientForRemote(target);
      if (controller.signal.aborted) return;
      const subscribe = client.transport.subscribeLibraryAvailability;
      if (!subscribe) return;
      let initial = true;
      for await (const next of subscribe.call(client.transport, controller.signal)) {
        apply(next, initial ? requestedAt : performance.now());
        initial = false;
      }
    } catch (cause) {
      if (!controller.signal.aborted)
        error("availability", "availability subscription stopped; next request will catch up", cause);
    } finally {
      streaming = false;
    }
  };
  const unsubscribe = subscribeLibraryAvailabilityRevisions(
    remote.remote_id,
    (next, requestedAt, target) => {
      apply(next, requestedAt);
      // reconnect on ordinary traffic, not an idle retry/polling timer.
      void start(target);
    },
  );
  const entry: Subscription = {
    references: 1,
    revision,
    release: () => {
      if (--entry.references !== 0) return;
      controller.abort();
      unsubscribe();
      remotes.delete(remote.remote_id);
    },
  };
  remotes.set(remote.remote_id, entry);
  void start(remote);
  return entry;
}

export function useLibraryAvailability(
  remote: () => RemoteLike | undefined = () => getCurrentRemote() ?? undefined,
) {
  const cache = useQueryClient();
  const [subscription, setSubscription] = createSignal<Subscription>();
  createEffect(() => {
    const target = remote();
    setSubscription(undefined);
    if (!target?.remote_id) return;
    const entry = acquire(cache, { ...target, remote_id: target.remote_id });
    setSubscription(entry);
    onCleanup(entry.release);
  });
  const queueKey = createMemo(() => JSON.stringify(
    (appState()?.queue ?? []).flatMap((item) => {
      const media = item.kind === "song" ? item.song : item.video;
      return media.source_type === "remote" && media.remote_server_id === remote()?.remote_id
        ? [[item.kind, media.id, media.queue_entry_id]]
        : [];
    }),
  ));
  const queue = createQuery<boolean>(() => ({
    queryKey: ["queue-availability", remote()?.remote_id, subscription()?.revision(), queueKey()],
    enabled: !!remote()?.remote_id && queueKey() !== "[]",
    staleTime: Infinity,
    retry: 1,
    queryFn: async ({ signal }) => {
      const target = remote();
      if (!target) throw new Error("queue availability requires a remote");
      await refreshQueuedAvailability(target, signal);
      return true;
    },
  }));
  createEffect(() => {
    if (queue.error)
      error("availability", "failed to refresh queued media availability", queue.error);
  });
}
