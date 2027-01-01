// in-process peer transport with ordered delivery and deterministic settling.
import type { PeerKey } from "../../identity/index.js";
import type { Clock } from "../../peer/ports.js";
import type { Stream, Transport, TransportStatus } from "../../transport/ports.js";
import type { LoopbackNetwork } from "./types.js";

type Handler = Parameters<Transport["onStream"]>[0];

/** how long one settle may take; passing scenarios settle in well under a second, so reaching this means a handler waits for a reply that never comes. */
export const SETTLE_LIMIT_MS = 20_000;

// captured at load so tests that fake timers later still measure real time.
const { setTimeout: wallTimeout, clearTimeout: clearWallTimeout } = globalThis;

/** rejects with `describe()` once `limitMs` of wall time passed before `work` did. */
export async function withinWallTime<T>(limitMs: number, work: Promise<T>, describe: () => string): Promise<T> {
  let timer: ReturnType<typeof wallTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = wallTimeout(() => reject(new Error(describe())), limitMs);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearWallTimeout(timer);
  }
}

function inbox() {
  const queued: Uint8Array[] = [];
  let closed = false;
  let wake: (() => void) | undefined;

  const frames = (async function* () {
    while (true) {
      const frame = queued.shift();
      if (frame !== undefined) yield frame;
      else if (closed) return;
      else await new Promise<void>(resolve => { wake = resolve; });
    }
  })();

  function notify(): void {
    const resume = wake;
    wake = undefined;
    resume?.();
  }

  return {
    frames: () => frames,
    deliver(frame: Uint8Array) {
      queued.push(frame);
      notify();
    },
    close() {
      closed = true;
      notify();
    },
  };
}

export function createLoopbackNetwork(_options: { clock: Clock }): LoopbackNetwork {
  const statuses = new Map<PeerKey, TransportStatus>();
  const statusListeners = new Map<PeerKey, Set<(status: TransportStatus) => void>>();
  const reachable = new Map<PeerKey, Set<(target: PeerKey) => void | Promise<void>>>();
  const handlers = new Map<PeerKey, Set<{ handle: Handler }>>();
  const connections = new Set<{ from: PeerKey; to: PeerKey; close: () => void }>();
  const pending = new Set<Promise<void>>();
  const errors: unknown[] = [];
  let tapped: Uint8Array[] | undefined;
  let activity = 0;

  const statusFor = (peer: PeerKey) => statuses.get(peer) ?? "online";

  function track(work: () => void | Promise<void>, onError?: (error: unknown) => void): Promise<void> {
    activity++;
    const result = Promise.resolve().then(work);
    const completion = result.then(
      () => { pending.delete(completion); },
      error => {
        pending.delete(completion);
        onError?.(error);
      },
    );
    pending.add(completion);
    return result;
  }

  function setConnectionStatus(peer: PeerKey, status: TransportStatus): void {
    if (statusFor(peer) === status) return;
    statuses.set(peer, status);
    for (const listener of statusListeners.get(peer) ?? []) listener(status);
    if (status === "online") {
      for (const [self, listeners] of reachable) {
        if (self !== peer && statusFor(self) === "online") {
          for (const listener of listeners) track(() => listener(peer), (error) => errors.push(error));
        }
      }
    }
    if (status !== "online") {
      for (const connection of connections) {
        if (connection.from === peer || connection.to === peer) connection.close();
      }
    }
  }

  return {
    tap() {
      tapped ??= [];
      return tapped;
    },
    isOnline: peer => statusFor(peer) === "online",
    setOnline: (peer, online) => setConnectionStatus(peer, online ? "online" : "offline"),
    setConnectionStatus,
    transportFor(self) {
      return {
        self,
        status: () => statusFor(self),
        subscribeStatus(listener) {
          const listeners = statusListeners.get(self) ?? new Set();
          listeners.add(listener);
          statusListeners.set(self, listeners);
          return () => {
            listeners.delete(listener);
            if (listeners.size === 0) statusListeners.delete(self);
          };
        },
        subscribeReachable(listener) {
          const listeners = reachable.get(self) ?? new Set();
          reachable.set(self, listeners);
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
            if (listeners.size === 0) reachable.delete(self);
          };
        },
        onStream(handle) {
          const registration = { handle };
          const registered = handlers.get(self) ?? new Set();
          registered.add(registration);
          handlers.set(self, registered);
          return () => {
            if (registered.delete(registration) && registered.size === 0) handlers.delete(self);
          };
        },
        async dial(to) {
          const registered = handlers.get(to);
          if (statusFor(self) !== "online" || statusFor(to) !== "online" || !registered?.size) {
            return { ok: false, error: { kind: "unreachable" } };
          }

          const caller = inbox();
          // each registration receives the caller's frames without competing for reads.
          const receivers = [...registered].map(({ handle }) => ({ handle, input: inbox() }));
          let closed = false;
          const connection = { from: self, to, close };
          connections.add(connection);

          function close(): void {
            if (closed) return;
            closed = true;
            connections.delete(connection);
            caller.close();
            for (const { input } of receivers) input.close();
          }

          function endpoint(input: ReturnType<typeof inbox>, targets: ReturnType<typeof inbox>[]): Stream {
            return {
              frames: input.frames,
              send(frame) {
                const bytes = Uint8Array.from(frame);
                tapped?.push(bytes.slice());
                return track(() => {
                  if (closed) throw new Error("loopback stream is closed");
                  for (const target of targets) target.deliver(bytes.slice());
                });
              },
              close,
            };
          }

          for (const { handle, input } of receivers) {
            track(() => handle(self, endpoint(input, [caller])), error => errors.push(error));
          }
          return { ok: true, stream: endpoint(caller, receivers.map(({ input }) => input)) };
        },
      };
    },
    async settle() {
      await withinWallTime(SETTLE_LIMIT_MS, settleTasks(), () =>
        `loopback settle exceeded ${SETTLE_LIMIT_MS}ms; ${pending.size} handler tasks unfinished`);
    },
    pendingHandlers: () => pending.size,
  };

  async function settleTasks(): Promise<void> {
    // readers that wait for end of stream must finish or be closed before settling.
    for (let idle = 0; idle < 4;) {
      const previous = activity;
      if (pending.size) {
        await Promise.all(pending);
        idle = 0;
      } else {
        await Promise.resolve();
        idle = activity === previous ? idle + 1 : 0;
      }
    }

    const failures = errors.splice(0);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "loopback stream handlers failed");
  }
}
