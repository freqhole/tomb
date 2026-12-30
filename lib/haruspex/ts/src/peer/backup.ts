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

/** `small` is identity, profile, settings and friends; `full` adds apps, groups and chat. */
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

/** a sealed `.haruspex-backup` file; its own recovery code is shown once, never stored. */
export interface BackupFile {
  readonly bytes: Uint8Array;
  readonly recoveryCode: string;
  readonly scope: BackupScope;
  readonly summary: BackupExportSummary;
}

export type BackupResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: BackupReasonCode; readonly detail: string; readonly prf?: PrfUnavailable };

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
   * seals one consistent local snapshot into a `.haruspex-backup` file under a fresh recovery
   * code, without a relay. the rust peer implements it; the TS core answers `failed` for now.
   */
  exportFile(scope: BackupScope): Promise<BackupResult<BackupFile>>;
}

export const backupFailure = (reason: BackupReason, detail?: string): BackupResult<never> => ({
  ok: false, reason: reason.code, detail: detail ?? reason.code.replaceAll("_", " "),
  ...(reason.code === "prf_unavailable" && { prf: reason.reason }),
});
