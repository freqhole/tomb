import type { z } from "zod";
import type { IdentityRef } from "../devices/ops.js";
import { deviceAppearanceFields, type DeviceAppearance } from "../devices/schema.js";
import type { PeerKey } from "../identity/index.js";
import { JOINED_APP_KIND } from "../peer/joined-apps/schema.js";
import type { Clock } from "../peer/ports.js";
import { DEFAULT_RECORD_LIMITS } from "../record/extra.js";
import type { DeltaOperation, OpaqueSocialRecord, SocialDelta, SocialSnapshot, SocialStore, SocialTransaction } from "../social/core/contracts.js";
import { RecordIdSchema } from "../social/core/primitives.js";
import { isJsonValue } from "../social/policy/json.js";
import { encodeHlc, parseHlc, receive, tick, type Hlc } from "./hlc.js";
import { isOpaqueSyncKind, mergeRecord, OPAQUE_SYNC_KINDS, stampLabels, type OpaqueSyncKind, type SyncKind, type SyncRecord } from "./merge.js";
import { decideNotices, retainNotices, type SyncNotice } from "./notices.js";
import { equalValue, isSocialSyncRecord, parseSyncRecord, projectSocialRecord, toSocialSyncRecord, type DeviceActivity } from "./records.js";
import {
  activityEntry, activityFields, backupMaintenanceValue, chatClearFields, chatMuteFields, chatReadFields, noticeSchema, profileFields, settingsFields,
  type BackupMaintenanceValue,
} from "./schema.js";
import { itemKey } from "./summary.js";
import type { SyncItem } from "./messages.js";
import type { InboxEntryStatus } from "../inbox/read-model/contracts.js";
import { inboxEntryId, inboxEntryStatus } from "../inbox/read-model/schema.js";

type ChatReadMarker = z.output<typeof chatReadFields>["upTo"];

type SocialSyncRecord = Parameters<typeof projectSocialRecord>[0];
type FieldsKind = "own_profile" | "peer_settings";
type MergedKind = FieldsKind | "chat_mute" | "chat_clear" | "device_appearance";
const MERGED_FIELDS = {
  own_profile: profileFields, peer_settings: settingsFields, chat_mute: chatMuteFields, chat_clear: chatClearFields, device_appearance: deviceAppearanceFields,
} as const;
const FIELDS_KINDS = ["own_profile", "peer_settings"] as const;
const SOCIAL_KINDS = ["friend_edge", "pending_request", "outbound_request"] as const;
const OPAQUE_KINDS = ["device_activity", "device_appearance", "chat_read", "chat_mute", "chat_clear", "ignored_identity", "inbox_entry_state"] as const;
// the HLC of a whole-row kind lives beside its row, bound to the local revision it stamps.
const clockKind = (kind: OpaqueSyncKind) => kind === JOINED_APP_KIND ? "sync_joined_app_clock" : `sync_${kind}_clock`;
const noticeLimits = { ...DEFAULT_RECORD_LIMITS, maxBytes: 512 * 1024 };

function socialRows({ edges, pendingRequests, outboundRequests }: SocialSnapshot): SocialSyncRecord[] {
  return [
    ...edges.filter((edge) => edge.peer_key !== null).map((record) => ({ kind: "friend_edge" as const, record })),
    ...pendingRequests.map((record) => ({ kind: "pending_request" as const, record })),
    ...outboundRequests.map((record) => ({ kind: "outbound_request" as const, record })),
  ];
}

function rowKey({ kind, record }: SyncRecord): string {
  return itemKey({ kind, id: record.id });
}

function delta(operations: readonly DeltaOperation[]): SocialDelta {
  return { operations, claim: null, policyTrace: [], rateWindows: [] };
}

async function putOpaque(
  tx: SocialTransaction, kind: string, value: unknown, now: number, limits = DEFAULT_RECORD_LIMITS, key: string = kind,
): Promise<void> {
  if (!isJsonValue(value)) throw new Error("invalid sync storage value");
  const id = RecordIdSchema.parse(key);
  const old = await tx.loadOpaque(kind, id, limits);
  await tx.compareExchangeOpaque(kind, id, old?.revision ?? null, {
    id, recordKind: kind, version: 1, value, updatedAt: now, deletedAt: null, revision: (old?.revision ?? -1) + 1,
  }, limits);
}

export interface SyncApplyResult {
  ignored: number;
  accepted: SyncRecord[];
  friendshipEndings: { peer: PeerKey; at: number }[];
  skew: (SyncItem & { ahead: number })[];
  /** records a sibling sent for another device's own entry; each also counts as ignored. */
  notOwn: SyncItem[];
  /** friend tags a merge dropped past the per-friend bound. */
  truncated: number;
}

export function createSyncStore(store: SocialStore, clock: Clock, identity: IdentityRef, device: PeerKey) {
  const scope = { localPeer: identity, peers: [], recordKinds: SOCIAL_KINDS, groupIds: [] };
  let local: Hlc = [0, 0, device];

  function seed(records: Iterable<SyncRecord>) {
    for (const { record } of records) {
      const stamp = parseHlc(record.hlc);
      if (stamp && stamp[2] === device && (stamp[0] > local[0] || (stamp[0] === local[0] && stamp[1] > local[1]))) local = stamp;
    }
  }

  async function transact<T>(run: (tx: SocialTransaction) => Promise<T>, write: boolean | ((value: T) => boolean) = false): Promise<T> {
    const tx = await store.begin();
    let result: T;
    try {
      result = await run(tx);
      if (typeof write === "function" ? write(result) : write) {
        await tx.commit();
        return result;
      }
    } catch (error) {
      await tx.rollback();
      throw error;
    }
    await tx.rollback();
    return result;
  }

  async function readFieldRecord(tx: SocialTransaction, kind: MergedKind, id: string = kind): Promise<SyncRecord | undefined> {
    const row = await tx.loadOpaque(kind, RecordIdSchema.parse(id), DEFAULT_RECORD_LIMITS);
    if (row === null) return;
    const parsed = parseSyncRecord(row.value);
    if (!parsed || parsed.kind !== kind) throw new Error("invalid stored sync record");
    return parsed;
  }

  async function notices(tx: SocialTransaction) {
    const row = await tx.loadOpaque("sync_notices", RecordIdSchema.parse("sync_notices"), noticeLimits);
    return retainNotices(row ? noticeSchema.parse(row.value) : [], clock.now());
  }

  async function all(tx: SocialTransaction, captureJoined = false) {
    const social = new Map<string, SocialSyncRecord>();
    const records = new Map(socialRows(await tx.load(scope, "sync")).map((row) => {
      const projected = projectSocialRecord(row);
      const key = rowKey(projected);
      social.set(key, row);
      return [key, projected];
    }));
    for (const kind of FIELDS_KINDS) {
      const record = await readFieldRecord(tx, kind);
      if (record) records.set(rowKey(record), record);
    }
    // a broken activity row is skipped: it only describes a device, and the next write replaces it.
    for (const kind of OPAQUE_KINDS) {
      for (const record of await opaqueRows(tx, kind)) records.set(rowKey(record), record);
    }
    let captured = false;
    const before = local;
    for (const kind of OPAQUE_SYNC_KINDS) {
      for (const row of await tx.listOpaque(kind, DEFAULT_RECORD_LIMITS)) {
        if (row.version !== 1) continue;
        const { stamp, marked } = await opaqueStamp(tx, kind, row);
        const record = projectOpaque(kind, row, stamp);
        if (!record) continue;
        records.set(rowKey(record), record);
        if (captureJoined && !marked) {
          await saveStamp(tx, record);
          if (record.record.hlc > encodeHlc(local)) local = receive(local, stamp, clock.now());
          captured = true;
        }
      }
    }
    if (before !== local) await putOpaque(tx, "sync_clock", encodeHlc(local), clock.now());
    return { social, records, captured };
  }

  async function opaqueStamp(tx: SocialTransaction, kind: OpaqueSyncKind, row: OpaqueSocialRecord) {
    const marker = await tx.loadOpaque(clockKind(kind), row.id, DEFAULT_RECORD_LIMITS);
    const [revision, hlc] = Array.isArray(marker?.value) ? marker.value : [];
    const previous = typeof hlc === "string" ? parseHlc(hlc) : undefined;
    if (previous && revision === row.revision) return { stamp: previous, marked: true };
    // legacy capture uses the stored write time, never the time of discovery.
    const fallback: Hlc = [row.updatedAt, Number(row.deletedAt !== null), device];
    const stamp = previous && typeof revision === "number" && revision < row.revision && encodeHlc(fallback) <= encodeHlc(previous)
      ? tick([previous[0], previous[1], device], fallback[0]) : fallback;
    return { stamp, marked: false };
  }

  function projectOpaque(kind: OpaqueSyncKind, row: OpaqueSocialRecord, stamp: Hlc) {
    return parseSyncRecord({ kind, record: {
      id: row.id, v: row.version, rev: row.revision, updated_at: row.updatedAt, deleted_at: row.deletedAt,
      hlc: encodeHlc(stamp), origin: stamp[2], value: row.value,
    } });
  }

  function saveStamp(tx: SocialTransaction, { kind, record: { id, rev, hlc } }: SyncRecord) {
    // the opaque row alone owns the value and deletion; bind this HLC to its local revision.
    return putOpaque(tx, clockKind(kind as OpaqueSyncKind), [rev, hlc], clock.now(), undefined, id);
  }

  /**
   * stamps a whole-row write in its own transaction. without `previous` the row's mark decides:
   * undefined when this revision is already stamped.
   */
  async function stampOpaque(tx: SocialTransaction, row: OpaqueSocialRecord, previous?: OpaqueSocialRecord | null) {
    const kind = row.recordKind;
    if (!isOpaqueSyncKind(kind) || row.version !== 1) return;
    const before = previous === undefined ? row : previous;
    if (before) {
      const { stamp: held, marked } = await opaqueStamp(tx, kind, before);
      if (previous === undefined && marked) return;
      if (encodeHlc(held) > encodeHlc(local)) local = [held[0], held[1], device];
    }
    const stamp = tick(local, row.updatedAt);
    const next = projectOpaque(kind, row, stamp);
    if (!next) return;
    local = stamp;
    await saveStamp(tx, next);
    await putOpaque(tx, "sync_clock", encodeHlc(local), row.updatedAt);
    return next;
  }

  async function opaqueRows(tx: SocialTransaction, kind: typeof OPAQUE_KINDS[number]): Promise<SyncRecord[]> {
    return (await tx.listOpaque(kind, DEFAULT_RECORD_LIMITS)).flatMap((row) => {
      const record = parseSyncRecord(row.value);
      return record?.kind === kind && record.record.id === row.id ? [record] : [];
    });
  }

  async function ignoredIdentity(tx: SocialTransaction, peer: PeerKey): Promise<SyncRecord | undefined> {
    const row = await tx.loadOpaque("ignored_identity", RecordIdSchema.parse(peer), DEFAULT_RECORD_LIMITS);
    const record = row && parseSyncRecord(row.value);
    if (record?.kind === "ignored_identity" && record.record.id === peer) return record;
  }

  function mark(record: SyncRecord, now: number): SyncRecord {
    local = tick(local, now);
    return { ...record, record: { ...record.record, hlc: encodeHlc(local), origin: device } };
  }

  async function writeIgnored(tx: SocialTransaction, id: string, now: number, held?: SyncRecord, deletedAt: number | null = null) {
    if (held) seed([held]);
    const next = mark({ kind: "ignored_identity", record: {
      ...held?.record, id, v: 1, rev: (held?.record.rev ?? -1) + 1,
      updated_at: deletedAt === null ? now : held?.record.updated_at ?? now, deleted_at: deletedAt, hlc: "", origin: null,
    } }, now);
    await putOpaque(tx, next.kind, next, now, undefined, id);
    return next;
  }

  function prepare(change: SocialDelta, snapshot: SocialSnapshot, pushed: SyncRecord[]): SocialDelta {
    const held = new Map(socialRows(snapshot).map((row) => {
      const record = projectSocialRecord(row);
      return [rowKey(record), { row, record }];
    }));
    seed([...held.values()].map(({ record }) => record));
    const operations = change.operations.map((operation): DeltaOperation => {
      if (operation.op === "upsert" && isSocialSyncRecord(operation.record)) {
        const incoming = projectSocialRecord(operation.record);
        const old = held.get(rowKey(incoming))?.record.record;
        if (old && Object.keys(incoming.record).every((key) =>
          ["rev", "updated_at", "hlc", "origin"].includes(key) || equalValue(incoming.record[key], old[key]))) return operation;
        const marked = stampLabels(old, mark(incoming, clock.now()));
        pushed.push(marked);
        const record = toSocialSyncRecord(marked, operation.record);
        if (!record) throw new Error("invalid local sync record");
        return { op: "upsert", record };
      }
      if (operation.op !== "tombstone" || typeof operation.record_kind !== "string") return operation;
      const old = held.get(JSON.stringify([operation.record_kind, operation.id]));
      if (!old || old.record.record.rev !== operation.expected_rev) return operation;
      const marked = mark({ ...old.record, record: {
        ...old.record.record, rev: operation.expected_rev + 1, updated_at: operation.deleted_at, deleted_at: operation.deleted_at,
      } }, clock.now());
      const record = toSocialSyncRecord(marked, old.row);
      if (!record) throw new Error("invalid synced tombstone");
      pushed.push(marked);
      return { op: "upsert", record };
    });
    return { ...change, operations };
  }

  async function updateFields(
    tx: SocialTransaction, kind: MergedKind, change: Record<string, unknown>, force = false, id: string = kind,
  ): Promise<SyncRecord | undefined> {
    const fields = MERGED_FIELDS[kind].parse(change);
    const held = await readFieldRecord(tx, kind, id);
    if (held) seed([held]);
    const changed = Object.entries(fields).filter(([key, value]) =>
      value !== undefined && (force || !equalValue(held?.record[key], value)));
    if (!changed.length) return;
    const now = clock.now();
    const next = mark({ kind, record: {
      id, v: 1, deleted_at: null, hlc: "", origin: null,
      ...held?.record, ...Object.fromEntries(changed), rev: (held?.record.rev ?? -1) + 1, updated_at: now,
    } }, now);
    const record = { ...next.record, field_hlc: {
      ...held?.record.field_hlc, ...Object.fromEntries(changed.map(([key]) => [key, next.record.hlc])),
    } };
    await putOpaque(tx, kind, { kind, record }, now, undefined, id);
    return { kind, record };
  }

  async function writeChatRead(tx: SocialTransaction, thread: string, upTo: ChatReadMarker): Promise<SyncRecord | undefined> {
    const held = (await opaqueRows(tx, "chat_read")).find(({ record }) => record.id === thread);
    const marker = held && chatReadFields.parse({ upTo: held.record.upTo }).upTo;
    if (marker && (marker.at > upTo.at || (marker.at === upTo.at && marker.id >= upTo.id))) return;
    if (held) seed([held]);
    const now = clock.now();
    const next = mark({ kind: "chat_read", record: {
      ...chatReadFields.parse({ upTo }), id: thread, v: 1, rev: (held?.record.rev ?? -1) + 1,
      updated_at: now, deleted_at: null, hlc: "", origin: null,
    } }, now);
    await putOpaque(tx, next.kind, next, now, undefined, thread);
    return next;
  }

  async function writeBackupMaintenance(tx: SocialTransaction, value: BackupMaintenanceValue): Promise<SyncRecord | undefined> {
    const nextValue = backupMaintenanceValue.parse(value);
    const { records } = await all(tx);
    seed(records.values());
    const key = itemKey({ kind: "backup_maintenance", id: "backup_maintenance" });
    const held = records.get(key);
    const now = clock.now();
    const candidate = mark({ kind: "backup_maintenance", record: {
      id: "backup_maintenance", v: 1, rev: (held?.record.rev ?? -1) + 1,
      updated_at: now, deleted_at: null, hlc: "", origin: null, value: nextValue,
    } }, now);
    const merged = mergeRecord(held, candidate, now);
    if (!("record" in merged)) return;
    const record = merged.restamp ? mark(merged.record, now) : merged.record;
    await putOpaque(tx, "backup_maintenance", record.record.value, now, undefined, record.record.id);
    return record;
  }

  return {
    scope,
    prepare,
    wall: () => local[0],
    async initialize(defaults: Record<FieldsKind, Record<string, unknown>>) {
      return transact(async (tx) => {
        const { records } = await all(tx);
        seed(records.values());
        const state = await tx.loadOpaque("sync_clock", RecordIdSchema.parse("sync_clock"), DEFAULT_RECORD_LIMITS);
        if (typeof state?.value === "string") {
          const stamp = parseHlc(state.value);
          if (stamp?.[2] === device && state.value > encodeHlc(local)) local = stamp;
        }
        let changed = false;
        for (const kind of FIELDS_KINDS) {
          if (records.has(itemKey({ kind, id: kind }))) continue;
          const now = clock.now();
          const row = parseSyncRecord({ kind, record: {
            ...defaults[kind], id: kind, v: 1, rev: 0, updated_at: now, deleted_at: null,
            hlc: "", origin: null, field_hlc: {},
          } });
          if (!row) throw new Error("invalid initial sync fields");
          await putOpaque(tx, kind, row, now);
          records.set(rowKey(row), row);
          changed = true;
        }
        return { records: [...records.values()], changed };
      }, ({ changed }) => changed);
    },
    list: async () => {
      const { records } = await transact((tx) => all(tx, true), ({ captured }) => captured);
      return [...records.values()];
    },
    stampJoinedApp: (tx: SocialTransaction, row: OpaqueSocialRecord, previous: OpaqueSocialRecord | null) =>
      stampOpaque(tx, row, previous),
    /** stamps whole-row writes this transaction made that no other path stamped, for the commit to push. */
    async stampWritten(tx: SocialTransaction, written: Iterable<readonly [string, string]>) {
      const stamped: SyncRecord[] = [];
      for (const [kind, id] of written) {
        const row = await tx.loadOpaque(kind, RecordIdSchema.parse(id), DEFAULT_RECORD_LIMITS);
        const next = row && await stampOpaque(tx, row);
        if (next) stamped.push(next);
      }
      return stamped;
    },
    fieldRecord: (kind: FieldsKind) => transact((tx) => readFieldRecord(tx, kind)),
    writeFields: (kind: FieldsKind, change: Record<string, unknown>) => transact((tx) => updateFields(tx, kind, change), Boolean),
    /** use the verified requester identity; a device or relay key is not the requester. */
    isIgnored: (peer: PeerKey, since: number, tx?: SocialTransaction) => {
      const read = async (transaction: SocialTransaction) => {
        const held = await ignoredIdentity(transaction, peer);
        return held !== undefined && held.record.deleted_at === null && held.record.updated_at > since;
      };
      return tx ? read(tx) : transact(read);
    },
    writeIgnoredIdentity: async (tx: SocialTransaction, peer: PeerKey, now: number) =>
      writeIgnored(tx, peer, now, await ignoredIdentity(tx, peer)),
    pruneIgnored: (since: number, now: number) => transact(async (tx) => {
      const expired = (await opaqueRows(tx, "ignored_identity"))
        .filter(({ record }) => record.deleted_at === null && record.updated_at <= since);
      const tombstones: SyncRecord[] = [];
      for (const held of expired) tombstones.push(await writeIgnored(tx, held.record.id, now, held, now));
      return tombstones;
    }, (rows) => rows.length > 0),
    /** replaces this device's own activity entry; nothing else writes it. */
    writeActivity: (activity: DeviceActivity) => transact(async (tx): Promise<SyncRecord> => {
      const held = (await opaqueRows(tx, "device_activity")).find(({ record }) => record.id === device);
      if (held) seed([held]);
      const now = clock.now();
      const next = mark({ kind: "device_activity", record: {
        ...activityFields.parse(activity), id: device, v: 1, rev: (held?.record.rev ?? -1) + 1,
        updated_at: now, deleted_at: null, hlc: "", origin: null,
      } }, now);
      await putOpaque(tx, next.kind, next, now, undefined, device);
      return next;
    }, true),
    /** every device's activity entry, by device key. */
    activity: () => transact(async (tx) => new Map((await opaqueRows(tx, "device_activity")).map(({ record }) =>
      [record.id, activityEntry.parse(record)]))),
    appearances: () => transact(async tx => Object.fromEntries(
      (await opaqueRows(tx, "device_appearance")).map(({ record }) => [record.id, deviceAppearanceFields.strip().parse(record)]),
    )),
    writeAppearance: (key: PeerKey, edit: DeviceAppearance) =>
      transact(tx => updateFields(tx, "device_appearance", edit, false, key), Boolean),
    notices: () => transact(notices),
    inboxStates: () => transact(async (tx) => new Map((await opaqueRows(tx, "inbox_entry_state")).map(({ record }) =>
      [record.id, { ...inboxEntryStatus.strip().parse(record), stamp: record.hlc }]))),
    writeInboxStates: (changes: readonly { id: string; status: InboxEntryStatus; expected?: string }[]) =>
      transact(async (tx) => {
        const next: SyncRecord[] = [];
        const kind = "inbox_entry_state";
        const now = clock.now();
        for (const { id, status, expected } of changes) {
          const key = RecordIdSchema.parse(inboxEntryId.parse(id));
          const row = await tx.loadOpaque(kind, key, DEFAULT_RECORD_LIMITS);
          const held = row && parseSyncRecord(row.value);
          if (expected !== undefined && expected !== held?.record.hlc) continue;
          if (held) seed([held]);
          const { resolution: _previous, ...fields } = { ...held?.record };
          const { state, resolution } = inboxEntryStatus.strip().parse(status);
          const record = mark({ kind, record: {
            ...fields, state, ...(resolution ? { resolution } : {}),
            id, v: 1, rev: (held?.record.rev ?? -1) + 1,
            updated_at: now, deleted_at: null, hlc: "", origin: null,
          } }, now);
          await putOpaque(tx, kind, record, now, undefined, id);
          next.push(record);
        }
        return next;
      }, (next) => next.length > 0),
    /** moves a thread's read marker forward; undefined when it already reads that far. */
    writeChatRead: (thread: string, upTo: ChatReadMarker, tx?: SocialTransaction) =>
      tx ? writeChatRead(tx, thread, upTo) : transact((held) => writeChatRead(held, thread, upTo), Boolean),
    /** each thread's read marker, by thread id. */
    chatReads: () => transact(async (tx) => new Map((await opaqueRows(tx, "chat_read")).map(({ record }) =>
      [record.id, chatReadFields.parse({ upTo: record.upTo }).upTo]))),
    chatMutes: () => transact(async (tx) => new Map((await opaqueRows(tx, "chat_mute")).map(({ record }) =>
      [record.id, chatMuteFields.parse({ muted: record.muted }).muted]))),
    chatClearAt: (thread: string) => transact(async (tx) => {
      const row = await readFieldRecord(tx, "chat_clear", thread);
      return row?.kind === "chat_clear" && typeof row.record.at === "number" ? row.record.at : undefined;
    }),
    backupMaintenance: () => transact(async (tx) => {
      const row = await tx.loadOpaque("backup_maintenance", RecordIdSchema.parse("backup_maintenance"), DEFAULT_RECORD_LIMITS);
      const parsed = row && backupMaintenanceValue.safeParse(row.value);
      return parsed?.success ? parsed.data : undefined;
    }),
    writeBackupMaintenance: (value: BackupMaintenanceValue, tx?: SocialTransaction) =>
      tx ? writeBackupMaintenance(tx, value) : transact((held) => writeBackupMaintenance(held, value), Boolean),
    writeChatMute: (thread: string, muted: boolean) =>
      transact((tx) => updateFields(tx, "chat_mute", { muted }, false, thread), Boolean),
    /** tells this identity's other devices to clear `thread` up to `at`. */
    writeChatClear: (thread: string, at: number) =>
      transact((tx) => updateFields(tx, "chat_clear", { at }, true, thread), Boolean),
    apply: (batch: readonly unknown[], sender: PeerKey, kinds: readonly SyncKind[], appearanceTargets?: ReadonlySet<string>) => transact(async (tx): Promise<SyncApplyResult> => {
      const { records, social } = await all(tx);
      const result: SyncApplyResult = { ignored: 0, accepted: [], friendshipEndings: [], skew: [], notOwn: [], truncated: 0 };
      const changes: SyncNotice[] = [];
      const operations: DeltaOperation[] = [];
      const now = clock.now();
      const start = local;
      for (const raw of batch) {
        const remote = parseSyncRecord(raw);
        if (!remote || !kinds.includes(remote.kind)) { result.ignored++; continue; }
        if (remote.kind === "device_appearance" && !appearanceTargets?.has(remote.record.id)) {
          result.ignored++;
          continue;
        }
        if (remote.kind === "device_activity" && remote.record.id !== sender) {
          result.ignored++;
          result.notOwn.push({ kind: remote.kind, id: remote.record.id });
          continue;
        }
        const key = rowKey(remote);
        const held = records.get(key);
        if (held && held.record.v !== 1) { result.ignored++; continue; }
        const merged = mergeRecord(held, remote, now);
        const stamp = parseHlc(remote.record.hlc);
        if (stamp && ("record" in merged || (merged.action === "ignore" && merged.ahead !== undefined))) {
          local = receive(local, stamp, now);
        }
        if (merged.action === "ignore") {
          result.ignored++;
          if (merged.ahead !== undefined) result.skew.push({ kind: remote.kind, id: remote.record.id, ahead: merged.ahead });
          continue;
        }
        if (!("record" in merged)) continue;
        result.truncated += merged.dropped ?? 0;
        let next = merged.restamp ? mark(merged.record, now) : merged.record;
        if (isOpaqueSyncKind(next.kind)) {
          const { kind } = next;
          const { id, updated_at, deleted_at, value } = next.record;
          const key = RecordIdSchema.parse(id);
          const previous = await tx.loadOpaque(kind, key, DEFAULT_RECORD_LIMITS);
          if ((previous && previous.version !== 1) || !isJsonValue(value)) { result.ignored++; continue; }
          const rev = (previous?.revision ?? -1) + 1;
          await tx.compareExchangeOpaque(kind, key, previous?.revision ?? null, {
            id: key, recordKind: kind, version: 1, value, updatedAt: updated_at, deletedAt: deleted_at, revision: rev,
          }, DEFAULT_RECORD_LIMITS);
          next = { ...next, record: { ...next.record, rev } };
          await saveStamp(tx, next);
        } else if (next.kind === "own_profile" || next.kind === "peer_settings" ||
            OPAQUE_KINDS.some((kind) => kind === next.kind)) {
          await putOpaque(tx, next.kind, next, now, undefined, next.record.id);
        } else {
          const previous = social.get(key);
          const record = toSocialSyncRecord(next, previous);
          if (!record) { result.ignored++; continue; }
          if (previous?.kind === "friend_edge" && previous.record.deleted_at == null &&
              (previous.record.status === "accepted" || previous.record.status === "allowed") &&
              record.kind === "friend_edge" && record.record.deleted_at != null && record.record.peer_key !== null &&
              previous.record.peer_key === record.record.peer_key) {
            result.friendshipEndings.push({ peer: record.record.peer_key, at: record.record.deleted_at });
          }
          operations.push({ op: "upsert", record });
          social.set(key, record);
        }
        if (operations.length) await tx.apply(delta(operations), "sync");
        records.set(key, next);
        result.accepted.push(next);
        changes.push(...decideNotices(held, merged.record, now));
      }
      if (changes.length) await putOpaque(tx, "sync_notices", retainNotices([...changes, ...await notices(tx)], now), now, noticeLimits);
      if (start !== local) await putOpaque(tx, "sync_clock", encodeHlc(local), now);
      return result;
    }, ({ accepted, skew }) => accepted.length > 0 || skew.length > 0),
    undo: (id: string, hasAvatar?: (hash: unknown) => Promise<boolean>) => transact(async (tx) => {
      const allNotices = await notices(tx);
      const notice = allNotices.find((row) => row.id === id);
      if (!notice) throw new Error("sync notice not found or expired");
      if (notice.kind === "own_profile" && notice.field === "avatar" && hasAvatar && !await hasAvatar(notice.previous)) {
        throw new Error("the previous avatar picture is not stored");
      }
      const change = { [notice.field]: notice.previous };
      let next: SyncRecord | undefined;
      if (notice.kind === "own_profile" || notice.kind === "peer_settings") next = await updateFields(tx, notice.kind, change, true);
      else {
        const { records, social } = await all(tx);
        const key = itemKey({ kind: notice.kind, id: notice.recordId });
        const held = records.get(key);
        if (!held) throw new Error("sync notice record not found");
        seed([held]);
        const now = clock.now();
        next = stampLabels(held.record, mark({ ...held, record: { ...held.record, ...change, rev: held.record.rev + 1, updated_at: now } }, now));
        const record = toSocialSyncRecord(next, social.get(key));
        if (!record) throw new Error("invalid sync undo value");
        await tx.apply(delta([{ op: "upsert", record }]), "sync");
      }
      await putOpaque(tx, "sync_notices", allNotices.filter((row) => row.id !== id), clock.now(), noticeLimits);
      return next;
    }, true),
  };
}
