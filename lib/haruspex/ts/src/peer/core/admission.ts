// the signed request intent beside a direct invite redeem or knock, the twin of rust
// `peer::core::access::intent`. the applicant fixes the request once; the authority verifies it
// against the authenticated direct request and keeps one outcome per request id in its admission
// ledger. a request without an intent keeps the older direct behaviour.

import type { PeerKey } from "../../identity/index.js";
import type { Signer } from "../../identity/signing.js";
import { decodeOffer } from "../../relay/admission/offer.js";
import {
  ADMISSION_EXT_KEY, ADMISSION_REQUEST_VERSION, intentSigningBytes, intentValid, textCommitment, verifyCarried,
  type Direct,
} from "../../relay/admission/request.js";
import { CarriedSchema, type Carried, type Intent, type Scope, type Text } from "../../relay/admission/schema.js";
import type { JsonValue } from "../../social/policy/types.js";
import { readRequestProfile, REQUEST_PROFILE_KEY, type ContactProfile } from "../../social/profile/contact-profile.js";

/** where an outbound request row keeps the card and signed intent it was created with. */
export const STORED_CARD = "intentCard";
export const STORED_INTENT = "intent";
/** how long a signed request stays answerable: the longest request lifetime. */
const INTENT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

type Ext = Readonly<Record<string, unknown>>;
type WireExt = Record<string, JsonValue>;

export interface IntentRequest {
  readonly id: string;
  readonly authority: PeerKey;
  readonly app: string;
  readonly op: Intent["op"];
  readonly role?: Intent["role"];
  readonly code?: string;
  readonly card?: ContactProfile;
  readonly message: string;
}

/**
 * the signed intent for a direct request, or undefined when this device cannot sign one the
 * authority would accept (the id, app or code is out of bounds).
 */
export async function signIntent(
  identity: PeerKey, signer: Signer, nowMs: number, request: IntentRequest,
): Promise<Carried | undefined> {
  const intent: Intent = {
    v: ADMISSION_REQUEST_VERSION, id: request.id, authority: request.authority, app: request.app, op: request.op,
    ...(request.role !== undefined && { role: request.role }),
    ...(request.code !== undefined && { code: request.code }),
    applicant: identity, device: signer.key, deadlineMs: nowMs + INTENT_LIFETIME_MS,
    commitment: textCommitment({ card: request.card ?? null, message: request.message }),
  };
  if (!intentValid(intent, { endpoint: request.authority, app: request.app })) return undefined;
  return { intent, intentSig: await signer.sign(intentSigningBytes(intent)) };
}

/** adds the signed intent to a request's ext bag, creating the bag when needed. */
export const withIntent = (ext: WireExt | undefined, carried: Carried | undefined): WireExt | undefined =>
  carried === undefined ? ext : { ...ext, [ADMISSION_EXT_KEY]: carried as unknown as JsonValue };

/** what the authority makes of a direct request's intent; `refused` never says why. */
export type Checked = { readonly kind: "absent" } | { readonly kind: "refused" } | { readonly kind: "verified"; readonly intent: Intent };

/** checks a carried intent against what the direct transport and request establish. */
export async function checkIntent(ext: Ext | undefined, direct: Direct, text: Text, nowMs: number): Promise<Checked> {
  const raw = ext?.[ADMISSION_EXT_KEY];
  if (raw === undefined) return { kind: "absent" };
  const carried = CarriedSchema.safeParse(raw);
  if (!carried.success) return { kind: "refused" };
  const verified = await verifyCarried(carried.data, direct, text, nowMs);
  return verified.ok ? { kind: "verified", intent: verified.value } : { kind: "refused" };
}

/**
 * the scope a direct request's intent is checked in: an applicant may have dialled the host's
 * device key rather than its identity, and names whichever it addressed.
 */
export function addressedScope(identity: PeerKey, device: PeerKey, ext: Ext | undefined, app: string): Scope {
  const raw = ext?.[ADMISSION_EXT_KEY];
  const addressed = typeof raw === "object" && raw !== null && "intent" in raw &&
    typeof raw.intent === "object" && raw.intent !== null && "authority" in raw.intent ? raw.intent.authority : undefined;
  return { endpoint: addressed === device ? device : identity, app };
}

/** the full text a direct request carries: its request card and message. */
export const directText = (ext: Ext | undefined, message: string): Text =>
  ({ card: readRequestProfile(ext?.[REQUEST_PROFILE_KEY]) ?? null, message });

/**
 * the ext bag to resend for an outbound request whose card and signed intent were fixed when it
 * was created, or undefined when the row has none this device can still send (an older row,
 * another device's signature, or a passed deadline).
 */
export function storedRequest(device: PeerKey, nowMs: number, metadata?: Ext): WireExt | undefined {
  const carried = CarriedSchema.safeParse(metadata?.[STORED_INTENT]);
  if (!carried.success || carried.data.intent.device !== device || carried.data.intent.deadlineMs <= nowMs) return;
  const card = metadata?.[STORED_CARD];
  return {
    ...(card != null && { [REQUEST_PROFILE_KEY]: card as JsonValue }),
    [ADMISSION_EXT_KEY]: metadata?.[STORED_INTENT] as JsonValue,
  };
}

/**
 * whether invite evidence may be used: absent or expired evidence keeps the direct path (expired
 * is a stale link, not a forged one); anything else that does not verify is refused.
 */
export async function admissionUsable(admission: string | null | undefined, scope: Scope, nowMs: number): Promise<boolean> {
  if (admission == null) return true;
  const offer = await decodeOffer(admission, scope, nowMs);
  return offer.ok || offer.error === "time";
}
