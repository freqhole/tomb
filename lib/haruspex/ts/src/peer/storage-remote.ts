import type { PeerResult, PeerStorage, StorageReport } from "./api.js";
import type { Channel } from "./ports.js";
import { storageReportSchema } from "./schema.js";

export function createRemoteStorage(channel: Channel): PeerStorage {
  return {
    async report(): Promise<PeerResult<StorageReport>> {
      try {
        const reply = await channel.call({ method: "storage_report", params: {} });
        if (reply.ok) return { ok: true, value: storageReportSchema.parse(reply.value) };
        if (reply.error.code === "unknown_method") return { ok: false, reason: "not_implemented", capability: "storage" };
        if (reply.error.code === "not_available") return { ok: false, reason: "not_available", detail: reply.error.message };
        return { ok: false, reason: "failed", detail: reply.error.message };
      } catch (error) {
        return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
