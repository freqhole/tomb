import type { PeerKey } from "../../../identity/index.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { decideReachability, type MessageClass } from "../../../social/profile/reachability.js";
import type { CoreContext } from "../context.js";

export async function admitFrame(
  ctx: CoreContext, device: PeerKey, from: PeerKey, kind: MessageClass,
  bootstrap?: "proved_payload" | "unproved",
) {
  let decision: ReturnType<typeof decideReachability> = "drop";
  if (ctx.reachability === "friends" && bootstrap !== undefined) {
    if (bootstrap === "proved_payload") {
      ctx.inboundBudget.drop(device, kind);
      return { silent: true, quiet: true };
    }
  } else {
    decision = await reachabilityFor(ctx, from, kind);
  }
  if (decision === "drop") {
    if (kind !== "hello") ctx.inboundBudget.drop(device, kind);
    return;
  }
  return { silent: decision === "process_silently", quiet: false };
}

export async function reachabilityFor(ctx: CoreContext, from: PeerKey, kind: MessageClass) {
  if (ctx.reachability === "nobody") return "drop";
  const snapshot = await ctx.readSender(from, kind === "friend_outcome");
  const status = liveEdge(snapshot, from)?.status;
  const pending = snapshot.outboundRequests.some((request) =>
    request.to.key === from && request.status === "pending" && request.deleted_at == null &&
    (request.expires_at == null || request.expires_at > ctx.clock.now()));
  return decideReachability(ctx.reachability, status ?? "none", kind, pending);
}
