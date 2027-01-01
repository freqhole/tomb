// applies a social delta to an in-memory snapshot for the IndexedDB social store: revision-checked
// upserts, tombstones and rate windows, then a schema check of the result.

import {
  assertSupportedRecord,
  SocialStoreError,
  socialSnapshotSchema,
  socialDeltaSchema,
  type SocialSnapshot,
  type SocialDelta,
} from "../core/contracts.js";
import type { FriendEdgeRecord } from "../../record/friend-edge.js";
import { clone } from "./rows.js";

function checkedUpsert<T extends { readonly rev: number; readonly v: number }>(
  rows: readonly T[],
  record: T,
  id: (value: T) => string,
  sync?: boolean,
): T[] {
  const recordId = id(record);
  assertSupportedRecord({ id: recordId, v: record.v });
  const existing = rows.find((row) => id(row) === recordId);
  if (existing !== undefined) {
    assertSupportedRecord({ id: recordId, v: existing.v });
    if (JSON.stringify(existing) === JSON.stringify(record)) return [...rows];
    if (record.rev < existing.rev || (!sync && record.rev === existing.rev)) {
      throw new SocialStoreError("conflict", `record revision did not advance: ${recordId}`);
    }
  }
  return existing === undefined
    ? [...rows, record]
    : rows.map((row) => id(row) === recordId ? record : row);
}

function tombstone<T extends { readonly id: string; readonly rev: number; readonly v: number }>(
  rows: readonly T[],
  operation: Extract<SocialDelta["operations"][number], { readonly op: "tombstone" }>,
): T[] {
  const record = rows.find((row) => row.id === operation.id);
  if (record === undefined || record.rev !== operation.expected_rev) {
    throw new SocialStoreError("conflict", `record revision changed: ${operation.id}`, operation.id);
  }
  assertSupportedRecord(record);
  if (record.rev === Number.MAX_SAFE_INTEGER) {
    throw new SocialStoreError("corrupt_record", `record revision would overflow: ${operation.id}`, operation.id);
  }
  return rows.map((row) => row.id === operation.id
    ? { ...row, rev: row.rev + 1, updated_at: operation.deleted_at, deleted_at: operation.deleted_at }
    : row);
}

export function applyDelta(
  snapshot: SocialSnapshot,
  delta: SocialDelta,
  deltaSchema: ReturnType<typeof socialDeltaSchema>,
  snapshotSchema: ReturnType<typeof socialSnapshotSchema>,
  mode?: "sync",
): SocialSnapshot {
  const parsed = deltaSchema.parse(delta);
  if (parsed.claim !== null) {
    throw new SocialStoreError("unavailable", "apply does not accept a claimed decision");
  }
  let draft = clone(snapshot);
  for (const operation of parsed.operations) {
    if (operation.op === "upsert") {
      const { record } = operation;
      switch (record.kind) {
        case "social_policy":
          draft = { ...draft, policy: checkedUpsert([draft.policy], record.record, (value) => value.id)[0] };
          break;
        case "pending_request":
          draft = { ...draft, pendingRequests: checkedUpsert(draft.pendingRequests, record.record, (value) => value.id, mode === "sync") };
          break;
        case "outbound_request":
          draft = { ...draft, outboundRequests: checkedUpsert(draft.outboundRequests, record.record, (value) => value.id, mode === "sync") };
          break;
        case "relay_queue_item":
          draft = { ...draft, relayItems: checkedUpsert(draft.relayItems, record.record, (value) => value.id) };
          break;
        case "app_grant":
          draft = { ...draft, appGrants: checkedUpsert(draft.appGrants ?? [], record.record, (value) => value.id) };
          break;
        case "relayed_request":
          draft = { ...draft, relayedRequests: checkedUpsert(draft.relayedRequests, record.record, (value) => value.id) };
          break;
        case "relayed_outcome":
          draft = { ...draft, relayedOutcomes: checkedUpsert(draft.relayedOutcomes, record.record, (value) => value.id) };
          break;
        case "friend_edge":
          draft = {
            ...draft,
            edges: checkedUpsert<FriendEdgeRecord>(
              draft.edges,
              record.record as typeof draft.edges[number],
              (edge) => typeof edge.record_id === "string" ? edge.record_id : edge.id,
              mode === "sync",
            ),
          };
          break;
        case "unknown":
          throw new SocialStoreError("corrupt_record", `unsupported unknown record kind: ${record.recordKind}`);
      }
      continue;
    }

    const kind = typeof operation.record_kind === "string"
      ? operation.record_kind
      : operation.record_kind.unknown;
    switch (kind) {
      case "pending_request": draft = { ...draft, pendingRequests: tombstone(draft.pendingRequests, operation) }; break;
      case "outbound_request": draft = { ...draft, outboundRequests: tombstone(draft.outboundRequests, operation) }; break;
      case "relay_queue_item": draft = { ...draft, relayItems: tombstone(draft.relayItems, operation) }; break;
      case "app_grant": draft = { ...draft, appGrants: tombstone(draft.appGrants ?? [], operation) }; break;
      case "relayed_request": draft = { ...draft, relayedRequests: tombstone(draft.relayedRequests, operation) }; break;
      case "relayed_outcome": draft = { ...draft, relayedOutcomes: tombstone(draft.relayedOutcomes, operation) }; break;
      case "friend_edge": draft = { ...draft, edges: tombstone(draft.edges, operation) }; break;
      case "social_policy": draft = { ...draft, policy: tombstone([draft.policy], operation)[0] }; break;
      default: throw new SocialStoreError("corrupt_record", `unsupported tombstone record kind: ${kind}`);
    }
  }
  const rateWindows = parsed.rateWindows.reduce<SocialSnapshot["rateWindows"]>((windows, window) => {
    const existing = windows.find((candidate) => candidate.peer === window.peer);
    return existing === undefined
      ? [...windows, clone(window)]
      : windows.map((candidate) => candidate.peer === window.peer ? clone(window) : candidate);
  }, draft.rateWindows);
  draft = { ...draft, rateWindows };
  return snapshotSchema.parse(draft);
}
