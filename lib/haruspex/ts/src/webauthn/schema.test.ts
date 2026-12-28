import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { Equal, Expect } from "../testing/type-equal.js";
import {
  AuthenticationPublicKeyCredentialSchema,
  RegisterPublicKeyCredentialSchema,
  serverCredentialDescriptorSchema,
} from "./schema.js";
import type { ServerCredentialDescriptor } from "./types.js";

type _ServerCredentialDescriptor = Expect<Equal<ServerCredentialDescriptor, z.infer<typeof serverCredentialDescriptorSchema>>>;

describe("webauthn schema", () => {
  it("keeps each credential's own response shape", () => {
    const base = { id: "a", rawId: "a", type: "public-key" };
    const attestation = { attestationObject: "o", clientDataJSON: "c" };
    expect(RegisterPublicKeyCredentialSchema.safeParse({ ...base, response: attestation }).success).toBe(true);
    expect(AuthenticationPublicKeyCredentialSchema.safeParse({ ...base, response: attestation }).success).toBe(false);
    expect(serverCredentialDescriptorSchema.safeParse({ id: "a", type: "public-key" }).success).toBe(true);
  });
});
