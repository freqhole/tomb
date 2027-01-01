import { expect, it } from "vitest";
import { DEFAULT_SOCIAL_LIMITS, checkLimit, resolveLimits } from "./limits.js";

it("keeps each app value within its bounds and ignores what is not a number", () => {
  const limits = resolveLimits({ friends: 999_999, groups: 0, tags: 12.9, shares: Number.NaN, notificationDisplay: 1 });
  expect(limits).toEqual({ ...DEFAULT_SOCIAL_LIMITS, friends: 5000, groups: 1, tags: 12, notificationDisplay: 9 });
});

it("answers limit_reached only once the count uses the whole limit", () => {
  const limits = resolveLimits({ groups: 2 });
  expect(checkLimit(limits, "groups", 1)).toBeUndefined();
  expect(checkLimit(limits, "groups", 2)).toEqual({
    ok: false, reason: "limit_reached", limit: "groups", max: 2, current: 2, detail: "groups limit reached (2 of 2)",
  });
});
