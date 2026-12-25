// decisions that change what we keep about a friend: the local alias and tags, the card the
// friend sent about itself, and when we last heard from it. all are claimless and idempotent by
// the edge state, never create an edge, and only touch a live one.

import type { PeerKey } from "../../identity/index.js";
import type { FriendEdgeRecord } from "../../record/friend-edge.js";
import type { Decision, Result, SocialError, SocialSnapshot } from "../core/contracts.js";
import { claimlessDecision, invalidRecord, nextRevision } from "../core/decide-shared.js";
import { liveEdge } from "./edge.js";
import { SOCIAL_LIMIT_BOUNDS } from "../core/limits.js";
import {
  normalizeAlias,
  normalizeContactCard,
  normalizeTag,
  type ContactCardInput,
} from "./labels.js";
import type { UnixMillis } from "../core/primitives.js";

/** a heartbeat is recorded as last seen at most this often per friend, to avoid write storms. */
export const LAST_SEEN_MIN_GAP_MS = 60_000;

export type FriendLabelCommand =
  | { readonly kind: "set_alias"; readonly peer: PeerKey; readonly value: string | null }
  | { readonly kind: "add_tag"; readonly peer: PeerKey; readonly tag: string }
  | { readonly kind: "remove_tag"; readonly peer: PeerKey; readonly tag: string };

export type ContactCardEvent = {
  readonly peer: PeerKey;
  /** true only when the transport proved the sender's key; a relayed or claimed card is not. */
  readonly authenticated: boolean;
} & ({ readonly card: ContactCardInput } | { readonly avatar: string | null; readonly name: string });

export interface LastSeenEvent {
  readonly peer: PeerKey;
}

function isFriend(edge: FriendEdgeRecord | undefined): edge is FriendEdgeRecord {
  return edge !== undefined && (edge.status === "accepted" || edge.status === "allowed");
}

function updated(
  edge: FriendEdgeRecord,
  changes: Partial<FriendEdgeRecord>,
  now: UnixMillis,
): Result<Decision, SocialError> {
  const rev = nextRevision(edge.rev, "friend edge revision");
  if (!rev.ok) return rev;
  const record: FriendEdgeRecord = { ...edge, ...changes, rev: rev.value, updated_at: now };
  return {
    ok: true,
    value: claimlessDecision([{ op: "upsert", record: { kind: "friend_edge", record } }]),
  };
}

/**
 * sets or clears the alias, adds a tag or removes one. the value is checked first, so an
 * invalid one is refused even when there is no edge; with no live edge nothing happens. a
 * blocked edge may carry a label as well.
 */
export function decideFriendLabel(
  snapshot: SocialSnapshot,
  command: FriendLabelCommand,
  now: UnixMillis,
): Result<Decision, SocialError> {
  const noChange: Result<Decision, SocialError> = { ok: true, value: claimlessDecision() };
  if (command.kind === "set_alias") {
    const alias = normalizeAlias(command.value);
    if (!alias.ok) return invalidRecord("alias", "alias must be at most 64 characters without control characters");
    const edge = liveEdge(snapshot, command.peer);
    if (edge === undefined || edge.alias === alias.value) return noChange;
    return updated(edge, { alias: alias.value }, now);
  }
  if (command.kind === "add_tag") {
    const tag = normalizeTag(command.tag);
    if (!tag.ok) return invalidRecord("tag", "a tag is 1 to 32 characters without control characters");
    const edge = liveEdge(snapshot, command.peer);
    if (edge === undefined || edge.tags.includes(tag.value)) return noChange;
    const { max } = SOCIAL_LIMIT_BOUNDS.tagsPerFriend;
    if (edge.tags.length >= max) return invalidRecord("tags", `a friend has at most ${max} tags`);
    return updated(edge, { tags: [...edge.tags, tag.value] }, now);
  }
  const edge = liveEdge(snapshot, command.peer);
  const wanted = normalizeTag(command.tag);
  // a tag that is not valid cannot be stored, so there is nothing to remove.
  if (edge === undefined || !wanted.ok || !edge.tags.includes(wanted.value)) return noChange;
  return updated(edge, { tags: edge.tags.filter((tag) => tag !== wanted.value) }, now);
}

/**
 * stores the card an authenticated, non-blocked friend sent about itself. a stranger, a
 * removed or blocked peer, an unauthenticated sender and an invalid card never change what is stored.
 */
export function decideContactCard(
  snapshot: SocialSnapshot,
  event: ContactCardEvent,
  now: UnixMillis,
): Result<Decision, SocialError> {
  const edge = liveEdge(snapshot, event.peer);
  if (!event.authenticated || !isFriend(edge)) return { ok: true, value: claimlessDecision() };
  const card = normalizeContactCard("card" in event
    ? { ...event.card, avatar: event.card.avatar === undefined ? edge.card?.avatar : event.card.avatar }
    : { ...(edge.card ?? { name: event.name, bio: null, accent: null }), avatar: event.avatar });
  const same = card !== null && edge.card !== null && card.name === edge.card.name &&
    card.bio === edge.card.bio && card.avatar === edge.card.avatar && card.accent === edge.card.accent;
  if (card === null || same) return { ok: true, value: claimlessDecision() };
  return updated(edge, { card }, now);
}

/** records `now` as the friend's last-seen time, at most once per minute. */
export function decideLastSeen(
  snapshot: SocialSnapshot,
  event: LastSeenEvent,
  now: UnixMillis,
): Result<Decision, SocialError> {
  const edge = liveEdge(snapshot, event.peer);
  if (!isFriend(edge)) return { ok: true, value: claimlessDecision() };
  if (edge.last_seen_at !== null && now - edge.last_seen_at < LAST_SEEN_MIN_GAP_MS) {
    return { ok: true, value: claimlessDecision() };
  }
  return updated(edge, { last_seen_at: now }, now);
}
