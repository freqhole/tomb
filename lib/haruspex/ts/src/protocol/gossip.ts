import { canonicalJson } from "../record/canonical.js";
import { decodeWithRegistry, type RegistryDecodeOutcome } from "./codec.js";
import type { KindEntry } from "./messages.js";
import { dropUnsupportedDigestEntries } from "./tolerant.js";

const decoder = new TextDecoder();
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** decode normally and retain a separate, filtered copy of a raw digest. */
export function decodeMessageWithGossip<M extends { type: string }>(
  bytes: Uint8Array,
  additional: readonly KindEntry<M>[],
): { outcome: RegistryDecodeOutcome<M>; rawDigest?: Record<string, unknown> } {
  let raw: unknown;
  try {
    raw = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error("friendz message bytes are not valid json");
  }
  const outcome = decodeWithRegistry(raw, additional);
  if (
    outcome.kind !== "message" ||
    outcome.message.kind !== "core" ||
    outcome.message.message.type !== "gossip-digest"
  ) return { outcome };
  if (bytes.byteLength > MAX_MESSAGE_BYTES) throw new Error("message too large");
  const filtered = dropUnsupportedDigestEntries(raw as Record<string, unknown>).obj;
  return {
    outcome,
    rawDigest: JSON.parse(JSON.stringify(filtered)) as Record<string, unknown>,
  };
}

/** validate the exact serialized digest; never silently drop authorizing entries. */
export function encodeRawGossipDigest(raw: unknown): Uint8Array {
  const bytes = canonicalJson(raw);
  if (bytes.byteLength > MAX_MESSAGE_BYTES) throw new Error("message too large");
  const outcome = decodeWithRegistry<never>(JSON.parse(decoder.decode(bytes)), []);
  if (
    outcome.kind !== "message" ||
    outcome.message.kind !== "core" ||
    outcome.message.message.type !== "gossip-digest"
  ) throw new Error("expected supported gossip digest");
  if (outcome.droppedEntries) throw new Error("gossip digest contains unsupported authorizing entries");
  return bytes;
}
