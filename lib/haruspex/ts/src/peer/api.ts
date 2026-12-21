// the public peer api: what an app, a story or a test holds to use haruspex. types only, no logic.
// it sits over the peer core (which runs the engine) and speaks the panel view-models, so the same
// shapes drive the ui and the assertions. a command whose capability is not built yet answers
// `not_implemented` and names the capability; it never pretends to work.

import type { PeerKey } from "../identity/index.js";
import type { AddFriendViewModel, PersonView } from "../panel/view-models/add-friend.js";
import type { FriendAction, FriendListViewModel } from "../panel/view-models/friend-list.js";
import type { FriendRequestAction, FriendRequestListViewModel } from "../panel/view-models/friend-requests.js";
import type { Cancel } from "./ports.js";

/**
 * every `needs: peer.<name>` annotation in a view-model or component names one of these. the
 * annotations are the source of the gaps list: a capability that is annotated but not in
 * IMPLEMENTED_CAPABILITIES (a constant the facade exports) is a gap.
 */
export type PeerCapability =
  | "addFriend"
  | "respondToRequest"
  | "friendManagement"
  | "friendDirectory"
  | "requestInbox"
  | "requestOutcomes"
  | "profileDisclosure"
  | "presence"
  | "lastSeen"
  | "mutualFriends";

export type PeerResult =
  | { readonly ok: true }
  /** the command is understood but its capability is not built yet. */
  | { readonly ok: false; readonly reason: "not_implemented"; readonly capability: PeerCapability }
  /** the engine refused it (self, blocked, already a friend, no such request). */
  | { readonly ok: false; readonly reason: "refused"; readonly detail: string }
  /** something broke (store, transport); the state is unchanged or safely retryable. */
  | { readonly ok: false; readonly reason: "failed"; readonly detail: string };

export interface PeerSnapshot {
  /** who this peer is; its id is the peer key text. */
  readonly self: PersonView;
  readonly friends: FriendListViewModel;
  readonly requests: FriendRequestListViewModel;
  /** blocked people, most recently blocked first. */
  readonly blocked: readonly PersonView[];
  /** the state of this peer's add-friend attempt to each person it has asked, by person id. */
  readonly attempts: Readonly<Record<string, AddFriendViewModel>>;
  /** what was dropped, unsent or not understood since the peer opened; for logs and the gaps list. */
  readonly findings: readonly { readonly code: string; readonly detail: string }[];
}

export interface Peer {
  readonly key: PeerKey;
  /** reads the current state; cheap enough to call after every change. */
  snapshot(): Promise<PeerSnapshot>;
  /** runs `listener` after any state change, local or from the network, coalesced; returns a canceller. */
  subscribe(listener: () => void): Cancel;

  addFriend(to: PeerKey, introduction?: string): Promise<PeerResult>;
  respondToRequest(requestId: string, action: FriendRequestAction): Promise<PeerResult>;
  /** alias and mute carry `value`; block and remove do not. */
  manageFriend(personId: string, action: FriendAction, value?: string): Promise<PeerResult>;
  unblock(personId: string): Promise<PeerResult>;

  /** the capabilities this build can do; everything annotated in the view-models and not listed is a gap. */
  capabilities(): ReadonlySet<PeerCapability>;
  /** resolves when work started by timers or incoming streams has settled (tests and stories). */
  idle(): Promise<void>;
  /** closes and reopens on the same store, as an app does at launch. */
  restart(): Promise<void>;
  close(): Promise<void>;
}
