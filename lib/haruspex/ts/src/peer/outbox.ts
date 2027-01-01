import type { PeerKey } from "../identity/index.js";
import type { LimitReached } from "../social/core/limits.js";
import type { Cancel } from "./ports.js";

export interface OutboxItem {
  readonly id: string;
  readonly kind: string;
  readonly target: PeerKey;
  readonly payloadRef: string;
  readonly firstSentAt: number;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: number | null;
  readonly lastError?: string;
  readonly expiresAt: number;
  readonly status: "pending" | "waiting" | "delivered" | "failed" | "cancelled";
}

export type OutboxDelivery =
  | { readonly status: "accepted" }
  | { readonly status: "retry" | "fail"; readonly reason: string }
  | { readonly status: "cancelled" };

/** `every` ms between attempts while the last attempt was less than `until` ms after the first. */
export interface RetryPhase {
  readonly every: number;
  readonly until: number;
}

/** when an outbox item is tried again: the `steps` delays in order, then each phase in turn, then
 * every `then` ms until the item expires. a relay hub retries held friend statements on the
 * same schedule. */
export interface RetrySchedule {
  readonly steps: readonly number[];
  readonly phases: readonly RetryPhase[];
  readonly then: number;
}

const MINUTE = 60_000;
/** 30 s, 1, 2, 5 and 10 min, then every 15 min for the first day, then hourly. */
export const DEFAULT_RETRY_SCHEDULE: RetrySchedule = {
  steps: [30_000, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE],
  phases: [{ every: 15 * MINUTE, until: 24 * 60 * MINUTE }],
  then: 60 * MINUTE,
};

export interface OutboxKind {
  /** a crash can replay a send, so use the item id as the delivery's idempotency key. */
  send(item: OutboxItem): OutboxDelivery | Promise<OutboxDelivery>;
  readonly expiresAfter?: number;
  /** this kind's own retry schedule; without one, the peer's `retry` option. */
  readonly schedule?: RetrySchedule;
  /** automatic attempts, including the first send; manual and opportunistic attempts do not spend it. */
  readonly maxAttempts?: number;
  /** allow an untargeted sweep to retry an "unreachable" result before it is due; defaults to false. */
  readonly retryEarlyAfterUnreachable?: boolean;
}

export type OutboxDraft = Pick<OutboxItem, "id" | "kind" | "payloadRef"> & { readonly target: string } &
  Partial<Pick<OutboxItem, "expiresAt">>;
export type OutboxResult = { readonly ok: true; readonly value: OutboxItem } | LimitReached |
  { readonly ok: false; readonly reason: "not_found" | "invalid" | "expired" | "failed"; readonly detail: string };
export type OutboxFilter = Partial<Pick<OutboxItem, "kind" | "status">> & {
  readonly target?: string;
  readonly limit?: number;
  /** exclusive id cursor, returned as `next` by the previous page. */
  readonly after?: string;
};
export interface OutboxPage {
  readonly items: readonly OutboxItem[];
  readonly next: string | null;
}
export interface OutboxCounts {
  readonly pending: number;
  readonly failed: number;
}
export interface OutboxChanged {
  readonly type: "outbox.changed";
  readonly item: OutboxItem;
}
/** a notification feature can project failed rows and use this transition to deliver the notification. */
export interface OutboxFailure {
  readonly kind: "request-failed";
  readonly item: OutboxItem;
  readonly action: "retry";
}
export interface PeerOutbox {
  list(filter?: OutboxFilter): Promise<OutboxPage>;
  /** attempt immediately without moving the schedule; an expired payload cannot be sent again. */
  retry(id: string): Promise<OutboxResult>;
  cancel(id: string): Promise<OutboxResult>;
  enqueue(draft: OutboxDraft): Promise<OutboxResult>;
  subscribe(listener: (event: OutboxChanged) => void): Cancel;
}
