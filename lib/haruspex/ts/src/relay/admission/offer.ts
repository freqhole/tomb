// the authority's sealing evidence as one opaque token, the twin of rust
// `relay::admission::offer`: the recipient statement and the delegation to one relay hub, each
// signed by the authority's identity key. invites and hosted-app entries carry it; the scope
// comes from where it is carried (the authority and app), never from the token itself.

import { z } from "zod";

import { peerKeyText, SignatureWireSchema } from "../../devices/schema.js";
import { base64url, fromBase64url } from "../../identity/foundation/base64url.js";
import type { Signature, Signer } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import { canonicalJson } from "../../record/canonical.js";
import type { Result } from "../../social/core/contracts.js";
import type { AdmissionRefusal, Scope } from "./schema.js";

export const MAX_OFFER_CHARS = 2_048;
export const ADMISSION_SUITE = "x25519-hkdf-sha256-aes128gcm";
const RECIPIENT_DOMAIN = "haruspex/admission-recipient/v1";
const DELEGATION_DOMAIN = "haruspex/admission-delegation/v1";
const MAX_RELAY_APP_BYTES = 128;
const KEM_BYTES = 32;

const u64 = z.number().int().nonnegative();
const TokenSchema = z.strictObject({
  v: u64, suite: z.string(), publicKey: z.string(), generation: u64, validUntilMs: u64,
  recipientSig: SignatureWireSchema, relayApp: z.string(), relayKey: peerKeyText,
  delegationValidUntilMs: u64, delegationSig: SignatureWireSchema,
});

/** verified evidence: both statements are signed by the scope's authority. */
export interface Offer {
  readonly recipient: {
    readonly scope: Scope; readonly suite: string; readonly publicKey: Uint8Array;
    readonly generation: number; readonly validUntilMs: number;
  };
  readonly recipientSig: Signature;
  readonly delegation: {
    readonly scope: Scope; readonly relay: { readonly app: string; readonly key: string }; readonly validUntilMs: number;
  };
  readonly delegationSig: Signature;
  /** the earlier of the two statements' expiries. */
  readonly validUntilMs: number;
}

const refuse = (error: AdmissionRefusal) => ({ ok: false, error }) as const;

// rust serializes these statements with snake_case fields and the key as an array of numbers.
export function recipientBytes({ scope, suite, publicKey, generation, validUntilMs }: Offer["recipient"]) {
  if (suite !== ADMISSION_SUITE || generation < 1 || !Number.isSafeInteger(generation) ||
      !Number.isSafeInteger(validUntilMs)) return undefined;
  return canonicalJson({ domain: RECIPIENT_DOMAIN, statement: {
    scope, suite, public_key: [...publicKey], generation, valid_until_ms: validUntilMs,
  } });
}

export function delegationBytes({ scope, relay, validUntilMs }: Offer["delegation"]) {
  if (!Number.isSafeInteger(validUntilMs)) return undefined;
  return canonicalJson({ domain: DELEGATION_DOMAIN, statement: { scope, relay, valid_until_ms: validUntilMs } });
}

function canonical(bytes: Uint8Array): unknown {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    const again = canonicalJson(value);
    return again.length === bytes.length && again.every((byte, index) => byte === bytes[index]) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** strict: canonical encoding only, both signatures by the scope's authority, and still live. */
export async function decodeOffer(text: string, scope: Scope, nowMs: number): Promise<Result<Offer, AdmissionRefusal>> {
  if (text.length === 0 || text.length > MAX_OFFER_CHARS) return refuse("schema");
  const bytes = fromBase64url(text);
  const parsed = TokenSchema.safeParse(bytes && canonical(bytes));
  if (!parsed.success) return refuse("schema");
  const token = parsed.data;
  const publicKey = fromBase64url(token.publicKey);
  if (publicKey?.length !== KEM_BYTES || token.v !== 1 || token.suite !== ADMISSION_SUITE ||
      token.relayApp.length === 0 || new TextEncoder().encode(token.relayApp).length > MAX_RELAY_APP_BYTES) {
    return refuse("schema");
  }
  const recipient = {
    scope, suite: token.suite, publicKey, generation: token.generation, validUntilMs: token.validUntilMs,
  };
  const delegation = {
    scope, relay: { app: token.relayApp, key: token.relayKey }, validUntilMs: token.delegationValidUntilMs,
  };
  const signed = [recipientBytes(recipient), delegationBytes(delegation)] as const;
  if (signed[0] === undefined || signed[1] === undefined) return refuse("binding");
  if (!await verifySignature(scope.endpoint, signed[0], token.recipientSig) ||
      !await verifySignature(scope.endpoint, signed[1], token.delegationSig)) return refuse("signature");
  const validUntilMs = Math.min(recipient.validUntilMs, delegation.validUntilMs);
  if (nowMs >= validUntilMs) return refuse("time");
  return {
    ok: true,
    value: { recipient, recipientSig: token.recipientSig, delegation, delegationSig: token.delegationSig, validUntilMs },
  };
}

/** signs both statements and encodes the token; `sign` must be the scope endpoint's identity key. */
export async function issueOffer(
  recipient: Offer["recipient"], delegation: Offer["delegation"], sign: Signer["sign"],
): Promise<string | undefined> {
  const signed = [recipientBytes(recipient), delegationBytes(delegation)] as const;
  if (signed[0] === undefined || signed[1] === undefined) return undefined;
  const [recipientSig, delegationSig] = [await sign(signed[0]), await sign(signed[1])];
  return base64url(canonicalJson({
    v: 1, suite: recipient.suite, publicKey: base64url(recipient.publicKey), generation: recipient.generation,
    validUntilMs: recipient.validUntilMs, recipientSig, relayApp: delegation.relay.app, relayKey: delegation.relay.key,
    delegationValidUntilMs: delegation.validUntilMs, delegationSig,
  }));
}
