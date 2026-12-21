import { UnixMillisSchema, type UnixMillis } from "../core/primitives.js";

const MILLIS_PER_DAY = 86_400_000;

export type DeadlineErrorCode =
  | "invalid_input"
  | "invalid_unix_millis"
  | "invalid_ttl_days"
  | "invalid_retention_days"
  | "overflow";

export class DeadlineError extends Error {
  constructor(
    readonly code: DeadlineErrorCode,
    readonly field: string,
    readonly operation?: "addition",
  ) {
    super(
      operation
        ? `friend-request deadline ${operation} exceeds the JavaScript safe-integer range`
        : code === "invalid_ttl_days"
          ? "ttlDays must be an integer from 1 through 60"
          : code === "invalid_retention_days"
            ? "retentionDays must be an integer from 1 through 60"
          : code === "invalid_input"
            ? "input must be an object"
          : `${field} must be a nonnegative safe integer`,
    );
    this.name = "DeadlineError";
  }
}

export interface FriendRequestDeadlineInput {
  now: number;
  originalSentAt?: number | null;
  carriedExpiresAt?: number | null;
  existingDeadline?: number | null;
  ttlDays: number;
}

export interface FriendOutcomeDeadlineInput {
  now: number;
  requestDeadline?: number | null;
  retentionDays: number;
}

function validateUnixMillis(value: unknown, field: string): asserts value is number {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < 0
  ) {
    throw new DeadlineError("invalid_unix_millis", field);
  }
}

function checkedAddSafeMillis(left: number, right: number): number {
  if (left > Number.MAX_SAFE_INTEGER - right) {
    throw new DeadlineError("overflow", "deadline", "addition");
  }
  return left + right;
}

/**
 * calculates an absolute friend-request expiry without consulting state or a clock.
 * a carried expiry can only shorten an expiry derived from the original send time,
 * and an existing persisted deadline is always preserved when earlier.
 */
export function calculateFriendRequestDeadline(
  input: FriendRequestDeadlineInput,
): UnixMillis {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new DeadlineError("invalid_input", "input");
  }

  validateUnixMillis(input.now, "now");
  const originalSentAt = input.originalSentAt ?? undefined;
  const carriedExpiresAt = input.carriedExpiresAt ?? undefined;
  const existingDeadline = input.existingDeadline ?? undefined;

  if (originalSentAt !== undefined) {
    validateUnixMillis(originalSentAt, "originalSentAt");
  }
  if (carriedExpiresAt !== undefined) {
    validateUnixMillis(carriedExpiresAt, "carriedExpiresAt");
  }
  if (existingDeadline !== undefined) {
    validateUnixMillis(existingDeadline, "existingDeadline");
  }

  if (
    !Number.isSafeInteger(input.ttlDays)
    || input.ttlDays < 1
    || input.ttlDays > 60
  ) {
    throw new DeadlineError("invalid_ttl_days", "ttlDays");
  }

  const ttlMillis = input.ttlDays * MILLIS_PER_DAY;
  const sentDeadline = originalSentAt === undefined
    ? undefined
    : checkedAddSafeMillis(originalSentAt, ttlMillis);

  let candidate: number;
  if (sentDeadline !== undefined && carriedExpiresAt !== undefined) {
    candidate = Math.min(sentDeadline, carriedExpiresAt);
  } else if (sentDeadline !== undefined) {
    candidate = sentDeadline;
  } else if (carriedExpiresAt !== undefined) {
    candidate = carriedExpiresAt;
  } else {
    candidate = checkedAddSafeMillis(input.now, ttlMillis);
  }

  if (existingDeadline !== undefined) {
    candidate = Math.min(candidate, existingDeadline);
  }
  return UnixMillisSchema.parse(candidate);
}

/** retains a friend-request outcome beyond both resolution and request expiry. */
export function calculateFriendOutcomeDeadline(input: FriendOutcomeDeadlineInput): UnixMillis {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new DeadlineError("invalid_input", "input");
  }
  validateUnixMillis(input.now, "now");
  if (input.requestDeadline !== undefined && input.requestDeadline !== null) {
    validateUnixMillis(input.requestDeadline, "requestDeadline");
  }
  if (!Number.isSafeInteger(input.retentionDays) || input.retentionDays < 1 || input.retentionDays > 60) {
    throw new DeadlineError("invalid_retention_days", "retentionDays");
  }
  const start = Math.max(input.now, input.requestDeadline ?? input.now);
  return UnixMillisSchema.parse(checkedAddSafeMillis(start, input.retentionDays * MILLIS_PER_DAY));
}
