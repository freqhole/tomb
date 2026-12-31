import { MAX_FRIEND_AUTHORITY } from "../../devices/schema.js";
import { logger } from "../../log.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { Stream } from "../../transport/ports.js";
import { parseInviteInput, parseInviteResult, type InviteInput, type InviteResult } from "../invites.js";
import { REQUEST_PROFILE_KEY, type ContactProfile } from "../../social/profile/contact-profile.js";
import { admissionUsable, signIntent, withIntent } from "./admission.js";
import { acceptAppAccess } from "./app-access.js";
import type { CoreContext } from "./context.js";
import { dialIdentity } from "./devices/dial.js";
import { requestProfile } from "./profile/index.js";
import { decodeWire, encodeWire } from "./relay/session.js";

const log = logger("peer.invites");

export async function appRequestProof(ctx: CoreContext) {
  const ops = (await ctx.devices?.ownHistory())?.ops;
  return ops?.length && ops.length <= MAX_FRIEND_AUTHORITY ? ops : undefined;
}

export async function exchangeInvite(ctx: CoreContext, input: InviteInput, op: "inspect" | "redeem"): Promise<InviteResult> {
  const { authority, resource, code, admission } = parseInviteInput(input);
  const reachable = () => ctx.reachability !== "nobody";
  if (authority === ctx.key ||
      !await admissionUsable(admission, { endpoint: authority, app: resource }, ctx.clock.now())) {
    throw new Error("invalid invite request");
  }
  if (!reachable() ||
      (ctx.devices && !(await ctx.devices.active(ctx.key)).includes(ctx.options.transport.self))) {
    return { status: "unreachable" };
  }
  let stream: Stream | undefined;
  let expired = false;
  let cancel = () => {};
  let unsubscribe: (() => void) | undefined;
  const { transport } = ctx.options;
  // a lazily started transport says "connecting" until its node is up, and a dial before then fails at once.
  const started = transport.status?.() === "connecting"
    ? new Promise<void>((resolve) => {
      unsubscribe = transport.subscribeStatus?.((status) => { if (status !== "connecting") resolve(); });
      if (!unsubscribe) resolve();
    })
    : undefined;
  const timeout = new Promise<InviteResult>((resolve) => {
    cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + 5_000), () => {
      expired = true;
      stream?.close();
      resolve({ status: "unreachable" });
    });
  });
  const requestId = ctx.ids.next("invite");
  async function redeemExt() {
    const profile = await requestProfile(ctx, authority);
    const card = profile?.[REQUEST_PROFILE_KEY] as ContactProfile | undefined;
    return withIntent(profile, await signIntent(ctx.key, ctx.options.signer, ctx.clock.now(), {
      id: requestId, authority, app: resource, op: "redeem", code, card, message: "",
    }));
  }
  async function direct(): Promise<InviteResult> {
    await started;
    if (expired) return { status: "unreachable" };
    const opened = await dialIdentity(ctx, authority);
    if (!opened) return { status: "unreachable" };
    stream = opened.stream;
    if (expired) {
      stream.close();
      return { status: "unreachable" };
    }
    const ext = op === "redeem" ? await redeemExt() : undefined;
    if (op === "redeem") await ctx.deviceExchange?.announce(authority, opened.device, stream);
    if (!reachable()) return { status: "unreachable" };
    await stream.send(encodeWire({
      type: "invite-request", v: 1, requestId, op, resourceId: resource, code,
      authority: op === "redeem" ? await appRequestProof(ctx) : undefined,
      ext,
    }));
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
    unsubscribe?.();
    stream?.close();
  }
  if (op === "redeem" && answer.status === "joined") await acceptAppAccess(ctx, resource, authority);
  return answer;
}
