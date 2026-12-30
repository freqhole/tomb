import { z } from "zod";
import { parsePeerKey } from "../identity/index.js";
import type {
  BackupReasonCode, BackupResult, PeerBackup,
} from "./backup.js";
import type { Channel } from "./ports.js";
import { backupEnabledSchema, backupFileSchema, backupRestoredSchema, backupStatusSchema, backupUsageSchema } from "./schema.js";

const reasonCode = z.enum([
  "prf_unavailable", "backup_not_found", "bundle_invalid", "authorizer_not_registered", "rules_too_new",
  "hub_unreachable", "recovery_code_invalid", "bundle_too_large", "no_hub", "device_not_active",
  "snapshot_changed", "failed",
]);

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
    status: () => call("backup_status", {}, backupStatusSchema),
    async enable(hub) {
      const parsed = hub === undefined ? undefined : parsePeerKey(hub);
      if (parsed && !parsed.ok) return failure("failed", "invalid hub peer key");
      return call("backup_enable", parsed ? { hub: parsed.peer_key } : {}, backupEnabledSchema);
    },
    disable: () => call("backup_disable", {}, backupStatusSchema),
    rotate: () => call("backup_rotate", {}, backupEnabledSchema),
    restore: (code) => call("backup_restore", { code }, backupRestoredSchema),
    usage: () => call("backup_usage", {}, backupUsageSchema),
    exportFile: (scope) => call("backup_export_file", { scope }, backupFileSchema),
  };
}
