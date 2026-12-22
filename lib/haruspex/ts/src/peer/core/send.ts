import { MAX_FRIEND_AUTHORITY } from "../../devices/wire.js";
import type { PeerKey } from "../../identity/index.js";
import { decodeFriendzMessage, encodeMessage } from "../../protocol/codec.js";
import { statementBytes } from "../../social/request/origin.js";
import type { WireBody } from "../../social/request/wire.js";
import type { Stream } from "../../transport/ports.js";
import type { CoreContext, Delivery } from "./context.js";
import { dialDevice, targets } from "./devices/dial.js";
import { bindingFor, type FriendProof } from "./proof.js";

export async function send(ctx: CoreContext, to: PeerKey, body: WireBody, explicit = false): Promise<Delivery> {
  const mayDial = () => explicit || ctx.reachability !== "nobody";
  if (!mayDial()) return "failed";
  const decoded = decodeFriendzMessage(body);
  const binding = decoded.kind === "core"
    ? bindingFor(ctx.key, to, decoded.message, ctx.clock.now()) : undefined;
  const { signer } = ctx.options;
  const history = binding !== undefined ? await ctx.devices?.ownHistory() : undefined;
  const set = binding !== undefined ? history?.set : await ctx.devices?.setFor(ctx.key);
  if (ctx.devices && (set ? !set.devices.some(({ key, status }) => key === signer.key && status === "active")
    : signer.key !== ctx.key)) {
    ctx.emergent("device_not_active", "the sending device is not active", to);
    return "failed";
  }
  let proof: FriendProof | undefined;
  if (binding !== undefined) {
    const signature = await signer.sign(statementBytes(binding));
    const ops = history?.ops;
    if (ops && ops.length > MAX_FRIEND_AUTHORITY) {
      ctx.emergent("friend_authority_too_large", "device history is too large to attach to a friend statement", to);
    }
    proof = {
      signature: ctx.devices && signer.key !== ctx.key ? { ...signature, by: signer.key } : signature,
      ...(ops?.length && ops.length <= MAX_FRIEND_AUTHORITY ? { authority: ops } : {}),
    };
  }
  const frame = encodeMessage(decoded.kind === "core" && proof !== undefined
    ? { ...decoded, message: { ...decoded.message, ...proof } } : decoded);

  let delivered = false;
  for (const device of await targets(ctx, to)) {
    if (!mayDial()) break;
    let stream: Stream | undefined;
    try {
      stream = await dialDevice(ctx, to, device);
      if (stream === undefined || !mayDial()) continue;
      if (ctx.deviceExchange) await ctx.deviceExchange.announce(to, device, stream);
      if (!mayDial()) continue;
      await stream.send(frame);
      delivered = true;
    } catch (error) {
      if (!ctx.devices) throw error;
      ctx.emergent("device_send_failed", error instanceof Error ? error.message : String(error), to);
    } finally {
      stream?.close();
    }
  }
  if (delivered) {
    if (ctx.trace.active && binding !== undefined) {
      const what = binding.kind === "incoming_friend_request" ? "friend-request"
        : binding.event.outcome === "accepted" ? "friend-accept" : "friend-reject";
      ctx.trace.emit({ kind: "sent", item: binding.event.request_id, what, to });
    }
    return "direct";
  }
  return binding !== undefined && proof !== undefined && await ctx.relay.handOff(binding, proof) ? "relayed" : "failed";
}
