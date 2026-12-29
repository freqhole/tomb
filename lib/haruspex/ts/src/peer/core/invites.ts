import { logger } from "../../log.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { Stream } from "../../transport/ports.js";
import { parseInviteInput, parseInviteResult, type InviteInput, type InviteResult } from "../invites.js";
import { acceptAppAccess } from "./app-access.js";
import type { CoreContext } from "./context.js";
import { dialIdentity } from "./devices/dial.js";
import { decodeWire, encodeWire } from "./relay/session.js";

const log = logger("peer.invites");

export async function exchangeInvite(ctx: CoreContext, input: InviteInput, op: "inspect" | "redeem"): Promise<InviteResult> {
  const { authority, resource, code } = parseInviteInput(input);
  const reachable = () => ctx.reachability !== "nobody";
  if (authority === ctx.key) throw new Error("invalid invite request");
  if (!reachable() ||
      (ctx.devices && !(await ctx.devices.active(ctx.key)).includes(ctx.options.transport.self))) {
    return { status: "unreachable" };
  }
  let stream: Stream | undefined;
  let expired = false;
  let cancel = () => {};
  const timeout = new Promise<InviteResult>((resolve) => {
    cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + 5_000), () => {
      expired = true;
      stream?.close();
      resolve({ status: "unreachable" });
    });
  });
  const requestId = ctx.ids.next("invite");
  async function direct(): Promise<InviteResult> {
    const opened = await dialIdentity(ctx, authority);
    if (!opened) return { status: "unreachable" };
    stream = opened.stream;
    if (expired) {
      stream.close();
      return { status: "unreachable" };
    }
    await ctx.deviceExchange?.announce(authority, opened.device, stream);
    if (!reachable()) return { status: "unreachable" };
    await stream.send(encodeWire({ type: "invite-request", v: 1, requestId, op, resourceId: resource, code }));
    for await (const frame of stream.frames()) {
      if (expired || !reachable() || !ctx.inboundBudget.allow(opened.device)) break;
      const reply = decodeWire(frame);
      if (reply?.type !== "invite-reply" || reply.requestId !== requestId || reply.resourceId !== resource) continue;
      return parseInviteResult(reply);
    }
    return { status: "unreachable" };
  }
  let answer: InviteResult;
  try {
    // JOIN-OUTBOX: direct-only. the opened invite (including relay holding hints) stays with the caller.
    answer = await Promise.race([direct(), timeout]);
  } catch {
    log.warn("exchange-failed", "invite exchange failed");
    throw new Error("invite exchange failed");
  } finally {
    cancel();
    stream?.close();
  }
  if (op === "redeem" && answer.status === "joined") await acceptAppAccess(ctx, resource, authority);
  return answer;
}
