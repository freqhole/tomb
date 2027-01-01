import { z } from "zod";
import { adminRequestSchema } from "../admin/dispatch.js";
import { parsePeerKey, type PeerKey } from "../identity/index.js";
import { decodeMessageWithRegistry, encodeMessageWithRegistry, MAX_FRAME_BYTES } from "../protocol/codec.js";
import {
  RemoteAdminReplySchema, RemoteAdminRequestSchema, type RemoteAdminReply, type RemoteAdminRequest,
} from "../protocol/codegen/schema.js";
import type { KindEntry } from "../protocol/messages.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import type { Stream } from "../transport/ports.js";
import { PeerAdminError, type AdminResource, type PeerAdmin } from "./admin.js";
import { AdminInvitePayloadSchema, AdminInviteSchema, AdminRequestExpirySchema } from "./codegen/schema.js";
import type { CoreContext } from "./core/context.js";
import type { Channel } from "./ports.js";
import { linkedHostedAppsSchema } from "./schema.js";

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

type AdminCall = <T>(request: Record<string, unknown>, schema: z.ZodType<T>) => Promise<T>;

function bindAdminOperations(call: AdminCall): PeerAdmin {
  const write = async (request: Record<string, unknown>) => { await call(request, z.null()); };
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
      expiry: () => call({ kind: "request_expiry" }, AdminRequestExpirySchema),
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
}

const adminKinds = reserveHaruspexKinds<KindEntry<RemoteAdminRequest | RemoteAdminReply>>([
  { ty: "haruspex:admin-request", request: true, max_v: 1, encode: RemoteAdminRequestSchema.parse, decode: RemoteAdminRequestSchema.parse },
  { ty: "haruspex:admin-reply", request: false, max_v: 1, encode: RemoteAdminReplySchema.parse, decode: RemoteAdminReplySchema.parse },
]);
const unavailable = () => new PeerAdminError("failed", "remote administration unavailable");

export function bindRoutedAdmin(
  input: AdminResource, authority: string, getContext: () => Promise<CoreContext>,
  dial: (ctx: CoreContext, device: PeerKey) => Promise<Stream | undefined>,
): PeerAdmin {
  const bound = resource.safeParse(input);
  const endpoint = parsePeerKey(authority);
  if (!bound.success || bound.data.kind !== "app" || !endpoint.ok) throw unavailable();
  const device = endpoint.peer_key;

  const call: AdminCall = async (request, schema) => {
    let stream: Stream | undefined;
    let cancel = () => {};
    let expired = false;
    try {
      const ctx = await getContext();
      const mayRoute = async () => {
        const own = ctx.options.transport.self;
        const set = await ctx.devices?.setFor(ctx.key);
        return ctx.reachability !== "nobody" && !ctx.retired && (!set
          ? !ctx.devices || own === ctx.key
          : !set.retired && set.devices.some(row => row.key === own && row.status === "active") &&
            !set.devices.some(row => row.key === device && row.status !== "active"));
      };
      if (await ctx.freezeIfRetired() || !await mayRoute()) throw unavailable();
      const timeout = new Promise<never>((_, reject) => {
        cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + 10_000), () => {
          expired = true;
          reject(unavailable());
        });
      });
      const exchange = async () => {
        const opened = await dial(ctx, device);
        if (!opened) throw unavailable();
        if (expired) {
          opened.close();
          throw unavailable();
        }
        stream = opened;
        if (!await mayRoute() || expired) throw unavailable();
        const frame = encodeMessageWithRegistry({ kind: "core", message: {
          type: "haruspex:admin-request", v: 1, method: "admin", params: { resource: bound.data, request },
        } }, adminKinds);
        if (frame.byteLength > MAX_FRAME_BYTES) throw unavailable();
        await opened.send(frame);
        for await (const reply of opened.frames()) {
          if (expired || !ctx.inboundBudget.allow(device) || reply.byteLength > MAX_FRAME_BYTES) break;
          const decoded = decodeMessageWithRegistry(reply, adminKinds);
          if (decoded.kind !== "message" || decoded.message.kind !== "core" ||
              decoded.message.message.type !== "haruspex:admin-reply") break;
          const { result } = decoded.message.message;
          if (result.status === "ok") return schema.parse(result.value);
          break;
        }
        throw unavailable();
      };
      return await Promise.race([exchange(), timeout]);
    } catch {
      throw unavailable();
    } finally {
      cancel();
      stream?.close();
    }
  };
  return bindAdminOperations(call);
}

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
    async linkedHostedApps(device: PeerKey) {
      const endpoint = parsePeerKey(device);
      if (!endpoint.ok) throw unavailable();
      const rows = await read("linkedHostedApps", { device: endpoint.peer_key }, linkedHostedAppsSchema);
      if (rows?.some(row => row.authority !== endpoint.peer_key)) throw unavailable();
      return rows;
    },
    async admin(input: AdminResource, authority?: string): Promise<PeerAdmin> {
      const bound = resource.parse(input);
      if (authority !== undefined) {
        const endpoint = parsePeerKey(authority);
        if (bound.kind !== "app" || !endpoint.ok) throw unavailable();
        return bindAdminOperations((request, schema) =>
          read("admin", { resource: bound, authority: endpoint.peer_key, request }, schema));
      }
      const call: AdminCall = (request, schema) => read("admin", { resource: bound, request }, schema);
      await call({ kind: "open" }, z.null());
      return bindAdminOperations(call);
    },
  };
}
