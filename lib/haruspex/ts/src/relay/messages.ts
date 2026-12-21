// the relay wire: four haruspex-namespaced messages, sent only on a stream whose hello and hello-ok
// both advertised RELAY_ITEMS_FEATURE. a put is answered by an ack, a batch of items by the ids taken.

import { z } from "zod";

import { fromBase64url } from "../identity/foundation/base64url.js";
import type { KindEntry } from "../protocol/messages.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";

export const RELAY_ITEMS_FEATURE = "relay-items";
export const RELAY_ITEMS_VERSION = 1;
export const MAX_RELAY_BATCH = 20;
export const MAX_RELAY_PAYLOAD_BYTES = 16 * 1024;

const version = z.number().int().nonnegative().max(1).default(1);
const text = (max: number) => z.string().min(1).max(max);
const kind = text(64);
const id = text(128);
const payload = z.string().max(Math.ceil(MAX_RELAY_PAYLOAD_BYTES * 4 / 3)).refine(
  (value) => (fromBase64url(value)?.length ?? Infinity) <= MAX_RELAY_PAYLOAD_BYTES,
  { message: "payload must be unpadded base64url of at most 16 KiB" },
);

const RelayPutSchema = z.object({
  type: z.literal("haruspex:relay-put"),
  v: version,
  kind,
  target: text(256),
  payload,
});

const RelayAckSchema = z.object({
  type: z.literal("haruspex:relay-ack"),
  v: version,
  id,
  result: z.enum(["stored", "duplicate", "refused"]),
  // the RelayRefusal reasons, plus "invalid" for a friend statement whose signature does not check.
  reason: z.enum([
    "not_a_friend", "policy_off", "too_large", "expired", "full",
    "too_many_from_peer", "too_many_for_target", "invalid",
  ]).optional(),
});

const RelayItemsSchema = z.object({
  type: z.literal("haruspex:relay-items"),
  v: version,
  items: z.array(z.object({ id, kind, payload })).max(MAX_RELAY_BATCH),
});

const RelayTakenSchema = z.object({
  type: z.literal("haruspex:relay-taken"),
  v: version,
  ids: z.array(id).max(MAX_RELAY_BATCH),
});

export type RelayPut = z.infer<typeof RelayPutSchema>;
export type RelayAck = z.infer<typeof RelayAckSchema>;
export type RelayItems = z.infer<typeof RelayItemsSchema>;
export type RelayTaken = z.infer<typeof RelayTakenSchema>;
export type RelayMessage = RelayPut | RelayAck | RelayItems | RelayTaken;

function entry<M extends RelayMessage>(
  ty: M["type"],
  request: boolean,
  schema: z.ZodType<M, unknown>,
): KindEntry<RelayMessage> {
  const parse = (value: unknown) => schema.parse(value);
  return { ty, request, max_v: 1, decode: parse, encode: (message) => parse(message) };
}

/** the relay kinds for the additional-kinds registry. */
export const RELAY_ITEM_KINDS: readonly KindEntry<RelayMessage>[] = reserveHaruspexKinds([
  entry("haruspex:relay-put", true, RelayPutSchema),
  entry("haruspex:relay-ack", false, RelayAckSchema),
  entry("haruspex:relay-items", true, RelayItemsSchema),
  entry("haruspex:relay-taken", false, RelayTakenSchema),
]);
