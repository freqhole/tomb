import type { PeerKey } from "../identity/index.js";
import type { KnockRecord, KnockScope, KnockStore } from "../knock/types.js";
import type { KnockOutcomeMessage, KnockRequestMessage } from "../protocol/messages.js";
import type { Stream } from "../transport/ports.js";

export interface KnockFailure {
  readonly ok: false;
  readonly reason: "refused" | "unreachable" | "not_found" | "already_pending" | "unavailable" | "strong_required" | "failed";
  readonly detail: string;
}

export type KnockResult<T = void> = ([T] extends [void] ? { ok: true } : { ok: true; value: T }) | KnockFailure;

export interface PeerAccess {
  knock(to: string, scope: KnockScope, message?: string): Promise<KnockResult<string>>;
  knockForApp(app: string, to: string, scope: KnockScope, message?: string): Promise<KnockResult<string>>;
  respondToKnock(id: string, decision: "accept" | "deny" | "ignore",
    options?: { role?: string; expiresAt?: number }): Promise<KnockResult>;
}

export interface KnockOptions {
  /** a host's existing knock store, scoped to this identity. without it access requests are disabled. */
  readonly knockStore?: KnockStore;
}

export interface KnockService {
  readonly api: PeerAccess;
  records(): Promise<KnockRecord[]>;
  admit(from: PeerKey, request: boolean): Promise<boolean>;
  receive(from: PeerKey, message: KnockRequestMessage | KnockOutcomeMessage, stream: Stream): Promise<void>;
  arrived(from?: PeerKey): Promise<void>;
}
