// the relay wire: haruspex-namespaced messages, sent only on a stream whose hello and hello-ok both
// advertised RELAY_ITEMS_FEATURE. a put is answered by an ack, a batch of items by the ids taken;
// version 2 adds the header fields and the get, list, retract, purge, forget and info exchanges.
// the schemas are generated from the rust types; a version 1 message reads exactly as before.

import type { z } from "zod";

import type { KindEntry } from "../protocol/messages.js";
import {
  RelayAckSchema, RelayForgetSchema, RelayGetSchema, RelayInfoSchema, RelayItemsSchema, RelayLimitsSchema,
  RelayListingSchema, RelayListSchema, RelayPurgeSchema, RelayPutSchema, RelayRemovedSchema,
  RelayRetractSchema, RelayTakenSchema,
  type RelayAck, type RelayForget, type RelayGet, type RelayInfo, type RelayItems, type RelayLimits,
  type RelayList, type RelayListing, type RelayPurge, type RelayPut, type RelayRemoved, type RelayRetract,
  type RelayTaken,
} from "../protocol/codegen/schema.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";

export type {
  RelayAck, RelayForget, RelayGet, RelayInfo, RelayItems, RelayLimits, RelayList, RelayListing, RelayPurge,
  RelayPut, RelayRemoved, RelayRetract, RelayTaken,
};

export const RELAY_ITEMS_FEATURE = "relay-items";
/** the version this peer advertises. */
export const RELAY_ITEMS_VERSION = 2;
export const RELAY_ITEMS_MAX_V = 2;
export const MAX_RELAY_BATCH = 20;
export const MAX_RELAY_LIST = 100;
/** the payload ceiling of a version 1 message. */
export const MAX_RELAY_PAYLOAD_BYTES = 16 * 1024;
/** the payload ceiling of a version 2 message; each kind's row caps it lower. */
export const MAX_RELAY_V2_PAYLOAD_BYTES = 1024 * 1024;
/** the only kind fetched by locator. */
export const RELAY_LOCATOR_KIND = "haruspex:backup";

export type RelayMessage =
  | RelayPut | RelayAck | RelayItems | RelayTaken | RelayGet | RelayList | RelayListing
  | RelayRetract | RelayPurge | RelayRemoved | RelayForget | RelayInfo | RelayLimits;

function entry<M extends RelayMessage>(
  ty: M["type"],
  request: boolean,
  schema: z.ZodType<M, unknown>,
): KindEntry<RelayMessage> {
  const parse = (value: unknown) => schema.parse(value);
  return { ty, request, max_v: RELAY_ITEMS_MAX_V, decode: parse, encode: (message) => parse(message) };
}

/** the relay kinds for the additional-kinds registry. */
export const RELAY_ITEM_KINDS: readonly KindEntry<RelayMessage>[] = reserveHaruspexKinds([
  entry("haruspex:relay-put", true, RelayPutSchema),
  entry("haruspex:relay-ack", false, RelayAckSchema),
  entry("haruspex:relay-items", true, RelayItemsSchema),
  entry("haruspex:relay-taken", false, RelayTakenSchema),
  entry("haruspex:relay-get", true, RelayGetSchema),
  entry("haruspex:relay-list", true, RelayListSchema),
  entry("haruspex:relay-listing", false, RelayListingSchema),
  entry("haruspex:relay-retract", true, RelayRetractSchema),
  entry("haruspex:relay-purge", true, RelayPurgeSchema),
  entry("haruspex:relay-removed", false, RelayRemovedSchema),
  entry("haruspex:relay-forget", true, RelayForgetSchema),
  entry("haruspex:relay-info", true, RelayInfoSchema),
  entry("haruspex:relay-limits", false, RelayLimitsSchema),
]);
