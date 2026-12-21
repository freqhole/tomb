// upgrades what an older build stored in the social database to the current friend edge shape:
// `group_name` becomes at most one tag and the card and last-seen fields start empty. rows that
// are not snapshots (opaque storage rows) have no edges and pass through unchanged.

import { normalizeTag } from "../friend/labels.js";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function upgradeEdge(edge: unknown): unknown {
  if (!isObject(edge) || Object.hasOwn(edge, "tags")) return edge;
  const { group_name: group, ...rest } = edge;
  const tag = typeof group === "string" ? normalizeTag(group) : undefined;
  return { ...rest, tags: tag?.ok ? [tag.value] : [], card: null, last_seen_at: null };
}

function upgradeSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(snapshot.edges)) return snapshot;
  return { ...snapshot, edges: snapshot.edges.map(upgradeEdge) };
}

/** the row as the current build expects it; the input is not modified. */
export function upgradeSocialSnapshotRow(row: unknown): unknown {
  if (!isObject(row)) return row;
  if (isObject(row.snapshot)) return { ...row, snapshot: upgradeSnapshot(row.snapshot) };
  return upgradeSnapshot(row);
}
