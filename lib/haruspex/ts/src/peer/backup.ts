// `peer.backup`: the encrypted identity backup as the app sees it. `enable` shows a recovery code
// once and puts the first bundle at one hub; the peer keeps that bundle fresh within the floor
// interval; `disable` is the opt-out; `restore` opens a bundle from a recovery code without
// applying it. the twin of rust's `peer::PeerBackup`.

import type { PeerKey } from "../identity/index.js";
import type { Datasets } from "../backup/index.js";

/** why a passkey gave no PRF result; the passkey port reports these. */
export type PrfUnavailable = "no_prf_extension" | "unsupported_authenticator" | "salt_rejected" | "ceremony_denied" | "unknown";

/** why a backup step did not happen; each code names a `backup-*` catalog key (`backupCatalogKey`). */
export type BackupReasonCode =
  | "prf_unavailable"
  | "backup_not_found"
  | "bundle_invalid"
  | "authorizer_not_registered"
  | "rules_too_new"
  | "hub_unreachable"
  | "recovery_code_invalid"
  | "bundle_too_large"
  | "no_hub"
  | "device_not_active"
  | "snapshot_changed"
  | "wrong_account"
  | "failed";

export type BackupReason =
  | { readonly code: "prf_unavailable"; readonly reason: PrfUnavailable }
  | { readonly code: Exclude<BackupReasonCode, "prf_unavailable"> };

/** the en-US catalog key: `backup-` and the code in kebab case, without a `backup_` prefix. */
export const backupCatalogKey = (code: BackupReasonCode) => `backup-${code.replace(/^backup_/, "").replaceAll("_", "-")}`;

/** `off`: not set up yet; `no_hub`: no relay is configured to hold a bundle. */
export type BackupState = "off" | "on" | "opted_out" | "no_hub";

export interface BackupStatus {
  readonly state: BackupState;
  readonly hub: PeerKey | null;
  readonly lastOkAt: number | null;
  readonly seq: number;
  readonly generation: number;
  /** something changed since the last bundle the hub acked. */
  readonly pending: boolean;
  readonly reason: BackupReason | null;
}

export interface BackupEnabled {
  /** shown once; null when backup was already on. */
  readonly recoveryCode: string | null;
  readonly status: BackupStatus;
}

/** an opened bundle, not applied: the caller confirms before anything is imported. */
export interface BackupRestored {
  readonly identityId: string;
  readonly createdAt: number;
  readonly generation: number;
  readonly friends: number;
  readonly datasets: Datasets;
}

export interface BackupDatasetUsage {
  readonly name: string;
  readonly bytes: number;
}

export interface BackupHubUsage {
  readonly hub: PeerKey;
  readonly used: number;
  readonly allowed?: number;
  /** the relay's per-put cap for `haruspex:backup`, not its storage quota. */
  readonly bundleCap?: number;
  readonly datasets: readonly BackupDatasetUsage[];
}

export interface BackupUsage {
  readonly hubs: readonly BackupHubUsage[];
}

/** `small` is identity, profile, settings, friends and joined apps; `full` adds groups and chat. */
export type BackupScope = "small" | "full";

/** counts for the export screen; `avatar: "missing"` means the picture was not saved. */
export interface BackupExportSummary {
  readonly deviceOps: number;
  readonly friends: number;
  readonly apps: number;
  readonly groups: number;
  readonly threads: number;
  readonly messages: number;
  readonly avatar: "none" | "included" | "missing";
}

/** a sealed `.haruspex-backup` file, sealed under the current recovery code. */
export interface BackupFile {
  readonly bytes: Uint8Array;
  /** the recovery string, shown once, when this export had to make the first recovery code; otherwise null. */
  readonly recoveryCode: string | null;
  readonly scope: BackupScope;
  readonly summary: BackupExportSummary;
}

/**
 * the recovery code as device history knows it: this device's own code, else an armed one, else the
 * newest. `none`: there never was one; `armed`: it can recover;
 * `removed`: revoked or replaced; `used`: a recovery stands. `stale`: a device was removed after
 * the code was made, so the app should offer "make a new recovery code" (nothing makes one itself).
 */
export interface RecoveryCodeState {
  readonly state: "none" | "armed" | "removed" | "used";
  /** the backup key, shown in the devices list as a recovery-only entry. */
  readonly key: PeerKey | null;
  readonly addedAt: number | null;
  readonly stale: boolean;
}

/** history imported from a file into this identity; conversations that already had messages are skipped whole. */
export interface BackupImported {
  readonly scope: BackupScope;
  readonly createdAt: number;
  readonly threads: number;
  readonly messages: number;
  readonly skipped: readonly string[];
}

export type BackupResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: BackupReasonCode; readonly detail: string; readonly prf?: PrfUnavailable };

/**
 * where one app's copy stands: `off` holds nothing; `saving` is on and not confirmed yet; `saved`
 * is on and confirmed; `removing` is off (or moved to a new code) until the hub confirms the old
 * copy is gone.
 */
export type BackupCopyState = "off" | "saving" | "saved" | "removing";

export interface BackupCopy {
  readonly app: string;
  readonly hub: PeerKey;
  readonly state: BackupCopyState;
  /** when the hub last confirmed the current copy. */
  readonly savedAt: number | null;
  readonly reason: BackupReason | null;
}

/** every app offering a relay hub with its switch; `codeStale`: apps are selected, but none of the hubs printed in the code is. */
export interface BackupCopies {
  readonly copies: readonly BackupCopy[];
  readonly codeStale: boolean;
}

export interface BackupCopyChanged {
  /** shown once, when switching on had to make the first recovery code. */
  readonly recoveryCode: string | null;
  readonly copies: BackupCopies;
}

/** a copy found with a recovery code: the sealed file's bytes, which the code opens. */
export interface BackupCopyFound {
  readonly bytes: Uint8Array;
  readonly hub: PeerKey;
}

export interface PeerBackup {
  status(): Promise<BackupResult<BackupStatus>>;
  /**
   * turns backup on with `hub` (or the first relay in use) and a new recovery code, shown once,
   * and puts the first bundle. already on: nothing changes and no code is returned.
   */
  enable(hub?: string): Promise<BackupResult<BackupEnabled>>;
  /** the opt-out: retracts the bundle from its hubs and stops maintenance; kept across restarts. */
  disable(): Promise<BackupResult<BackupStatus>>;
  /** a new recovery code, dataset key and write key (generation + 1); the old slot is retracted. */
  rotate(): Promise<BackupResult<BackupEnabled>>;
  /** finds and opens the bundle for `code` at the relays in use; nothing is applied. */
  restore(code: string): Promise<BackupResult<BackupRestored>>;
  /** per-hub backup dataset sizes and any quota the hub reports. */
  usage(): Promise<BackupResult<BackupUsage>>;
  /**
   * seals one consistent local snapshot into a `.haruspex-backup` file, without a relay, under the
   * current recovery code; makes the first code (returned once) when there is none armed.
   */
  exportFile(scope: BackupScope): Promise<BackupResult<BackupFile>>;
  /** where the recovery code stands in device history. */
  recoveryCode(): Promise<BackupResult<RecoveryCodeState>>;
  /**
   * arms a new backup key, replacing any old one, and returns its recovery string once. old files
   * and copies still open for history but can no longer recover.
   */
  newRecoveryCode(): Promise<BackupResult<string>>;
  /** removes the armed backup key, so its code can no longer recover. */
  revokeRecoveryCode(): Promise<BackupResult<RecoveryCodeState>>;
  /** imports a file's chat history into conversations that have none; the file must be this identity's. */
  importFile(bytes: Uint8Array, code: string): Promise<BackupResult<BackupImported>>;
  /** every app offering a relay hub with its copy switch (off by default). */
  copies(): Promise<BackupResult<BackupCopies>>;
  /**
   * turns `app`'s copy on or off, then saves or removes copies where needed. turning on with no
   * armed recovery code makes one, returned once.
   */
  setCopy(app: string, on: boolean): Promise<BackupResult<BackupCopyChanged>>;
  /** saves copies that are not confirmed (or a month old) and retries removals. */
  refreshCopies(): Promise<BackupResult<BackupCopies>>;
  /** looks for a copy at the relay hubs printed in `code` only, and returns the first one the code opens; nothing is applied. */
  findCopy(code: string): Promise<BackupResult<BackupCopyFound>>;
}

export const backupFailure = (reason: BackupReason, detail?: string): BackupResult<never> => ({
  ok: false, reason: reason.code, detail: detail ?? reason.code.replaceAll("_", " "),
  ...(reason.code === "prf_unavailable" && { prf: reason.reason }),
});
