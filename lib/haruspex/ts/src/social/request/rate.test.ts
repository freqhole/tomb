import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { recordFriendRequestAttempt, RequestRateError } from "./rate.js";

describe("friend-request rate window", () => {
  it("matches the shared rate-window cases", () => {
    const cases = JSON.parse(readFileSync(
      new URL("../../../../rust/fixtures/record/social-rate.json", import.meta.url),
      "utf8",
    )) as Array<{
      name: string;
      attempts: number[];
      now: number;
      limit: number;
      allowed: boolean;
      result: number[];
    }>;
    expect(cases.length).toBeGreaterThan(0);
    for (const testCase of cases) {
      expect(recordFriendRequestAttempt(testCase.attempts, testCase.now, testCase.limit), testCase.name)
        .toEqual({ allowed: testCase.allowed, attempts: testCase.result });
    }
  });

  it("counts denied attempts and expires the exact one-hour boundary", () => {
    const attempts = [1, 2, 3, 4, 5, 6];
    expect(recordFriendRequestAttempt(attempts, 3_600_001, 5)).toEqual({
      allowed: false,
      attempts: [3, 4, 5, 6, 3_600_001],
    });
    expect(recordFriendRequestAttempt(attempts.slice(0, 5), 3_600_001, 5)).toEqual({
      allowed: true,
      attempts: [2, 3, 4, 5, 3_600_001],
    });
    expect(attempts).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("keeps epoch and future attempts when the clock moves backwards", () => {
    expect(recordFriendRequestAttempt([0, 101], 100, 2)).toEqual({
      allowed: false,
      attempts: [0, 100, 101],
    });
  });

  it("matches full history across limit changes and clock rollback", () => {
    let history: number[] = [];
    let bounded: number[] = [];
    for (let index = 0; index < 1_600; index++) {
      const now = index * 7919 % 8_000_000;
      const limit = index % 5 + 1;
      history = history.filter((attempt) => attempt > now - 3_600_000);
      const expected = history.length < limit;
      history.push(now);
      const decision = recordFriendRequestAttempt(bounded, now, limit);
      expect(decision.allowed, `attempt ${index}`).toBe(expected);
      expect(decision.attempts.length).toBeLessThanOrEqual(5);
      bounded = decision.attempts;
    }
  });

  it("rejects malformed times and limits instead of weakening the bound", () => {
    for (const limit of [0, 6, 1.5, Number.NaN]) {
      expect(() => recordFriendRequestAttempt([], 0, limit)).toThrowError(RequestRateError);
    }
    for (const now of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      expect(() => recordFriendRequestAttempt([], now, 5)).toThrowError(RequestRateError);
    }
    expect(() => recordFriendRequestAttempt([0, -1], 0, 5)).toThrowError(RequestRateError);
  });
});
