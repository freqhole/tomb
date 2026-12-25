import type { UnixMillis } from "../social/core/primitives.js";

/** stops a scheduled callback; safe to call twice. */
export type Cancel = () => void;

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
