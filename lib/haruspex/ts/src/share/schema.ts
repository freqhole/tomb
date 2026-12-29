// zod schemas for share-link tokens (typescript-owned: they only live in
// links and url fragments). node keys use the lenient peer key policy: bare
// iroh ids and prefixed keys in, canonical prefixed keys out.

import { z } from "zod";
import { peerKeyInput } from "../identity/foundation/schema.js";

export const CURRENT_WIRE_VERSION = 2;

const nodeKey = peerKeyInput;

// wire schema (short keys - these end up in url bars).
const NodeWireSchema = z.object({
  v: z.literal(CURRENT_WIRE_VERSION),
  k: z.literal("node"),
  n: nodeKey,
  t: z.string().optional(),
});

const DocWireSchema = z.object({
  v: z.literal(CURRENT_WIRE_VERSION),
  k: z.literal("doc"),
  n: nodeKey,
  d: z.string().min(1),
  t: z.string().optional(),
  m: z.enum(["public", "knock"]).optional(),
});

const EntityWireSchema = z.object({
  v: z.literal(CURRENT_WIRE_VERSION),
  k: z.literal("entity"),
  sn: nodeKey.optional(),
  sh: z.string().optional(),
  ek: z.string().min(1),
  i: z.string().min(1),
  p: z.string().optional(),
  t: z.string().optional(),
  a: z.string().optional(),
  al: z.string().optional(),
  rn: z.string().optional(),
  ct: z.string().optional(),
  st: z.string().optional(),
});

const inviteKey = z.string().max(160).pipe(peerKeyInput).refine((key) => key.length <= 160);
export const InviteWireSchema = z.strictObject({
  v: z.literal(CURRENT_WIRE_VERSION),
  k: z.literal("invite"),
  n: inviteKey,
  r: z.string().min(1).max(128),
  c: z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/),
  rh: z.array(inviteKey).max(3).optional(),
  t: z.string().min(1).max(64).optional(),
  f: z.strictObject({ name: z.string().min(1).max(64), key: inviteKey }).optional(),
}).refine((wire) => new TextEncoder().encode(JSON.stringify(wire)).length <= 1536);

export const WireSchema = z.discriminatedUnion("k", [NodeWireSchema, DocWireSchema, EntityWireSchema, InviteWireSchema]);

// legacy shapes this codec still decodes, so links handed out before the
// unified codec existed keep working.
export const DocLegacyV1Schema = z.object({
  v: z.literal(1),
  n: nodeKey,
  d: z.string().min(1),
  t: z.string().optional(),
  m: z.enum(["public", "knock"]).optional(),
});

export const EntityLegacyV1Schema = z.object({
  v: z.literal(1),
  s: z.object({ n: nodeKey.optional(), h: z.string().optional() }),
  k: z.string().min(1),
  i: z.string().min(1),
  p: z.string().optional(),
  t: z.string().optional(),
  a: z.string().optional(),
  al: z.string().optional(),
});

// bare node id + doc id, no version marker at all.
export const DocBareLegacySchema = z.object({
  n: nodeKey,
  d: z.string().min(1),
});
