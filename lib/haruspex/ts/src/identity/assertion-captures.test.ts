import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  base64ToUint8Array,
  serializeAuthenticationCredential,
} from "../webauthn/codec.js";

interface CapturedAssertion {
  rp_id: string;
  origin: string;
  credential_id: string;
  public_key_spki: string;
  authenticator_data: string;
  client_data_json: string;
  signature: string;
  challenge: string;
}

function capture(name: string): CapturedAssertion {
  const path = new URL(
    `../../../rust/fixtures/identity/assertions/real/${name}.json`,
    import.meta.url,
  );
  return JSON.parse(readFileSync(path, "utf8")) as CapturedAssertion;
}

function bytes(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

describe.each(["passkey", "fido-security-key"])("captured %s assertion", (name) => {
  const fixture = capture(name);

  it("round trips the captured browser assertion through the existing codec", () => {
    const credential = {
      id: fixture.credential_id,
      rawId: base64ToUint8Array(fixture.credential_id).buffer,
      response: {
        authenticatorData: base64ToUint8Array(fixture.authenticator_data).buffer,
        clientDataJSON: base64ToUint8Array(fixture.client_data_json).buffer,
        signature: base64ToUint8Array(fixture.signature).buffer,
        userHandle: null,
      },
    } as unknown as PublicKeyCredential;

    expect(serializeAuthenticationCredential(credential)).toEqual({
      id: fixture.credential_id,
      rawId: fixture.credential_id,
      type: "public-key",
      response: {
        authenticatorData: fixture.authenticator_data,
        clientDataJSON: fixture.client_data_json,
        signature: fixture.signature,
        userHandle: undefined,
      },
    });
  });

  it("contains the recorded challenge, origin, rp hash and user-verification flags", () => {
    const client = JSON.parse(bytes(fixture.client_data_json).toString("utf8")) as {
      type: string;
      challenge: string;
      origin: string;
      crossOrigin: boolean;
    };
    const authenticator = bytes(fixture.authenticator_data);
    expect(client).toMatchObject({
      type: "webauthn.get",
      challenge: fixture.challenge,
      origin: fixture.origin,
      crossOrigin: false,
    });
    expect(authenticator.subarray(0, 32)).toEqual(
      createHash("sha256").update(fixture.rp_id).digest(),
    );
    expect(authenticator[32] & 0x05).toBe(0x05);
  });

  it("has a valid signature and rejects changed authenticator or client data", () => {
    const authenticator = bytes(fixture.authenticator_data);
    const clientData = bytes(fixture.client_data_json);
    const clientHash = createHash("sha256").update(clientData).digest();
    const publicKey = createPublicKey({
      key: bytes(fixture.public_key_spki),
      format: "der",
      type: "spki",
    });
    const signature = bytes(fixture.signature);
    const signed = Buffer.concat([authenticator, clientHash]);
    expect(verify("sha256", signed, publicKey, signature)).toBe(true);

    signed[0] ^= 1;
    expect(verify("sha256", signed, publicKey, signature)).toBe(false);

    clientData[0] ^= 1;
    const changedClientHash = createHash("sha256").update(clientData).digest();
    const changedClient = Buffer.concat([authenticator, changedClientHash]);
    expect(verify("sha256", changedClient, publicKey, signature)).toBe(false);
  });
});
