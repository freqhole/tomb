import { canonicalJson } from "../record/canonical.js";
import { isJsonValue } from "../social/policy/json.js";
import type { JsonValue } from "../social/policy/types.js";
import { parseHlc } from "./hlc.js";
import type { SyncKind, SyncRecord } from "./merge.js";

export interface SyncNotice {
  readonly id: string;
  readonly kind: SyncKind;
  readonly recordId: string;
  readonly field: string;
  readonly previous: JsonValue;
  readonly next: JsonValue;
  readonly origin: string;
  readonly at: number;
}

const VISIBLE: Record<SyncKind, readonly string[]> = {
  friend_edge: ["alias", "tags", "status", "deleted_at"],
  pending_request: ["status", "deleted_at"],
  outbound_request: ["status", "deleted_at"],
  own_profile: ["name", "bio", "accent", "avatar"],
  peer_settings: ["audience", "relay_use", "requests"],
  device_activity: [],
  device_appearance: [],
  chat_read: [],
  chat_mute: [],
  chat_clear: [],
  ignored_identity: [],
  inbox_entry_state: [],
  peer_joined_app: [],
  peer_group_membership: [],
  peer_group: [],
  backup_maintenance: [],
};

const NOTICE_MAX_VALUE_BYTES = 4096;
const NOTICE_MAX_AGE = 30 * 86_400_000;
const MAX_NOTICES = 50;
const decode = new TextDecoder();

export function decideNotices(local: SyncRecord | undefined, next: SyncRecord, at: number): SyncNotice[] {
  if (!local || next.record.origin === null) return [];
  // a synced ignore is not a reversible request status edit; its identity marker is independent.
  if (next.kind === "pending_request" && next.record.status === "ignored") return [];
  return VISIBLE[next.kind].flatMap((field) => {
    const before = local.record.field_hlc ? local.record.field_hlc[field] ?? "" : local.record.hlc;
    const after = next.record.field_hlc ? next.record.field_hlc[field] ?? "" : next.record.hlc;
    if (after <= before) return [];
    const previous = local.record[field] ?? null;
    const value = next.record[field] ?? null;
    if (!isJsonValue(previous) || !isJsonValue(value)) return [];
    const a = canonicalJson(previous), b = canonicalJson(value);
    if (Math.max(a.byteLength, b.byteLength) > NOTICE_MAX_VALUE_BYTES || decode.decode(a) === decode.decode(b)) return [];
    const { kind, record: { id: recordId } } = next;
    const origin = parseHlc(after)?.[2] ?? next.record.origin;
    if (origin === null) return [];
    return [{ id: JSON.stringify([kind, recordId, field, after]), kind, recordId, field, previous, next: value, origin, at }];
  });
}

export function retainNotices<T extends Pick<SyncNotice, "id" | "at">>(notices: readonly T[], now: number): T[] {
  return [...new Map(notices.map((notice) => [notice.id, notice])).values()]
    .filter(({ at }) => now - at < NOTICE_MAX_AGE)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_NOTICES);
}
