// the store-facing entry points for what we keep about a friend: alias, tags, the friend's own
// card and the last-seen time. each is one authorized transaction over a claimless decision.

import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import type { ExtRegistry } from "../../record/ext_registry.js";
import { createExtRegistry } from "../../record/ext_registry.js";
import {
  SocialScopeSchema,
  type Decision,
  type Result,
  type SocialError,
  type SocialScope,
  type SocialSnapshot,
  type SocialStore,
} from "../core/contracts.js";
import { claimlessDecision } from "../core/decide-shared.js";
import { upsertEdge } from "./edge.js";
import {
  decideContactCard,
  decideFriendLabel,
  decideLastSeen,
  type ContactCardEvent,
} from "./decide.js";
import { invalidRecord } from "../core/decide-shared.js";
import { defaultPolicyBounds, type PolicyBounds } from "../policy/validate.js";
import { UnixMillisSchema, type UnixMillis } from "../core/primitives.js";
import type { Caller } from "../access/scope.js";
import { applyLocalDecision } from "../service/support.js";

export interface FriendEdgeServiceOptions {
  readonly store: SocialStore;
  readonly caller: Caller;
  readonly policyBounds?: PolicyBounds;
  readonly registry?: ExtRegistry;
}

const REQUIRED_KINDS = ["social_policy", "app_grant", "friend_edge"] as const;

export class FriendEdgeService {
  private readonly bounds: PolicyBounds;
  private readonly registry: ExtRegistry;

  constructor(private readonly options: FriendEdgeServiceOptions) {
    this.bounds = options.policyBounds ?? defaultPolicyBounds();
    this.registry = options.registry ?? createExtRegistry();
  }

  /** sets the local alias; null or a blank value clears it. */
  setAlias(peer: PeerKey, value: string | null, scope: SocialScope, now: UnixMillis) {
    return this.run(peer, scope, now, (snapshot) =>
      decideFriendLabel(snapshot, { kind: "set_alias", peer, value }, now));
  }

  addTag(peer: PeerKey, tag: string, scope: SocialScope, now: UnixMillis) {
    return this.run(peer, scope, now, (snapshot) =>
      decideFriendLabel(snapshot, { kind: "add_tag", peer, tag }, now));
  }

  removeTag(peer: PeerKey, tag: string, scope: SocialScope, now: UnixMillis) {
    return this.run(peer, scope, now, (snapshot) =>
      decideFriendLabel(snapshot, { kind: "remove_tag", peer, tag }, now));
  }

  /** stores a card from a friend; `event.authenticated` must come from the transport, not the message. */
  storeContactCard(event: ContactCardEvent, scope: SocialScope, now: UnixMillis) {
    return this.run(event.peer, scope, now, (snapshot) => decideContactCard(snapshot, event, now));
  }

  /** records that a heartbeat from the friend was accepted now (stored at most once a minute). */
  recordLastSeen(peer: PeerKey, scope: SocialScope, now: UnixMillis) {
    return this.run(peer, scope, now, (snapshot) => decideLastSeen(snapshot, { peer }, now));
  }

  /** creates a local friend edge after a verified recovery confirmation, without sending a request. */
  restoreConfirmed(peer: PeerKey, newId: string, scope: SocialScope, now: UnixMillis) {
    return this.run(peer, scope, now, (snapshot) => {
      const existing = snapshot.edges.find((edge) => edge.peer_key === peer);
      if (existing && (existing.deleted_at !== null || existing.status === "blocked")) {
        return { ok: true, value: claimlessDecision() };
      }
      const operations = upsertEdge(snapshot, peer, "accepted", "outbound", now, newId);
      return operations.ok ? { ok: true, value: claimlessDecision(operations.value) } : operations;
    });
  }

  private async run(
    peerInput: PeerKey,
    scopeInput: SocialScope,
    nowInput: UnixMillis,
    decide: (snapshot: SocialSnapshot) => Result<Decision, SocialError>,
  ): Promise<Result<Decision, SocialError>> {
    let scope: SocialScope;
    let now: UnixMillis;
    try {
      scope = SocialScopeSchema.parse(scopeInput);
      now = UnixMillisSchema.parse(nowInput);
    } catch (error) {
      return invalidRecord(
        "social service input",
        error instanceof Error ? error.message : "invalid social service input",
      );
    }
    const peer = parsePeerKey(peerInput);
    if (!peer.ok) return invalidRecord("peer", "invalid peer");
    if (!scope.peers.includes(peer.peer_key)) return invalidRecord("scope.peers", "scope must include the peer");
    const kinds = new Set(scope.recordKinds.map((kind) => typeof kind === "string" ? kind : kind.unknown));
    if (!REQUIRED_KINDS.every((kind) => kinds.has(kind))) {
      return invalidRecord("scope.record_kinds", "scope omits records required for the edge");
    }
    return applyLocalDecision(
      this.options.store,
      this.options.caller,
      this.bounds,
      this.registry,
      scope,
      now,
      decide,
    );
  }
}
