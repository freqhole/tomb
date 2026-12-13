import type { UserAdminClient } from "@freqhole/haruspex/solid";
import { dispatchOrThrow, type AdminTarget } from "./transport";

export interface User {
  id: string;
  username: string;
  role: string;
  created_at: number;
  deleted_at?: number | null;
}

export interface PeerNodeInfo {
  user_id: string;
  node_id: string;
  instance_name: string | null;
  created_at: number;
  last_seen_at: number | null;
  username: string;
  role: string;
  deleted_at?: number | null;
  user_deleted_at?: number | null;
}

export interface KnockInfo {
  id: string;
  node_id: string;
  username: string;
  message: string;
  status: string;
  created_at: number;
  processed_at: number | null;
  processed_by: string | null;
}

export interface InviteCode {
  code: string;
  code_type: string;
  grants_role: string;
  created_at: number;
  expires_at: number | null;
  used_at: number | null;
  used_by: string | null;
  used_by_username: string | null;
  link_for_user_id: string | null;
  link_for_username: string | null;
  is_active: boolean;
}

export function userAdminClient(
  target: AdminTarget,
): UserAdminClient<User, PeerNodeInfo, KnockInfo, InviteCode> {
  const dispatch = <T>(command: string, args: unknown = {}) => {
    if (target.kind === "remote" && !target.peerAddr) {
      return Promise.reject(new Error("missing peer address"));
    }
    return dispatchOrThrow<T>(command, args, target);
  };
  const mutate = async (command: string, args: unknown = {}) => {
    await dispatch(command, args);
  };
  return {
    listUsers: () => dispatch("users_list", { include_deleted: true }),
    listPeers: () => dispatch("peers_list_all", { include_deleted: true }),
    listKnocks: () => dispatch("knocks_list_all"),
    listInvites: () => dispatch("invites_list", { active_only: false }),
    updateRole: (user_id, role) => mutate("users_update_role", { user_id, role }),
    deleteUser: (user_id) => mutate("users_delete", { user_id }),
    hardDeleteUser: (user_id) => mutate("users_hard_delete", { user_id }),
    restoreUser: (user_id) => mutate("users_restore", { user_id }),
    generateAccountLink: async (user_id) =>
      (await dispatch<{ code: string }>("users_generate_account_link", { user_id })).code,
    generateInvite: () => mutate("invites_generate", { count: 1 }),
    revokeInvite: (code) => mutate("invites_revoke", { code }),
    revokeAllInvites: () => mutate("invites_revoke_all"),
    updateInviteRole: (code, role) => mutate("invites_update_role", { code, role }),
    removePeer: (user_id, node_id) => mutate("peers_remove", { user_id, node_id }),
    restorePeer: (user_id, node_id) => mutate("peers_restore", { user_id, node_id }),
    hardDeletePeer: (node_id) => mutate("peers_hard_delete", { node_id }),
  };
}
