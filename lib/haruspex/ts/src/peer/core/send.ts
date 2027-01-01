import { MAX_FRIEND_AUTHORITY } from "../../devices/schema.js";
import type { PeerKey } from "../../identity/index.js";
import { isDiscoverableApp } from "../../inbox/app-display.js";
import { decodeFriendzMessage, encodeMessage } from "../../protocol/codec.js";
import { removalStatementBytes, statementBytes } from "../../social/request/origin.js";
import { claimedApps, type WireBody } from "../../social/request/wire.js";
import type { Stream } from "../../transport/ports.js";
import { APP_DATA_MAX_BYTES, type AppSend } from "../apps.js";
import { APP_DATA_SUFFIX, APP_DATA_VERSION, validApp } from "./app-data.js";
import type { CoreContext, Delivery } from "./context.js";
import { dialDevice, targets } from "./devices/dial.js";
import { bindingFor, type FriendProof } from "./proof.js";
import { decodeWire, encodeWire, hello } from "./relay/session.js";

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
  if (decoded.kind === "core" && decoded.message.type === "friend-remove") {
    const signature = await signer.sign(removalStatementBytes(ctx.key, to, decoded.message.removedAt));
    proof = { signature: ctx.devices && signer.key !== ctx.key ? { ...signature, by: signer.key } : signature };
  } else if (binding !== undefined) {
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
  const signed = decoded.kind === "core" && proof !== undefined
    ? { ...decoded, message: { ...decoded.message, ...proof } } : decoded;
  let frame: Uint8Array | undefined;
  let delivered = false;
  for (const device of await targets(ctx, to)) {
    if (!mayDial()) break;
    let stream: Stream | undefined;
    let frames: AsyncIterator<Uint8Array> | undefined;
    try {
      stream = await dialDevice(ctx, to, device);
      if (stream === undefined || !mayDial()) continue;
      if (signed.kind === "core" && ctx.versions.needsObservation(to)) {
        frames = stream.frames()[Symbol.asyncIterator]();
        await stream.send(encodeWire(await hello(ctx, "hello", device)));
        let reply: ReturnType<typeof decodeWire> = undefined;
        for (let next = await frames.next(); !next.done; next = await frames.next()) {
          const candidate = decodeWire(next.value);
          if (candidate?.type === "hello-ok") {
            reply = candidate;
            break;
          }
        }
        if (reply?.type === "hello-ok") {
          ctx.versions.observe(to, reply.capabilities);
        } else {
          stream.close();
          await frames.return?.();
          frames = undefined;
          stream = await dialDevice(ctx, to, device);
          if (stream === undefined) continue;
        }
      }
      if (signed.kind === "core" && ctx.deviceExchange) {
        await ctx.deviceExchange.announce(to, device, stream);
      }
      if (!mayDial()) continue;
      if (frame === undefined && signed.kind === "core" && signed.message.type === "friend-request") {
        const registry = await ctx.inbox.listApps();
        const apps = registry.ok ? claimedApps(registry.value.filter(isDiscoverableApp)) : [];
        frame = encodeMessage({ ...signed, message: { ...signed.message, apps: apps.length ? apps : undefined } });
      }
      if (!mayDial()) continue;
      await stream.send(frame ??= encodeMessage(signed));
      delivered = true;
    } catch (error) {
      if (!ctx.devices) throw error;
      ctx.emergent("device_send_failed", error instanceof Error ? error.message : String(error), to);
    } finally {
      stream?.close();
      await frames?.return?.();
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
  return binding !== undefined && proof !== undefined && await ctx.relay.handOff(binding, proof.authority) ? "relayed" : "failed";
}

const encoder = new TextEncoder();

/** sends app data `body` to `app` on every active device of `to`, directly. */
export async function sendAppData(ctx: CoreContext, app: string, to: PeerKey, body: unknown): Promise<AppSend> {
  if (!validApp(app)) return "refused";
  let frame: Uint8Array;
  try {
    const text = JSON.stringify({ type: `${app}${APP_DATA_SUFFIX}`, v: APP_DATA_VERSION, body });
    if (text === undefined) return "refused";
    frame = encoder.encode(text);
  } catch {
    return "refused";
  }
  if (frame.byteLength > APP_DATA_MAX_BYTES) return "refused";
  // a one-way data write cannot tell whether the host admitted it.
  if (await ctx.appAccess.check(to, app, true) === "no_access") return "refused";
  let delivered = false;
  const devices = await targets(ctx, to).catch(() => []);
  if (to === ctx.key && !devices.some(device => device !== ctx.options.transport.self)) return "refused";
  for (const device of devices) {
    if (device === ctx.options.transport.self) continue;
    const stream = await dialDevice(ctx, to, device).catch(() => undefined);
    if (stream === undefined) continue;
    try {
      await ctx.deviceExchange?.announce(to, device, stream);
      await stream.send(frame);
      delivered = true;
    } catch {
      // an unreachable device; another may still take it.
    } finally {
      stream.close();
    }
  }
  return delivered ? "delivered" : "unreachable";
}
