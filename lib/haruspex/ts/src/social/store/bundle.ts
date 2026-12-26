// the social part of a device link bundle: friend edges and the social policy, exported from one
// device's store and imported into another's through the same revision-checked upserts the engine
// uses. ids and revisions are kept, so a later sync sees the same records.

import type { PeerKey } from "../../identity/index.js";
import type { FriendEdgeRecord } from "../../record/friend-edge.js";
import {
  socialRecordSchema,
  type DeltaOperation,
  type SocialScope,
  type SocialStore,
} from "../core/contracts.js";
import type { SocialPolicy } from "../policy/types.js";

export interface SocialBundle {
  readonly friendEdges: readonly FriendEdgeRecord[];
  readonly settings: SocialPolicy | null;
}

export interface SocialBundleImport {
  readonly imported: number;
  /** records that failed validation or are not newer than what the store holds. */
  readonly skipped: number;
}

/** the edges with the scope's peers, and the policy; the caller decides which peers it knows. */
export async function exportSocialBundle(store: SocialStore, scope: SocialScope): Promise<SocialBundle> {
  const tx = await store.begin();
  try {
    const snapshot = await tx.load({ ...scope, recordKinds: ["friend_edge", "social_policy"] });
    return { friendEdges: snapshot.edges, settings: snapshot.policy };
  } finally {
    await tx.rollback();
  }
}

/** validates every record and skips the ones that fail instead of failing the whole import. */
export async function importSocialBundle(
  store: SocialStore, bundle: { readonly friendEdges: readonly unknown[]; readonly settings: unknown }, localPeer: PeerKey,
): Promise<SocialBundleImport> {
  const schema = socialRecordSchema();
  const edges: FriendEdgeRecord[] = [];
  let skipped = 0;
  for (const record of bundle.friendEdges) {
    const parsed = schema.safeParse({ kind: "friend_edge", record });
    if (parsed.success && parsed.data.kind === "friend_edge") edges.push(parsed.data.record);
    else skipped++;
  }
  const policy = bundle.settings === null ? undefined : schema.safeParse({ kind: "social_policy", record: bundle.settings });
  if (policy?.success === false) skipped++;

  const peers = [...new Set(edges.flatMap((edge) => edge.peer_key === null ? [] : [edge.peer_key]))];
  const tx = await store.begin();
  try {
    const held = await tx.load({ localPeer, peers: [...peers, localPeer], recordKinds: ["friend_edge", "social_policy"], groupIds: [] });
    const revs = new Map(held.edges.map((edge) => [edge.id, edge.rev]));
    const operations: DeltaOperation[] = [];
    for (const edge of edges) {
      if (edge.peer_key === null || edge.peer_key === localPeer || (revs.get(edge.id) ?? -1) >= edge.rev) skipped++;
      else operations.push({ op: "upsert", record: { kind: "friend_edge", record: edge } });
    }
    if (policy?.success && policy.data.kind === "social_policy") {
      if (policy.data.record.id === held.policy.id && policy.data.record.rev > held.policy.rev) {
        operations.push({ op: "upsert", record: policy.data });
      } else if (JSON.stringify(policy.data.record) !== JSON.stringify(held.policy)) skipped++;
    }
    await tx.apply({ operations, claim: null, rateWindows: [], policyTrace: [] });
    await tx.commit();
    return { imported: operations.length, skipped };
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}
