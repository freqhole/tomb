import type { DeltaOperation } from "../../../social/core/contracts.js";
import { REQUEST_DAY_MS } from "../../../social/core/limits.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import type { CoreContext } from "../context.js";

/** retention is separate from the signed deadline of an unresolved request. */
export async function pruneRequestHistory(ctx: CoreContext): Promise<void> {
  const tx = await ctx.store.begin();
  const now = ctx.clock.now();
  const since = now - ctx.limits.resolvedRequestRetentionDays * REQUEST_DAY_MS;
  try {
    const { pendingRequests, outboundRequests } = await tx.load(ctx.syncStore.scope, "sync");
    const operations: DeltaOperation[] = [];
    for (const [kind, requests] of [["pending_request", pendingRequests], ["outbound_request", outboundRequests]] as const) {
      for (const request of requests) {
        if (request.deleted_at != null || request.updated_at > since ||
            !["accepted", "accepted-pending-ack", "rejected", "ignored"].includes(request.status)) continue;
        operations.push({
          op: "tombstone", record_kind: kind, id: RecordIdSchema.parse(request.id),
          expected_rev: request.rev, deleted_at: now,
        });
      }
    }
    if (operations.length) {
      await tx.apply({ operations, claim: null, policyTrace: [], rateWindows: [] });
      await tx.commit();
    } else await tx.rollback();
  } catch (error) {
    await tx.rollback();
    throw error;
  }
  const markers = await ctx.syncStore.pruneIgnored(now - ctx.limits.ignoredIdentityRetentionDays * REQUEST_DAY_MS, now);
  if (ctx.sync && markers.length) ctx.track(ctx.sync.push(markers));
}
