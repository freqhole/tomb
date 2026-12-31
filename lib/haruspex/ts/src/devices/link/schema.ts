import { z } from "zod";

import { ProfileStatusSchema } from "../../protocol/schema.js";
import {
  DeviceOpDepIds, DeviceOpStatementWireSchema, DeviceOpWireSchema, peerKeyText, SignatureWireSchema,
} from "../schema.js";
import { nonceText } from "./offer.js";

export const MAX_BUNDLE_BYTES = 1024 * 1024;
export const MAX_BUNDLE_EDGES = 5_000;
export const MAX_LINK_OPS = 1_000;

export const LINK_FAILURES = [
  "expired", "wrong_code", "refused", "unreachable", "timeout", "bad_offer", "unsupported", "unauthorized",
  "too_large",
] as const;

const version = z.number().int().nonnegative().max(1).default(1);
const bytes = (text: string) => new TextEncoder().encode(text).length;
const json = z.record(z.string(), z.unknown());

/** what rides with the operations; each record is validated again on import. */
export const LinkBundleSchema = z.object({
  profile: json.nullable(),
  profileStatus: ProfileStatusSchema,
  friendEdges: z.array(json).max(MAX_BUNDLE_EDGES),
  settings: json.nullable(),
}).refine((bundle) => bytes(JSON.stringify(bundle)) <= MAX_BUNDLE_BYTES, { message: "bundle is larger than 1 MiB" });

const message = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), v: version, nonce: nonceText, ...shape });

export const LinkRequestSchema = message("haruspex:link-request", { identity: peerKeyText, existingKey: peerKeyText });
export const LinkConfirmSchema = message("haruspex:link-confirm", { ok: z.boolean() });
export const LinkAddSchema = message("haruspex:link-add", {
  statement: DeviceOpStatementWireSchema.safeExtend({ kind: z.literal("add_key"), deps: DeviceOpDepIds.min(1).readonly() }),
});
export const LinkAcceptedSchema = message("haruspex:link-accepted", { accepted: SignatureWireSchema });
export const LinkDoneSchema = message("haruspex:link-done", { ops: z.array(DeviceOpWireSchema).max(MAX_LINK_OPS), bundle: LinkBundleSchema });
export const LinkResultSchema = message("haruspex:link-result", { ok: z.boolean(), reason: z.enum(LINK_FAILURES).optional() });
