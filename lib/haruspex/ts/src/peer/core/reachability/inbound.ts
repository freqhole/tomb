import type { PeerKey } from "../../../identity/index.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { decideReachability } from "../../../social/profile/reachability.js";
import type { CoreContext } from "../context.js";
import { frameClass } from "./frame.js";

export async function admitFrame(ctx: CoreContext, from: PeerKey, frame: Uint8Array) {
  const budget = ctx.inboundBudget;
  if (!budget.allow(from)) {
    budget.drop(from, "unclassified");
    return;
  }
  const kind = frameClass(frame);
  let decision: ReturnType<typeof decideReachability> = "drop";
  if (ctx.reachability !== "nobody") {
    const snapshot = await ctx.readSender(from, kind === "friend_outcome");
    const status = liveEdge(snapshot, from)?.status;
    const pending = snapshot.outboundRequests.some((request) =>
      request.to.key === from && request.status === "pending" && request.deleted_at == null &&
      (request.expires_at == null || request.expires_at > ctx.clock.now()));
    decision = decideReachability(ctx.reachability, status ?? "none", kind, pending);
  }
  if (decision === "drop") {
    budget.drop(from, kind);
    return;
  }
  return { kind, silent: decision === "process_silently" };
}
