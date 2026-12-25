// schema and upgrade for the social database: opening it creates the object stores, and rows an
// older build stored are upgraded to the current friend edge shape: `group_name` becomes at most
// one tag and the card and last-seen fields start empty. syncable envelopes get empty clocks.

import { normalizeTag } from "../friend/labels.js";

const SOCIAL_DATABASE_VERSION = 5;

/** ordered entries, one row each; the key orders a stream by time and the index finds an id. */
export const ORDERED_STORE = "social_ordered";
export const ORDERED_ID_INDEX = "by_entry_id";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function upgradeEdge(edge: unknown): unknown {
  if (!isObject(edge) || Object.hasOwn(edge, "tags")) return edge;
  const { group_name: group, ...rest } = edge;
  const tag = typeof group === "string" ? normalizeTag(group) : undefined;
  return { ...rest, tags: tag?.ok ? [tag.value] : [], card: null, last_seen_at: null };
}

function upgradeEnvelope(record: unknown): unknown {
  return isObject(record) ? { hlc: "", origin: null, ...record } : record;
}

function upgradeSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(snapshot.edges)) return snapshot;
  return {
    ...snapshot,
    edges: snapshot.edges.map((edge) => upgradeEnvelope(upgradeEdge(edge))),
    pendingRequests: Array.isArray(snapshot.pendingRequests) ? snapshot.pendingRequests.map(upgradeEnvelope) : snapshot.pendingRequests,
    outboundRequests: Array.isArray(snapshot.outboundRequests) ? snapshot.outboundRequests.map(upgradeEnvelope) : snapshot.outboundRequests,
  };
}

/** the row as the current build expects it; the input is not modified. */
export function upgradeSocialSnapshotRow(row: unknown): unknown {
  if (!isObject(row)) return row;
  if (isObject(row.snapshot)) return { ...row, snapshot: upgradeSnapshot(row.snapshot) };
  return upgradeSnapshot(row);
}

export async function openSocialDatabase(databaseName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(databaseName, SOCIAL_DATABASE_VERSION);
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains("social_snapshot")) {
        db.createObjectStore("social_snapshot", { keyPath: "localPeer" });
      }
      if (!db.objectStoreNames.contains("social_claims")) {
        db.createObjectStore("social_claims", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("social_meta")) {
        db.createObjectStore("social_meta", { keyPath: "localPeer" });
      }
      if (!db.objectStoreNames.contains("social_claim_targets")) {
        db.createObjectStore("social_claim_targets", { keyPath: "target" });
      }
      if (!db.objectStoreNames.contains(ORDERED_STORE)) {
        db.createObjectStore(ORDERED_STORE, { keyPath: ["owner", "kind", "stream", "at", "id"] })
          .createIndex(ORDERED_ID_INDEX, ["owner", "kind", "stream", "id"], { unique: true });
      }
      if (event.oldVersion > 0 && event.oldVersion < SOCIAL_DATABASE_VERSION && req.transaction !== null) {
        const rows = req.transaction.objectStore("social_snapshot").openCursor();
        rows.onsuccess = () => {
          const cursor = rows.result;
          if (cursor === null) return;
          cursor.update(upgradeSocialSnapshotRow(cursor.value));
          cursor.continue();
        };
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => fail(req.error ?? new Error("failed to open social database"));
  });
}
