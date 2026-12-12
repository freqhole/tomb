import { createRoot, createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type QueueOptions = {
  queryKey: unknown[];
  enabled: boolean;
  refetchInterval?: unknown;
  queryFn: (context: { signal: AbortSignal }) => Promise<boolean>;
};
type Remote = { remote_id: string };
const mocks = vi.hoisted(() => ({
  factories: [] as Array<() => QueueOptions>,
  cached: new Map<string, string>(),
  receive: undefined as ((revision: string | undefined) => void) | undefined,
  observer: undefined as ((revision: string, requestedAt: number, remote: Remote) => void) | undefined,
  subscribe: vi.fn(),
  getClient: vi.fn(),
  refreshQueue: vi.fn(),
  unsubscribe: vi.fn(),
  queue: [] as unknown[],
  cache: {
    getQueryData: vi.fn(),
    setQueryData: vi.fn(),
    invalidateQueries: vi.fn(),
  },
}));
vi.mock("@tanstack/solid-query", () => ({
  createQuery: (factory: () => QueueOptions) => {
    mocks.factories.push(factory);
    return {};
  },
  useQueryClient: () => mocks.cache,
}));
vi.mock("../music/data/currentState", () => ({
  getCurrentRemote: () => ({ remote_id: "one" }),
}));
vi.mock("../app/api/client", () => ({
  getClientForRemote: mocks.getClient,
  subscribeLibraryAvailabilityRevisions: (
    _id: string,
    observer: NonNullable<typeof mocks.observer>,
  ) => {
    mocks.observer = observer;
    return mocks.unsubscribe;
  },
}));
vi.mock("../app/services/storage/db", () => ({
  appState: () => ({ queue: mocks.queue }),
}));
vi.mock("../music/services/queue/refreshAvailability", () => ({
  refreshQueuedAvailability: mocks.refreshQueue,
}));
vi.mock("./logger", () => ({ error: vi.fn() }));
import { useLibraryAvailability } from "./useLibraryAvailability";

async function settle() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.factories.length = 0;
  mocks.cached.clear();
  mocks.queue = [];
  mocks.receive = undefined;
  mocks.observer = undefined;
  mocks.cache.getQueryData.mockImplementation((key) => mocks.cached.get(JSON.stringify(key)));
  mocks.cache.setQueryData.mockImplementation((key, value) => {
    mocks.cached.set(JSON.stringify(key), value);
  });
  mocks.cache.invalidateQueries.mockResolvedValue(undefined);
  mocks.subscribe.mockImplementation(async function* (signal: AbortSignal) {
    while (!signal.aborted) {
      const next = await new Promise<string | undefined>((resolve) => {
        mocks.receive = resolve;
        signal.addEventListener("abort", () => resolve(undefined), { once: true });
      });
      if (next === undefined) return;
      yield next;
    }
  });
  mocks.getClient.mockResolvedValue({ transport: { subscribeLibraryAvailability: mocks.subscribe } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("request-driven library availability", () => {
  it("shares a single subscription across views and makes no idle requests", async () => {
    vi.useFakeTimers();
    const dispose = createRoot((dispose) => {
      useLibraryAvailability();
      useLibraryAvailability();
      return dispose;
    });
    try {
      await settle();
      expect(mocks.subscribe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(mocks.getClient).toHaveBeenCalledTimes(1);
      expect(mocks.cache.invalidateQueries).not.toHaveBeenCalled();
      expect(mocks.factories.every((factory) => factory().refetchInterval === undefined)).toBe(true);
    } finally {
      dispose();
    }
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("invalidates media once per revision and ignores responses started before a push", async () => {
    vi.spyOn(performance, "now").mockReturnValue(30);
    const dispose = createRoot((dispose) => {
      useLibraryAvailability();
      return dispose;
    });
    try {
      await settle();
      mocks.receive?.("new");
      await settle();
      const { predicate } = mocks.cache.invalidateQueries.mock.calls[0][0];
      for (const key of [
        ["songs", "one"], ["library-albums", "one"], ["album-status-counts", "one"],
        ["known-offline-media", "one", "songs"], ["video-series", "one"],
        ["offline-media-summary", "one"], ["playlists", "playlist-id", "songs"],
      ]) expect(predicate({ queryKey: key })).toBe(true);
      expect(predicate({ queryKey: ["library-availability-revision", "one"] })).toBe(false);
      expect(predicate({ queryKey: ["users", "one"] })).toBe(false);
      expect(predicate({ queryKey: ["songs", "other"] })).toBe(false);
      expect(predicate({ queryKey: ["offline-media-summary", "other"] })).toBe(false);
      mocks.observer?.("old", 10, { remote_id: "one" });
      mocks.observer?.("new", 40, { remote_id: "one" });
      expect(mocks.cache.invalidateQueries).toHaveBeenCalledTimes(1);
      mocks.observer?.("next", 50, { remote_id: "one" });
      expect(mocks.cache.invalidateQueries).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
    }
  });

  it("keeps the shared stream alive until its last view unmounts", async () => {
    const first = createRoot((dispose) => {
      useLibraryAvailability();
      return dispose;
    });
    const second = createRoot((dispose) => {
      useLibraryAvailability();
      return dispose;
    });
    try {
      await settle();
      first();
      expect(mocks.unsubscribe).not.toHaveBeenCalled();
      expect(mocks.subscribe.mock.calls[0][0].aborted).toBe(false);
      mocks.receive?.("still-live");
      await settle();
      expect(mocks.cached.get(JSON.stringify(["library-availability-revision", "one"]))).toBe("still-live");
    } finally {
      second();
    }
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
    expect(mocks.subscribe.mock.calls[0][0].aborted).toBe(true);
  });

  it("HTTP catches up from ordinary responses without opening a stream", async () => {
    mocks.getClient.mockResolvedValue({ transport: {} });
    const dispose = createRoot((dispose) => {
      useLibraryAvailability(() => ({ remote_id: "two" }));
      return dispose;
    });
    try {
      await settle();
      mocks.observer?.("changed", 10, { remote_id: "two" });
      await settle();
      expect(mocks.subscribe).not.toHaveBeenCalled();
      const { predicate } = mocks.cache.invalidateQueries.mock.calls[0][0];
      expect(predicate({ queryKey: ["songs", "one"] })).toBe(false);
      expect(predicate({ queryKey: ["songs", "two"] })).toBe(true);
    } finally {
      dispose();
    }
  });

  it("does not let a delayed initial snapshot overwrite a newer response", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10);
    const dispose = createRoot((dispose) => {
      useLibraryAvailability();
      return dispose;
    });
    try {
      await settle();
      mocks.observer?.("new", 20, { remote_id: "one" });
      clock.mockReturnValue(30);
      mocks.receive?.("old");
      await settle();
      expect(mocks.cache.invalidateQueries).toHaveBeenCalledTimes(1);
      expect(mocks.cached.get(JSON.stringify(["library-availability-revision", "one"]))).toBe("new");
    } finally {
      dispose();
    }
  });

  it("repairs missed events and reconnects only when another request arrives", async () => {
    const dispose = createRoot((dispose) => {
      useLibraryAvailability();
      return dispose;
    });
    try {
      await settle();
      mocks.receive?.(undefined);
      await settle();
      expect(mocks.subscribe).toHaveBeenCalledTimes(1);
      mocks.observer?.("missed", 10, { remote_id: "one" });
      await settle();
      expect(mocks.subscribe).toHaveBeenCalledTimes(2);
      expect(mocks.cached.get(JSON.stringify(["library-availability-revision", "one"]))).toBe("missed");
    } finally {
      dispose();
    }
  });

  it("refreshes queued media on membership changes without a revision poll", async () => {
    mocks.queue = [{
      kind: "song",
      song: { id: "song", source_type: "remote", remote_server_id: "one", queue_entry_id: "entry" },
    }];
    mocks.refreshQueue.mockResolvedValue(undefined);
    const dispose = createRoot((dispose) => {
      useLibraryAvailability();
      return dispose;
    });
    try {
      await settle();
      const options = mocks.factories[0]();
      expect(options.enabled).toBe(true);
      expect(options.queryKey[3]).toBe('[["song","song","entry"]]');
      const signal = new AbortController().signal;
      await expect(options.queryFn({ signal })).resolves.toBe(true);
      expect(mocks.refreshQueue).toHaveBeenCalledWith({ remote_id: "one" }, signal);
    } finally {
      dispose();
    }
  });

  it("tears down subscriptions on remote changes and disables local queue refreshes", async () => {
    const state = createRoot((dispose) => {
      const [remote, setRemote] = createSignal<Remote>();
      useLibraryAvailability(remote);
      return { dispose, setRemote };
    });
    try {
      expect(mocks.factories[0]().enabled).toBe(false);
      state.setRemote({ remote_id: "one" });
      await settle();
      expect(mocks.subscribe).toHaveBeenCalledTimes(1);
      state.setRemote(undefined);
      expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
      expect(mocks.factories[0]().enabled).toBe(false);
    } finally {
      state.dispose();
    }
  });
});
