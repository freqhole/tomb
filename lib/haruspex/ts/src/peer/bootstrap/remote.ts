import { z } from "zod";
import { base64url } from "../../identity/foundation/base64url.js";
import { logger } from "../../log.js";
import type { BackupCopyFound, BackupImported, BackupReasonCode, BackupResult } from "../backup.js";
import type { BackupPreview } from "../core/backup/restore.js";
import { createRemotePeer, type BridgeReply, type Channel, type RemotePeer } from "../remote.js";
import { backupCopyFoundSchema, backupImportedSchema } from "../schema.js";
import type { Bootstrap, BootstrapError, BootstrapResult, BootstrapState } from "./bootstrap.js";
import { backupPreviewSchema, bootstrapErrorSchema, bootstrapStateSchema } from "./schema.js";

const log = logger("peer.bootstrap.remote");

type RemoteBootstrapState = Exclude<BootstrapState, { phase: "ready" }> |
  { readonly phase: "ready"; readonly peer: RemotePeer };

export interface RemoteBootstrap extends Omit<Bootstrap, "state" | "subscribe"> {
  state(): RemoteBootstrapState;
  subscribe(listener: (state: RemoteBootstrapState) => void): () => void;
}

const failed = (cause: unknown): BootstrapError =>
  ({ ok: false, reason: "failed", detail: cause instanceof Error ? cause.message : String(cause) });

function bridgeError({ error }: Extract<BridgeReply, { ok: false }>): BootstrapError {
  const parsed = bootstrapErrorSchema.safeParse({
    reason: error.code, detail: error.message, field: error.field, error: error.message, refusal: error.refusal,
  });
  return parsed.success ? { ok: false, ...parsed.data } : failed(`${error.code}: ${error.message}`);
}

/** use a channel when the shell forwards change events; a call alone can follow an active link. */
export function createRemoteBootstrap(call: Channel | Channel["call"]): RemoteBootstrap {
  const channel: Channel = typeof call === "function" ? { call, onEvent: () => () => {} } : call;
  const peer = createRemotePeer(channel);
  const listeners = new Set<(state: RemoteBootstrapState) => void>();
  let state: RemoteBootstrapState = { phase: "checking" };
  let capabilities: ReturnType<Bootstrap["capabilities"]> = { connectExisting: false, restore: false };
  let last: string | undefined;
  let stopEvent: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail = Promise.resolve();

  function publish(next: RemoteBootstrapState) {
    state = next;
    for (const listener of listeners) {
      try { listener(next); }
      catch (_error) { log.error("listener", "bootstrap change listener failed"); }
    }
  }

  function schedulePoll() {
    if (typeof call !== "function" || state.phase !== "linking" || listeners.size === 0 || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      refreshOnChange();
    }, 200);
  }

  function refresh(): Promise<BootstrapResult> {
    const read = tail.then(async (): Promise<BootstrapResult> => {
      try {
        const reply = await channel.call({ method: "bootstrap_state", params: {} });
        if (!reply.ok) return bridgeError(reply);
        const wire = bootstrapStateSchema.parse(reply.value);
        const fingerprint = JSON.stringify(wire);
        if (last !== fingerprint) {
          last = fingerprint;
          capabilities = wire.capabilities;
          switch (wire.phase) {
            case "ready": publish({ phase: "ready", peer }); break;
            case "failed": publish({ phase: "failed", error: { ok: false, ...wire.error } }); break;
            case "linking": publish({ phase: "linking", offer: wire.offer ?? undefined }); break;
            default: publish({ phase: wire.phase });
          }
        }
        schedulePoll();
        return state.phase === "failed" ? state.error : { ok: true };
      } catch (error) {
        last = undefined;
        const result = failed(error);
        publish({ phase: "failed", error: result });
        return result;
      }
    });
    tail = read.then(() => {});
    return read;
  }

  function refreshOnChange() { void refresh(); }

  async function command(method: string, params: Readonly<Record<string, unknown>> = {}): Promise<BridgeReply> {
    let reply: BridgeReply;
    try { reply = await channel.call({ method, params }); }
    catch (error) {
      return { ok: false, error: { code: "failed", message: error instanceof Error ? error.message : String(error) } };
    }
    await refresh();
    return reply;
  }

  async function done(method: string, params?: Readonly<Record<string, unknown>>): Promise<BootstrapResult> {
    const reply = await command(method, params);
    return reply.ok ? { ok: true } : bridgeError(reply);
  }

  return {
    state: () => state,
    capabilities: () => capabilities,
    subscribe(listener) {
      listeners.add(listener);
      stopEvent ??= channel.onEvent(({ type }) => { if (type === "changed") refreshOnChange(); });
      schedulePoll();
      return () => {
        listeners.delete(listener);
        if (listeners.size !== 0) return;
        stopEvent?.();
        stopEvent = undefined;
        clearTimeout(timer);
        timer = undefined;
      };
    },
    open: refresh,
    createIdentity: (input) => done("bootstrap_create_identity", { ...input }),
    async connectExisting(draft): Promise<BootstrapResult<string>> {
      const reply = await command("bootstrap_connect_existing", draft === undefined ? {} : { draft });
      if (!reply.ok) return bridgeError(reply);
      const text = z.string().min(1).safeParse(reply.value);
      return text.success ? { ok: true, value: text.data } : failed("the bridge sent an invalid link offer");
    },
    confirmLink(accepted) {
      const offer = state.phase === "linking" ? state.offer?.text : undefined;
      return offer === undefined ? Promise.resolve({ ok: false, reason: "busy" })
        : done("bootstrap_confirm_link", { offer, accepted });
    },
    cancel: () => done("bootstrap_cancel"),
    async previewRestore(bytes, code): Promise<BootstrapResult<BackupPreview>> {
      const reply = await command("bootstrap_preview_restore", { file: base64url(bytes), code });
      if (!reply.ok) return bridgeError(reply);
      const preview = backupPreviewSchema.safeParse(reply.value);
      return preview.success ? { ok: true, value: preview.data } : failed("the bridge sent an invalid backup preview");
    },
    async findBackupCopy(code): Promise<BackupResult<BackupCopyFound>> {
      try {
        const reply = await channel.call({ method: "bootstrap_find_backup_copy", params: { code } });
        if (!reply.ok) {
          const known = ["backup_not_found", "bundle_invalid", "hub_unreachable", "recovery_code_invalid", "bundle_too_large", "no_hub"]
            .find(reason => reason === reply.error.code) as BackupReasonCode | undefined;
          return { ok: false, reason: known ?? "failed", detail: reply.error.message };
        }
        const found = backupCopyFoundSchema.safeParse(reply.value);
        return found.success ? { ok: true, value: found.data }
          : { ok: false, reason: "failed", detail: "the bridge sent an invalid backup copy" };
      } catch (error) {
        return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
      }
    },
    async restoreFile(bytes, code, choices): Promise<BootstrapResult<BackupImported>> {
      const reply = await command("bootstrap_restore_file", {
        file: base64url(bytes), code, ...(choices?.cosmetics !== undefined && { choices: { cosmetics: choices.cosmetics } }),
      });
      if (!reply.ok) return bridgeError(reply);
      const imported = backupImportedSchema.safeParse(reply.value);
      return imported.success ? { ok: true, value: imported.data } : failed("the bridge sent an invalid import summary");
    },
  };
}
