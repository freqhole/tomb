import type { PeerKey } from "../identity/index.js";
import type { PersonView } from "../panel/view-models/add-friend.js";
import type { DeviceNotice, DeviceSnapshot } from "../panel/view-models/devices.js";
import { retainNotices } from "../sync/notices.js";
import type { DeviceActivity } from "../sync/records.js";
import type { createDeviceDirectory } from "./core/devices/directory.js";

export interface DeviceProjectionInput {
  readonly currentKey: PeerKey;
  readonly now: number;
  readonly history?: Awaited<ReturnType<ReturnType<typeof createDeviceDirectory>["readOwn"]>>;
  /** each device's own activity entry, by device key, as synced between siblings. */
  readonly activity?: ReadonlyMap<string, DeviceActivity>;
}

const TONES: readonly PersonView["tone"][] = [
  "pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose",
];

export function personView(key: PeerKey, name: string | undefined, description = ""): PersonView {
  let hash = 0x811c9dc5;
  for (const char of key) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  const label = name?.trim() || `${key.slice(0, 16)}...${key.slice(-4)}`;
  return {
    id: key,
    name: label,
    initials: label.split(/\s+/).slice(0, 2).map((word) => [...word][0] ?? "").join("").toUpperCase(),
    tone: TONES[(hash >>> 0) % TONES.length],
    description,
  };
}

export function projectDevices({ currentKey, history, now, activity }: DeviceProjectionInput, includeLocal = false): DeviceSnapshot {
  const { set, ops, frozen, rulesTooNew } = history ?? { set: undefined, ops: [], frozen: false, rulesTooNew: false };
  const entries = set?.devices.map((entry) => {
    const own = activity?.get(entry.key);
    return {
      ...entry, isCurrent: entry.key === currentKey,
      lastActive: own?.lastActiveAt ?? null, app: own?.app ? { ...own.app } : null, platform: own?.platform ?? null,
    };
  }) ?? [];
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const currentActive = byKey.get(currentKey)?.status === "active";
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
      notices.push({ id, key, origin: by, at, kind: "suspended", canUndo: currentActive });
    } else if (kind === "remove_key" && entry.removedBy === by && entry.removedAt === at) {
      notices.push({ id, key, origin: by, at, kind: "removed", canUndo: false });
    }
  }
  return { currentKey, entries, frozen, rulesTooNew, disputedRemovals, notices: retainNotices(notices, now) };
}
