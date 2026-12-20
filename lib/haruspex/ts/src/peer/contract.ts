// the shared contract for the peer core: ports, test utilities and the scenario format.
// types only, no logic. two agents build against it at the same time: one implements the
// mechanical pieces (manual clock, loopback network, cast, scenario runner), the other the
// engine decision and the wiring that makes a peer work. change a signature only with a note
// in the run report, and keep the rust and ts engines in agreement.

import type { PeerKey } from "../identity/index.js";
import type { UnixMillis } from "../social/primitives.js";

/** stops a scheduled callback; safe to call twice. */
export type Cancel = () => void;

/**
 * time, injected. peers never call Date.now or setTimeout: every timer (request expiry,
 * retry) goes through schedule so a manual clock can drive it deterministically.
 */
export interface Clock {
  now(): UnixMillis;
  /** runs `run` once when now() reaches `at` (on the next advance if it is already past). */
  schedule(at: UnixMillis, run: () => void): Cancel;
}

export interface ManualClock extends Clock {
  /** moves time forward by `ms` and runs every callback that became due, in time order. */
  advance(ms: number): void;
  advanceTo(at: UnixMillis): void;
  /** number of callbacks still waiting. */
  pendingCount(): number;
}

/**
 * one bidirectional, ordered, message-oriented channel between two peers. a frame is one whole
 * encoded protocol message (the bytes from encodeMessage, not length-delimited); adapters that
 * need boundaries add their own.
 */
export interface Stream {
  send(frame: Uint8Array): Promise<void>;
  frames(): AsyncIterable<Uint8Array>;
  close(): void;
}

export interface DialError {
  readonly kind: "unreachable" | "refused" | "timeout";
  readonly detail?: string;
}

export type DialResult =
  | { readonly ok: true; readonly stream: Stream }
  | { readonly ok: false; readonly error: DialError };

export interface Transport {
  readonly self: PeerKey;
  dial(to: PeerKey): Promise<DialResult>;
  /**
   * `from` is authenticated by the transport (the other end's key), never taken from a
   * message body. the handler may be async; a network can await it to know when it is idle.
   */
  onStream(handler: (from: PeerKey, stream: Stream) => void | Promise<void>): Cancel;
}

/** an in-process network of transports for tests, scenarios and storybook. */
export interface LoopbackNetwork {
  transportFor(self: PeerKey): Transport;
  /** an offline peer cannot be dialed (dial fails with `unreachable`) and open streams to it close. */
  setOnline(peer: PeerKey, online: boolean): void;
  isOnline(peer: PeerKey): boolean;
  /**
   * resolves when no delivery or handler is in flight and nothing more can happen without a
   * timer firing. timers do not fire during settle; the clock decides when they do.
   */
  settle(): Promise<void>;
}

/** unique ids for decisions and records; seeded and sequential in tests, random in production. */
export interface IdSource {
  next(purpose: string): string;
}

export type CastName =
  | "nancy" | "sluggo" | "fritzi" | "rollo" | "butch" | "irma" | "oona" | "phil";

/**
 * a fixed character. the key is derived from the name (not a real signing key: never use it
 * to verify signatures); the same name gives the same key in every test, scenario and story.
 */
export interface CastMember {
  readonly name: CastName;
  readonly key: PeerKey;
  readonly card: { readonly displayName: string; readonly bio: string };
}

// ---- scenario format (shared by rust and ts; files live in lib/haruspex/rust/fixtures/scenarios) ----

export type ScenarioStep =
  /** run a command as one peer. commands in v0: addFriend {to}, acceptRequest {from}, declineRequest {from}, blockPeer {peer}. */
  | { readonly peer: CastName; readonly do: string; readonly args?: Readonly<Record<string, unknown>> }
  /** partial-match assertion on that peer's ScenarioView: every field named here must match, extra fields are ignored. */
  | { readonly peer: CastName; readonly expect: Readonly<Record<string, unknown>> }
  | { readonly settle: true }
  /** advance the manual clock; durations like "30s", "5m", "1h", "60d". */
  | { readonly advance: string }
  | { readonly offline: CastName }
  | { readonly online: CastName }
  | { readonly restart: CastName };

export interface Scenario {
  readonly name: string;
  readonly cast: readonly CastName[];
  readonly steps: readonly ScenarioStep[];
}

/** what an assertion sees: peers are cast names where known, otherwise the key text. */
export interface ScenarioView {
  readonly friends: readonly { readonly peer: string; readonly status: "pending" | "accepted" | "allowed" | "blocked" }[];
  readonly requests: {
    readonly incoming: readonly { readonly from: string; readonly status: string; readonly expiresAt: number | null }[];
    readonly outgoing: readonly { readonly to: string; readonly status: string; readonly expiresAt: number | null }[];
  };
}

/** the adapter the runner drives; the peer core implements it (the facade comes later). */
export interface ScenarioPeer {
  readonly name: CastName;
  run(command: string, args: Readonly<Record<string, unknown>>): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  view(): Promise<ScenarioView>;
  /** closes and reopens the peer on the same store, as an app does at launch. */
  restart(): Promise<void>;
}

/** what the runner needs from its environment. */
export interface ScenarioEnv {
  readonly peers: Readonly<Record<CastName, ScenarioPeer>>;
  readonly clock: ManualClock;
  readonly network: LoopbackNetwork;
}

/** the outcome of one step; a failed `expect` carries both sides as json text so a failure reads clearly. */
export interface ScenarioStepResult {
  readonly index: number;
  readonly step: ScenarioStep;
  readonly ok: boolean;
  /** present when ok is false: a command error, or "expected ... but got ..." for an expect. */
  readonly message?: string;
  readonly expected?: string;
  readonly actual?: string;
}

export interface ScenarioReport {
  readonly name: string;
  readonly ok: boolean;
  readonly steps: readonly ScenarioStepResult[];
}
