import type { DeviceSet } from "../../devices/ops.js";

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
  }[];
  removingId?: string; // needs: peer.devices
  removedDevices?: DeviceListView["devices"]; // needs: peer.devices
}

export interface IdentityFrozenView {
  removals: readonly { who: string; target: string; when: string }[]; // needs: peer.devices
}

/** the devices to list: removed keys are gone, suspended keys stay with the conflict flag. the data carries no words. */
export function deviceListEntries(set: DeviceSet): DeviceListView["devices"] {
  return set.devices.filter(({ status }) => status !== "removed").map(({ key, label, status }) => ({
    id: key, name: label ?? key, lastSeen: null, ...(status === "suspended" && { conflict: true }),
  }));
}

interface LinkChallengeView {
  code: string; // needs: peer.deviceLink
  expires: string; // needs: peer.deviceLink
}

export type DeviceLinkView =
  | (LinkChallengeView & { status: "code" | "waiting"; qr: string }) // needs: peer.deviceLink
  /** the new device compares the link words; continuing is safe only when the other device shows the same ones. */
  | { status: "compare"; words: readonly string[]; expires: string } // needs: peer.deviceLink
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
  | { status: "missing" | "creating" | "saved" | "restore" | "restoring" | "restored" } // needs: peer.sealedBackup
  | { status: "show-code"; code: string } // needs: peer.sealedBackup
  | { status: "create-failed" | "restore-failed"; detail: string }; // needs: peer.sealedBackup
