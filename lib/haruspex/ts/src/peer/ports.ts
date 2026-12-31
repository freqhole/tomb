import type { UnixMillis } from "../social/core/primitives.js";

/** stops a scheduled callback; safe to call twice. */
export type Cancel = () => void;

export interface BridgeRequest {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export type BridgeReply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: {
    readonly code: string;
    readonly message: string;
    readonly capability?: string;
    readonly profileError?: string;
    readonly field?: string;
    readonly setting?: string;
    /** with code `limit_reached`: which limit, its maximum and the count it was checked against. */
    readonly limit?: string;
    readonly max?: number;
    readonly current?: number;
    /** with code `restore_refused`: why the backup file restore wrote nothing. */
    readonly refusal?: string;
  } };

export interface BridgeEvent {
  readonly type: string;
  readonly item?: unknown;
  readonly entry?: unknown;
  readonly notification?: unknown;
}

/** everything a shell forwards: requests one way, change events the other. */
export interface Channel {
  call(request: BridgeRequest): Promise<BridgeReply>;
  onEvent(listener: (event: BridgeEvent) => void): Cancel;
}

export type PeerFinding = { readonly code: string; readonly detail: string } & (
  { readonly code: "requests_suppressed"; readonly count: number } | { readonly count?: never }
);

/**
 * time, injected. peers never call Date.now or setTimeout: every timer (request expiry,
 * retry) goes through schedule so a manual clock can drive it deterministically.
 */
export interface Clock {
  now(): UnixMillis;
  /** runs `run` once when now() reaches `at` (on the next advance if it is already past). */
  schedule(at: UnixMillis, run: () => void): Cancel;
}

/** unique ids for decisions and records; seeded and sequential in tests, random in production. */
export interface IdSource {
  next(purpose: string): string;
}
