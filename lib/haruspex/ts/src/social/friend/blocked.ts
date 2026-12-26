// the blocked list: a bounded, paged read over a snapshot. blocked time is when the edge last
// changed, which is when it became blocked; newest first, ties broken by peer key.

import type { PeerKey } from "../../identity/index.js";
import type { SocialSnapshot } from "../core/contracts.js";

export const DEFAULT_BLOCKED_LIMIT = 50;
export const MAX_BLOCKED_LIMIT = 200;

export interface BlockedPeer {
  readonly peer: PeerKey;
  readonly blockedAt: number;
  readonly alias: string | null;
}

/** the position of a listed peer; `after` continues strictly beyond it. */
export interface BlockedCursor {
  readonly blockedAt: number;
  readonly peer: PeerKey;
}

export interface BlockedQuery {
  /** page size, kept between 1 and `MAX_BLOCKED_LIMIT`; `DEFAULT_BLOCKED_LIMIT` when absent. */
  readonly limit?: number;
  readonly after?: BlockedCursor;
}

export interface BlockedPage {
  readonly items: readonly BlockedPeer[];
  /** the cursor of the last item when more remain, otherwise null. */
  readonly next: BlockedCursor | null;
}

function before(left: BlockedCursor, right: BlockedCursor): boolean {
  if (left.blockedAt !== right.blockedAt) return left.blockedAt > right.blockedAt;
  return left.peer < right.peer;
}

function pageSize(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_BLOCKED_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_BLOCKED_LIMIT);
}

export function listBlocked(snapshot: SocialSnapshot, query: BlockedQuery = {}): BlockedPage {
  const after = query.after;
  const sorted = snapshot.edges
    .flatMap((edge): BlockedPeer[] =>
      edge.deleted_at == null && edge.status === "blocked" && edge.peer_key !== null
        ? [{ peer: edge.peer_key, blockedAt: edge.updated_at, alias: edge.alias ?? null }]
        : []
    )
    .filter((item) => after === undefined || before(after, item))
    .sort((left, right) => before(left, right) ? -1 : before(right, left) ? 1 : 0);
  const items = sorted.slice(0, pageSize(query.limit));
  const last = items[items.length - 1];
  return {
    items,
    next: last !== undefined && sorted.length > items.length
      ? { blockedAt: last.blockedAt, peer: last.peer }
      : null,
  };
}
