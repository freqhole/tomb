import { z } from "zod";
import { parsePeerKey } from "../identity/index.js";
import { peerKeyInput } from "../identity/foundation/schema.js";
import type {
  BackupReasonCode, BackupResult, PeerBackup,
} from "./backup.js";
import type { Channel } from "./ports.js";

const reasonCode = z.enum([
  "prf_unavailable", "backup_not_found", "bundle_invalid", "authorizer_not_registered", "rules_too_new",
  "hub_unreachable", "recovery_code_invalid", "bundle_too_large", "no_hub", "failed",
]);
const peerKey = z.string().transform((text, ctx) => {
  const parsed = peerKeyInput.safeParse(text);
  if (parsed.success) return parsed.data;
  ctx.addIssue({ code: "custom", message: "invalid backup hub peer key" });
  return z.NEVER;
});
const status = z.object({
  state: z.enum(["off", "on", "opted_out", "no_hub"]),
  hub: peerKey.nullable(),
  lastOkAt: z.number().int().nonnegative().nullable(),
  seq: z.number().int().nonnegative(),
  generation: z.number().int().nonnegative(),
  pending: z.boolean(),
  reason: z.discriminatedUnion("code", [
    z.object({ code: z.literal("prf_unavailable"), reason: z.enum([
      "no_prf_extension", "unsupported_authenticator", "salt_rejected", "ceremony_denied", "unknown",
    ]) }),
    z.object({ code: z.enum([
      "backup_not_found", "bundle_invalid", "authorizer_not_registered", "rules_too_new",
      "hub_unreachable", "recovery_code_invalid", "bundle_too_large", "no_hub", "failed",
    ]) }),
  ]).nullable(),
});
const enabled = z.object({ recoveryCode: z.string().nullable(), status });
const restored = z.object({
  identityId: z.string(), createdAt: z.number().int().nonnegative(), generation: z.number().int().nonnegative(),
  friends: z.number().int().nonnegative(), datasets: z.record(z.string(), z.unknown()),
});
const usage = z.object({
  hubs: z.array(z.object({
    hub: peerKey, used: z.number().int().nonnegative(), allowed: z.number().int().nonnegative().optional(),
    bundleCap: z.number().int().nonnegative().optional(),
    datasets: z.array(z.object({ name: z.string(), bytes: z.number().int().nonnegative() })),
  })),
});

function failure<T>(reason: BackupReasonCode, detail: string): BackupResult<T> {
  return { ok: false, reason, detail };
}

function bridgeFailure<T>(code: string, detail: string): BackupResult<T> {
  const parsed = reasonCode.safeParse(code);
  return failure(parsed.success ? parsed.data : "failed", detail);
}

export function createRemoteBackup(channel: Channel): PeerBackup {
  async function call<T>(method: string, params: Record<string, unknown>, schema: z.ZodType<T>): Promise<BackupResult<T>> {
    try {
      const reply = await channel.call({ method, params });
      if (!reply.ok) return bridgeFailure(reply.error.code, reply.error.message);
      return { ok: true, value: schema.parse(reply.value) };
    } catch (error) {
      return failure("failed", error instanceof Error ? error.message : String(error));
    }
  }

  return {
    status: () => call("backup_status", {}, status),
    async enable(hub) {
      const parsed = hub === undefined ? undefined : parsePeerKey(hub);
      if (parsed && !parsed.ok) return failure("failed", "invalid hub peer key");
      return call("backup_enable", parsed ? { hub: parsed.peer_key } : {}, enabled);
    },
    disable: () => call("backup_disable", {}, status),
    rotate: () => call("backup_rotate", {}, enabled),
    restore: (code) => call("backup_restore", { code }, restored),
    usage: () => call("backup_usage", {}, usage),
  };
}
