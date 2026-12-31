import type { DeviceOp, DeviceSet } from "../devices/ops.js";
import type { RecoveryStatus } from "../devices/recovery.js";
import type { DeviceAppearance } from "../devices/schema.js";
import type { PeerKey } from "../identity/index.js";
import type { PersonView } from "../panel/view-models/add-friend.js";
import type { DeviceNotice, DeviceSnapshot } from "../panel/view-models/devices.js";
import { accentToneFor } from "../state/accent-color.js";
import { retainNotices } from "../sync/notices.js";
import type { DeviceActivity } from "../sync/records.js";

export function isFriend(status: string | undefined): boolean {
  return status === "accepted" || status === "allowed";
}

export interface DeviceProjectionInput {
  readonly currentKey: PeerKey;
  readonly now: number;
  readonly history?: {
    readonly set?: DeviceSet;
    readonly ops: readonly DeviceOp[];
    readonly frozen: boolean;
    readonly rulesTooNew: boolean;
    readonly recovery?: RecoveryStatus | null;
  };
  /** each device's own activity entry, by device key, as synced between siblings. */
  readonly activity?: ReadonlyMap<string, DeviceActivity>;
  readonly appearance?: Readonly<Record<string, DeviceAppearance>>;
}

export function personView(key: PeerKey, name: string | undefined, description = ""): PersonView {
  const label = name?.trim() || `${key.slice(0, 16)}...${key.slice(-4)}`;
  return {
    id: key,
    name: label,
    initials: label.split(/\s+/).slice(0, 2).map((word) => [...word][0] ?? "").join("").toUpperCase(),
    tone: accentToneFor(key),
    description,
  };
}

export function projectDevices({ currentKey, history, now, activity, appearance }: DeviceProjectionInput, includeLocal = false): DeviceSnapshot {
  const { set, ops, frozen, rulesTooNew } = history ?? { set: undefined, ops: [], frozen: false, rulesTooNew: false };
  const currentActive = !set?.retired && set?.devices.some(({ key, status }) => key === currentKey && status === "active");
  const entries = set?.devices.map((entry) => {
    const own = activity?.get(entry.key);
    const look = currentActive ? appearance?.[entry.key] : undefined;
    return {
      ...entry, isCurrent: entry.key === currentKey,
      label: look?.label ?? null, ...(look?.icon && { icon: look.icon }), ...(look?.app && { appLabel: look.app }),
      lastActive: own?.lastActiveAt ?? null, app: own?.app ? { ...own.app } : null, platform: own?.platform ?? null,
    };
  }) ?? [];
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const retired = set?.retired ?? false;
  const canUndo = currentActive === true;
  const degraded = new Set(set?.degraded);
  const disputedRemovals: DeviceSnapshot["disputedRemovals"][number][] = [];
  const notices: DeviceNotice[] = [];
  for (const { id, statement } of ops) {
    const { kind, key, by, at } = statement;
    const entry = byKey.get(key);
    if (!entry) continue;
    const disputed = kind === "remove_key" && entry.status === "suspended" && entry.reason === "dispute";
    if (disputed) disputedRemovals.push({ by, key, at });
    if (!includeLocal && by === currentKey) continue;
    if (kind === "add_key" && entry.addedBy === by && entry.addedAt === at) {
      const suspended = entry.status === "suspended" && degraded.has(id);
      notices.push({ id, key, origin: by, at, kind: suspended ? "suspended" : "added", canUndo: false });
    } else if (disputed) {
      notices.push({ id, key, origin: by, at, kind: "suspended", canUndo });
    } else if (kind === "remove_key" && entry.removedBy === by && entry.removedAt === at) {
      notices.push({ id, key, origin: by, at, kind: "removed", canUndo: false });
    }
  }
  return { currentKey, entries, frozen, retired, rulesTooNew, disputedRemovals, notices: retainNotices(notices, now),
    ...(history?.recovery && { recovery: history.recovery }) };
}
