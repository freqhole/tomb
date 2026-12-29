import { z } from "zod";
import { adminRequestSchema } from "../admin/dispatch.js";
import { PeerAdminError, type AdminResource, type PeerAdmin } from "./admin.js";
import { AdminInvitePayloadSchema, AdminInviteSchema } from "./codegen/schema.js";
import type { Channel } from "./ports.js";

const reason = z.enum([
  "not_admin", "not_implemented", "not_found", "invalid_role", "invalid_options",
  "root_protected", "last_admin", "strong_required", "failed",
]);
const resource = z.strictObject({ kind: z.enum(["app", "hub"]), id: z.string().min(1) });
const grantable = z.enum(["viewer", "member", "admin"]);
const member = z.strictObject({
  id: z.string(), name: z.string(), role: z.enum(["blocked", ...grantable.options, "root"]),
  status: z.enum(["active", "removed"]),
});
const outcome = z.discriminatedUnion("ok", [
  z.strictObject({ id: z.string(), ok: z.literal(true) }),
  z.strictObject({ id: z.string(), ok: z.literal(false), reason }),
]);
const invite = AdminInviteSchema.extend({
  role: grantable,
  expiresAt: z.int().optional(),
  uses: z.int().nonnegative().optional(),
  maxUses: z.int().nonnegative().optional(),
  recipient: z.string().optional(),
  resource: z.string().optional(),
  status: z.enum(["available", "expired", "used_up", "revoked"]).optional(),
}).strict();

export function createRemoteAdmin(channel: Channel) {
  async function read<T>(method: string, params: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    const reply = await channel.call({ method, params });
    if (!reply.ok) {
      const code = reason.safeParse(reply.error.code);
      throw new PeerAdminError(code.data ?? (reply.error.code === "unknown_method" ? "not_implemented" : "failed"), reply.error.message);
    }
    return schema.parse(reply.value);
  }

  return {
    administeredResources: () => read("administeredResources", {}, z.array(resource)),
    async admin(input: AdminResource): Promise<PeerAdmin> {
      const bound = resource.parse(input);
      const call = <T>(request: Record<string, unknown>, schema: z.ZodType<T>) =>
        read("admin", { resource: bound, request }, schema);
      const write = async (request: Record<string, unknown>) => { await call(request, z.null()); };
      await write({ kind: "open" });
      return {
        members: {
          list: (options) => call({ kind: "list_members", options }, z.array(member)),
          changeRole: (id, role, proof) => write({ kind: "change_role", id, role, proof }),
          remove: (id, proof) => write({ kind: "remove", id, proof }),
          restore: (id, proof) => write({ kind: "restore", id, proof }),
        },
        requests: {
          list: (includeResolved) => call({ kind: "list_requests", includeResolved }, z.array(adminRequestSchema)),
          decide: (id, decision, proof) => write({ kind: "decide", id, decision, proof }),
          decideAll: (filter, decision) => call({ kind: "decide_all", filter, decision }, z.array(outcome)),
        },
        invites: {
          list: (activeOnly) => call({ kind: "list_invites", activeOnly }, z.array(invite)),
          generate: (options, proof) => call({ kind: "generate_invites", options, proof }, z.array(z.string())),
          revoke: (code, proof) => write({ kind: "revoke_invite", code, proof }),
          changeRole: (code, role, proof) => write({ kind: "change_invite_role", code, role, proof }),
          shareText: (code) => call({ kind: "share_invite_text", code }, z.string()),
          payload: (code) => call({ kind: "invite_payload", code }, AdminInvitePayloadSchema),
        },
      };
    },
  };
}
