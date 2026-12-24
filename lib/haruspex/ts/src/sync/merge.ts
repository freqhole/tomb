import { MAX_CLOCK_SKEW_MS, MAX_WIRE_COUNTER, parseHlc } from "./hlc.js";

export const SYNC_KINDS = [
  "friend_edge", "pending_request", "outbound_request", "own_profile", "peer_settings", "device_activity",
] as const;
export type SyncKind = typeof SYNC_KINDS[number];

const FIELDS: Partial<Record<SyncKind, readonly string[]>> = {
  own_profile: ["name", "bio", "accent", "avatar"],
  peer_settings: ["audience", "relay_policy", "requests"],
};

export interface SyncRecord {
  readonly kind: SyncKind;
  readonly record: {
    readonly id: string;
    readonly v: number;
    readonly rev: number;
    readonly updated_at: number;
    readonly deleted_at: number | null;
    readonly hlc: string;
    readonly origin: string | null;
    readonly field_hlc?: Readonly<Record<string, string>>;
    readonly [field: string]: unknown;
  };
}

export type MergeResult =
  | { readonly action: "keep" }
  | { readonly action: "ignore"; readonly ahead?: number }
  | { readonly action: "take" | "merge"; readonly record: SyncRecord };

export function mergeRecord(local: SyncRecord | undefined, remote: SyncRecord, now: number): MergeResult {
  const incoming = remote.record;
  if (!SYNC_KINDS.includes(remote.kind) || incoming.v !== 1 ||
      (local && (local.kind !== remote.kind || local.record.id !== incoming.id))) return { action: "ignore" };
  const stamp = parseHlc(incoming.hlc);
  if (incoming.hlc !== "" ? !stamp || stamp[1] > MAX_WIRE_COUNTER || stamp[2] !== incoming.origin : incoming.origin !== null) {
    return { action: "ignore" };
  }
  const fields = FIELDS[remote.kind];
  const ahead = (stamp?.[0] ?? 0) - now;
  for (const [field, text] of Object.entries(incoming.field_hlc ?? {})) {
    const clock = parseHlc(text);
    // a field this release does not know is skipped by the merge below, but its clock must still be sound.
    if (!fields || !clock || clock[1] > MAX_WIRE_COUNTER || text > incoming.hlc || !Object.hasOwn(incoming, field)) {
      return { action: "ignore" };
    }
  }
  if (ahead > MAX_CLOCK_SKEW_MS) return { action: "ignore", ahead };
  if (!local) return { action: "take", record: remote };
  const held = local.record;
  if (incoming.hlc === held.hlc && incoming.origin === held.origin && !fields) return { action: "keep" };
  const newer = incoming.hlc > held.hlc;
  const winner = newer ? incoming : held;
  const rev = Math.max(held.rev, incoming.rev);
  if (!fields || incoming.deleted_at !== null || held.deleted_at !== null) {
    if (newer) return { action: "take", record: { ...remote, record: { ...incoming, rev } } };
    return rev === held.rev ? { action: "keep" } : { action: "merge", record: { ...local, record: { ...held, rev } } };
  }
  const field_hlc = { ...held.field_hlc };
  const changed: Record<string, unknown> = {};
  for (const field of fields) {
    const clock = incoming.field_hlc?.[field] ?? "";
    if (clock <= (held.field_hlc?.[field] ?? "")) continue;
    field_hlc[field] = clock;
    changed[field] = incoming[field];
  }
  if (!newer && !Object.keys(changed).length && (rev === held.rev || incoming.hlc === held.hlc)) return { action: "keep" };
  return { action: "merge", record: { ...local, record: { ...held, ...changed, hlc: winner.hlc,
    origin: winner.origin, updated_at: winner.updated_at, rev, field_hlc } } };
}
