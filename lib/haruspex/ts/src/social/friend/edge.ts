import type { PeerKey } from "../../identity/index.js";
import type { FriendEdgeRecord } from "../../record/friend-edge.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import type { ContactProfile } from "../profile/contact-profile.js";
import type { DeltaOperation, Result, SocialError, SocialSnapshot } from "../core/contracts.js";
import { invalidRecord, nextRevision } from "../core/decide-shared.js";
import { UnixMillisSchema, type UnixMillis } from "../core/primitives.js";

/** an edge that has not been removed; removed edges stay as tombstones so a later friendship reuses the record. */
export function liveEdge(snapshot: SocialSnapshot, peer: PeerKey): FriendEdgeRecord | undefined {
  return snapshot.edges.find((edge) => edge.peer_key === peer && edge.deleted_at == null);
}

function anyEdge(snapshot: SocialSnapshot, peer: PeerKey): FriendEdgeRecord | undefined {
  return liveEdge(snapshot, peer) ?? snapshot.edges.find((edge) => edge.peer_key === peer);
}

type EdgeStatus = "accepted" | "blocked";

/**
 * creates or updates the single edge for a peer. an existing record keeps its id, alias and
 * tags and gets rev + 1; a new record needs `newId` from the host. returns no operation
 * when the live edge already says what is wanted. `card` is stored on a new or revived edge
 * only when the caller got it from the authenticated friend.
 */
export function upsertEdge(
  snapshot: SocialSnapshot,
  peer: PeerKey,
  status: EdgeStatus,
  direction: "outbound" | "inbound",
  now: UnixMillis,
  newId: string | undefined,
  card: ContactProfile | null = null,
): Result<readonly DeltaOperation[], SocialError> {
  const existing = anyEdge(snapshot, peer);
  const live = existing?.deleted_at == null ? existing : undefined;
  // an allowed friend is already trusted more than an accepted one; never downgrade it.
  if (live !== undefined && (live.status === status ||
      (status === "accepted" && live.status === "allowed"))) {
    return { ok: true, value: [] };
  }
  let record: FriendEdgeRecord;
  if (existing === undefined) {
    if (newId === undefined) return invalidRecord("decision_ids.values", "missing friend edge id");
    record = friendEdgeSchema().parse({
      id: newId,
      rev: 0,
      updated_at: UnixMillisSchema.parse(now),
      deleted_at: null,
      v: 1,
      peer_key: peer,
      peer_key_status: "resolved",
      iroh_node_id: null,
      status,
      direction,
      alias: null,
      tags: [],
      card,
      last_seen_at: null,
      created_at: now,
      ext: {},
    });
  } else {
    const rev = nextRevision(existing.rev, "friend edge revision");
    if (!rev.ok) return rev;
    record = {
      ...existing, rev: rev.value, updated_at: now, deleted_at: null, status, direction,
      card: card ?? existing.card,
    };
  }
  return { ok: true, value: [{ op: "upsert", record: { kind: "friend_edge", record } }] };
}

/** removal keeps the record with deleted_at set; every social adapter can upsert it, none has to special-case it. */
export function removeEdge(
  snapshot: SocialSnapshot,
  peer: PeerKey,
  now: UnixMillis,
): Result<readonly DeltaOperation[], SocialError> {
  const live = liveEdge(snapshot, peer);
  if (live === undefined) return { ok: true, value: [] };
  const rev = nextRevision(live.rev, "friend edge revision");
  if (!rev.ok) return rev;
  return {
    ok: true,
    value: [{
      op: "upsert",
      record: {
        kind: "friend_edge",
        record: { ...live, rev: rev.value, updated_at: now, deleted_at: now },
      },
    }],
  };
}
