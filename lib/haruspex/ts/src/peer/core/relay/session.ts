// one relay exchange as the dialing side: hello, hello-ok, then request frames and their replies.
// relay messages only travel on a stream whose hello and hello-ok both offered relay-items.

import { AVATAR_FEATURES, AVATAR_MESSAGE_KINDS, type AvatarHello, type AvatarMessage } from "../../../avatar/messages.js";
import { DEVICE_OPS_FEATURE, DEVICE_OPS_KINDS, DEVICE_OPS_VERSION, type DeviceOpsMessage } from "../../../devices/messages.js";
import { isBarred } from "../../../devices/resolve.js";
import { MAX_FRIEND_AUTHORITY } from "../../../devices/schema.js";
import type { PeerKey } from "../../../identity/index.js";
import {
  decodeWithRegistry, encodeMessageWithRegistry, FrameTooLargeError, MAX_FRAME_BYTES,
} from "../../../protocol/codec.js";
import { negotiate, type FeatureMap } from "../../../protocol/features.js";
import type { CoreMessage } from "../../../protocol/messages.js";
import { RELAY_ITEM_KINDS, RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION, type RelayMessage, type RelayPut } from "../../../relay/messages.js";
import {
  SEAL_TICKETS_FEATURE, SEAL_TICKETS_KINDS, SEAL_TICKETS_VERSION, type SealTicketsMessage,
} from "../../../seal/tickets.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import type { Stream } from "../../../transport/ports.js";
import type { CoreContext, RelayExchange } from "../context.js";
import { dialDevice, dialIdentity } from "../devices/dial.js";
import { encodeOps } from "../devices/exchange.js";
import { GROUP_FEATURES, GROUP_KINDS, type GroupMessage } from "../groups/wire.js";
import { advertiseProfileRevision, observeProfileRevision } from "../profile/index.js";

const KINDS = [...RELAY_ITEM_KINDS, ...DEVICE_OPS_KINDS, ...AVATAR_MESSAGE_KINDS, ...GROUP_KINDS, ...SEAL_TICKETS_KINDS];
type RegisteredMessage = RelayMessage | DeviceOpsMessage | AvatarMessage | GroupMessage | SealTicketsMessage;
export type WireMessage = CoreMessage | RegisteredMessage;
export const RELAY_PULL_FEATURE = "relay-pull";
export const RELAY_APP_INFO_FEATURE = "relay-app-info";
/** with relay-pull: pull only the sealed admission copies held for the dialling key, silently. */
export const RELAY_ADMISSION_FEATURE = "relay-admission";
/** the hello feature a hub carries when it dials to deliver held friend statements. */
export const RELAY_DELIVER_FEATURE = "relay-deliver";
export const PULL_TIMEOUT_MS = 10_000;

interface Session extends RelayExchange {
  /** the relay-items version both sides agreed on. */
  readonly version: number;
  close(): void;
}

export function encodeWire(message: WireMessage): Uint8Array {
  return encodeMessageWithRegistry({ kind: "core", message }, KINDS);
}

const decoder = new TextDecoder();

/** a registered core message; undefined for an app extension or unsupported message. */
export function decodeWire(frame: Uint8Array): WireMessage | undefined {
  if (frame.byteLength > MAX_FRAME_BYTES) throw new FrameTooLargeError(frame.byteLength, MAX_FRAME_BYTES);
  const raw: unknown = JSON.parse(decoder.decode(frame));
  // tolerate a malformed optional advertisement so it cannot derail the handshake.
  if (typeof raw === "object" && raw !== null && "type" in raw &&
      (raw.type === "hello" || raw.type === "hello-ok") &&
      "avatarBlobId" in raw && typeof raw.avatarBlobId !== "string") raw.avatarBlobId = "";
  const decoded = decodeWithRegistry<RegisteredMessage>(raw, KINDS);
  return decoded.kind === "message" && decoded.message.kind === "core" ? decoded.message.message : undefined;
}

export function isRelayMessage(message: WireMessage): message is RelayMessage {
  return message.type.startsWith("haruspex:relay-");
}

export async function hello(ctx: CoreContext, type: AvatarHello["type"], device: PeerKey,
  { pull = false, profileOnly = false, relayAppInfo = false, admission = false, deliver = false } = {}): Promise<AvatarHello> {
  const features = {
    ...ctx.relay.features,
    ...AVATAR_FEATURES,
    ...GROUP_FEATURES,
    ...(ctx.devices && { [DEVICE_OPS_FEATURE]: DEVICE_OPS_VERSION }),
    ...(!profileOnly && ctx.options.chat && { [SEAL_TICKETS_FEATURE]: SEAL_TICKETS_VERSION }),
    ...(pull && { [RELAY_PULL_FEATURE]: 1 }),
    ...(relayAppInfo && { [RELAY_APP_INFO_FEATURE]: 1 }),
    ...(admission && { [RELAY_ADMISSION_FEATURE]: 1, [RELAY_ITEMS_FEATURE]: RELAY_ITEMS_VERSION }),
    ...(deliver && { [RELAY_DELIVER_FEATURE]: 1, [RELAY_ITEMS_FEATURE]: RELAY_ITEMS_VERSION }),
  };
  const { agent } = ctx.versions;
  const [profile, avatar] = await Promise.all([advertiseProfileRevision(ctx, device), ctx.avatars.advertisement(device)]);
  return { type, v: 1, nodeId: ctx.key, capabilities: {
    browse: "knock", features, ...(agent && { agent }), ...profile,
  }, ...avatar };
}

export function agrees(ctx: CoreContext, remote: FeatureMap | undefined): boolean {
  return negotiate(ctx.relay.features, remote).supports(RELAY_ITEMS_FEATURE) !== undefined;
}

async function* messages(stream: Stream, allow?: () => Promise<boolean>): AsyncGenerator<WireMessage> {
  for await (const frame of stream.frames()) {
    if (allow !== undefined && !await allow()) return;
    let message: WireMessage | undefined;
    try {
      message = decodeWire(frame);
    } catch {
      message = undefined;
    }
    if (message !== undefined) yield message;
  }
}

/** dials `to` and agrees on relay-items; "silent" when the peer does not offer it. */
export async function openSession(
  ctx: CoreContext,
  to: PeerKey,
  options: {
    pulls?: Set<() => void>; device?: PeerKey; relayAppInfo?: boolean; refreshApps?: boolean; admission?: boolean;
    /** a hub delivering held friend statements: the target must echo relay-deliver. */
    deliver?: boolean;
  } = {},
): Promise<Session | "unreachable" | "silent"> {
  const {
    pulls, device: explicitDevice, relayAppInfo = false, refreshApps = true, admission = false, deliver = false,
  } = options;
  const dialed = explicitDevice === undefined ? await dialIdentity(ctx, to)
    : { device: explicitDevice, stream: await dialDevice(ctx, to, explicitDevice) };
  if (!dialed?.stream) return "unreachable";
  const { stream, device } = dialed;
  const timeout = pulls || deliver
    ? ctx.clock.schedule((ctx.clock.now() + PULL_TIMEOUT_MS) as UnixMillis, () => close()) : undefined;
  pulls?.add(close);
  function close() {
    timeout?.();
    pulls?.delete(close);
    stream.close();
  }
  const incoming = messages(stream, pulls || ctx.devices ? async () => {
    if ((pulls && !ctx.inboundBudget.allow(device)) || isBarred(await ctx.devices?.resolve(device))) {
      ctx.inboundBudget.drop(device, "unclassified");
      return false;
    }
    return true;
  } : undefined);
  const next = async () => (await incoming.next()).value as WireMessage | undefined;
  let version: number | undefined;
  try {
    if (ctx.deviceExchange && !deliver) await ctx.deviceExchange.announce(to, device, stream);
    // a linked device carries its signed history to a hub that holds none of it, so the hub can
    // serve what it holds for the person. nothing is registered there.
    if (pulls !== undefined && !admission && ctx.options.transport.self !== ctx.key &&
        (await ctx.devices?.resolve(device))?.kind !== "friend") {
      const ops = (await ctx.devices?.ownHistory())?.ops;
      if (ops?.length && ops.length <= MAX_FRIEND_AUTHORITY) await stream.send(encodeOps(ctx.key, [...ops]));
    }
    await stream.send(encodeWire(await hello(ctx, "hello", device, {
      pull: pulls !== undefined, relayAppInfo, profileOnly: true, admission, deliver,
    })));
    const answer = await next();
    if (answer?.type === "hello-ok") {
      ctx.versions.observe(to, answer.capabilities);
      ctx.track(observeProfileRevision(ctx, device, answer.capabilities.profileRevision));
      ctx.track(ctx.avatars.observe(device, answer));
      // an applicant need not hold for anyone to hand its sealed request to a relay hub.
      const local = admission || deliver
        ? { ...ctx.relay.features, [RELAY_ITEMS_FEATURE]: RELAY_ITEMS_VERSION } : ctx.relay.features;
      version = negotiate(local, answer.capabilities.features).supports(RELAY_ITEMS_FEATURE);
      if (deliver && answer.capabilities.features?.[RELAY_DELIVER_FEATURE] !== 1) version = undefined;
    }
    if (answer?.type !== "hello-ok" || version === undefined) {
      close();
      return answer === undefined ? "unreachable" : "silent";
    }
    if (refreshApps) ctx.track(ctx.relay.refreshAppsForRelay(to));
  } catch (error) {
    close();
    throw error;
  }
  return {
    version,
    send: (message) => stream.send(encodeWire(message)),
    async reply() {
      for (let message = await next(); message !== undefined; message = await next()) {
        if (isRelayMessage(message)) return message;
      }
      return undefined;
    },
    close,
  };
}

/**
 * one sealed admission put to `relay` on the dedicated exchange, after a hello that agrees on
 * relay items v2: its reply, or undefined when it is unreachable, does not agree or does not answer.
 */
export async function exchangeAdmission(ctx: CoreContext, relay: PeerKey, put: RelayPut): Promise<RelayMessage | undefined> {
  const session = await openSession(ctx, relay, { admission: true, refreshApps: false }).catch(() => "unreachable" as const);
  if (typeof session === "string") return undefined;
  try {
    if (session.version < 2) return undefined;
    await session.send(put);
    return await session.reply();
  } catch {
    return undefined;
  } finally {
    session.close();
  }
}
