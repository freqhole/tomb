import { JOINED_APP_KIND } from "../peer/joined-apps/schema.js";
import { SOCIAL_LIMIT_BOUNDS } from "../social/core/limits.js";
import { MAX_TAG_CLOCKS } from "../social/friend/labels.js";
import { MAX_CLOCK_SKEW_MS, MAX_WIRE_COUNTER, parseHlc } from "./hlc.js";

export const SYNC_KINDS = [
  "friend_edge", "pending_request", "outbound_request", "own_profile", "peer_settings", "device_activity", "chat_read", "chat_mute", "chat_clear", "ignored_identity", "inbox_entry_state",
  "device_appearance", JOINED_APP_KIND, "peer_group_membership", "peer_group", "backup_maintenance",
] as const;
export type SyncKind = typeof SYNC_KINDS[number];
/** stored opaque rows that sync whole: the value travels as is and the latest HLC wins. */
export const OPAQUE_SYNC_KINDS = [JOINED_APP_KIND, "peer_group_membership", "peer_group", "backup_maintenance"] as const;
export type OpaqueSyncKind = typeof OPAQUE_SYNC_KINDS[number];
export const isOpaqueSyncKind = (kind: string): kind is OpaqueSyncKind => OPAQUE_SYNC_KINDS.some((known) => known === kind);

const FIELDS: Partial<Record<SyncKind, readonly string[]>> = {
  own_profile: ["name", "bio", "accent", "avatar", "status", "mutuals_key"],
  peer_settings: ["audience", "relay_use", "requests", "notification_policy", "knocks"],
  chat_mute: ["muted"],
  chat_clear: ["at"],
  device_appearance: ["label", "icon", "app"],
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
  | { readonly action: "take" | "merge"; readonly record: SyncRecord; readonly restamp?: true;
    /** friend tags the merge dropped past the per-friend bound; the caller reports them. */
    readonly dropped?: number };

type BackupCopyValue = {
  app: string;
  hub: string;
  on: boolean;
  switched_at: number;
  placed: { locator: string; write_seed: string; seq: number; bound: boolean; saved_at?: number; digest?: string }[];
};

type BackupMaintenanceValue = {
  record_version: number;
  generation: number;
  backup_key: string;
  maintenance: unknown | null;
  copies: BackupCopyValue[];
};

/** the most app copies the backup maintenance record holds, switched-off ones included. */
export const MAX_BACKUP_COPIES = 24;

/**
 * the backup maintenance record's rule: a higher generation wins; at the same
 * generation a null maintenance (the sticky revocation) wins; otherwise the newer write. the app
 * copies merge one by one whatever the generation: the later on/off change (`switched_at`) wins, an
 * off wins a tie, and a copy only one side lists is kept, so a stale device's older "on" never
 * brings back a copy switched off elsewhere. a placement keeps the higher sequence either side spent
 * and the later saved copy's fields.
 */
function mergeBackupMaintenance(local: SyncRecord, remote: SyncRecord): MergeResult {
  const held = local.record.value as BackupMaintenanceValue;
  const incoming = remote.record.value as BackupMaintenanceValue;
  const byGeneration = Math.sign(incoming.generation - held.generation);
  let winner = byGeneration > 0 ? remote : byGeneration < 0 ? local : remote.record.hlc > local.record.hlc ? remote : local;
  if (byGeneration === 0 && (held.maintenance === null || incoming.maintenance === null)) {
    winner = held.maintenance === null ? local : remote;
  }
  const winnerValue = winner.record.value as BackupMaintenanceValue;
  const otherValue = winner === remote ? held : incoming;
  const value = { ...winnerValue, copies: mergeBackupCopies(winnerValue.copies, otherValue.copies) };
  if (JSON.stringify(value) === JSON.stringify(winnerValue)) return winner === remote
    ? { action: "take", record: remote }
    : { action: "keep" };
  return {
    action: "merge",
    record: { ...winner, record: { ...winner.record, value, rev: Math.max(local.record.rev, remote.record.rev) } },
    restamp: true,
  };
}

/** orders app names by code point, as the Rust runtime orders them. */
function byApp(left: { app: string }, right: { app: string }): number {
  const a = Array.from(left.app, (char) => char.codePointAt(0)!);
  const b = Array.from(right.app, (char) => char.codePointAt(0)!);
  for (let at = 0; at < Math.min(a.length, b.length); at += 1) if (a[at] !== b[at]) return a[at]! - b[at]!;
  return a.length - b.length;
}

/** `ours` and `theirs` merged one by one, in the record's order and bound. */
function mergeBackupCopies(ours: BackupCopyValue[], theirs: BackupCopyValue[]): BackupCopyValue[] {
  const merged = ours.map((copy) => {
    const previous = theirs.find((other) => other.app === copy.app);
    if (!previous) return copy;
    return laterSwitch(previous, copy) ? preserveBackupSequences(previous, copy) : preserveBackupSequences(copy, previous);
  });
  merged.push(...theirs.filter((copy) => !ours.some((other) => other.app === copy.app)));
  return orderBackupCopies(merged);
}

/** whether `candidate`'s on/off change beats `current`'s: the later one, an off on a tie. */
const laterSwitch = (candidate: BackupCopyValue, current: BackupCopyValue) =>
  candidate.switched_at > current.switched_at ||
  (candidate.switched_at === current.switched_at && current.on && !candidate.on);

/**
 * sorts the record's copies by app and keeps them within [`MAX_BACKUP_COPIES`]: a switched-off
 * copy with nothing left to remove stays only to outvote an older "on", so the oldest such copies
 * go first.
 */
export function orderBackupCopies<T extends { app: string; on: boolean; switched_at: number; placed: readonly unknown[] }>(
  copies: T[],
): T[] {
  copies.sort(byApp);
  while (copies.length > MAX_BACKUP_COPIES) {
    let oldest = -1;
    copies.forEach((copy, index) => {
      if (copy.on || copy.placed.length > 0) return;
      if (oldest === -1 || copy.switched_at < copies[oldest]!.switched_at) oldest = index;
    });
    if (oldest === -1) break;
    copies.splice(oldest, 1);
  }
  return copies;
}

/** `copy` with each placement's higher sequence from `other`, the same app's copy elsewhere. */
function preserveBackupSequences(copy: BackupCopyValue, other: BackupCopyValue): BackupCopyValue {
  if (copy.hub !== other.hub) return copy;
  const placed = copy.placed.map((current) => {
    const old = other.placed.find((candidate) => candidate.locator === current.locator);
    if (!old) return current;
    // a sequence is spent even by a refused put, so the higher one is kept apart from the
    // last saved copy's fields.
    const saved = (old.saved_at ?? -1) > (current.saved_at ?? -1) ? old : current;
    const seq = Math.max(old.seq, current.seq);
    const bound = current.bound || old.bound;
    return saved === current && seq === current.seq && bound === current.bound ? current : { ...saved, seq, bound };
  });
  return placed.every((one, index) => one === copy.placed[index]) ? copy : { ...copy, placed };
}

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
  if (remote.kind === "friend_edge" && !soundLabelClocks(incoming)) return { action: "ignore" };
  if (ahead > MAX_CLOCK_SKEW_MS) return { action: "ignore", ahead };
  if (!local) return { action: "take", record: remote };
  const held = local.record;
  if (isOpaqueSyncKind(remote.kind)) {
    if (remote.kind === "backup_maintenance") return mergeBackupMaintenance(local, remote);
    // the opaque CAS revision is device-local, not part of the write's ordering.
    return incoming.hlc > held.hlc ? { action: "take", record: remote } : { action: "keep" };
  }
  const rev = Math.max(held.rev, incoming.rev);
  // an expiry advances the HLC, but must not erase a more recent ignore from a sibling.
  if (remote.kind === "ignored_identity" && incoming.updated_at !== held.updated_at) {
    const latest = incoming.updated_at > held.updated_at ? remote : local;
    if (latest === local && incoming.hlc <= held.hlc) return { action: "keep" };
    return { action: "merge", record: { ...latest, record: { ...latest.record, rev } },
      ...(latest.record.hlc < (latest === local ? incoming.hlc : held.hlc) ? { restamp: true } : {}) };
  }

  if (incoming.hlc === held.hlc && incoming.origin === held.origin && !fields) return { action: "keep" };
  const newer = incoming.hlc > held.hlc;
  const winner = newer ? incoming : held;
  const merged = remote.kind === "friend_edge" && incoming.deleted_at === null && held.deleted_at === null
    ? mergeLabels(held, incoming, newer) : undefined;
  if (merged && !sameLabels(winner, merged.labels)) {
    // the newer record's clock would hide what this side adds, so the caller stamps the merge as a new write.
    return { action: "merge", record: { ...local, record: { ...winner, ...merged.labels, rev } },
      ...(newer ? { restamp: true } : {}), ...(merged.dropped ? { dropped: merged.dropped } : {}) };
  }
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

// a friend's alias merges by its own clock and each tag by its own add or remove clock, so a tag added
// on one device and another tag added or removed on a sibling both survive. `tag_hlc` holds a clock for
// every tag held and for the newest removals; the rest of the edge still goes to the newer record.

/** the record bound on tags per friend; a merge that would hold more keeps the first ones in order and reports the rest. */
const MAX_TAGS = SOCIAL_LIMIT_BOUNDS.tagsPerFriend.max;

type Body = SyncRecord["record"];
interface Labels {
  readonly alias: unknown;
  readonly alias_hlc: string;
  readonly tags: readonly string[];
  readonly tag_hlc: Readonly<Record<string, string>>;
}

const tagsOf = ({ tags }: Body): readonly string[] => Array.isArray(tags) ? tags : [];
const clocksOf = ({ tag_hlc }: Body) => typeof tag_hlc === "object" && tag_hlc !== null
  ? tag_hlc as Readonly<Record<string, unknown>> : undefined;
// a record without label clocks (an older release, or one never synced) states its whole list at its own clock.
const tagClock = (record: Body, tag: string) => {
  const clocks = clocksOf(record);
  if (!clocks) return record.hlc;
  const clock = clocks[tag];
  return typeof clock === "string" ? clock : "";
};
const aliasClock = (record: Body) => typeof record.alias_hlc === "string" ? record.alias_hlc : record.hlc;

function soundLabelClocks(record: Body): boolean {
  return [record.alias_hlc, ...Object.values(clocksOf(record) ?? {})].every((text) => {
    if (text === undefined || text === "") return true;
    const clock = typeof text === "string" ? parseHlc(text) : undefined;
    return clock !== undefined && clock[1] <= MAX_WIRE_COUNTER && (text as string) <= record.hlc;
  });
}

function settle(order: readonly string[], present: ReadonlySet<string>, clocks: ReadonlyMap<string, string>) {
  const tags = [...new Set(order)].filter((tag) => present.has(tag)).slice(0, MAX_TAGS);
  const removed = [...clocks].filter(([tag]) => !tags.includes(tag))
    .sort(([a, x], [b, y]) => x === y ? (a < b ? -1 : 1) : x > y ? -1 : 1)
    .slice(0, MAX_TAG_CLOCKS - tags.length).map(([tag]) => tag);
  return { tags, tag_hlc: Object.fromEntries([...tags, ...removed].sort().map((tag) => [tag, clocks.get(tag) ?? ""])) };
}

function mergeLabels(held: Body, incoming: Body, newer: boolean): { labels: Labels; dropped: number } {
  const order = newer ? [...tagsOf(incoming), ...tagsOf(held)] : [...tagsOf(held), ...tagsOf(incoming)];
  const names = new Set([...order, ...Object.keys(clocksOf(held) ?? {}), ...Object.keys(clocksOf(incoming) ?? {})]);
  const clocks = new Map<string, string>();
  const present = new Set<string>();
  for (const tag of names) {
    const mine = tagClock(held, tag), theirs = tagClock(incoming, tag);
    const inHeld = tagsOf(held).includes(tag), inIncoming = tagsOf(incoming).includes(tag);
    clocks.set(tag, mine > theirs ? mine : theirs);
    // the same clock is the same write; only a merge past the tag bound tells them apart, and then removal wins.
    if (mine > theirs ? inHeld : theirs > mine ? inIncoming : inHeld && inIncoming) present.add(tag);
  }
  const alias = aliasClock(incoming) > aliasClock(held) ? incoming : held;
  const labels = { alias: alias.alias ?? null, alias_hlc: aliasClock(alias), ...settle(order, present, clocks) };
  return { labels, dropped: new Set(order.filter((tag) => present.has(tag))).size - labels.tags.length };
}

function sameLabels(record: Body, labels: Labels): boolean {
  const names = Object.keys(labels.tag_hlc);
  return (record.alias ?? null) === labels.alias && aliasClock(record) === labels.alias_hlc &&
    tagsOf(record).join("\n") === labels.tags.join("\n") &&
    names.every((tag) => tagClock(record, tag) === labels.tag_hlc[tag]);
}

/** gives the alias and each tag that changed since `old` the clock of `next`, as a local edit does. */
export function stampLabels(old: Body | undefined, next: SyncRecord): SyncRecord {
  if (next.kind !== "friend_edge") return next;
  const { record } = next;
  const before = old ? tagsOf(old) : [], after = tagsOf(record);
  const names = new Set([...before, ...after, ...Object.keys(old && clocksOf(old) || {})]);
  const clocks = new Map([...names].map((tag) => [tag,
    !old || before.includes(tag) !== after.includes(tag) ? record.hlc : tagClock(old, tag)]));
  const alias_hlc = !old || (old.alias ?? null) !== (record.alias ?? null) ? record.hlc : aliasClock(old);
  return { ...next, record: { ...record, alias_hlc, ...settle(after, new Set(after), clocks) } };
}
