import type { DeviceEntry, DeviceOpStatement } from "../../devices/ops.js";
import type { RecoveryStatus } from "../../devices/recovery.js";
import type { DeviceAppearance } from "../../devices/schema.js";
import type { PeerKey } from "../../identity/index.js";
import type { DevicePlatform } from "../../sync/records.js";

/** what a device last said about itself through device sync; null until its entry arrives. */
export interface DeviceActivityEntry {
  /** unix ms of the device's last activity write. */
  readonly lastActive: number | null;
  readonly app: { readonly name: string; readonly version: string } | null;
  readonly platform: DevicePlatform | null;
}

export interface DeviceNotice extends Pick<DeviceOpStatement, "key" | "at"> {
  readonly id: string;
  readonly kind: "added" | "removed" | "suspended";
  readonly origin: PeerKey;
  /** when true, undo calls `peer.devices.restoreDevice(key)` and rechecks authority. */
  readonly canUndo: boolean;
}

/** a device's private look beside its label; `appLabel` is the app it said it runs. */
type DeviceLook = { readonly icon?: DeviceAppearance["icon"]; readonly appLabel?: DeviceAppearance["app"] };

export interface DeviceSnapshot {
  readonly currentKey: PeerKey;
  /** empty when there is no device history, or when its rules cannot be read. */
  readonly entries: readonly (DeviceEntry & DeviceActivityEntry & DeviceLook & {
    readonly isCurrent: boolean; readonly label: string | null;
  })[];
  readonly frozen: boolean;
  readonly retired: boolean;
  readonly rulesTooNew: boolean;
  /** verified removal statements targeting a suspended device, for the conflict details. */
  readonly disputedRemovals: readonly Pick<DeviceOpStatement, "by" | "key" | "at">[];
  /** recent signed changes originating on other devices. */
  readonly notices: readonly DeviceNotice[];
  /** after a restore: no one has agreed to this device yet, or a refusal barred it. */
  readonly recovery?: RecoveryStatus;
}

export interface DeviceListView {
  currentId: string; // needs: peer.devices
  devices: readonly { // needs: peer.devices
    id: string;
    name: string;
    lastSeen: { label: string; dateTime: string } | null;
    lastActive?: { label: string; dateTime: string } | null; // needs: peer.deviceActivity
    app?: { name: string; version: string } | null; // needs: peer.deviceActivity
    seenBy?: readonly { label: string; dateTime: string }[]; // needs: peer.deviceSightings
    afterRemoval?: boolean; // needs: peer.deviceSightings
    /** the key is suspended by a dispute over removals: it shares nothing until another device resolves it. */
    conflict?: boolean;
    platform?: DevicePlatform | null;
    icon?: DeviceAppearance["icon"];
    appLabel?: DeviceAppearance["app"];
  }[];
  removingId?: string; // needs: peer.devices
  removedDevices?: DeviceListView["devices"]; // needs: peer.devices
  /** after a restore: "waiting" until someone agrees to this device, or the refusal that barred it. */
  recovery?: RecoveryStatus; // needs: peer.devices
}

export interface IdentityFrozenView {
  removals: readonly { who: string; target: string; when: string }[]; // needs: peer.devices
}

/** the devices to list: removed keys are gone, suspended keys stay with the conflict flag. the data carries no words. */
type DeviceListEntry = DeviceEntry & Partial<DeviceActivityEntry> & DeviceLook & { label?: string | null };

export function deviceListEntries(
  set: { readonly devices: readonly DeviceListEntry[] },
): DeviceListView["devices"] {
  return set.devices.filter(({ status }) => status !== "removed").map(deviceListEntry);
}

function deviceListEntry(
  { key, label, icon, appLabel, status, lastActive, app, platform }: DeviceListEntry,
): DeviceListView["devices"][number] {
  return {
    id: key, name: label ?? key, lastSeen: null,
    ...(typeof lastActive === "number" && { lastActive: { label: new Date(lastActive).toJSON(), dateTime: new Date(lastActive).toJSON() } }),
    ...(app && { app: { ...app } }),
    ...(platform && { platform }),
    ...(icon && { icon }),
    ...(appLabel && { appLabel: { ...appLabel } }),
    ...(status === "suspended" && { conflict: true }),
  };
}

/** models for the F16 list and notices; RulesTooNewNotice has no data props. */
export function deviceViews(snapshot: DeviceSnapshot): {
  readonly list: DeviceListView;
  readonly frozen: IdentityFrozenView | null;
  readonly rulesTooNew: boolean;
} {
  const { entries, currentKey, frozen, rulesTooNew, disputedRemovals, recovery } = snapshot;
  const names = new Map(entries.map(({ key, label }) => [key, label ?? key]));
  return {
    list: {
      currentId: currentKey,
      devices: deviceListEntries({ devices: entries }),
      removedDevices: entries.filter(({ status }) => status === "removed").map(deviceListEntry),
      ...(recovery && { recovery }),
    },
    frozen: frozen && !rulesTooNew ? {
      removals: disputedRemovals.map(({ by, key, at }) => ({
        who: names.get(by) ?? by, target: names.get(key) ?? key, when: new Date(at).toJSON() ?? String(at),
      })),
    } : null,
    rulesTooNew,
  };
}

interface LinkChallengeView {
  code: string; // needs: peer.deviceLink
  expires: string; // needs: peer.deviceLink
}

export type DeviceLinkView =
  | (Omit<LinkChallengeView, "expires"> & { status: "code" | "waiting"; qr?: string; expires?: string }) // needs: peer.deviceLink
  /** the new device compares the link words; continuing is safe only when the other device shows the same ones. */
  | { status: "compare"; words: readonly string[]; expires?: string } // needs: peer.deviceLink
  /** why the new device should stop: the other device refused, or no device ever connected. */
  | { status: "stopped"; reason: "refused" | "never_connected" } // needs: peer.deviceLink
  | { status: "approved" | "denied" | "expired" } // needs: peer.deviceLink
  | { status: "failed"; detail: string }; // needs: peer.deviceLink

export interface DeviceApprovalView extends LinkChallengeView {
  device: string; // needs: peer.deviceLink
  status: "pending" | "security-key" | "approved" | "denied" | "expired"; // needs: peer.deviceLink
  error?: string; // needs: peer.deviceLink
}

export type DeviceSyncView =
  | { status: "syncing" | "offline" } // needs: peer.deviceSync
  | { status: "up-to-date"; lastSync: string } // needs: peer.deviceSync
  | { status: "failed"; detail: string }; // needs: peer.deviceSync

export interface SyncNoticeView {
  device: string; // needs: peer.deviceSync
  field: string; // needs: peer.deviceSync
  canUndo: boolean; // needs: peer.deviceSync
}

export interface IdentityMoveView {
  from: string; // needs: peer.identityMove
  to: string; // needs: peer.identityMove
  side: "source" | "destination"; // needs: peer.identityMove
  status: "review" | "waiting" | "linked" | "declined"; // needs: peer.identityMove
  moves: readonly string[]; // needs: peer.identityMove
  asksAdmin: readonly string[]; // needs: peer.identityMove
}

export type BackupRecoveryView =
  | { status: "restore" | "restoring" } // needs: peer.sealedBackup
  | { status: "show-code"; code: string } // needs: peer.sealedBackup
  | { status: "restore-failed"; detail: string }; // needs: peer.sealedBackup
