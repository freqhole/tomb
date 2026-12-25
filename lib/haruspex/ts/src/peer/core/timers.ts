import type { PeerKey } from "../../identity/index.js";
import { REQUEST_DAY_MS } from "../../social/core/limits.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { Cancel } from "../ports.js";
import type { CoreContext, Timers } from "./context.js";
import { scopeFor } from "./ids.js";
import { pruneRequestHistory } from "./limits/retention.js";
import { updateProfile } from "./profile/index.js";

export function createTimers(ctx: CoreContext): Timers {
  let expiry: { at: number; cancel: Cancel } | undefined;
  let statusClear: { at: number; cancel: Cancel } | undefined;
  let cancelRetention: Cancel | undefined;
  let closed = false;

  async function prune(): Promise<void> {
    const snapshot = await ctx.read();
    const peers = [
      ...snapshot.pendingRequests.map((request) => request.from.key),
      ...snapshot.outboundRequests.map((request) => request.to.key),
    ];
    const result = await ctx.service.pruneExpired(
      scopeFor(ctx.key, peers.filter((peer): peer is PeerKey => peer !== null)),
      ctx.clock.now(),
    );
    if (!result.ok) ctx.emergent("prune_failed", ctx.describe(result.error));
    else if (ctx.trace.active) {
      for (const op of result.value.delta.operations) {
        if (op.op === "tombstone" && op.record_kind === "outbound_request") {
          ctx.trace.emit({ kind: "expired", item: op.id });
        }
      }
    }
    await reconcile(true);
  }

  async function reconcile(afterPrune = false): Promise<void> {
    if (closed) return;
    const snapshot = await ctx.read();
    const now = ctx.clock.now();
    const deadlines = [...snapshot.pendingRequests, ...snapshot.outboundRequests]
      .filter((request) => request.status === "pending" && request.deleted_at == null && request.expires_at != null)
      .map((request) => request.expires_at as number);
    const due = deadlines.some((deadline) => deadline <= now);
    const next = deadlines.filter((deadline) => deadline > now).sort((a, b) => a - b)[0];
    if (due && !afterPrune) {
      ctx.track(prune());
    } else if (next !== undefined && expiry?.at !== next) {
      expiry?.cancel();
      expiry = {
        at: next,
        cancel: ctx.clock.schedule(UnixMillisSchema.parse(next), () => { if (!closed) ctx.track(prune()); }),
      };
    } else if (next === undefined) {
      expiry?.cancel();
      expiry = undefined;
    }
  }

  async function retainRequests(): Promise<void> {
    if (closed) return;
    try {
      await pruneRequestHistory(ctx);
    } catch (error) {
      ctx.emergent("request_retention_failed", error instanceof Error ? error.message : String(error));
    } finally {
      if (!closed) cancelRetention = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + REQUEST_DAY_MS),
        () => ctx.track(retainRequests()));
    }
  }

  // the clear is a profile edit like any other, so friends and siblings hear of it the same way.
  function status(): void {
    const at = ctx.status?.clearAt;
    if (closed || statusClear?.at === at) return;
    statusClear?.cancel();
    statusClear = undefined;
    if (at === undefined) return;
    const clear = () => {
      if (!closed && ctx.status?.clearAt === at) ctx.track(updateProfile(ctx, { status: null }));
    };
    if (at <= ctx.clock.now()) {
      statusClear = { at, cancel: () => undefined };
      clear();
    } else {
      statusClear = { at, cancel: ctx.clock.schedule(UnixMillisSchema.parse(at), clear) };
    }
  }

  return {
    reconcile,
    retainRequests,
    status,
    close() {
      closed = true;
      expiry?.cancel();
      cancelRetention?.();
      statusClear?.cancel();
    },
  };
}
