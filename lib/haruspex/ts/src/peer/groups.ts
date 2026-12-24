import type { PeerKey } from "../identity/index.js";
import type { PersonView } from "../panel/view-models/add-friend.js";
import type { GroupDetailView, GroupView } from "../panel/view-models/groups.js";
import type { GroupCard } from "../protocol/codegen/schema.js";
import type { readGroupRecords } from "../social/group/records.js";

export type GroupResult<T = void> =
  | ([T] extends [void] ? { readonly ok: true } : { readonly ok: true; readonly value: T })
  | { readonly ok: false; readonly reason:
    | "already_invited" | "already_member" | "failed" | "invalid_answer" | "invalid_card" | "limit_reached"
    | "not_a_friend" | "not_active" | "not_found" | "unreachable" | "unsupported";
    readonly detail: string };

type GroupWithOwner = GroupView & GroupCard & { readonly owner: PersonView };

export interface PeerGroupsSnapshot {
  readonly owned: readonly (GroupDetailView & GroupWithOwner & {
    readonly pendingInvites: readonly { readonly id: string; readonly person: PersonView }[];
  })[];
  readonly memberOf: readonly GroupWithOwner[];
  readonly invites: readonly {
    readonly id: string;
    readonly group: GroupWithOwner;
    readonly expiresAt?: number;
  }[];
}

export interface PeerGroups {
  create(name: string, options?: Omit<GroupCard, "name">): Promise<GroupResult<string>>;
  rename(groupId: string, name: string): Promise<GroupResult>;
  invite(groupId: string, friend: PeerKey): Promise<GroupResult<string>>;
  removeMember(groupId: string, friend: PeerKey): Promise<GroupResult>;
  delete(groupId: string): Promise<GroupResult>;
  respondToInvite(inviteId: string, answer: "accept" | "decline"): Promise<GroupResult>;
  leave(groupId: string): Promise<GroupResult>;
}

export interface GroupPort {
  readonly api: PeerGroups;
  read(): Promise<Pick<Awaited<ReturnType<typeof readGroupRecords>>, "owned" | "memberOf" | "invites">>;
  receive(from: PeerKey, device: PeerKey, frame: Uint8Array): Promise<void>;
}

export const groupFailure = (reason: Extract<GroupResult, { ok: false }>["reason"], detail: string) =>
  ({ ok: false, reason, detail } as const);
