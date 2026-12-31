import type { MessageKey, MessageParameters } from "../../i18n/index.js";
import type { OpenLink } from "../model.js";
import type { PersonView } from "../../panel/view-models/add-friend.js";

export const INBOX_STATES = ["unread", "read", "resolved", "ignored", "dismissed"] as const;
export type InboxEntryState = typeof INBOX_STATES[number];
export type InboxKind =
  | "friend-request" | "request-outcome" | "request-failed" | "group-invite" | "share"
  | "knock" | "knock-outcome" | "app-consent" | "admin-event" | "security" | "device-link" | "system"
  | "chat-message" | "app-added"
  | `app:${string}/${string}`;
type InboxMessageKey = Extract<MessageKey, `inbox-summary-${string}` | `inbox-notification-${string}` | "policy-update-required-detail">;
export type InboxMessage = { [K in InboxMessageKey]: { key: K } &
  (keyof MessageParameters[K] extends never ? { values?: never } : { values: MessageParameters[K] })
}[InboxMessageKey];
export interface InboxEntry {
  readonly id: string;
  readonly kind: InboxKind;
  readonly app?: string;
  readonly from?: PersonView;
  readonly summary: InboxMessage;
  readonly createdAt: number;
  readonly state: InboxEntryState;
  readonly resolution?: { readonly how: string; readonly at: number };
  readonly actions: readonly {
    readonly id: string;
    readonly label: MessageKey;
    readonly role: "primary" | "secondary" | "destructive";
  }[];
  readonly target: { readonly kind: InboxKind; readonly id: string };
}
export type InboxEntryStatus = Pick<InboxEntry, "state" | "resolution">;
export interface InboxFilter {
  readonly kind?: InboxKind | readonly InboxKind[];
  readonly state?: InboxEntryState | readonly InboxEntryState[];
  readonly app?: string | readonly string[];
  readonly handled?: boolean;
}
export interface InboxListOptions extends InboxFilter {
  readonly limit?: number;
}
export interface InboxListSource {
  items(): readonly InboxEntry[];
  hasMore(direction: "start" | "end"): boolean;
  loadMore(direction: "start" | "end"): Promise<void>;
  status(): "idle" | "loading" | "error";
  total(): number | undefined;
  subscribe(listener: () => void): () => void;
}
export interface InboxCounts {
  readonly unread: number;
  readonly actionable: number;
  readonly byKind: Readonly<Partial<Record<InboxKind, { readonly unread: number; readonly actionable: number }>>>;
}
export type InboxResult =
  /** share destinations are data provided by the sender; the host owns validation and navigation. */
  | { readonly ok: true; readonly open?: readonly OpenLink[] }
  | { readonly ok: false; readonly reason: string; readonly detail?: string };
export interface PeerInbox {
  list(options?: InboxListOptions): InboxListSource;
  act(id: string, actionId: string): Promise<InboxResult>;
  setState(id: string, state: InboxEntryState): Promise<InboxResult>;
  dismissAll(filter?: InboxFilter): Promise<{ readonly undoMs: number; undo(): Promise<InboxResult> }>;
  subscribe(listener: () => void): () => void;
}

export interface NotificationPolicy {
  readonly kinds?: Readonly<Partial<Record<InboxKind, boolean>>>;
  readonly apps?: Readonly<Record<string, boolean>>;
  /** minutes since midnight UTC; start inclusive, end exclusive; equal means no quiet period. */
  readonly quietHours?: { readonly start: number; readonly end: number };
  readonly preview?: "full" | "hidden";
}
export interface Notification {
  readonly id: string;
  readonly entryId: string;
  readonly kind: InboxKind;
  readonly urgency: "info" | "normal" | "alert";
  readonly app?: string;
  readonly actor?: PersonView;
  readonly title: InboxMessage;
  readonly body: InboxMessage;
  readonly groupKey: string;
  readonly createdAt: number;
  readonly target: InboxEntry["target"];
}
export type NotificationSink = (notification: Notification) => void;
export type NotificationFilter = (notification: Notification) => boolean;
export interface NotificationContext {
  readonly focused: boolean;
  readonly thread?: string;
}
export type PeerEvent = { readonly type: "inbox.entry"; readonly entry: InboxEntry } |
  { readonly type: "notification"; readonly notification: Notification } |
  { readonly type: "chat.sound"; readonly notification: Notification };
export interface PeerNotifications {
  list(filter?: NotificationFilter): Promise<readonly Notification[]>;
  subscribe(listener: NotificationSink, filter?: NotificationFilter): () => void;
  markRead(entryId: string): Promise<InboxResult>;
  markAllRead(filter?: InboxFilter): Promise<InboxResult>;
  policy(): Promise<NotificationPolicy>;
  setPolicy(policy: NotificationPolicy): Promise<InboxResult>;
  setContext(context: NotificationContext): Promise<InboxResult>;
}
