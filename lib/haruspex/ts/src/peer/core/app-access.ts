import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { decodeWithRegistry, encodeMessageWithRegistry, MAX_FRAME_BYTES } from "../../protocol/codec.js";
import {
  AppLeaveReplySchema, AppLeaveRequestSchema, type AppLeaveReply, type AppLeaveRequest,
} from "../../protocol/codegen/schema.js";
import type { KindEntry } from "../../protocol/messages.js";
import { reserveHaruspexKinds } from "../../protocol/registry.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { Stream } from "../../transport/ports.js";
import type { PeerResult } from "../api.js";
import type { CoreContext } from "./context.js";
import { dialDevice, targets } from "./devices/dial.js";
import { hasJoinedApp, writeJoinedApp } from "./joined-apps.js";
import { appPeerAllowed } from "./reachability/inbound.js";

/** the shared knock/invite acceptance path; registry metadata is not an access grant. */
export async function acceptAppAccess(ctx: CoreContext, app: string, authority: PeerKey): Promise<void> {
  const registered = await ctx.inbox.registerApp({ app, name: app, version: 1, kinds: [] }, { ifAbsent: true });
  if (!registered.ok) throw new Error("app registration failed");
  await writeJoinedApp(ctx, authority, app, true);
  ctx.track(ctx.relay.refreshAppProvider(app, authority));
  ctx.options.onChange?.();
}

const leaveKinds = reserveHaruspexKinds<KindEntry<AppLeaveRequest | AppLeaveReply>>([
  { ty: "haruspex:app-leave-request", request: true, max_v: 1, encode: AppLeaveRequestSchema.parse, decode: AppLeaveRequestSchema.parse },
  { ty: "haruspex:app-leave-reply", request: false, max_v: 1, encode: AppLeaveReplySchema.parse, decode: AppLeaveReplySchema.parse },
]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const failed = (detail: string) => ({ ok: false as const, reason: "failed" as const, detail });
const unreachable = "app authority is unreachable";
const unconfirmed = "app leave was not confirmed";

export async function leaveApp(ctx: CoreContext, to: string, app: string): Promise<PeerResult> {
  const endpoint = parsePeerKey(to);
  const parsed = AppLeaveRequestSchema.safeParse({
    type: "haruspex:app-leave-request", v: 1, requestId: ctx.ids.next("app-leave"), app,
  });
  if (!endpoint.ok || !parsed.success) return failed("invalid app leave request");
  const authority = endpoint.peer_key;
  const request = parsed.data;
  if (authority === ctx.key || !await hasJoinedApp(ctx.store, app, authority)) {
    return failed("app is not joined at this authority");
  }
  if (await ctx.freezeIfRetired() || !await appPeerAllowed(ctx, authority) ||
      !(await targets(ctx, authority)).includes(authority) ||
      !(await targets(ctx, ctx.key)).includes(ctx.options.transport.self)) return failed(unreachable);

  let stream: Stream | undefined;
  let expired = false;
  let cancel = () => {};
  const timeout = new Promise<string>((resolve) => {
    cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + 5_000), () => {
      expired = true;
      resolve(unreachable);
    });
  });
  async function exchange(): Promise<string | undefined> {
    const opened = await dialDevice(ctx, authority, authority);
    if (!opened) return unreachable;
    if (expired) {
      opened.close();
      return unreachable;
    }
    stream = opened;
    await opened.send(encodeMessageWithRegistry({ kind: "core", message: request }, leaveKinds));
    const next = await opened.frames()[Symbol.asyncIterator]().next();
    if (expired || next.done || !ctx.inboundBudget.allow(authority) || next.value.byteLength > MAX_FRAME_BYTES) {
      return unconfirmed;
    }
    try {
      const reply = decodeWithRegistry(JSON.parse(decoder.decode(next.value)), leaveKinds);
      if (reply.kind !== "message" || reply.message.kind !== "core") return unconfirmed;
      const message = reply.message.message;
      if (message.type !== "haruspex:app-leave-reply" ||
          message.requestId !== request.requestId || message.app !== app) return unconfirmed;
      return message.left ? undefined : "app leave refused";
    } catch {
      return unconfirmed;
    }
  }
  let failure: string | undefined;
  try {
    failure = await Promise.race([exchange(), timeout]);
  } catch {
    return failed(unreachable);
  } finally {
    cancel();
    stream?.close();
  }
  if (failure !== undefined) return failed(failure);
  if (await writeJoinedApp(ctx, authority, app, false)) ctx.options.onChange?.();
  return { ok: true };
}
