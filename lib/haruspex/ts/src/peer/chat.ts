// the chat facade: one thread model for any member count, history read a page at a time, read
// markers synced between an identity's devices. sending goes through a seal port: the text is
// sealed before anything leaves, and without a seal port `open` and `send` answer `unavailable`.

import type { PeerKey } from "../identity/index.js";
import type { PersonView } from "../panel/view-models/add-friend.js";
import type { LimitReached } from "../social/core/limits.js";
import type { ChatDeletion, ChatEdited, ChatMessageStatus } from "./codegen/schema.js";

export type { ChatMessageStatus } from "./codegen/schema.js";

export const CHAT_CONTENT_TYPE = "haruspex:chat";
/** a quiet local line about the friendship (`ended` or `again`); never sent, edited or exported. */
export const FRIENDSHIP_CONTENT_TYPE = "haruspex:friendship";
export const CHAT_EDIT_MAX = 10;
export const CHAT_EXT_MAX = 2 * 1024;

/** the events the chat facade emits: a message stored, and a delivery status that changed. */
export const CHAT_EVENTS = ["chat.message", "chat.status", "chat.changed"] as const;
export type ChatEventType = typeof CHAT_EVENTS[number];

export interface ChatCursor {
  readonly at: number;
  readonly id: string;
}

export interface StoredChatMessage {
  readonly id: string;
  readonly threadId: string;
  readonly author: PeerKey;
  readonly sentAt: number;
  readonly text: string;
  readonly contentType: typeof CHAT_CONTENT_TYPE | typeof FRIENDSHIP_CONTENT_TYPE;
  /** app data the sender attached, bounded to `CHAT_EXT_MAX` bytes. */
  readonly ext?: Readonly<Record<string, unknown>>;
  readonly reply?: { readonly to: string; readonly state?: "held" | "missing" | "deleted"; readonly quote?: string };
  readonly edited?: Readonly<ChatEdited>;
  readonly deleted?: Readonly<ChatDeletion>;
  /** for a message this identity wrote: how far it got. absent on a message received. */
  readonly status?: ChatMessageStatus;
  /** for a message this identity wrote and a relay holds: the relaying apps' ids, until the recipient has it. */
  readonly heldBy?: readonly string[];
  /** each reaction key on the message and who has it on, this identity included. */
  readonly reactions?: readonly { readonly key: string; readonly by: readonly PeerKey[] }[];
}

export interface ThreadSummary {
  readonly id: string;
  /** everyone in the thread but this identity, in the order they joined. */
  readonly members: readonly PeerKey[];
  readonly createdAt: number;
  readonly lastMessage?: StoredChatMessage;
  /** the last message's time, or the thread's creation time when it has none. */
  readonly lastActivityAt: number;
  /** where this identity has read up to, on any of its devices. */
  readonly readUpTo?: ChatCursor;
  /** where each other member has read up to, from the read receipts they sent. */
  readonly readBy?: Readonly<Record<PeerKey, ChatCursor>>;
  /** messages from others after the read marker, counted up to `CHAT_UNREAD_SCAN`. */
  readonly unread: number;
  /** whether this thread suppresses alerts on this identity's devices. */
  readonly muted: boolean;
}

/** how many messages after the read marker are looked at to count unread ones. */
export const CHAT_UNREAD_SCAN = 100;

/** a page of history, newest first; `next` continues in the same direction and is absent at the end. */
export interface ChatPage {
  readonly items: readonly StoredChatMessage[];
  readonly next?: ChatCursor;
}

/** a thread's history as a pageable query: `before` walks back from the newest, `after` walks forward. */
export interface ChatHistory {
  before(cursor: ChatCursor | undefined, limit: number): Promise<ChatPage>;
  after(cursor: ChatCursor, limit: number): Promise<ChatPage>;
}

export type ChatFailureReason = "unavailable" | "not_found" | "stale_thread" | "not_a_friend" | "blocked" |
  "invalid_text" | "invalid_reaction" | "limit_reached" | "failed";

export type ChatResult<T = void> =
  | ([T] extends [void] ? { readonly ok: true } : { readonly ok: true; readonly value: T })
  | { readonly ok: false; readonly reason: ChatFailureReason; readonly detail: string }
  /** the text is longer than `chatText`, or the thread or pending limit is used up. */
  | LimitReached;

export interface ChatSendInput {
  readonly text: string;
  readonly replyTo?: string;
  readonly ext?: Readonly<Record<string, unknown>>;
}

export interface PeerChat {
  /** every thread, the most recent activity first. */
  threads(): Promise<readonly ThreadSummary[]>;
  messages(thread: string): ChatHistory;
  /** advances the synced marker and queues a receipt in a direct chat; an older cursor changes nothing. */
  markRead(thread: string, upTo: ChatCursor): Promise<ChatResult>;
  /** changes whether this thread alerts; the setting syncs to sibling devices. */
  mute(thread: string, on: boolean): Promise<ChatResult>;
  /** the thread with this friend, made if there is none; `unavailable` without a seal port. */
  open(friend: string): Promise<ChatResult<string>>;
  /**
   * stores the message as pending and hands it to the outbox, which seals it and gives the
   * ciphertext to the carrier; an unreachable friend is not an error. answers the message id.
   */
  send(thread: string, message: ChatSendInput): Promise<ChatResult<string>>;
  /**
   * a sealed item from the wire (a carrier or a relay hand-off calls this): opened by the seal,
   * stored when it is a chat message from a friend, dropped otherwise.
   */
  receive(sealed: Ciphertext): Promise<ChatResult>;
  /** turns this identity's reaction `key` on a message on or off. */
  react(thread: string, message: string, key: string, on: boolean): Promise<ChatResult>;
  edit(thread: string, message: string, text: string): Promise<ChatResult>;
  remove(thread: string, message: string): Promise<ChatResult>;
  /** hides a message on this device without sending an event to peers. */
  hide(thread: string, message: string): Promise<ChatResult>;
  /** erases local history and notices, retaining replay fences and synced read state. */
  clear(thread: string): Promise<ChatResult>;
  subscribe(listener: (event: ChatEvent) => void): () => void;
}

export type ChatEvent =
  | { readonly type: "chat.message"; readonly thread: string; readonly message: string }
  | { readonly type: "chat.changed"; readonly thread: string; readonly message: string }
  | { readonly type: "chat.status"; readonly thread: string; readonly message: string; readonly status: ChatMessageStatus };

/** a thread as the snapshot shows it: the members as person data. */
export interface ChatThreadView extends Omit<ThreadSummary, "members"> {
  readonly members: readonly PersonView[];
}

export interface PeerChatSnapshot {
  readonly threads: readonly ChatThreadView[];
  readonly unreadTotal: number;
  /** whether the real seal manager is ready, still loading, or deliberately disabled. */
  readonly sealStatus: "ready" | "loading" | "unavailable";
  /** each friend's sealed thread: ready, waiting for a device, catching up, classical only. */
  readonly sealed: readonly SealedThread[];
}

export const chatFailure = (reason: ChatFailureReason, detail: string) => ({ ok: false, reason, detail } as const);

export const CHAT_UNAVAILABLE = chatFailure("unavailable", "chat sending needs a seal port, which is not configured");

/** opaque bytes a seal produced; nothing in haruspex reads them but the matching open. */
export type Ciphertext = Uint8Array & { readonly __ciphertext: unique symbol };

/** wraps a seal's output; only a `SealPort` implementation (and its stored copy) should call this. */
export const ciphertextFromSealed = (bytes: Uint8Array) => bytes as Ciphertext;

/**
 * what a chat carrier moves: ciphertext and routing, never plaintext. `out` is the seal's handle
 * for the item, handed back to `SealPort.acked`.
 */
export interface ChatCarrierEnvelope {
  /** the identity the item is for. */
  readonly to: PeerKey;
  /** the device the item is for, as the seal names it. */
  readonly device: string;
  readonly out: number;
  readonly sealed: Ciphertext;
}

/** how far a carrier got: into the receiving device, or held by a relay for it. */
export type CarrierReceipt = "delivered" | "held";

/** the only thing a carrier accepts; a plaintext value is not assignable to it. a held receipt may
 * name the apps whose relay acked (`heldBy`). */
export interface CiphertextCarrier {
  deliver(envelope: ChatCarrierEnvelope): Promise<
    { readonly ok: true; readonly receipt: CarrierReceipt; readonly heldBy?: readonly string[] } | { readonly ok: false; readonly reason: string }
  >;
}

/** what an opened item held: the sending identity and the content. */
export interface OpenedChat {
  readonly sender: PeerKey;
  /** the other identity in the authenticated pair, even when the sender is a sibling. */
  readonly peer: PeerKey;
  readonly contentType: string;
  readonly body: Uint8Array;
}

/**
 * what a seal call gave: the chat messages it opened (an item kept earlier may become readable
 * with a later item or a device change) and the items the seal answers with.
 */
export interface SealOutput {
  readonly chats: readonly OpenedChat[];
  readonly carry: readonly ChatCarrierEnvelope[];
}

/**
 * what opening one item gave, and whether the device has it for good: processed, refused for
 * good, or durably kept to open later. a taken item is acknowledged, so a relay or sender lets it go.
 */
export interface OpenedItem extends SealOutput {
  readonly taken: boolean;
}

/**
 * how a sealed thread with a friend stands: messages seal and leave (`ready`), no device of the
 * friend handed out tickets yet (`waiting_for_device`), or a missed commit or a device added again
 * holds items until it catches up (`catching_up`).
 */
export type SealedState = "ready" | "waiting_for_device" | "catching_up" | "removed" | "unsupported_suite";

/** the sealed thread with one friend, for the chat snapshot. */
export interface SealedThread {
  readonly peer: PeerKey;
  readonly state: SealedState;
  /** the devices in the thread, as the seal names them. */
  readonly devices: readonly string[];
  readonly suite: string;
  /** the thread runs on a suite older than this device's current one (a downgrade). */
  readonly classicalOnly: boolean;
}

/**
 * the seam between chat and a seal: plaintext goes only into `seal` and comes only out of a
 * `SealOutput` (`open`, `learn`, `tick`).
 * without one configured, `open` and `send` answer `unavailable` and chat never falls back. the
 * optional methods are the ticket exchange and the manager's clock, which a seal without tickets
 * does not have.
 */
export interface SealPort {
  /** optional lazy implementation hook; called after the first core snapshot completes. */
  start?(): Promise<void>;
  /** optional startup state exposed by lazy or unavailable implementations. */
  status?(): "ready" | "loading" | "unavailable";
  /** the items that carry `body` to every device of `to`; rejects when it cannot seal. */
  seal(to: PeerKey, contentType: string, body: Uint8Array, now: number): Promise<readonly ChatCarrierEnvelope[]>;
  /** how the carrier took item `out` (a reason when it could not); answers items released by it. */
  acked(out: number, receipt: CarrierReceipt | { readonly reason: string }, now: number): Promise<readonly ChatCarrierEnvelope[]>;
  /**
   * opens one item; no chats when it is not (yet) readable, a duplicate, or not for this device.
   * an item kept to open later is taken once its keeping is stored, and its chats come out of a
   * later call, once.
   */
  open(sealed: Ciphertext, now: number): Promise<OpenedItem>;
  /** this device's ticket bundles to offer the peer device `to`, as json: its own tickets, never another device's. */
  offer?(to: PeerKey, now: number): Promise<readonly unknown[]>;
  /**
   * `identity`'s active devices and the bundles that passed the carrier check; answers the items
   * the change makes (a device added or removed) and the kept items it made readable.
   */
  learn?(identity: PeerKey, devices: readonly PeerKey[], bundles: readonly unknown[], now: number): Promise<SealOutput>;
  /** the devices among `devices` this seal holds no tickets of, or has not yet offered the threads it asks to be added to again (R5). */
  lacking?(devices: readonly PeerKey[]): Promise<readonly PeerKey[]>;
  /** the manager's clock work (rotation, refill, expiry, retries); answers items to carry. */
  tick?(now: number): Promise<SealOutput>;
  /** the sealed threads, one per friend. */
  threads?(): Promise<readonly SealedThread[]>;
}

/**
 * sealed chat: the seal port, and the carrier that moves its items. without a carrier, items leave
 * by the peer's own wire: straight to the device, else handed to its relays.
 */
export interface PeerChatOptions {
  readonly seal: SealPort;
  readonly carrier?: CiphertextCarrier;
}
