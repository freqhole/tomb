// @vitest-environment node
import { describe, expect, it } from "vitest";
import { touchSwipe } from "./swipe.js";

const start = { pointerType: "touch", pointerId: 3, clientX: 70, clientY: 70 };

describe("row swipe", () => {
  it("reveals toward inline start and closes in the opposite direction", () => {
    const left = { ...start, clientX: 15, clientY: 67 };
    const right = { ...start, clientX: 120 };
    expect(touchSwipe(start, left, false)).toBe("reveal");
    expect(touchSwipe(start, right, false)).toBe("hide");
    expect(touchSwipe(start, right, true)).toBe("reveal");
    expect(touchSwipe(start, left, true)).toBe("hide");
  });

  it("ignores mouse input and a second pointer", () => {
    const end = { ...start, clientX: 10 };
    expect(touchSwipe({ ...start, pointerType: "mouse" }, end, false)).toBeUndefined();
    expect(touchSwipe(start, { ...end, pointerId: 4 }, false)).toBeUndefined();
  });

  it("preserves taps and vertical or diagonal scrolling", () => {
    expect(touchSwipe(start, { ...start, clientX: 45 }, false)).toBeUndefined();
    expect(touchSwipe(start, { ...start, clientX: 30, clientY: 15 }, false)).toBeUndefined();
    expect(touchSwipe(start, { ...start, clientX: 30, clientY: 30 }, false)).toBeUndefined();
  });
});
