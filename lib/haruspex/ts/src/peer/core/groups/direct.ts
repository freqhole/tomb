import type { PeerKey } from "../../../identity/index.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import { groupFailure, type GroupResult } from "../../groups.js";
import type { CoreContext } from "../context.js";
import { dialDevice, targets } from "../devices/dial.js";
import { isFriend } from "../devices/directory.js";
import { decodeWire, encodeWire, hello } from "../relay/session.js";
import { agreesOnGroups, signGroup, type GroupBody } from "./wire.js";

export async function sendGroup(ctx: CoreContext, to: PeerKey, body: GroupBody): Promise<GroupResult> {
  if (!isFriend(liveEdge(await ctx.readSender(to), to)?.status)) {
    return groupFailure("not_a_friend", "group messages may only be sent to an active friend");
  }
  const unreachable = groupFailure("unreachable", "friend not reachable directly");
  if (ctx.reachability === "nobody") return unreachable;
  const frame = encodeWire(await signGroup(ctx.options.signer, to, body));
  let unsupported = false;
  for (const device of await targets(ctx, to)) {
    const stream = await dialDevice(ctx, to, device);
    if (!stream) continue;
    const cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + 10_000), () => stream.close());
    const frames = stream.frames()[Symbol.asyncIterator]();
    try {
      await ctx.deviceExchange?.announce(to, device, stream);
      await stream.send(encodeWire(await hello(ctx, "hello", device)));
      for (let next = await frames.next(); !next.done; next = await frames.next()) {
        const reply = decodeWire(next.value);
        if (reply?.type !== "hello-ok") continue;
        if (!agreesOnGroups(reply.capabilities.features)) {
          unsupported = true;
          break;
        }
        ctx.versions.observe(to, reply.capabilities);
        if (ctx.versions.refusal(to)) {
          unsupported = true;
          break;
        }
        await stream.send(frame);
        return { ok: true };
      }
    } catch (error) {
      ctx.emergent("group_send_failed", error instanceof Error ? error.message : String(error), to);
    } finally {
      cancel();
      stream.close();
      await frames.return?.();
    }
  }
  return unsupported ? groupFailure("unsupported", "friend does not negotiate groups v1") : unreachable;
}
