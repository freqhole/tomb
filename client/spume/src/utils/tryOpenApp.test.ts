import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { isIosUserAgent, tryOpenApp, type TryOpenAppEnv } from "./tryOpenApp";

describe("tryOpenApp", () => {
  let signal: () => void;
  let unsubscribe: Mock<() => void>;
  let navigate: Mock<(url: string) => void>;
  let env: TryOpenAppEnv;
  let onOpened: Mock<() => void>;
  let onFallback: Mock<() => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    unsubscribe = vi.fn();
    navigate = vi.fn();
    onOpened = vi.fn();
    onFallback = vi.fn();
    env = { navigate, listen: (callback) => { signal = callback; return unsubscribe; } };
  });
  afterEach(() => vi.useRealTimers());

  it("navigates immediately and falls back after 1500ms", () => {
    tryOpenApp("freqhole://o/token", { env, onOpened, onFallback });
    expect(navigate).toHaveBeenCalledWith("freqhole://o/token");
    vi.advanceTimersByTime(1499);
    expect(onFallback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFallback).toHaveBeenCalledOnce();
    expect(onOpened).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();
    signal();
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("honors a custom timeout", () => {
    tryOpenApp("freqhole://o/token", { env, onFallback, timeoutMs: 300 });
    vi.advanceTimersByTime(299);
    expect(onFallback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFallback).toHaveBeenCalledOnce();
  });

  it("settles once when opened before timeout", () => {
    tryOpenApp("freqhole://o/token", { env, onOpened, onFallback });
    signal();
    signal();
    vi.advanceTimersByTime(1500);
    expect(onOpened).toHaveBeenCalledOnce();
    expect(onFallback).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("cancels without callbacks", () => {
    const cancel = tryOpenApp("freqhole://o/token", { env, onOpened, onFallback });
    cancel();
    cancel();
    signal();
    vi.advanceTimersByTime(1500);
    expect(onOpened).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

describe("isIosUserAgent", () => {
  it.each([
    ["iPhone", "iPhone", 0, true],
    ["iPad", "iPad", 0, true],
    ["iPod", "iPod", 0, true],
    ["Mozilla", "MacIntel", 5, true],
    ["Mozilla", "MacIntel", 0, false],
    ["Android", "Linux arm", 5, false],
  ])("detects %s on %s with %i touch points", (ua, platform, touch, expected) => {
    expect(isIosUserAgent(ua, platform, touch)).toBe(expected);
  });
});
