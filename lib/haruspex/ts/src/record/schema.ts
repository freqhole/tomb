import { z } from "zod";

import { peerKeyCanonical as peerKeySchema } from "../identity/foundation/schema.js";
import { ContactProfileSchema } from "../social/profile/contact-profile.js";
import { MAX_TAG_CLOCKS, validTagList } from "../social/friend/labels.js";
import type { WithExtraOptions } from "./extra.js";
import { withExtra } from "./extra.js";

/** the id and version of a stored envelope, read before the record schema runs. */
export const envelopeVersionHeader = z.object({ id: z.string(), v: z.number() });

const safeInteger = z.number().safe().refine(Number.isInteger);
const clockText = z.string().max(290);
export const irohNodeIdSchema = z.object({
  transport: z.literal("iroh"),
  node_id: z.string().min(1),
});

const friendEdgeObject = z.object({
  id: z.string().min(1),
  record_id: z.never().optional(),
  node_id: z.never().optional(),
  rev: z.number().nonnegative().safe().refine(Number.isInteger),
  updated_at: safeInteger,
  deleted_at: z.number().safe().refine(Number.isInteger).nullable().default(null),
  v: z.number().positive().safe().refine(Number.isInteger),
  hlc: z.string().optional(),
  origin: peerKeySchema.nullish(),
  peer_key: peerKeySchema.nullable(),
  peer_key_status: z.enum(["resolved", "unresolved"]),
  iroh_node_id: irohNodeIdSchema.nullable(),
  status: z.enum(["pending", "accepted", "allowed", "blocked"]),
  direction: z.enum(["outbound", "inbound"]),
  alias: z.string().nullable(),
  tags: z.array(z.string()).refine(validTagList, { message: "invalid friend tags" }),
  alias_hlc: clockText.optional(),
  tag_hlc: z.record(z.string().refine((tag) => validTagList([tag])), clockText)
    .refine((clocks) => Object.keys(clocks).length <= MAX_TAG_CLOCKS, { message: "too many tag clocks" }).optional(),
  card: ContactProfileSchema.nullable(),
  last_seen_at: safeInteger.nullable(),
  created_at: safeInteger,
  ext: z.record(z.string(), z.unknown()).optional().default({}),
});

/** a friend edge with its bounded extra fields; `friend-edge.ts` types it as `FriendEdgeRecord`. */
export function friendEdgeRecordSchema(options?: WithExtraOptions) {
  return withExtra(friendEdgeObject, options).superRefine((record, ctx) => {
    const resolved = record.peer_key_status === "resolved";
    if (resolved !== (record.peer_key !== null)) {
      ctx.addIssue({
        code: "custom",
        path: ["peer_key_status"],
        message: "peer_key_status must be resolved iff peer_key is present",
      });
    }
  });
}
