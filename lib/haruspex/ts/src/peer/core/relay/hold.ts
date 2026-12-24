// holding for others: a relay-put from an authenticated friend becomes a held item. a friend
// statement is verified before it is stored and its author and deadline come from the signed
// statement; any other kind is held opaque under the same friend and cap rules.

import { fromBase64url } from "../../../identity/foundation/base64url.js";
import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { relayItemId } from "../../../relay/id.js";
import type { RelayAck, RelayPut } from "../../../relay/messages.js";
import { liveEdge } from "../../../social/friend/edge.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import type { CoreContext } from "../context.js";
import { isGroupKind } from "../groups/wire.js";
import { FRIEND_OUTCOME_KIND, FRIEND_REQUEST_KIND, readFriendPayload } from "./payload.js";

export async function hold(ctx: CoreContext, from: PeerKey, put: RelayPut): Promise<RelayAck | undefined> {
  const payload = fromBase64url(put.payload) ?? new Uint8Array();
  const id = relayItemId(put.kind, payload);
  const refuse = (reason: NonNullable<RelayAck["reason"]>): RelayAck =>
    ({ type: "haruspex:relay-ack", v: 1, id, result: "refused", reason });
  if (isGroupKind(put.kind)) return refuse("invalid");
  const config = ctx.options.relay;
  const policy = ctx.relayPolicy;
  const target = parsePeerKey(put.target);
  const friend = put.kind === FRIEND_REQUEST_KIND || put.kind === FRIEND_OUTCOME_KIND;
  if (!target.ok) {
    if (!friend) return refuse("invalid");
    ctx.emergent("friend_proof_invalid", "a held friend statement with an invalid target was dropped", from, id);
    return;
  }

  const now = ctx.clock.now();
  let author = from;
  let expiresAt = now + policy.maxTtlMs;
  if (friend) {
    const item = readFriendPayload(put.kind, payload, from, target.peer_key);
    if (item === undefined || await ctx.verifyOrigin(item.signature, item.binding, item.authority) === null) {
      ctx.emergent("friend_proof_invalid", "a held friend statement with invalid proof was dropped", from, id);
      return;
    }
    author = item.binding.event.from;
    const deadline = item.binding.kind === "incoming_friend_request"
      ? item.binding.event.expires_at
      : item.binding.event.request_deadline;
    expiresAt = deadline ?? Number.MAX_SAFE_INTEGER;
  }
  if (config === undefined || policy.holdFor === "nobody") return refuse("policy_off");
  const status = liveEdge(await ctx.read([from]), from)?.status;
  if (status !== "accepted" && status !== "allowed") return refuse("not_a_friend");
  const result = await config.store.put({
    id,
    kind: put.kind,
    target: target.peer_key,
    from: author,
    payload,
    expiresAt: expiresAt as UnixMillis,
    handedBy: from,
    receivedAt: now,
  }, policy);
  if (ctx.trace.active && result.kind === "stored") {
    ctx.trace.emit({ kind: "held", item: id, target: target.peer_key, from });
  }
  return result.kind === "refused"
    ? refuse(result.reason)
    : { type: "haruspex:relay-ack", v: 1, id, result: result.kind };
}
