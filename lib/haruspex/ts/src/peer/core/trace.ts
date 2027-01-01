import type { Clock } from "../ports.js";
import type { TraceEvent, TraceFeed } from "../trace.js";

type WithoutTime<T> = T extends TraceEvent ? Omit<T, "at"> : never;

export function createTrace(clock: Clock) {
  const listeners = new Set<Parameters<TraceFeed>[0]>();
  const subscribe: TraceFeed = (listener) => {
    const subscription: typeof listener = (event) => listener(event);
    listeners.add(subscription);
    return () => { listeners.delete(subscription); };
  };
  return {
    subscribe,
    get active() { return listeners.size > 0; },
    emit(event: WithoutTime<TraceEvent>) {
      const stamped = { ...event, at: clock.now() };
      for (const subscription of [...listeners]) {
        if (!listeners.has(subscription)) continue;
        try {
          subscription(stamped);
        } catch { /* a failing observer must not interrupt peer work */ }
      }
    },
  };
}
