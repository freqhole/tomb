// the trace: a typed stream of what this peer does on the network, for logs, tests and the
// storybook network view. types only. it observes; it never changes behavior, and a listener
// that throws is ignored. events carry ids and peer keys, never payload bytes or card text.

import type { PeerKey } from "../identity/index.js";
import type { UnixMillis } from "../social/core/primitives.js";
import type { SyncFinding } from "../sync/handler.js";

export type TraceEvent = { readonly at: UnixMillis } & (
  /** a dial to `to` failed or was refused. */
  | { readonly kind: "dial_failed"; readonly to: PeerKey; readonly reason: "unreachable" | "refused" | "timeout" | "busy" }
  /** a signed item was sent straight to its target. */
  | { readonly kind: "sent"; readonly item: string; readonly what: string; readonly to: PeerKey }
  /** a relay acknowledged an item handed to it. */
  | { readonly kind: "handed_to_relay"; readonly item: string; readonly relay: PeerKey; readonly result: "stored" | "duplicate" | "refused" }
  /** this peer, acting as a relay, took an item for `target`. */
  | { readonly kind: "held"; readonly item: string; readonly target: PeerKey; readonly from: PeerKey }
  /** this peer, as a relay, pushed items to `target`; or received them from `relay`. */
  | { readonly kind: "delivered"; readonly items: readonly string[]; readonly peer: PeerKey; readonly direction: "out" | "in" }
  /** the target confirmed the ids it processed, so the relay dropped them. */
  | { readonly kind: "taken"; readonly items: readonly string[]; readonly peer: PeerKey }
  /** a retry timer fired for an item with no relay ack. */
  | { readonly kind: "retried"; readonly item: string; readonly to: PeerKey; readonly attempt: number }
  /** an item or request passed its deadline and was dropped. */
  | { readonly kind: "expired"; readonly item: string }
  /** an incoming item was dropped; `code` is the finding code. */
  | { readonly kind: "dropped"; readonly item: string | null; readonly peer: PeerKey; readonly code: string; readonly sync?: SyncFinding }
  /** an incoming device-link hello took the open offer; the ceremony has not authenticated the offer yet. */
  | { readonly kind: "device-link"; readonly peer: PeerKey }
  /** a peer came online or went stale. */
  | { readonly kind: "presence"; readonly peer: PeerKey; readonly online: boolean }
);

/** runs `listener` for each event as it happens; returns a canceller. */
export type TraceFeed = (listener: (event: TraceEvent) => void) => () => void;
