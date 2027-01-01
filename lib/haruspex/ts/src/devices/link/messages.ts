// the link wire: six haruspex-namespaced messages, sent only on a stream whose hello and hello-ok both
// advertised DEVICE_LINK_FEATURE. every message names the offer's nonce. bounds match the rust codec
// through the shared link protocol fixture.

import type { z } from "zod";

import type { KindEntry } from "../../protocol/messages.js";
import { reserveHaruspexKinds } from "../../protocol/registry.js";
import {
  LINK_FAILURES, LinkAcceptedSchema, LinkAddSchema, LinkBundleSchema, LinkConfirmSchema, LinkDoneSchema, LinkRequestSchema,
  LinkResultSchema,
} from "./schema.js";

export { LINK_FAILURES, LinkBundleSchema, MAX_BUNDLE_BYTES, MAX_BUNDLE_EDGES, MAX_LINK_OPS } from "./schema.js";
export const DEVICE_LINK_FEATURE = "device-link";
export const DEVICE_LINK_VERSION = 1;

export type LinkFailure = typeof LINK_FAILURES[number];
export type LinkBundle = z.infer<typeof LinkBundleSchema>;

export type LinkRequest = z.infer<typeof LinkRequestSchema>;
export type LinkConfirm = z.infer<typeof LinkConfirmSchema>;
export type LinkAdd = z.infer<typeof LinkAddSchema>;
export type LinkAccepted = z.infer<typeof LinkAcceptedSchema>;
export type LinkDone = z.infer<typeof LinkDoneSchema>;
export type LinkResult = z.infer<typeof LinkResultSchema>;
export type LinkMessage = LinkRequest | LinkConfirm | LinkAdd | LinkAccepted | LinkDone | LinkResult;

function entry<M extends LinkMessage>(ty: M["type"], request: boolean, schema: z.ZodType<M, unknown>): KindEntry<LinkMessage> {
  const parse = (value: unknown) => schema.parse(value);
  return { ty, request, max_v: 1, decode: parse, encode: (message) => parse(message) };
}

/** the link kinds for the additional-kinds registry. */
export const LINK_KINDS: readonly KindEntry<LinkMessage>[] = reserveHaruspexKinds([
  entry("haruspex:link-request", true, LinkRequestSchema),
  entry("haruspex:link-confirm", false, LinkConfirmSchema),
  entry("haruspex:link-add", false, LinkAddSchema),
  entry("haruspex:link-accepted", false, LinkAcceptedSchema),
  entry("haruspex:link-done", false, LinkDoneSchema),
  entry("haruspex:link-result", false, LinkResultSchema),
]);
