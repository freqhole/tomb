import { expect, it, vi } from "vitest";
import { systemClock } from "../../peer/clock.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { createManualClock } from "./clock.js";

const at = UnixMillisSchema.parse;

it("keeps FIFO ties and runs new current and future timers before new past timers", () => {
  const clock = createManualClock(at(100));
  const seen: [string, number][] = [];
  const record = (name: string) => () => seen.push([name, clock.now()]);
  clock.schedule(at(110), record("later"));
  clock.schedule(at(104), () => {
    record("first")();
    clock.schedule(at(103), record("new past"));
    clock.schedule(at(104), record("new tie"));
    clock.schedule(at(105), record("new future"));
  });
  clock.schedule(at(104), record("original tie"));
  const cancel = clock.schedule(at(105), record("cancelled"));
  cancel();
  cancel();
  expect(clock.pendingCount()).toBe(3);

  clock.advance(5);
  expect(seen).toEqual([["first", 104], ["original tie", 104], ["new tie", 104], ["new future", 105]]);
  expect(clock.now()).toBe(105);
  expect(clock.pendingCount()).toBe(2);
  clock.advanceTo(at(111));
  expect(seen.slice(-2)).toEqual([["new past", 105], ["later", 110]]);
  expect(clock.now()).toBe(111);
  expect(clock.pendingCount()).toBe(0);
});

it("defers an already due callback until an advance without rewinding time", () => {
  const clock = createManualClock();
  const observed = vi.fn(clock.now);
  clock.schedule(at(clock.now() - 1), observed);
  expect(observed).not.toHaveBeenCalled();
  clock.advanceTo(at(clock.now() - 1));
  expect(observed).toHaveReturnedWith(1700000000000);
  expect(clock.now()).toBe(1700000000000);
});

it("uses wall time and cancellable timeouts on the system clock", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(100);
    const run = vi.fn();
    const cancel = systemClock.schedule(at(105), run);
    cancel();
    cancel();
    systemClock.schedule(at(110), run);
    vi.advanceTimersByTime(9);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(systemClock.now()).toBe(110);
  } finally {
    vi.useRealTimers();
  }
});
