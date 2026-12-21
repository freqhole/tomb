// record codec for the IndexedDB social store: how snapshots, opaque records, meta versions and
// claim keys are packed into rows and checked on the way back out. no IndexedDB calls here.

import {
  SocialStoreError,
  socialSnapshotSchema,
  opaqueSocialRecordSchema,
  type SocialSnapshot,
  type OpaqueSocialRecord,
} from "../core/contracts.js";
import { canonicalJson } from "../../record/canonical.js";
import { SocialRecordKindSchema } from "../core/decision.js";
import type { SocialOwner } from "../core/owner.js";

const OPAQUE_STORAGE_VERSION = 1;
const OPAQUE_STORAGE_MAX_DEPTH = 512;
const OPAQUE_STORAGE_ROW_PREFIX = "\u0000freqhole:social:opaque:v1:";

export interface OpaqueStoragePayload {
  readonly version: number;
  readonly records: readonly OpaqueSocialRecord[];
}

export interface OpaqueStorageRow {
  readonly localPeer: string;
  readonly ownerKey: string;
  readonly payload: OpaqueStoragePayload;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function opaqueKind(kind: string): string {
  const parsed = SocialRecordKindSchema.parse(kind);
  if (typeof parsed !== "object") {
    throw new SocialStoreError("corrupt_record", `opaque kind is reserved for social records: ${kind}`);
  }
  return parsed.unknown;
}

function parseOpaquePayload(value: unknown, required: boolean): OpaqueSocialRecord[] {
  if (value === undefined && !required) return [];
  if (!isObject(value) || value.version !== OPAQUE_STORAGE_VERSION ||
      !Array.isArray(value.records) ||
      Object.keys(value).sort().join(",") !== "records,version") {
    throw new SocialStoreError("corrupt_record", "invalid private opaque record payload");
  }
  const schema = opaqueSocialRecordSchema({
    maxBytes: Number.MAX_SAFE_INTEGER,
    maxDepth: OPAQUE_STORAGE_MAX_DEPTH,
  });
  const records = value.records.map((record) => schema.parse(record));
  const keys = new Set<string>();
  for (const record of records) {
    if (typeof SocialRecordKindSchema.parse(record.recordKind) !== "object") {
      throw new SocialStoreError(
        "corrupt_record",
        `opaque record kind is reserved for social records: ${record.recordKind}`,
        record.id,
      );
    }
    const key = JSON.stringify([record.recordKind, record.id]);
    if (keys.has(key)) {
      throw new SocialStoreError("corrupt_record", `duplicate opaque record: ${record.id}`, record.id);
    }
    keys.add(key);
  }
  return records;
}

export function unpackSnapshotRow(
  value: unknown,
  owner: SocialOwner,
  ownerKey: string,
  snapshotSchema: ReturnType<typeof socialSnapshotSchema>,
): { readonly snapshot: SocialSnapshot; readonly opaqueRecords: OpaqueSocialRecord[] } {
  if (!isObject(value)) {
    throw new SocialStoreError("corrupt_record", "invalid persisted social snapshot row");
  }
  if (owner.kind === "peer") {
    if (value.localPeer !== ownerKey) {
      throw new SocialStoreError("corrupt_record", "persisted peer snapshot owner mismatch");
    }
    const { opaqueRecords: opaquePayload, ...snapshotValue } = value;
    return {
      snapshot: snapshotSchema.parse(snapshotValue),
      opaqueRecords: parseOpaquePayload(opaquePayload, false),
    };
  }
  const keys = Object.keys(value).sort();
  if (value.localPeer !== ownerKey || value.ownerLayout !== 1 ||
      !Object.hasOwn(value, "snapshot") ||
      (keys.join(",") !== "localPeer,ownerLayout,snapshot" &&
        keys.join(",") !== "localPeer,opaqueRecords,ownerLayout,snapshot")) {
    throw new SocialStoreError("corrupt_record", "invalid persisted identity-owned snapshot row");
  }
  return {
    snapshot: snapshotSchema.parse(value.snapshot),
    opaqueRecords: parseOpaquePayload(value.opaqueRecords, false),
  };
}

export function opaqueStorageKey(ownerKey: string): string {
  if (ownerKey.startsWith(OPAQUE_STORAGE_ROW_PREFIX)) {
    throw new SocialStoreError("corrupt_record", "owner key collides with reserved opaque storage keys");
  }
  return `${OPAQUE_STORAGE_ROW_PREFIX}${ownerKey}`;
}

export function packOpaqueStorageRow(
  records: readonly OpaqueSocialRecord[],
  ownerKey: string,
): OpaqueStorageRow {
  return {
    localPeer: opaqueStorageKey(ownerKey),
    ownerKey,
    payload: {
      version: OPAQUE_STORAGE_VERSION,
      records: [...records].sort((left, right) =>
        left.recordKind.localeCompare(right.recordKind) || left.id.localeCompare(right.id)
      ),
    },
  };
}

export function unpackOpaqueStorageRow(value: unknown, ownerKey: string): OpaqueSocialRecord[] {
  if (value === undefined) return [];
  if (!isObject(value) ||
      value.localPeer !== opaqueStorageKey(ownerKey) ||
      value.ownerKey !== ownerKey ||
      Object.keys(value).sort().join(",") !== "localPeer,ownerKey,payload") {
    throw new SocialStoreError("corrupt_record", "invalid owner-bound opaque record row");
  }
  return parseOpaquePayload(value.payload, true);
}

export function mergeOpaqueRecords(
  legacyRecords: readonly OpaqueSocialRecord[],
  storageRecords: readonly OpaqueSocialRecord[],
): OpaqueSocialRecord[] {
  const records = opaqueMap(legacyRecords);
  for (const record of storageRecords) {
    const key = JSON.stringify([record.recordKind, record.id]);
    const existing = records.get(key);
    if (existing !== undefined && stable(existing) !== stable(record)) {
      throw new SocialStoreError(
        "corrupt_record",
        `conflicting opaque record copies: ${record.id}`,
        record.id,
      );
    }
    records.set(key, clone(record));
  }
  return [...records.values()];
}

export function packSnapshotRow(
  snapshot: SocialSnapshot,
  owner: SocialOwner,
  ownerKey: string,
): Record<string, unknown> {
  if (owner.kind === "peer") {
    return { ...clone(snapshot) };
  }
  return {
    localPeer: ownerKey,
    ownerLayout: 1,
    snapshot: clone(snapshot),
  };
}

function checkedMetaVersion(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new SocialStoreError("corrupt_record", "invalid IndexedDB social meta version");
  }
  return value;
}

export function socialMetaVersion(value: unknown, ownerKey: string): number {
  if (value === undefined) return 0;
  if (!isObject(value) || value.localPeer !== ownerKey ||
      Object.keys(value).sort().join(",") !== "localPeer,version") {
    throw new SocialStoreError("corrupt_record", "invalid IndexedDB social meta row");
  }
  return checkedMetaVersion(value.version);
}

export function nextMetaVersion(value: number): number {
  if (value === Number.MAX_SAFE_INTEGER) {
    throw new SocialStoreError("corrupt_record", "IndexedDB social meta version overflow");
  }
  return value + 1;
}

export function opaqueMap(records: readonly OpaqueSocialRecord[]): Map<string, OpaqueSocialRecord> {
  return new Map(records.map((record) => [
    JSON.stringify([record.recordKind, record.id]),
    clone(record),
  ]));
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function stable(value: unknown): string {
  return new TextDecoder().decode(canonicalJson(value));
}

export function claimStorageKey(localPeer: string, id: string): string {
  return JSON.stringify([localPeer, id]);
}

export function claimTargetStorageKey(localPeer: string, target: string): string {
  return JSON.stringify([localPeer, target]);
}
