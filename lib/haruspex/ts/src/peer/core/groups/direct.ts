import type { PeerKey } from "../../../identity/index.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import { groupFailure, type GroupResult } from "../../groups.js";
import type { CoreContext } from "../context.js";
import { dialDevice, targets } from "../devices/dial.js";
import { isFriend } from "../devices/directory.js";
import { decodeWire, encodeWire, hello } from "../relay/session.js";
import { agreedGroups, GROUP_FEATURES, groupBodyFor, signGroup, type GroupBody } from "./wire.js";

type Delivery = "sent" | "unsupported" | "missed";

/**
 * sends one group message to every active device of `to`, or only to `device` when it is still one
 * of them. it is delivered once every device took it or refused the version; a device that was not
 * reached makes it `unreachable`, so the caller retries and the receivers ignore the repeat.
 */
export async function sendGroup(ctx: CoreContext, to: PeerKey, body: GroupBody, device?: PeerKey): Promise<GroupResult> {
  if (!isFriend(liveEdge(await ctx.readSender(to), to)?.status)) {
    return groupFailure("not_a_friend", "group messages may only be sent to an active friend");
  }
  const unreachable = groupFailure("unreachable", "friend not reachable directly");
  if (ctx.reachability === "nobody") return unreachable;
  const active = await targets(ctx, to);
  const devices = device !== undefined && active.includes(device) ? [device] : active;
  const results: Delivery[] = [];
  for (const target of devices) results.push(await deliver(ctx, to, target, body));
  if (results.includes("missed") || results.length === 0) return unreachable;
  return results.includes("sent") ? { ok: true } : groupFailure("unsupported", "friend does not negotiate groups v1");
}

async function deliver(ctx: CoreContext, to: PeerKey, device: PeerKey, body: GroupBody): Promise<Delivery> {
  const stream = await dialDevice(ctx, to, device);
  if (!stream) return "missed";
  const cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + 10_000), () => stream.close());
  const frames = stream.frames()[Symbol.asyncIterator]();
  try {
    await ctx.deviceExchange?.announce(to, device, stream);
    const opening = await hello(ctx, "hello", device);
    let offered: number = GROUP_FEATURES.groups;
    await stream.send(encodeWire(opening));
    for (let next = await frames.next(); !next.done; next = await frames.next()) {
      const reply = decodeWire(next.value);
      if (reply?.type !== "hello-ok") continue;
      const agreed = agreedGroups(reply.capabilities.features);
      if (agreed === undefined) return "unsupported";
      ctx.versions.observe(to, reply.capabilities);
      if (ctx.versions.refusal(to)) return "unsupported";
      const version = Math.min(offered, agreed);
      // older Rust receivers require an exact feature match on the inbound hello.
      if (version < offered) {
        offered = version;
        await stream.send(encodeWire({
          ...opening, capabilities: { ...opening.capabilities, features: { ...opening.capabilities.features, groups: version } },
        }));
        continue;
      }
      await stream.send(encodeWire(await signGroup(ctx.options.signer, to, groupBodyFor(body, version))));
      return "sent";
    }
  } catch (error) {
    ctx.emergent("group_send_failed", error instanceof Error ? error.message : String(error), to);
  } finally {
    cancel();
    stream.close();
    await frames.return?.();
  }
  return "missed";
}
