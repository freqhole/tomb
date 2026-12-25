// how much of each limited collection this peer holds. the same counts gate the commands and fill
// `snapshot.limits.current`, so what the ui shows is what the next command is checked against.

import type { SocialSnapshot } from "../../../social/core/contracts.js";
import type { SocialLimitCounts } from "../../../social/core/limits.js";
import type { GroupPort } from "../../groups.js";
import { isFriend } from "../devices/directory.js";

type Groups = Awaited<ReturnType<GroupPort["read"]>>;

export function countLimits(
  snapshot: Pick<SocialSnapshot, "edges" | "pendingRequests">,
  groups?: Groups,
): SocialLimitCounts {
  const edges = snapshot.edges.filter((edge) => edge.deleted_at == null);
  return {
    friends: edges.filter((edge) => isFriend(edge.status)).length,
    groups: groups ? groups.owned.length + groups.memberOf.length : 0,
    pendingInvites: groups ? pendingInvites(groups) : 0,
    pendingRequests: snapshot.pendingRequests
      .filter((request) => request.deleted_at == null && request.status === "pending").length,
    tags: new Set(edges.flatMap((edge) => edge.tags)).size,
  };
}

/** invitations received plus invitations sent from owned groups and not yet answered. */
export function pendingInvites({ owned, invites }: Pick<Groups, "owned" | "invites">): number {
  return invites.length + owned.reduce((count, { body }) => count + body.pending.length, 0);
}
