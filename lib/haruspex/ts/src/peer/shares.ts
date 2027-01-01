import type { InboxSummary, OpenLink, ShareRecipient } from "../inbox/model.js";
import type { InboxListSource, InboxResult } from "../inbox/read-model/contracts.js";
import type { SendShareOutput } from "../inbox/share.js";
import type { LimitReached } from "../social/core/limits.js";

export interface ShareDraft {
  readonly recipients: readonly ShareRecipient[];
  readonly appId: string;
  readonly summary: InboxSummary;
  /** an opaque app or web link; the host owns validation and navigation. */
  readonly payloadRef: OpenLink;
  readonly expiresAt?: number;
}

export interface ShareFilter {
  readonly app?: string;
  /** filters active shares; ignored when querying dismissed shares. */
  readonly unread?: boolean;
  readonly dismissed?: boolean;
  readonly limit?: number;
}

export interface ShareCounts {
  readonly total: number;
  readonly unread: number;
}

export type ShareFailure = LimitReached | {
  readonly ok: false;
  readonly reason: "expired" | "failed" | "group_unavailable" | "invalid_share" | "not_a_friend" | "unreachable";
  readonly detail: string;
};
export type ShareSendResult = ShareFailure | { readonly ok: true; readonly value: SendShareOutput };

export interface PeerShares {
  /** succeeds after every recipient confirms direct inbox storage; offline or unsupported peers are unreachable. */
  send(draft: ShareDraft): Promise<ShareSendResult>;
  /** lists active shares by default; ids are inbox entry ids. */
  list(filter?: ShareFilter): InboxListSource;
  markRead(id: string): Promise<InboxResult>;
  dismiss(id: string): Promise<InboxResult>;
  /** restores a dismissed share to the read list. */
  restore(id: string): Promise<InboxResult>;
}
