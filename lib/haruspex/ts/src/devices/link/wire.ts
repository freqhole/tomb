// framing for a link stream: hello and hello-ok carry the device-link feature, then link messages.
// a peer that did not agree on the feature is never sent a link message.

import type { PeerKey } from "../../identity/index.js";
import { decodeMessageWithRegistry, encodeMessageWithRegistry } from "../../protocol/codec.js";
import { negotiate, type FeatureMap } from "../../protocol/features.js";
import type { CoreMessage } from "../../protocol/messages.js";
import type { Stream } from "../../transport/ports.js";
import type { LinkEvent } from "./machine.js";
import { DEVICE_LINK_FEATURE, DEVICE_LINK_VERSION, LINK_KINDS, type LinkMessage } from "./messages.js";

export type LinkWire = CoreMessage | LinkMessage;

const FEATURES: FeatureMap = { [DEVICE_LINK_FEATURE]: DEVICE_LINK_VERSION };

export function encodeLink(message: LinkWire): Uint8Array {
  return encodeMessageWithRegistry({ kind: "core", message }, LINK_KINDS);
}

/** a core or link message; undefined for anything else, malformed input included. */
export function decodeLink(frame: Uint8Array): LinkWire | undefined {
  try {
    const decoded = decodeMessageWithRegistry(frame, LINK_KINDS);
    return decoded.kind === "message" && decoded.message.kind === "core" ? decoded.message.message : undefined;
  } catch {
    return undefined;
  }
}

export function isLinkMessage(message: LinkWire | undefined): message is LinkMessage {
  return message !== undefined && message.type.startsWith("haruspex:link-");
}

export function linkHello(self: PeerKey, type: "hello" | "hello-ok"): CoreMessage {
  return { type, v: 1, nodeId: self, capabilities: { browse: "knock", features: FEATURES } };
}

export function agreesOnLink(message: LinkWire | undefined): boolean {
  return (message?.type === "hello" || message?.type === "hello-ok") &&
    negotiate(FEATURES, message.capabilities.features).supports(DEVICE_LINK_FEATURE) !== undefined;
}

/** decoded frames until the stream ends; undefined for a frame that decodes to nothing. */
export async function* linkFrames(stream: Stream): AsyncGenerator<LinkWire | undefined> {
  for await (const frame of stream.frames()) yield decodeLink(frame);
}

/** feeds the counterparty's frames to a run; an undecodable frame or the end of the stream aborts it. */
export async function pumpLink(
  frames: AsyncIterable<LinkWire | undefined>, from: PeerKey, dispatch: (event: LinkEvent) => Promise<unknown>,
): Promise<void> {
  for await (const message of frames) {
    if (isLinkMessage(message)) void dispatch({ kind: "message", from, message });
    else if (message === undefined) void dispatch({ kind: "abort", reason: "bad_offer" });
  }
  void dispatch({ kind: "abort", reason: "unreachable" });
}

export interface LinkSender {
  send(message: LinkWire): Promise<void>;
  /** closes once every frame sent before it went out, so a last link-result is never cut off. */
  close(): Promise<void>;
}

export function linkSender(stream: Stream): LinkSender {
  let flushed = Promise.resolve();
  return {
    send(message) {
      const sent = flushed.then(() => stream.send(encodeLink(message)));
      flushed = sent.catch(() => undefined);
      return sent;
    },
    close() {
      return flushed.then(() => stream.close());
    },
  };
}
