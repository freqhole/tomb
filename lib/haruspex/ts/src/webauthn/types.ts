// wire shapes for the webauthn passkey ceremony: the credential blobs the
// browser hands back from navigator.credentials.create()/get() (serialized
// to base64url strings for transport), and the server's challenge shapes fed
// into those calls. field names are camelCase, matching the friendz
// protocol's wire convention and the shapes webauthn-rs (the rust side's
// ceremony implementation) serializes.

import { z } from "zod";

const transports = z.enum(["ble", "hybrid", "internal", "nfc", "usb"]);
const verification = z.enum(["discouraged", "preferred", "required"]);
const descriptor = z.object({
  id: z.string(), type: z.literal("public-key"), transports: z.array(transports).optional(),
});
export const RegistrationChallengeSchema = z.looseObject({
  publicKey: z.looseObject({
    rp: z.object({ id: z.string().optional(), name: z.string() }),
    user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }),
    challenge: z.string(),
    pubKeyCredParams: z.array(z.object({ type: z.literal("public-key"), alg: z.number() })),
    timeout: z.number().optional(), excludeCredentials: z.array(descriptor).optional(),
    authenticatorSelection: z.object({
      authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
      requireResidentKey: z.boolean().optional(), residentKey: verification.optional(),
      userVerification: verification.optional(),
    }).optional(),
    attestation: z.enum(["none", "direct", "indirect", "enterprise"]).optional(),
  }),
});
export const AuthenticationChallengeSchema = z.looseObject({
  publicKey: z.looseObject({
    challenge: z.string(), timeout: z.number().optional(), rpId: z.string().optional(),
    allowCredentials: z.array(descriptor).optional(), userVerification: verification.optional(),
  }),
});

export const AuthenticatorAttestationResponseSchema = z.object({
  attestationObject: z.string(),
  clientDataJSON: z.string(),
});

export const RegisterPublicKeyCredentialSchema = z.object({
  id: z.string(),
  rawId: z.string(),
  type: z.literal("public-key"),
  response: AuthenticatorAttestationResponseSchema,
});

export const AuthenticatorAssertionResponseSchema = z.object({
  authenticatorData: z.string(),
  clientDataJSON: z.string(),
  signature: z.string(),
  userHandle: z.string().optional(),
});

export const AuthenticationPublicKeyCredentialSchema = z.object({
  id: z.string(),
  rawId: z.string(),
  type: z.literal("public-key"),
  response: AuthenticatorAssertionResponseSchema,
});

export type RegisterPublicKeyCredential = z.infer<
  typeof RegisterPublicKeyCredentialSchema
>;
export type AuthenticationPublicKeyCredential = z.infer<
  typeof AuthenticationPublicKeyCredentialSchema
>;

/** a base64url-encoded credential descriptor, as sent by the server. */
export interface ServerCredentialDescriptor {
  id: string;
  type: "public-key";
  transports?: AuthenticatorTransport[];
}

/**
 * the server's registration challenge, ready to feed into
 * `prepareRegistrationOptions`. base64url fields (challenge, user.id,
 * excludeCredentials[].id) are still strings at this point - the browser
 * needs raw bytes, which prepareRegistrationOptions converts.
 */
export interface RegistrationChallenge {
  publicKey: {
    rp: { id?: string; name: string };
    user: { id: string; name: string; displayName: string };
    challenge: string;
    pubKeyCredParams: PublicKeyCredentialParameters[];
    timeout?: number;
    excludeCredentials?: ServerCredentialDescriptor[];
    authenticatorSelection?: AuthenticatorSelectionCriteria;
    attestation?: AttestationConveyancePreference;
  };
}

/**
 * the server's authentication challenge, ready to feed into
 * `prepareAuthenticationOptions`.
 */
export interface AuthenticationChallenge {
  publicKey: {
    challenge: string;
    timeout?: number;
    rpId?: string;
    allowCredentials?: ServerCredentialDescriptor[];
    userVerification?: UserVerificationRequirement;
  };
}
