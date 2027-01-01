// friendz message codec: json wire encode/decode plus a length-delimited
// framing layer for transports that give raw bytes with no message
// boundaries of their own.
//
// the rust fixtures (haruspex/rust/fixtures/protocol/) are the
// pre-framing json payload shape - not length-delimited bytes - so
// decodeMessage/encodeMessage below operate on that same json shape, and
// framing is a separate, optional layer on top for callers whose
// transport needs it.

import { getKindEntry, ProfileExtSchema, type CoreMessage, type KindEntry } from "./messages.js";
import { isAppExtensionType, type AppExtensionMessage } from "./extensions.js";
import type { CoreMessageType } from "./versions.js";
import { validateAdditionalKinds } from "./registry.js";
import {
  dropUnsupportedDigestEntries,
  findUnknownAuthorizingValue,
  UnsupportedMessageError,
  type UnsupportedMessage,
} from "./tolerant.js";

/**
 * the full friendz protocol message set, decoded: every core (unified)
 * message, tagged as such, or a namespaced app-extension passthrough this
 * package never inspects the shape of.
 */
export type FriendzMessage =
  | { kind: "core"; message: CoreMessage }
  | ({ kind: "app-extension" } & AppExtensionMessage);

export type DecodeOutcome =
  | { kind: "message"; message: FriendzMessage; droppedEntries?: number }
  | { kind: "unsupported"; unsupported: UnsupportedMessage };

export type RegisteredFriendzMessage<M extends { type: string }> =
  | { kind: "core"; message: CoreMessage | M }
  | ({ kind: "app-extension" } & AppExtensionMessage);

export type RegistryDecodeOutcome<M extends { type: string }> =
  | { kind: "message"; message: RegisteredFriendzMessage<M>; droppedEntries?: number }
  | { kind: "unsupported"; unsupported: UnsupportedMessage };

/** the wire `type` discriminant of a decoded message, for logging/dispatch. */
export function friendzMessageType(msg: FriendzMessage): string {
  return msg.kind === "core" ? msg.message.type : msg.messageType;
}

/**
 * validate + decode a raw json value (already parsed, not yet bytes) into
 * a FriendzMessage. a `type` containing `:` is routed to the app-extension
 * passthrough without inspecting its payload shape further; anything else
 * is validated against the core message union.
 */
export function decodeFriendzMessage(raw: unknown): FriendzMessage {
  const outcome = decodeFriendzMessageTolerant(raw);
  if (outcome.kind === "unsupported") {
    throw new UnsupportedMessageError(outcome.unsupported);
  }
  return outcome.message;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function decodeFriendzMessageTolerant(raw: unknown): DecodeOutcome {
  return decodeWithRegistry<never>(raw, []);
}

/** decode using shipped kinds and separately typed additional kinds. */
export function decodeWithRegistry<M extends { type: string }>(
  raw: unknown,
  additional: readonly KindEntry<M>[],
): RegistryDecodeOutcome<M> {
  validateAdditionalKinds(additional);
  if (!isPlainObject(raw)) {
    throw new Error("friendz message must be a json object");
  }
  let obj = raw;
  const type = obj["type"];
  if (typeof type !== "string" || type.length === 0) {
    throw new Error("friendz message is missing a string 'type' field");
  }

  const registered = additional.find((kind) => kind.ty === type);
  if (!registered && isAppExtensionType(type)) {
    return {
      kind: "message",
      message: { kind: "app-extension", messageType: type, payload: obj },
    };
  }

  const coreType = type as CoreMessageType;
  const entry = getKindEntry(type) ?? registered;
  if (!entry) {
    return {
      kind: "unsupported",
      unsupported: { messageType: type, reason: "unknown-type" },
    };
  }
  const maxVersion = entry.max_v;
  if (typeof obj["v"] === "number" && Number.isInteger(obj["v"]) && obj["v"] > maxVersion) {
    return {
      kind: "unsupported",
      unsupported: { messageType: type, reason: "version", v: obj["v"] },
    };
  }

  const authorizingField = findUnknownAuthorizingValue(coreType, obj);
  if (authorizingField !== null) {
    return {
      kind: "unsupported",
      unsupported: { messageType: type, reason: "authorizing-value", field: authorizingField },
    };
  }

  let droppedEntries = 0;
  if (type === "gossip-digest") {
    const dropped = dropUnsupportedDigestEntries(obj);
    obj = dropped.obj;
    droppedEntries = dropped.dropped;
  }

  const message = entry.decode(obj);
  if (!isPlainObject(message) || message["type"] !== type) {
    throw new Error("decoded friendz message has the wrong type");
  }
  return {
    kind: "message",
    message: { kind: "core", message },
    ...(droppedEntries > 0 ? { droppedEntries } : {}),
  };
}

/** flatten a FriendzMessage back to the plain json object the wire sends. */
export function encodeFriendzMessageToJson(msg: FriendzMessage): Record<string, unknown> {
  return encodeWithRegistry<never>(msg, []);
}

/** encode using the same dispatch as the shipped friendz codec. */
export function encodeWithRegistry<M extends { type: string }>(
  msg: RegisteredFriendzMessage<M>,
  additional: readonly KindEntry<M>[],
): Record<string, unknown> {
  validateAdditionalKinds(additional);
  if (msg.kind !== "core") return msg.payload;
  const entry = getKindEntry(msg.message.type);
  const extra = additional.find((kind) => kind.ty === msg.message.type);
  if (!entry && !extra) throw new Error(`unknown core message type: ${msg.message.type}`);
  const message: unknown = entry
    ? entry.encode(msg.message as CoreMessage)
    : extra!.encode(msg.message as M);
  if (!isPlainObject(message) || message["type"] !== msg.message.type) {
    throw new Error("encoded friendz message has the wrong type");
  }
  if (
    msg.message.type === "profile-response" ||
    msg.message.type === "identity-update" ||
    msg.message.type === "friend-request" ||
    msg.message.type === "friend-accept" ||
    msg.message.type === "knock-request"
  ) {
    ProfileExtSchema.parse(message.ext);
    if (message.ext === null || message.ext === undefined) {
      const withoutExt = { ...message };
      delete withoutExt.ext;
      return withoutExt;
    }
  }
  return message;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** encode a message to its utf-8 json wire bytes, unframed. */
export function encodeMessage(msg: FriendzMessage): Uint8Array {
  return encodeMessageWithRegistry<never>(msg, []);
}

export function encodeMessageWithRegistry<M extends { type: string }>(
  msg: RegisteredFriendzMessage<M>,
  additional: readonly KindEntry<M>[],
): Uint8Array {
  return encoder.encode(JSON.stringify(encodeWithRegistry(msg, additional)));
}

/** parse utf-8 json wire bytes into a validated, decoded FriendzMessage. */
export function decodeMessage(bytes: Uint8Array): FriendzMessage {
  const outcome = decodeMessageTolerant(bytes);
  if (outcome.kind === "unsupported") {
    throw new UnsupportedMessageError(outcome.unsupported);
  }
  return outcome.message;
}

/** decode bytes while returning unsupported protocol messages as data. */
export function decodeMessageTolerant(bytes: Uint8Array): DecodeOutcome {
  return decodeMessageWithRegistry<never>(bytes, []);
}

export function decodeMessageWithRegistry<M extends { type: string }>(
  bytes: Uint8Array,
  additional: readonly KindEntry<M>[],
): RegistryDecodeOutcome<M> {
  const text = decoder.decode(bytes);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("friendz message bytes are not valid json");
  }
  return decodeWithRegistry(raw, additional);
}

// ---------------------------------------------------------------------------
// length-delimited framing
//
// for a transport that hands over raw bytes with no message-boundary
// framing of its own (unlike a midden BiStream, whose write_message/
// read_message already frame each call - see client.ts). a 4-byte
// big-endian u32 length prefix precedes each encoded message, matching
// this workspace's existing length-delimited wire convention.
// ---------------------------------------------------------------------------

/** the largest frame payload any haruspex reader accepts, the rust `MAX_FRAME_BYTES` twin. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** a frame longer than the reader's cap, refused before its bytes were buffered or parsed. */
export class FrameTooLargeError extends Error {
  constructor(readonly size: number, readonly max: number) {
    super(`frame of ${size} bytes exceeds the ${max} byte cap`);
    this.name = "FrameTooLargeError";
  }
}

/** encode a message as one length-delimited frame: a 4-byte be length + payload. */
export function frameMessage(msg: FriendzMessage): Uint8Array {
  return frameMessageWithRegistry<never>(msg, []);
}

export function frameMessageWithRegistry<M extends { type: string }>(
  msg: RegisteredFriendzMessage<M>,
  additional: readonly KindEntry<M>[],
): Uint8Array {
  const payload = encodeMessageWithRegistry(msg, additional);
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}

/**
 * accumulates bytes fed via push() and yields fully-framed messages as
 * they complete - handles a message arriving split across multiple reads
 * (typical for a raw byte stream) or several messages arriving in one
 * chunk. a length prefix over `maxFrameBytes` throws `FrameTooLargeError`
 * and clears the buffer, so pending bytes never exceed one capped frame.
 */
export class FrameReader<M extends { type: string } = never> {
  private buffer = new Uint8Array(0);

  constructor(
    private readonly additional: readonly KindEntry<M>[] = [],
    private readonly maxFrameBytes = MAX_FRAME_BYTES,
  ) {
    validateAdditionalKinds(additional);
  }

  /** feed newly received bytes in; returns every message that completed. */
  push(chunk: Uint8Array): RegisteredFriendzMessage<M>[] {
    const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.byteLength);
    this.buffer = merged;

    const messages: RegisteredFriendzMessage<M>[] = [];
    for (;;) {
      if (this.buffer.byteLength < 4) break;
      const length = new DataView(this.buffer.buffer, this.buffer.byteOffset).getUint32(0, false);
      if (length > this.maxFrameBytes) {
        this.buffer = new Uint8Array(0);
        throw new FrameTooLargeError(length, this.maxFrameBytes);
      }
      if (this.buffer.byteLength < 4 + length) break;
      const payload = this.buffer.subarray(4, 4 + length);
      const outcome = decodeMessageWithRegistry(payload, this.additional);
      if (outcome.kind === "unsupported") throw new UnsupportedMessageError(outcome.unsupported);
      messages.push(outcome.message);
      this.buffer = this.buffer.subarray(4 + length);
    }
    return messages;
  }

  /** bytes buffered so far that don't yet form a complete frame. */
  pendingByteLength(): number {
    return this.buffer.byteLength;
  }
}
