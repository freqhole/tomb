import type { FreqholeRole } from "../../permissions/role-table.js";
import type { PersonView, PresentationCard } from "./add-friend.js";
import type { GrantLifetime } from "./grant-lifetime.js";

export type AccessRole = Exclude<FreqholeRole, "root" | "blocked">;

export interface AccessApprovalView {
  person: PersonView; // needs: peer.accessRequests
  resource: string; // needs: peer.accessRequests
  message: string; // needs: peer.accessRequests
  decision: "pending" | "approved" | "denied" | "expired"; // needs: peer.accessRequests
  role: AccessRole; // needs: peer.accessRequests
  roles: readonly AccessRole[]; // needs: peer.accessRequests
  lifetime: GrantLifetime; // needs: peer.grantLifetime
  scope?: "group";
}

export interface GroupView extends PresentationCard {
  id: string; // needs: peer.groupAccess
  role: "admin" | "member"; // needs: peer.groupAccess
  /** the group picture (a data url) once fetched from the owner; `avatarPending` while it is not yet. */
  avatar?: string;
  avatarPending?: boolean;
  /** when the owner created the group, in unix milliseconds; absent for groups from an older owner. */
  createdAt?: number;
}

export interface GroupDetailView extends GroupView {
  members: readonly { person: PersonView; role: GroupView["role"]; lifetime: GrantLifetime; canManage?: boolean }[]; // needs: peer.groupAccess, peer.grantLifetime
  invite?: { person: PersonView; role: GroupView["role"]; grants: readonly string[] }; // needs: peer.groupAccess
  leavePending?: boolean; // needs: peer.groupAccess
}

export interface MembershipCredentialView {
  group: GroupView; // needs: peer.groupMembershipCredentials
  issuer: string; // needs: peer.groupMembershipCredentials
  expires?: { label: string; dateTime: string }; // needs: peer.groupMembershipCredentials
  lifetime?: Exclude<GrantLifetime, { kind: "until" }>; // needs: peer.groupMembershipCredentials
  status: "valid" | "expiring" | "expired" | "revoked"; // needs: peer.groupMembershipCredentials
}
