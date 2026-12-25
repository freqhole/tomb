// the seal tickets direct exchange (plan 2.3): sent only on a session whose hello and hello-ok both
// advertised SEAL_TICKETS_FEATURE, between friends and between a person's own devices. an offer
// says "here are my current tickets"; a request says "send me tickets for these devices" (none
// named: all of them). the bundles travel as opaque json: the carrier check
// (social `checkTicketBundles`) and the seal manager's `on_tickets` decide what is accepted. the
// schemas are generated from the rust types.

import type { z } from "zod";

import type { KindEntry } from "../protocol/messages.js";
import {
  SealTicketsOfferSchema, SealTicketsRequestSchema,
  type SealTicketsOffer, type SealTicketsRequest,
} from "../protocol/codegen/schema.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";

export type { SealTicketsOffer, SealTicketsRequest };
export { SEAL_TICKETS_FEATURE, SEAL_TICKETS_VERSION } from "../protocol/features.js";

export const SEAL_TICKETS_KIND = "haruspex:seal-tickets";
export const SEAL_TICKETS_REQUEST_KIND = "haruspex:seal-tickets-request";
/** the bundles one offer may carry and the devices one request may name. */
export const MAX_SEAL_TICKET_BUNDLES = 16;
export const MAX_SEAL_TICKET_DEVICE_CHARS = 128;

export type SealTicketsMessage = SealTicketsOffer | SealTicketsRequest;

function entry<M extends SealTicketsMessage>(
  ty: M["type"],
  request: boolean,
  schema: z.ZodType<M, unknown>,
): KindEntry<SealTicketsMessage> {
  const parse = (value: unknown) => schema.parse(value);
  return { ty, request, max_v: 1, decode: parse, encode: (message) => parse(message) };
}

/** the seal tickets kinds for the additional-kinds registry. */
export const SEAL_TICKETS_KINDS: readonly KindEntry<SealTicketsMessage>[] = reserveHaruspexKinds([
  entry(SEAL_TICKETS_KIND, false, SealTicketsOfferSchema),
  entry(SEAL_TICKETS_REQUEST_KIND, true, SealTicketsRequestSchema),
]);
