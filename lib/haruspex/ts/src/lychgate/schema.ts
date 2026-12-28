// zod schemas for lychgate targets and its HTTP contract (typescript-owned:
// the lychgate server is not part of haruspex's rust api codegen).

import { z } from "zod";
import { AuthenticationChallengeSchema, RegistrationChallengeSchema } from "../webauthn/schema.js";

export const LychgateTargetSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("http"),
    url: z.url().refine((value) => {
      const url = new URL(value);
      return (
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (url.protocol === "https:" ||
          (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
      );
    }, "use HTTPS, or HTTP on localhost; do not include credentials, queries or fragments"),
  }),
  z.object({ type: z.literal("p2p"), peerAddr: z.string().regex(/^[a-f0-9]{64}$/) }),
]);
export const LychgateTargetsSchema = z.array(LychgateTargetSchema);

export const LychgateAccountSchema = z.object({
  authenticated: z.literal(true),
  userId: z.uuid(),
  username: z.string().min(1),
});
export const GroupSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  color: z.string().nullable(),
  created_at: z.number(),
});
export const GroupSummarySchema = GroupSchema.extend({ is_admin: z.boolean() });
export const GroupMemberSchema = z.object({
  identity_id: z.uuid(),
  username: z.string().nullable(),
  is_admin: z.boolean(),
});

/** a failed lychgate HTTP response body. */
export const lychgateFailureSchema = z.object({
  success: z.literal(false),
  error: z.string(),
  retryable: z.boolean(),
});
/** a successful lychgate HTTP response body; `data` is parsed per route. */
export const lychgateSuccessSchema = z.object({ success: z.literal(true), data: z.unknown() });

// register/start and login/start share the envelope; only the challenge differs.
const ceremonyStartSchema = z.object({ nonce: z.string() });
export const lychgateRegisterStartSchema = ceremonyStartSchema.extend({ challenge: RegistrationChallengeSchema });
export const lychgateLoginStartSchema = ceremonyStartSchema.extend({ challenge: AuthenticationChallengeSchema });
