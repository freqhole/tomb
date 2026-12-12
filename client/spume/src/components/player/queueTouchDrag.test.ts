// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueueTouchDrag } from "./queueTouchDrag";

let row: HTMLDivElement;
let drag: ReturnType<typeof createQueueTouchDrag<string>>;
let callbacks: Parameters<typeof createQueueTouchDrag<string>>[0];

function touch(x = 20, y = 20, identifier = 1): Touch {
  return {
    identifier,
    target: row,
    clientX: x,
    clientY: y,
    pageX: x,
    pageY: y,
    screenX: x,
    screenY: y,
    radiusX: 1,
    radiusY: 1,
    rotationAngle: 0,
    force: 1,
  };
}

function send(type: string, point = touch(), cancelable = true) {
  const event = new TouchEvent(type, {
    bubbles: true,
    cancelable,
    touches: type === "touchend" || type === "touchcancel" ? [] : [point],
    changedTouches: [point],
  });
  row.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  vi.useFakeTimers();
  row = document.createElement("div");
  document.body.append(row);
  callbacks = { onStart: vi.fn(), onMove: vi.fn(), onDrop: vi.fn(), onCancel: vi.fn() };
  drag = createQueueTouchDrag<string>(callbacks);
  row.addEventListener("touchstart", (event) => drag.start(event, "entry"));
});

afterEach(() => {
  drag.cancel();
  row.remove();
  vi.useRealTimers();
});

describe("queue touch hold", () => {
  it.each([
    [28, 20],
    [20, 28],
  ])("yields to a scroll/swipe before the hold completes", (x, y) => {
    send("touchstart");
    vi.advanceTimersByTime(100);
    expect(send("touchmove", touch(x, y)).defaultPrevented).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(send("touchend", touch(x, y)).defaultPrevented).toBe(false);
    expect(callbacks.onStart).not.toHaveBeenCalled();
    expect(callbacks.onDrop).not.toHaveBeenCalled();
  });

  it("requires the full hold, tolerates minor jitter, and consumes only the activated drag", () => {
    expect(send("touchstart").defaultPrevented).toBe(false);
    vi.advanceTimersByTime(499);
    expect(send("touchmove", touch(23, 23)).defaultPrevented).toBe(false);
    expect(callbacks.onStart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(callbacks.onStart).toHaveBeenCalledWith("entry");
    expect(send("touchmove", touch(20, 120)).defaultPrevented).toBe(true);
    expect(callbacks.onMove).toHaveBeenCalledWith("entry", 120);
    expect(send("touchend", touch(20, 180)).defaultPrevented).toBe(true);
    expect(callbacks.onMove).toHaveBeenLastCalledWith("entry", 180);
    expect(callbacks.onDrop).toHaveBeenCalledWith("entry");
    expect(callbacks.onCancel).toHaveBeenCalledOnce();
  });

  it("leaves ordinary taps untouched", () => {
    send("touchstart");
    vi.advanceTimersByTime(100);
    expect(send("touchend").defaultPrevented).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(callbacks.onStart).not.toHaveBeenCalled();
    expect(callbacks.onDrop).not.toHaveBeenCalled();
  });

  it.each(["touchcancel", "blur", "unmount"])(
    "cancels active sorting on %s without dropping",
    (reason) => {
      send("touchstart");
      vi.advanceTimersByTime(500);
      if (reason === "touchcancel") send("touchcancel");
      else if (reason === "blur") window.dispatchEvent(new Event("blur"));
      else drag.cancel();
      send("touchend");
      expect(callbacks.onDrop).not.toHaveBeenCalled();
      expect(callbacks.onCancel).toHaveBeenCalledOnce();
    }
  );

  it("does not take over a scroll the browser already owns", () => {
    send("touchstart");
    vi.advanceTimersByTime(500);
    expect(send("touchmove", touch(20, 120), false).defaultPrevented).toBe(false);
    send("touchend", touch(20, 120));
    expect(callbacks.onCancel).toHaveBeenCalledOnce();
    expect(callbacks.onDrop).not.toHaveBeenCalled();
  });

  it("cancels the pending hold when the list scrolls or another finger arrives", () => {
    send("touchstart");
    row.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(500);
    expect(callbacks.onStart).not.toHaveBeenCalled();
    send("touchstart");
    document.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(), touch(30, 30, 2)] }));
    vi.advanceTimersByTime(500);
    expect(callbacks.onStart).not.toHaveBeenCalled();
  });

  it("does not arm sorting from a row button", () => {
    const button = document.createElement("button");
    row.append(button);
    button.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch()] }));
    vi.advanceTimersByTime(500);
    expect(callbacks.onStart).not.toHaveBeenCalled();
  });
});
