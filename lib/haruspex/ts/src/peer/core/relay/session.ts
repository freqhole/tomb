// one relay exchange as the dialing side: hello, hello-ok, then request frames and their replies.
// relay messages only travel on a stream whose hello and hello-ok both offered relay-items.

import type { PeerKey } from "../../../identity/index.js";
import { decodeMessageWithRegistry, encodeMessageWithRegistry } from "../../../protocol/codec.js";
import { negotiate, type FeatureMap } from "../../../protocol/features.js";
import type { CoreMessage } from "../../../protocol/messages.js";
import { RELAY_ITEM_KINDS, RELAY_ITEMS_FEATURE, type RelayMessage } from "../../../relay/messages.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import type { Stream } from "../../../transport/ports.js";
import type { CoreContext, RelayExchange } from "../context.js";

export type WireMessage = CoreMessage | RelayMessage;
export const RELAY_PULL_FEATURE = "relay-pull";
export const PULL_TIMEOUT_MS = 10_000;

interface Session extends RelayExchange {
  close(): void;
}

export function encodeWire(message: WireMessage): Uint8Array {
  return encodeMessageWithRegistry({ kind: "core", message }, RELAY_ITEM_KINDS);
}

/** a core or relay message; undefined for an app extension or an unsupported message. */
export function decodeWire(frame: Uint8Array): WireMessage | undefined {
  const decoded = decodeMessageWithRegistry(frame, RELAY_ITEM_KINDS);
  return decoded.kind === "message" && decoded.message.kind === "core" ? decoded.message.message : undefined;
}

export function isRelayMessage(message: WireMessage): message is RelayMessage {
  return message.type.startsWith("haruspex:relay-");
}

export function hello(ctx: CoreContext, type: "hello" | "hello-ok", pull = false): CoreMessage {
  const features = pull ? { ...ctx.relay.features, [RELAY_PULL_FEATURE]: 1 } : ctx.relay.features;
  return { type, v: 1, nodeId: ctx.key, capabilities: { browse: "knock", features } };
}

export function agrees(ctx: CoreContext, remote: FeatureMap | undefined): boolean {
  return negotiate(ctx.relay.features, remote).supports(RELAY_ITEMS_FEATURE) !== undefined;
}

async function* messages(stream: Stream, allow?: () => boolean): AsyncGenerator<WireMessage> {
  for await (const frame of stream.frames()) {
    if (allow !== undefined && !allow()) return;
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
  pulls?: Set<() => void>,
): Promise<Session | "unreachable" | "silent"> {
  const dialed = await ctx.options.transport.dial(to);
  if (!dialed.ok) {
    if (ctx.trace.active) ctx.trace.emit({ kind: "dial_failed", to, reason: dialed.error.kind });
    return "unreachable";
  }
  const { stream } = dialed;
  const timeout = pulls && ctx.clock.schedule((ctx.clock.now() + PULL_TIMEOUT_MS) as UnixMillis, () => close());
  pulls?.add(close);
  function close() {
    timeout?.();
    pulls?.delete(close);
    stream.close();
  }
  const incoming = messages(stream, pulls && (() => {
    if (ctx.inboundBudget.allow(to)) return true;
    ctx.inboundBudget.drop(to, "unclassified");
    return false;
  }));
  const next = async () => (await incoming.next()).value as WireMessage | undefined;
  try {
    await stream.send(encodeWire(hello(ctx, "hello", pulls !== undefined)));
    const answer = await next();
    if (answer?.type !== "hello-ok" || !agrees(ctx, answer.capabilities.features)) {
      close();
      return answer === undefined ? "unreachable" : "silent";
    }
  } catch (error) {
    close();
    throw error;
  }
  return {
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
