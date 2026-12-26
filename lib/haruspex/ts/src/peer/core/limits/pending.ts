// the pending request list is bounded by the `pendingRequests` limit: past it the oldest unanswered
// requests are ignored (soft-deleted, never answered) and counted as a finding. this is the one limit
// that drops instead of refusing, because the request arrives from the network, not from a command.

import type { PendingRequest } from "../../../social/core/model/codec.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import type { CoreContext } from "../context.js";
import { scopeFor } from "../ids.js";

/** the unanswered requests past the cap, oldest first. */
export function pendingOverflow(requests: readonly PendingRequest[], cap: number): PendingRequest[] {
  const live = requests.filter((request) => request.deleted_at == null && request.status === "pending")
    .sort((a, b) => a.received_at - b.received_at || a.id.localeCompare(b.id));
  return live.slice(0, Math.max(0, live.length - cap));
}

export async function capPending(ctx: CoreContext): Promise<void> {
  const overflow = pendingOverflow((await ctx.read()).pendingRequests, ctx.limits.pendingRequests);
  if (!overflow.length) return;
  const tx = await ctx.store.begin();
  let ignored: readonly PendingRequest[];
  try {
    const { pendingRequests } = await tx.load(scopeFor(ctx.key, overflow.map(({ from }) => from.key), ["pending_request"]));
    const ids = new Set(overflow.map(({ id }) => id));
    ignored = pendingRequests.filter((request) => ids.has(request.id) && request.deleted_at == null && request.status === "pending");
    const now = ctx.clock.now();
    await tx.apply({
      operations: ignored.map((request) => ({
        op: "tombstone" as const, record_kind: "pending_request" as const, id: RecordIdSchema.parse(request.id),
        expected_rev: request.rev, deleted_at: now,
      })),
      claim: null, rateWindows: [], policyTrace: [],
    });
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
  for (const request of ignored) {
    ctx.emergent("pending_requests_full", `the pending request list is full; the oldest request was ignored`, request.from.key, request.id);
  }
}
