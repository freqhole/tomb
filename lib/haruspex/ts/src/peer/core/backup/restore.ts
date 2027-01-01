// restoring from a backup file: open it with the recovery code, let the backup key sign one
// recovery of a fresh device key, and import chat history into empty conversations only. nothing
// here touches the network; delivering the recovery to witnesses is the peer's outbox work.

import { blake3 } from "@noble/hashes/blake3.js";
import { BackupError, open, tuple } from "../../../backup/bundle.js";
import { openFile } from "../../../backup/file.js";
import { parseRecoveryString } from "../../../backup/recovery.js";
import { backupKeyWrapKey } from "../../../backup/slots.js";
import type { DeviceLimits, DeviceOp } from "../../../devices/ops.js";
import { DeviceRulesTooNew, deriveDeviceSet } from "../../../devices/replay/index.js";
import { createRecoverKey } from "../../../devices/statement.js";
import { admitDeviceOps } from "../../../devices/store.js";
import { fromBase64url } from "../../../identity/foundation/base64url.js";
import { hexEncode } from "../../../identity/foundation/hex.js";
import { ed25519Signer } from "../../../identity/ed25519.js";
import type { PeerKey } from "../../../identity/index.js";
import type { Signer, VerifySignature } from "../../../identity/signing.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import type { SocialStore } from "../../../social/core/contracts.js";
import { RecordIdSchema, type UnixMillis } from "../../../social/core/primitives.js";
import { CHAT_CONTENT_TYPE } from "../../chat.js";
import { loadThread, MESSAGE_KIND, putMessage, putThread, THREAD_KIND } from "../chat/records.js";
import { fullPayloadSchema, smallPayloadSchema, type BackupPayload, type FileConversation } from "./schema.js";

/**
 * why a restore did not happen, each a distinct screen: `code_invalid` (wrong or mistyped code),
 * `code_unsupported` (a newer recovery string), `file_unreadable` (not a backup file, damaged, or
 * over its caps), `rules_too_new` (the history needs a newer version), `no_longer_works` (the code
 * was revoked or replaced, or the identity retired) and `already_used` (another recovery stands).
 */
export type RestoreRefusal =
  | "code_invalid" | "code_unsupported" | "file_unreadable" | "rules_too_new" | "no_longer_works" | "already_used";

export class RestoreRefused extends Error {
  constructor(readonly refusal: RestoreRefusal, detail: string) {
    super(detail);
    this.name = "RestoreRefused";
  }
}

/** the restore refusal for a failure opening the file. */
export function restoreRefusal(error: unknown): RestoreRefused | undefined {
  if (error instanceof RestoreRefused) return error;
  if (!(error instanceof BackupError)) return undefined;
  const { failure } = error;
  switch (failure.code) {
    case "recovery_code_invalid": return new RestoreRefused("code_invalid", "the recovery code is not valid");
    case "recovery_code_unsupported": return new RestoreRefused("code_unsupported", "this recovery code needs a newer version");
    case "bundle_invalid": return failure.reason === "wrong_key"
      ? new RestoreRefused("code_invalid", "the recovery code does not open this file")
      : new RestoreRefused("file_unreadable", `the backup file is not readable: ${failure.reason}`);
    default: return new RestoreRefused("file_unreadable", "the backup file is not readable");
  }
}

export interface OpenedBackup {
  readonly scope: "small" | "full";
  readonly payload: BackupPayload;
  /** the recovery code; the caller erases it (`fill(0)`) once done. */
  readonly code: Uint8Array<ArrayBuffer>;
}

/** opens and validates a file with a recovery string or bare code; contacts nobody. */
export async function openBackup(bytes: Uint8Array, text: string): Promise<OpenedBackup> {
  const { code } = parseRecoveryString(text);
  try {
    const { scope, payload } = await openFile(bytes, code);
    const parsed = (scope === "full" ? fullPayloadSchema : smallPayloadSchema).safeParse(payload);
    if (!parsed.success) throw new BackupError({ code: "bundle_invalid", reason: "dataset_invalid" });
    return { scope, payload: parsed.data, code };
  } catch (error) {
    code.fill(0);
    throw error;
  }
}

export interface Recovered {
  readonly identity: PeerKey;
  /** the file's history plus the signed recovery, admitted as one batch. */
  readonly ops: readonly DeviceOp[];
  readonly recovery: DeviceOp;
}

const deriveFor = (identity: PeerKey, verify?: VerifySignature) => async (history: readonly DeviceOp[]) => {
  try {
    return await deriveDeviceSet(identity, history, verify);
  } catch (error) {
    if (error instanceof DeviceRulesTooNew) throw new RestoreRefused("rules_too_new", "this backup needs a newer version");
    throw new RestoreRefused("file_unreadable", "the backup file's device history does not prove its identity");
  }
};

/** the checks a restore makes before signing anything, so a preview refuses what a restore would. */
async function signable(opened: OpenedBackup, verify?: VerifySignature) {
  const { identity, device_ops: ops, backup_key: { key } } = opened.payload;
  const set = await deriveFor(identity, verify)(ops as DeviceOp[]);
  const entry = set.backup?.find((backup) => backup.key === key);
  if (set.retired) throw new RestoreRefused("no_longer_works", "this account was deleted");
  if (entry === undefined || entry.status === "removed") {
    throw new RestoreRefused("no_longer_works", "this recovery code no longer works");
  }
  return { set, entry };
}

export interface BackupPreview {
  readonly scope: "small" | "full";
  readonly identity: PeerKey;
  readonly createdAt: number;
  readonly name: string;
  /** true when the file shows this code already set up a device; using it again competes with that one. */
  readonly used: boolean;
  readonly friends: number;
  readonly apps: number;
  readonly groups: number;
  readonly threads: number;
  readonly messages: number;
}

/** what a file holds and whether its code can still recover; signs nothing. */
export async function previewBackup(opened: OpenedBackup, verify?: VerifySignature): Promise<BackupPreview> {
  const { entry } = await signable(opened, verify);
  const { payload, scope } = opened;
  const chat = "chat" in payload ? payload.chat : [];
  return {
    scope, identity: payload.identity, createdAt: payload.created_at, name: payload.profile.name, used: entry.status === "used",
    friends: payload.friends.length, apps: payload.apps.length, groups: "groups" in payload ? payload.groups.length : 0,
    threads: chat.length, messages: chat.reduce((sum, { messages }) => sum + messages.length, 0),
  };
}

/**
 * the backup key signs one `recover_key` for `fresh` over the file's history. refuses before
 * signing when the history needs newer rules, the identity retired or the backup key was revoked
 * or replaced; a used key may sign again, and after signing the recovery must stand (`already_used`
 * when another recovery wins). the backup key's seed is erased before returning.
 */
export async function recoverFromBackup(
  opened: OpenedBackup, fresh: Signer, at: UnixMillis, verify?: VerifySignature, limits?: DeviceLimits,
): Promise<Recovered> {
  const { identity, device_ops: ops, backup_key: { key, wrapped } } = opened.payload;
  const derive = deriveFor(identity, verify);
  const { set } = await signable(opened, verify);
  const nonce = fromBase64url(wrapped.nonce);
  const sealed = fromBase64url(wrapped.ciphertext);
  if (nonce?.length !== 12 || sealed === undefined) throw new RestoreRefused("file_unreadable", "the backup key is damaged");
  const wrapping = await backupKeyWrapKey(opened.code);
  let seed: Uint8Array<ArrayBuffer>;
  try {
    seed = await open(wrapping, Uint8Array.from(nonce), Uint8Array.from(sealed), tuple(["haruspex-backup-key", identity, key]), "tampered");
  } catch {
    throw new RestoreRefused("file_unreadable", "the backup key is damaged");
  } finally {
    wrapping.fill(0);
  }
  let recovery: DeviceOp;
  try {
    const backup = ed25519Signer(seed);
    if (seed.length !== 32 || backup.key !== key) throw new RestoreRefused("file_unreadable", "the backup key is damaged");
    recovery = await createRecoverKey(identity, backup, fresh, set.heads, at);
  } finally {
    seed.fill(0);
  }
  const all = [...ops as DeviceOp[], recovery];
  const next = await derive(all);
  if (!next.devices.some((device) => device.key === fresh.key && device.status === "active")) {
    throw new RestoreRefused("already_used",
      "this recovery code was already used to set up another device, so this device can't use this account");
  }
  const admission = await admitDeviceOps(identity, [], all, limits, verify);
  if (admission.refused.length > 0 || admission.invalid.length > 0) {
    throw new RestoreRefused("file_unreadable", "the backup file's device history is over this device's limits");
  }
  return { identity, ops: all, recovery };
}

const editNonce = (id: string, rev: number) =>
  hexEncode(blake3(new TextEncoder().encode(JSON.stringify(["haruspex/backup-import-edit/v1", id, rev]))).subarray(0, 16));

/**
 * writes each conversation whose thread is absent or holds no messages (tombstones count as
 * messages), in one transaction; a conversation with history is skipped whole, never merged.
 * repeating an import skips what the first one wrote. reactions are not imported yet.
 */
export async function importChat(
  store: SocialStore, me: PeerKey, chat: readonly FileConversation[],
): Promise<{ threads: number; messages: number; skipped: string[] }> {
  const skipped: string[] = [];
  let threads = 0;
  let messages = 0;
  const tx = await store.begin();
  try {
    for (const { thread, messages: history } of chat) {
      const row = await tx.loadOpaque(THREAD_KIND, RecordIdSchema.parse(thread.threadId), DEFAULT_RECORD_LIMITS);
      const held = row === null || row.deletedAt !== null ? undefined : await loadThread(tx, thread.threadId);
      const empty = (await tx.pageOrdered(MESSAGE_KIND, thread.threadId, { limit: 1 })).length === 0;
      if (!empty || (row !== null && held === undefined) || (held !== undefined && !held.members.includes(me)) ||
          !thread.members.includes(me)) {
        skipped.push(thread.threadId);
        continue;
      }
      if (held === undefined) await putThread(tx, { ...thread, members: [...thread.members] });
      for (const { reactions: _, reply, ...message } of history) {
        await putMessage(tx, {
          nonce: message.id,
          message: { ...message, contentType: CHAT_CONTENT_TYPE, ...(reply && { reply: { to: reply.to } }) },
          ...(message.edited && { edit: { rev: message.edited.count, at: message.edited.at, nonce: editNonce(message.id, message.edited.count) } }),
        });
      }
      threads++;
      messages += history.length;
    }
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
  return { threads, messages, skipped };
}
