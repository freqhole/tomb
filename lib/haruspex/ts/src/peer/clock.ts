// wall-clock timers for production.
import { UnixMillisSchema } from "../social/core/primitives.js";
import type { Clock } from "./ports.js";

const maxTimeout = 2 ** 31 - 1;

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
