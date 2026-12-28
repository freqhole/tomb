import type { PeerKey } from "../identity/index.js";
import type { PersonView } from "../panel/view-models/add-friend.js";
import type { GroupDetailView, GroupView } from "../panel/view-models/groups.js";
import type { GroupCard } from "../protocol/codegen/schema.js";
import type { LimitReached } from "../social/core/limits.js";
import type { readGroupRecords } from "../social/group/records.js";

export type GroupResult<T = void> =
  | ([T] extends [void] ? { readonly ok: true } : { readonly ok: true; readonly value: T; readonly queued?: true })
  | { readonly ok: false; readonly reason:
    | "already_invited" | "already_member" | "failed" | "invalid_answer" | "invalid_card"
    | "not_a_friend" | "not_active" | "not_found" | "unreachable" | "unsupported";
    readonly detail: string }
  /** the group, member or invitation limit is used up; nothing was written or sent. */
  | LimitReached;

type GroupWithOwner = GroupView & Omit<GroupCard, "avatar" | "created_at"> & { readonly owner: PersonView };

/** what a new group starts with: `avatar` is the picture itself (a data url), stored and served by the owner. */
export type GroupCardInput = Pick<GroupCard, "description" | "accent"> & { readonly avatar?: string };

export interface PeerGroupsSnapshot {
  readonly owned: readonly (GroupDetailView & GroupWithOwner & {
    readonly pendingInvites: readonly { readonly id: string; readonly person: PersonView }[];
  })[];
  readonly memberOf: readonly GroupWithOwner[];
  readonly invites: readonly {
    readonly id: string;
    readonly group: GroupWithOwner;
    readonly receivedAt: number;
    readonly expiresAt?: number;
  }[];
}

export interface PeerGroups {
  create(name: string, options?: GroupCardInput): Promise<GroupResult<string>>;
  rename(groupId: string, name: string): Promise<GroupResult>;
  /** the owner sets or clears (`null`) the group picture; current members fetch it from the owner.
   * optional only until the ui lane's PeerGroups mocks gain it (GROUPS-2 open point); every peer provides it. */
  setAvatar?(groupId: string, picture: string | null): Promise<GroupResult>;
  invite(groupId: string, friend: string): Promise<GroupResult<string>>;
  removeMember(groupId: string, friend: string): Promise<GroupResult>;
  delete(groupId: string): Promise<GroupResult>;
  respondToInvite(inviteId: string, answer: "accept" | "decline"): Promise<GroupResult>;
  leave(groupId: string): Promise<GroupResult>;
}

export interface GroupPort {
  readonly api: Required<PeerGroups>;
  registerOutbox(): void;
  read(): Promise<Pick<Awaited<ReturnType<typeof readGroupRecords>>, "owned" | "memberOf" | "invites">>;
  receive(from: PeerKey, device: PeerKey, frame: Uint8Array): Promise<void>;
}

export const groupFailure = (reason: Exclude<Extract<GroupResult, { ok: false }>, LimitReached>["reason"], detail: string) =>
  ({ ok: false, reason, detail } as const);
