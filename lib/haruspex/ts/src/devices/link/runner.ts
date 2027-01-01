// drives one side's pure step function: events run one at a time, effects start in order, and a clock
// timer fires a tick at the current deadline so expiry and timeouts need no polling. an effect that
// waits (a dial, a gate, a signature) runs beside the queue and feeds its result back as an event.

import type { Cancel, Clock } from "../../peer/ports.js";
import type { UnixMillis } from "../../social/core/primitives.js";
import type { LinkEffect, LinkEvent, LinkStep, NewDeviceState } from "./machine.js";

type State = Pick<NewDeviceState, "offer" | "deadline"> & { readonly phase: string };

/** what an effect may answer with; a thrown error ends the attempt as unreachable. */
export type Perform = (effect: LinkEffect) => void | Promise<LinkEvent | void>;

export interface LinkRun<S> {
  state(): S;
  /** the short code once both sides know it. */
  words(): readonly string[] | undefined;
  subscribe(listener: (state: S) => void): Cancel;
  /** resolves with the effects of this event once the step ran and they started. */
  dispatch(event: LinkEvent): Promise<readonly LinkEffect[]>;
  /** resolves when no event is queued and no effect is still running. */
  idle(): Promise<void>;
}

export function runLink<S extends State>(
  initial: S,
  step: (state: S, event: LinkEvent, now: UnixMillis) => LinkStep<S>,
  clock: Clock,
  perform: Perform,
): LinkRun<S> {
  let state = initial;
  let words: readonly string[] | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let timer: { at: UnixMillis; cancel: Cancel } | undefined;
  const running = new Set<Promise<unknown>>();
  const listeners = new Set<(state: S) => void>();

  function arm(): void {
    const terminal = state.phase === "done" || state.phase === "failed";
    const at = state.deadline ?? state.offer.expiresAt;
    if (timer !== undefined && (terminal || timer.at !== at)) {
      timer.cancel();
      timer = undefined;
    }
    if (!terminal && timer === undefined) timer = { at, cancel: clock.schedule(at, () => void dispatch({ kind: "tick" })) };
  }

  function start(effect: LinkEffect): void {
    let result;
    try {
      result = perform(effect);
    } catch (error) {
      result = Promise.reject(error);
    }
    if (result === undefined) return;
    const work = result.then(
      (event) => { if (event) void dispatch(event); },
      () => { void dispatch({ kind: "abort", reason: "unreachable" }); },
    ).finally(() => running.delete(work));
    running.add(work);
  }

  function run(event: LinkEvent): readonly LinkEffect[] {
    const next = step(state, event, clock.now());
    const changed = next.state !== state;
    state = next.state;
    arm();
    for (const effect of next.effects) {
      if (effect.kind === "show_code") words = effect.words;
      start(effect);
    }
    if (changed) for (const listener of listeners) listener(state);
    return next.effects;
  }

  function dispatch(event: LinkEvent): Promise<readonly LinkEffect[]> {
    const result = tail.then(() => run(event));
    tail = result.catch(() => undefined);
    return result;
  }

  arm();
  return {
    state: () => state,
    words: () => words,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch,
    async idle() {
      for (let seen: unknown; seen !== tail || running.size > 0;) {
        seen = tail;
        await Promise.all([tail, ...running]);
      }
    },
  };
}
