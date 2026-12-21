import { UnixMillisSchema, type UnixMillis } from "../core/primitives.js";

const HOUR_MILLIS = 3_600_000;
const MAX_ATTEMPTS = 5;

export interface RequestRateDecision {
  allowed: boolean;
  attempts: UnixMillis[];
}

export class RequestRateError extends Error {
  constructor(readonly code: "invalid_attempts" | "invalid_now" | "invalid_limit") {
    super(code === "invalid_limit"
      ? "request limit must be between 1 and 5 attempts per hour"
      : code === "invalid_now"
        ? "now must be a nonnegative safe integer"
        : "attempts must contain nonnegative safe integers");
    this.name = "RequestRateError";
  }
}

/**
 * records an attempt in a peer's rolling window, including a denied attempt.
 * callers must save the returned window in the same transaction as the
 * decision. the five latest attempts are sufficient for every permitted
 * limit. retained future timestamps are counted after a clock rollback.
 */
export function recordFriendRequestAttempt(
  attempts: readonly number[],
  now: number,
  limit: number,
): RequestRateDecision {
  if (!Number.isInteger(limit) || limit < 1 || limit > 5) {
    throw new RequestRateError("invalid_limit");
  }
  const parsedNow = UnixMillisSchema.safeParse(now);
  if (!parsedNow.success) throw new RequestRateError("invalid_now");
  if (!Array.isArray(attempts)) throw new RequestRateError("invalid_attempts");

  const retained: UnixMillis[] = [];
  for (const attempt of attempts) {
    const parsed = UnixMillisSchema.safeParse(attempt);
    if (!parsed.success) throw new RequestRateError("invalid_attempts");
    if (parsed.data > parsedNow.data - HOUR_MILLIS) {
      retained.push(parsed.data);
      retained.sort((a, b) => a - b);
      if (retained.length > MAX_ATTEMPTS) retained.shift();
    }
  }
  const allowed = retained.length < limit;
  retained.push(parsedNow.data);
  retained.sort((a, b) => a - b);
  if (retained.length > MAX_ATTEMPTS) retained.shift();
  return { allowed, attempts: retained };
}
