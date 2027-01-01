// the mutuals wire shapes ("also knows fritzi"): the lookup ticket a requester attaches, the
// friends-only key in the profile reply, and the direct query and reply between friends.

import { z } from "zod";

import { SignatureWireSchema } from "../../devices/schema.js";

/** every query carries exactly this many items; unused slots are random dummies. */
export const MUTUALS_BATCH = 16;
export const MUTUALS_QUERY = "haruspex:mutuals-query";
export const MUTUALS_REPLY = "haruspex:mutuals-reply";

// url-safe base64 without padding of exactly 16 or 32 bytes.
const bytes16 = z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/);
const bytes32 = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const requestId = z.string().min(1).max(64).regex(/^[\x21-\x7e]+$/);

export const MutualsTicketSchema = z.strictObject({
  v: z.literal(1),
  nonce: bytes16,
  handle: bytes32,
  exp: z.int().nonnegative(),
  sig: SignatureWireSchema,
});
export type MutualsTicket = z.infer<typeof MutualsTicketSchema>;

/** the friends-only profile ext entry: the current mutuals key. */
export const MutualsKeyExtSchema = z.strictObject({ v: z.literal(1), key: bytes32 });
export const MutualsKeyTextSchema = bytes32;

export const MutualsQuerySchema = z.strictObject({
  type: z.literal(MUTUALS_QUERY),
  v: z.literal(1),
  requestId,
  items: z.array(MutualsTicketSchema).length(MUTUALS_BATCH),
});
export type MutualsQuery = z.infer<typeof MutualsQuerySchema>;

export const MutualsReplySchema = z.strictObject({
  type: z.literal(MUTUALS_REPLY),
  v: z.literal(1),
  requestId,
  known: z.array(z.boolean()).length(MUTUALS_BATCH),
});
export type MutualsReply = z.infer<typeof MutualsReplySchema>;
