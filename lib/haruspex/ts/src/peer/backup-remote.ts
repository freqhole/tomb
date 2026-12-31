import { z } from "zod";
import { parsePeerKey } from "../identity/index.js";
import { base64url } from "../identity/foundation/base64url.js";
import type {
  BackupReasonCode, BackupResult, PeerBackup,
} from "./backup.js";
import type { Channel } from "./ports.js";
import {
  backupCopiesSchema, backupCopyChangedSchema, backupCopyFoundSchema, backupEnabledSchema, backupFileSchema,
  backupImportedSchema, backupRestoredSchema, backupStatusSchema, backupUsageSchema, recoveryCodeStateSchema,
} from "./schema.js";

// a recovery string is at most 1024 bytes.
const recoveryText = z.string().min(1).max(1024);

const reasonCode = z.enum([
  "prf_unavailable", "backup_not_found", "bundle_invalid", "authorizer_not_registered", "rules_too_new",
  "hub_unreachable", "recovery_code_invalid", "bundle_too_large", "no_hub", "device_not_active",
  "snapshot_changed", "wrong_account", "failed",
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
    recoveryCode: () => call("backup_recovery_code", {}, recoveryCodeStateSchema),
    newRecoveryCode: () => call("backup_new_recovery_code", {}, recoveryText),
    revokeRecoveryCode: () => call("backup_revoke_recovery_code", {}, recoveryCodeStateSchema),
    importFile: (bytes, code) => call("backup_import_file", { file: base64url(bytes), code }, backupImportedSchema),
    copies: () => call("backup_copies", {}, backupCopiesSchema),
    setCopy: (app, on) => call("backup_set_copy", { app, on }, backupCopyChangedSchema),
    refreshCopies: () => call("backup_refresh_copies", {}, backupCopiesSchema),
    findCopy: (code) => call("backup_find_copy", { code }, backupCopyFoundSchema),
  };
}
