// deterministic time for peer tests and wall-clock timers for production.
import { UnixMillisSchema, type UnixMillis } from "../social/primitives.js";
import type { Clock, ManualClock } from "./contract.js";

const defaultStart = UnixMillisSchema.parse(1700000000000);
const maxTimeout = 2 ** 31 - 1;

export function createManualClock(startAt: UnixMillis = defaultStart): ManualClock {
  let now = startAt;
  let advanceNumber = 0;
  const pending: { at: UnixMillis; eligibleFrom: number; run: () => void }[] = [];

  function advanceTo(at: UnixMillis): void {
    const target = now > at ? now : at;
    const currentAdvance = ++advanceNumber;
    while (pending[0] && pending[0].at <= target) {
      const index = pending.findIndex(entry => entry.at <= target && entry.eligibleFrom <= currentAdvance);
      if (index === -1) break;
      const [next] = pending.splice(index, 1);
      if (next.at > now) now = next.at;
      next.run();
    }
    if (target > now) now = target;
  }

  return {
    now: () => now,
    schedule(at, run) {
      const entry = { at, eligibleFrom: at < now ? advanceNumber + 1 : 0, run };
      const index = pending.findIndex(other => other.at > at);
      pending.splice(index === -1 ? pending.length : index, 0, entry);
      return () => {
        const index = pending.indexOf(entry);
        if (index !== -1) pending.splice(index, 1);
      };
    },
    advance(ms) {
      advanceTo(UnixMillisSchema.parse(Math.max(now, now + ms)));
    },
    advanceTo,
    pendingCount: () => pending.length,
  };
}

export const systemClock: Clock = {
  now: () => UnixMillisSchema.parse(Date.now()),
  schedule(at, run) {
    function arm(): ReturnType<typeof setTimeout> {
      const delay = Math.min(maxTimeout, Math.max(0, at - Date.now()));
      return setTimeout(() => {
        if (Date.now() < at) timeout = arm();
        else {
          timeout = undefined;
          run();
        }
      }, delay);
    }

    let timeout: ReturnType<typeof setTimeout> | undefined = arm();
    return () => {
      if (timeout === undefined) return;
      clearTimeout(timeout);
      timeout = undefined;
    };
  },
};
