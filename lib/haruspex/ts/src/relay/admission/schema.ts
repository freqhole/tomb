// headless admission, the twin of rust `relay::admission`: the signed request inside the seal,
// the authority's one-outcome rule and the relay hub's holding count. pure: no clock, store,
// wire or transport; the seal itself (hpke) stays in rust for now. the shapes below mirror the
// rust serde structs `Scope`, `request::Intent` and `request::Delivery`, pinned by
// fixtures/relay/v2/admission-request.json. remove this folder to remove the feature.

import { z } from "zod";

import { DeviceOpWireSchema, peerKeyText, SignatureWireSchema } from "../../devices/schema.js";
import { WireRoleSchema } from "../../protocol/schema.js";
import { ContactProfileSchema, type ContactProfile } from "../../social/profile/contact-profile.js";

/** the same exact key names the authority, host, signer, sealing endpoint and pull target. */
export const ScopeSchema = z.strictObject({ endpoint: peerKeyText, app: z.string() });
export type Scope = z.infer<typeof ScopeSchema>;

/** why a copy is refused; the same names as rust `Refusal`, lowercased. */
export type AdmissionRefusal =
  | "binding" | "time" | "size" | "frame" | "crypto"
  /** a duplicate key, unknown field, unsupported version or out-of-bounds value. */
  | "schema"
  | "signature"
  /** unshortened text that does not match the intent's commitment. */
  | "commitment"
  /** the carried device proof does not show the signing device active for the applicant. */
  | "proof"
  /** the hub already holds as many copies as the app or the applicant may have. */
  | "quota";

// rust reads a json null as an absent option (the same preprocess as protocol/schema.ts).
const absent = <T extends z.ZodType>(schema: T) => z.preprocess(value => value === null ? undefined : value, schema.optional());

/** the immutable logical request. every resend, reseal and shortened copy carries it unchanged. */
export const IntentSchema = z.strictObject({
  v: z.int(),
  id: z.string(),
  authority: peerKeyText,
  app: z.string(),
  op: z.enum(["knock", "redeem"]),
  role: absent(z.enum(["blocked", ...WireRoleSchema.options])),
  code: absent(z.string()),
  applicant: peerKeyText,
  device: peerKeyText,
  deadlineMs: z.int().nonnegative(),
  /** hex sha256 of the domain-separated canonical full text. */
  commitment: z.string(),
});
export type Intent = z.infer<typeof IntentSchema>;

/** the sealed plaintext: the intent and its signature, the text actually carried, and the proof. */
export const DeliverySchema = z.strictObject({
  v: z.int(),
  intent: IntentSchema,
  intentSig: SignatureWireSchema,
  shortened: z.boolean(),
  card: ContactProfileSchema.nullish(),
  message: z.string(),
  proof: z.array(DeviceOpWireSchema),
  viewSig: SignatureWireSchema,
});

/** the signed intent beside a direct request, under ext key `haruspex.admission-intent`. */
export const CarriedSchema = z.strictObject({ intent: IntentSchema, intentSig: SignatureWireSchema });
export type Carried = z.infer<typeof CarriedSchema>;

/** the request text as the applicant wrote it. */
export interface Text {
  readonly card: ContactProfile | null;
  readonly message: string;
}
