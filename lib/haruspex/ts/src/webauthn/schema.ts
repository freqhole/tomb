// zod schemas for the webauthn passkey ceremony (typescript-owned: browser
// credential blobs and the server challenges fed into them). see types.ts
// for the wire conventions.

import { z } from "zod";

const transports = z.enum(["ble", "hybrid", "internal", "nfc", "usb"]);
const verification = z.enum(["discouraged", "preferred", "required"]);
export const serverCredentialDescriptorSchema = z.object({
  id: z.string(), type: z.literal("public-key"), transports: z.array(transports).optional(),
});
export const RegistrationChallengeSchema = z.looseObject({
  publicKey: z.looseObject({
    rp: z.object({ id: z.string().optional(), name: z.string() }),
    user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }),
    challenge: z.string(),
    pubKeyCredParams: z.array(z.object({ type: z.literal("public-key"), alg: z.number() })),
    timeout: z.number().optional(), excludeCredentials: z.array(serverCredentialDescriptorSchema).optional(),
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
    allowCredentials: z.array(serverCredentialDescriptorSchema).optional(),
    userVerification: verification.optional(),
  }),
});

export const AuthenticatorAttestationResponseSchema = z.object({
  attestationObject: z.string(),
  clientDataJSON: z.string(),
});

export const AuthenticatorAssertionResponseSchema = z.object({
  authenticatorData: z.string(),
  clientDataJSON: z.string(),
  signature: z.string(),
  userHandle: z.string().optional(),
});

// the fields both serialized credentials share; each adds its own response.
const publicKeyCredentialSchema = z.object({
  id: z.string(),
  rawId: z.string(),
  type: z.literal("public-key"),
});

export const RegisterPublicKeyCredentialSchema = publicKeyCredentialSchema.extend({
  response: AuthenticatorAttestationResponseSchema,
});

export const AuthenticationPublicKeyCredentialSchema = publicKeyCredentialSchema.extend({
  response: AuthenticatorAssertionResponseSchema,
});
