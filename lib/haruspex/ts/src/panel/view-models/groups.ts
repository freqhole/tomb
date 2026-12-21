import type { FreqholeRole } from "../../permissions/role-table.js";
import type { PersonView } from "./add-friend.js";

export type AccessRole = Exclude<FreqholeRole, "root">;

export interface AccessApprovalView {
  person: PersonView; // needs: peer.accessRequests
  resource: string; // needs: peer.accessRequests
  message: string; // needs: peer.accessRequests
  decision: "pending" | "approved" | "denied" | "expired"; // needs: peer.accessRequests
  role: AccessRole; // needs: peer.accessRequests
  roles: readonly AccessRole[]; // needs: peer.accessRequests
  scope?: "group";
}

export interface GroupView {
  id: string; // needs: peer.groupAccess
  name: string; // needs: peer.groupAccess
  role: "admin" | "member"; // needs: peer.groupAccess
}

export interface GroupDetailView extends GroupView {
  description: string; // needs: peer.groupAccess
  members: readonly { person: PersonView; role: GroupView["role"]; canManage?: boolean }[]; // needs: peer.groupAccess
  invite?: { person: PersonView; role: GroupView["role"]; grants: readonly string[] }; // needs: peer.groupAccess
  leavePending?: boolean; // needs: peer.groupAccess
}

export interface MembershipCredentialView {
  group: GroupView; // needs: peer.groupMembershipCredentials
  issuer: string; // needs: peer.groupMembershipCredentials
  expires: { label: string; dateTime: string }; // needs: peer.groupMembershipCredentials
  status: "valid" | "expiring" | "expired" | "revoked"; // needs: peer.groupMembershipCredentials
}
