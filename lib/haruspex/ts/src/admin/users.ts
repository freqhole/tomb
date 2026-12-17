// the user, device and invite admin commands (`users_*`, `peers_*`,
// `invites_*`) as typed operations over any admin dispatch.

import { z } from "zod";
import type { UserAdminClient } from "../solid/user-admin.js";
import type { AdminDispatch } from "./dispatch.js";
import { knockRowSchema, type KnockRow } from "./knocks.js";

export const adminUserSummarySchema = z.object({
  id: z.string(),
  username: z.string(),
  role: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
  deleted_at: z.number().nullable(),
  haruspex_user_id: z.string().nullable(),
});
export type AdminUserSummary = z.infer<typeof adminUserSummarySchema>;

export const adminPeerSummarySchema = z.object({
  user_id: z.string(),
  node_id: z.string(),
  instance_name: z.string().nullable(),
  created_at: z.number(),
  last_seen_at: z.number().nullable(),
  username: z.string(),
  role: z.string(),
  deleted_at: z.number().nullable(),
  user_deleted_at: z.number().nullable(),
});
export type AdminPeerSummary = z.infer<typeof adminPeerSummarySchema>;

export const adminInviteInfoSchema = z.object({
  code: z.string(),
  code_type: z.string(),
  grants_role: z.string(),
  created_at: z.number(),
  expires_at: z.number().nullish(),
  used_at: z.number().nullish(),
  used_by: z.string().nullish(),
  used_by_username: z.string().nullish(),
  link_for_user_id: z.string().nullish(),
  link_for_username: z.string().nullish(),
  is_active: z.boolean(),
});
export type AdminInviteInfo = z.infer<typeof adminInviteInfoSchema>;

export interface AdminListOptions {
  includeDeleted?: boolean;
}

export interface AdminGenerateInvites {
  count?: number;
  wordCount?: number;
  role?: string;
  expiresHours?: number | null;
}

/** every user, device and invite operation an admin target offers. */
export function adminUserOps(dispatch: AdminDispatch) {
  const call = (command: string, args?: unknown) => dispatch.dispatchOrThrow(command, args);
  const parse = <T>(schema: z.ZodType<T>, data: unknown) => schema.parse(data ?? null);

  return {
    async listUsers(options: AdminListOptions = {}): Promise<AdminUserSummary[]> {
      const data = await call("users_list", { include_deleted: options.includeDeleted ?? false });
      return parse(z.array(adminUserSummarySchema), data ?? []);
    },
    async listPeers(options: AdminListOptions = {}): Promise<AdminPeerSummary[]> {
      const data = await call("peers_list_all", {
        include_deleted: options.includeDeleted ?? false,
      });
      return parse(z.array(adminPeerSummarySchema), data ?? []);
    },
    async listInvites(activeOnly = false): Promise<AdminInviteInfo[]> {
      const data = await call("invites_list", { active_only: activeOnly });
      return parse(z.array(adminInviteInfoSchema), data ?? []);
    },
    async listKnocks(includeAll = false): Promise<KnockRow[]> {
      const data = await call(includeAll ? "knocks_list_all" : "knocks_list");
      return parse(z.array(knockRowSchema), data ?? []);
    },
    async updateRole(userId: string, role: string): Promise<void> {
      await call("users_update_role", { user_id: userId, role });
    },
    async deleteUser(userId: string): Promise<void> {
      await call("users_delete", { user_id: userId });
    },
    async hardDeleteUser(userId: string): Promise<void> {
      await call("users_hard_delete", { user_id: userId });
    },
    async restoreUser(userId: string): Promise<void> {
      await call("users_restore", { user_id: userId });
    },
    /** a 24-hour code that lets the account add a passkey on a new device. */
    async generateAccountLink(userId: string): Promise<string> {
      const data = await call("users_generate_account_link", { user_id: userId });
      return parse(z.object({ code: z.string() }), data).code;
    },
    /** generated invite codes; omitted options use the server's defaults. */
    async generateInvites(options: AdminGenerateInvites = {}): Promise<string[]> {
      const data = await call("invites_generate", {
        count: options.count,
        word_count: options.wordCount,
        role: options.role,
        expires_hours: options.expiresHours ?? undefined,
      });
      const { codes } = parse(z.object({ codes: z.array(z.object({ code: z.string() })) }), data);
      return codes.map((entry) => entry.code);
    },
    async revokeInvite(code: string): Promise<void> {
      await call("invites_revoke", { code });
    },
    async revokeAllInvites(): Promise<number> {
      const data = await call("invites_revoke_all");
      return parse(z.object({ revoked: z.number() }).catch({ revoked: 0 }), data).revoked;
    },
    async updateInviteRole(code: string, role: string): Promise<void> {
      await call("invites_update_role", { code, role });
    },
    async removePeer(userId: string, nodeId: string): Promise<void> {
      await call("peers_remove", { user_id: userId, node_id: nodeId });
    },
    async restorePeer(userId: string, nodeId: string): Promise<void> {
      await call("peers_restore", { user_id: userId, node_id: nodeId });
    },
    /** permanently delete a device, whoever holds it. */
    async hardDeletePeer(nodeId: string): Promise<void> {
      await call("peers_hard_delete", { node_id: nodeId });
    },
    /** link a device to an account, creating the account when asked to; the
     *  role defaults to the least privileged one. */
    async allowPeer(request: {
      nodeId: string;
      userId?: string | null;
      username?: string | null;
      role?: string | null;
    }): Promise<{ userId: string; username: string; createdUser: boolean }> {
      const data = await call("peers_allow", {
        node_id: request.nodeId,
        user_id: request.userId ?? undefined,
        username: request.username ?? undefined,
        role: request.role ?? undefined,
      });
      const allowed = parse(
        z.object({ user_id: z.string(), username: z.string(), created_user: z.boolean() }),
        data,
      );
      return {
        userId: allowed.user_id,
        username: allowed.username,
        createdUser: allowed.created_user,
      };
    },
  };
}

export type AdminUserOps = ReturnType<typeof adminUserOps>;

/** the operations `createUserAdmin` drives, over any admin dispatch. */
export function adminUserAdminClient(
  dispatch: AdminDispatch,
  options: AdminListOptions & { inviteRole?: string } = {},
): UserAdminClient<AdminUserSummary, AdminPeerSummary, KnockRow, AdminInviteInfo> {
  const ops = adminUserOps(dispatch);
  return {
    listUsers: () => ops.listUsers(options),
    listPeers: () => ops.listPeers(options),
    listKnocks: () => ops.listKnocks(),
    listInvites: () => ops.listInvites(),
    updateRole: ops.updateRole,
    deleteUser: ops.deleteUser,
    hardDeleteUser: ops.hardDeleteUser,
    restoreUser: ops.restoreUser,
    generateAccountLink: ops.generateAccountLink,
    generateInvite: async () => {
      await ops.generateInvites({ role: options.inviteRole });
    },
    revokeInvite: ops.revokeInvite,
    revokeAllInvites: async () => {
      await ops.revokeAllInvites();
    },
    updateInviteRole: ops.updateInviteRole,
    removePeer: ops.removePeer,
    restorePeer: ops.restorePeer,
    hardDeletePeer: ops.hardDeletePeer,
  };
}
