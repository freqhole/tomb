import { describe, expect, it } from "vitest";
import {
  calculateFriendOutcomeDeadline,
  calculateFriendRequestDeadline,
  DeadlineError,
} from "./deadline.js";

const DAY = 86_400_000;
const MAX = Number.MAX_SAFE_INTEGER;

describe("friend-request deadline calculation", () => {
  it("computes a deadline from each source combination", () => {
    expect(calculateFriendRequestDeadline({
      now: 100,
      originalSentAt: 0,
      ttlDays: 1,
    })).toBe(DAY);
    expect(calculateFriendRequestDeadline({
      now: 100,
      carriedExpiresAt: 50,
      ttlDays: 1,
    })).toBe(50);
    expect(calculateFriendRequestDeadline({
      now: 100,
      originalSentAt: 0,
      carriedExpiresAt: DAY + 1,
      ttlDays: 1,
    })).toBe(DAY);
    expect(calculateFriendRequestDeadline({ now: 100, ttlDays: 1 })).toBe(100 + DAY);
  });

  describe("friend-outcome deadline calculation", () => {
    it("starts retention at the later of request expiry and resolution", () => {
      expect(calculateFriendOutcomeDeadline({ now: 100, requestDeadline: 200, retentionDays: 1 }))
        .toBe(200 + DAY);
      expect(calculateFriendOutcomeDeadline({ now: 200, requestDeadline: 100, retentionDays: 60 }))
        .toBe(200 + DAY * 60);
      expect(calculateFriendOutcomeDeadline({ now: 100, retentionDays: 1 })).toBe(100 + DAY);
    });

    it("rejects invalid input and unsafe expiry", () => {
      expect(calculateFriendOutcomeDeadline({ now: MAX - DAY, retentionDays: 1 })).toBe(MAX);
      for (const retentionDays of [0, 61, 1.5, Number.NaN]) {
        expect(() => calculateFriendOutcomeDeadline({ now: 0, retentionDays }))
          .toThrowError(expect.objectContaining({ code: "invalid_retention_days" }));
      }
      expect(() => calculateFriendOutcomeDeadline({ now: 0, requestDeadline: MAX, retentionDays: 1 }))
        .toThrowError(expect.objectContaining({ code: "overflow" }));
      expect(() => calculateFriendOutcomeDeadline({ now: 0, requestDeadline: -1, retentionDays: 1 }))
        .toThrowError(expect.objectContaining({ code: "invalid_unix_millis" }));
    });
  });

  it("preserves the earliest carried or persisted expiry, including equality", () => {
    expect(calculateFriendRequestDeadline({
      now: 0,
      originalSentAt: 0,
      carriedExpiresAt: DAY + 1,
      existingDeadline: DAY - 1,
      ttlDays: 1,
    })).toBe(DAY - 1);
    expect(calculateFriendRequestDeadline({
      now: 0,
      originalSentAt: 0,
      carriedExpiresAt: DAY,
      existingDeadline: DAY,
      ttlDays: 1,
    })).toBe(DAY);
  });

  it("accepts zero and both ttl endpoints", () => {
    expect(calculateFriendRequestDeadline({ now: 0, ttlDays: 1 })).toBe(DAY);
    expect(calculateFriendRequestDeadline({ now: 0, ttlDays: 60 })).toBe(DAY * 60);
    expect(calculateFriendRequestDeadline({
      now: 0,
      carriedExpiresAt: MAX,
      ttlDays: 1,
    })).toBe(MAX);
  });

  it("rejects a non-object input with a typed error", () => {
    expect(() => calculateFriendRequestDeadline(null as never)).toThrowError(
      expect.objectContaining({ code: "invalid_input" }),
    );
  });

  it("rejects unsafe ttl values and detects deadline addition overflow", () => {
    expect(() => calculateFriendRequestDeadline({
      now: MAX - DAY + 1,
      ttlDays: 1,
    })).toThrowError(expect.objectContaining({
      code: "overflow",
      operation: "addition",
    }));
    expect(() => calculateFriendRequestDeadline({
      now: 0,
      originalSentAt: MAX - DAY + 1,
      carriedExpiresAt: 0,
      ttlDays: 1,
    })).toThrowError(expect.objectContaining({
      code: "overflow",
      operation: "addition",
    }));
    expect(() => calculateFriendRequestDeadline({
      now: 0,
      ttlDays: MAX,
    })).toThrowError(expect.objectContaining({
      code: "invalid_ttl_days",
    }));
  });

  it("returns an explicit typed error for invalid timestamps", () => {
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX + 1]) {
      expect(() => calculateFriendRequestDeadline({
        now: invalid,
        ttlDays: 1,
      })).toThrowError(DeadlineError);
    }
  });

  it("validates every optional timestamp at runtime", () => {
    const fields = ["originalSentAt", "carriedExpiresAt", "existingDeadline"] as const;
    for (const field of fields) {
      expect(calculateFriendRequestDeadline({
        now: 0,
        ttlDays: 1,
        [field]: null,
      })).toBe(DAY);
      for (const invalid of [-1, 1.5, Number.NaN, MAX + 1]) {
        expect(() => calculateFriendRequestDeadline({
          now: 0,
          ttlDays: 1,
          [field]: invalid,
        })).toThrowError(DeadlineError);
      }
    }
  });

  it("rejects ttl values that are not integers from 1 through 60", () => {
    for (const ttlDays of [-1, 0, 1.5, Number.NaN, 61, Number.POSITIVE_INFINITY]) {
      expect(() => calculateFriendRequestDeadline({
        now: 0,
        ttlDays,
      })).toThrowError(expect.objectContaining({
        code: "invalid_ttl_days",
      }));
    }
  });
});
