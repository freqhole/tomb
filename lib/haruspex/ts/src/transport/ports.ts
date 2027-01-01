import type { PeerKey } from "../identity/index.js";
import type { Cancel } from "../peer/ports.js";

/**
 * one bidirectional, ordered, message-oriented channel between two peers. a frame is one whole
 * encoded protocol message (the bytes from encodeMessage, not length-delimited); adapters that
 * need boundaries add their own.
 */
export interface Stream {
  send(frame: Uint8Array): Promise<void>;
  frames(): AsyncIterable<Uint8Array>;
  close(): void;
  /** closes the exact pooled outbound connection after a reply deadline. */
  closeStale?(): void;
}

export interface DialError {
  readonly kind: "unreachable" | "refused" | "timeout" | "busy";
  readonly detail?: string;
}

export type DialResult =
  | { readonly ok: true; readonly stream: Stream }
  | { readonly ok: false; readonly error: DialError };

export type TransportStatus = "online" | "connecting" | "offline";

export interface Transport {
  readonly self: PeerKey;
  status?(): TransportStatus;
  subscribeStatus?(listener: (status: TransportStatus) => void): Cancel;
  start?(): void | Promise<void>;
  shutdown?(): void | Promise<void>;
  dial(to: PeerKey): Promise<DialResult>;
  /**
   * `from` is authenticated by the transport (the other end's key), never taken from a
   * message body. the handler may be async; a network can await it to know when it is idle.
   */
  onStream(handler: (from: PeerKey, stream: Stream) => void | Promise<void>): Cancel;
}
