// the link wire: six haruspex-namespaced messages, sent only on a stream whose hello and hello-ok both
// advertised DEVICE_LINK_FEATURE. every message names the offer's nonce. bounds match the rust codec
// through the shared link protocol fixture.

import { z } from "zod";

import type { KindEntry } from "../../protocol/messages.js";
import { reserveHaruspexKinds } from "../../protocol/registry.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { DeviceOp, DeviceOpStatement } from "../ops.js";
import { nonceText, peerKeyText } from "./offer.js";

export const DEVICE_LINK_FEATURE = "device-link";
export const DEVICE_LINK_VERSION = 1;
export const MAX_BUNDLE_BYTES = 1024 * 1024;
export const MAX_BUNDLE_EDGES = 5_000;
export const MAX_LINK_OPS = 1_000;

export const LINK_FAILURES = [
  "expired", "wrong_code", "refused", "unreachable", "timeout", "bad_offer", "unsupported", "unauthorized",
  "too_large",
] as const;
export type LinkFailure = typeof LINK_FAILURES[number];

const version = z.number().int().nonnegative().max(1).default(1);
const bytes = (text: string) => new TextEncoder().encode(text).length;
const signature = z.object({
  suite: z.string().refine((text) => bytes(text) >= 1 && bytes(text) <= 32),
  value: z.string().max(16 * 1024),
});
const depIds = z.array(z.string().min(1).max(128)).max(64);
const deps = depIds.readonly();
const statement = z.object({
  identity: peerKeyText,
  kind: z.enum(["genesis", "add_key", "remove_key"]),
  key: peerKeyText,
  by: peerKeyText,
  deps,
  at: UnixMillisSchema,
  label: z.string().refine((text) => [...text].length <= 64).optional(),
}) satisfies z.ZodType<DeviceOpStatement, unknown>;
export const DeviceOpWireSchema = z.object({
  id: z.string().min(1).max(128),
  statement,
  signature,
  accepted: signature.optional(),
}) satisfies z.ZodType<DeviceOp, unknown>;
const json = z.record(z.string(), z.unknown());

/** what rides with the operations; each record is validated again on import. */
export const LinkBundleSchema = z.object({
  profile: json.nullable(),
  friendEdges: z.array(json).max(MAX_BUNDLE_EDGES),
  settings: json.nullable(),
}).refine((bundle) => bytes(JSON.stringify(bundle)) <= MAX_BUNDLE_BYTES, { message: "bundle is larger than 1 MiB" });
export type LinkBundle = z.infer<typeof LinkBundleSchema>;

const message = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), v: version, nonce: nonceText, ...shape });

const LinkRequestSchema = message("haruspex:link-request", { identity: peerKeyText, existingKey: peerKeyText });
const LinkConfirmSchema = message("haruspex:link-confirm", { ok: z.boolean() });
const LinkAddSchema = message("haruspex:link-add", {
  statement: statement.extend({ kind: z.literal("add_key"), deps: depIds.min(1).readonly() }),
});
const LinkAcceptedSchema = message("haruspex:link-accepted", { accepted: signature });
const LinkDoneSchema = message("haruspex:link-done", { ops: z.array(DeviceOpWireSchema).max(MAX_LINK_OPS), bundle: LinkBundleSchema });
const LinkResultSchema = message("haruspex:link-result", { ok: z.boolean(), reason: z.enum(LINK_FAILURES).optional() });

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
