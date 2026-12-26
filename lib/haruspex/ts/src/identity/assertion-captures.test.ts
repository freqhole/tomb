import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { loginWithPasskey, type GetCredentialFn } from "../webauthn/ceremony.js";
import { serializeAuthenticationCredential } from "../webauthn/codec.js";
import type { WebauthnTransport } from "../webauthn/transport.js";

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

const captureUrl = (name: string) =>
  new URL(`../../../rust/fixtures/identity/assertions/real/${name}.json`, import.meta.url);

// real captures are gitignored (kept local only), so a clean checkout skips this suite.
const captured = ["passkey", "fido-security-key"].filter((name) => existsSync(captureUrl(name)));

function capture(name: string): CapturedAssertion {
  return JSON.parse(readFileSync(captureUrl(name), "utf8")) as CapturedAssertion;
}

function bytes(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

function browserBytes(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes(value));
}

function browserCredential(fixture: CapturedAssertion): PublicKeyCredential {
  return {
    id: fixture.credential_id,
    rawId: browserBytes(fixture.credential_id).buffer,
    response: {
      authenticatorData: browserBytes(fixture.authenticator_data).buffer,
      clientDataJSON: browserBytes(fixture.client_data_json).buffer,
      signature: browserBytes(fixture.signature).buffer,
      userHandle: null,
    },
  } as unknown as PublicKeyCredential;
}

function wireCredential(fixture: CapturedAssertion): ReturnType<typeof serializeAuthenticationCredential> {
  return {
    id: fixture.credential_id,
    rawId: fixture.credential_id,
    type: "public-key",
    response: {
      authenticatorData: fixture.authenticator_data,
      clientDataJSON: fixture.client_data_json,
      signature: fixture.signature,
      userHandle: undefined,
    },
  };
}

if (captured.length === 0) it.skip("real captured assertions are absent", () => {});

describe.each(captured)("captured %s assertion", (name) => {
  const fixture = capture(name);

  it("round trips the captured browser assertion through the existing codec", () => {
    expect(serializeAuthenticationCredential(browserCredential(fixture))).toEqual(wireCredential(fixture));
  });

  it("passes the captured assertion through the login wrapper and preserves a transport denial", async () => {
    const loginStart = vi.fn<WebauthnTransport["loginStart"]>().mockResolvedValue({
      success: true,
      data: {
        nonce: "capture-nonce",
        challenge: {
          publicKey: {
            challenge: fixture.challenge,
            rpId: fixture.rp_id,
            userVerification: "required",
            allowCredentials: [{ type: "public-key", id: fixture.credential_id }],
          },
        },
      },
    });
    const loginFinish = vi.fn<WebauthnTransport["loginFinish"]>().mockResolvedValue({
      success: false,
      error: "fixture is not authorization",
    });
    const transport: WebauthnTransport = {
      loginStart,
      loginFinish,
      registerStart: vi.fn<WebauthnTransport["registerStart"]>(),
      registerFinish: vi.fn<WebauthnTransport["registerFinish"]>(),
      whoami: vi.fn<WebauthnTransport["whoami"]>(),
    };
    const getCredential = vi.fn<GetCredentialFn>().mockResolvedValue(browserCredential(fixture));

    expect(await loginWithPasskey(transport, { username: "alice" }, {
      origin: fixture.origin,
      getCredential,
    })).toEqual({ success: false, error: "fixture is not authorization" });
    expect(loginStart).toHaveBeenCalledExactlyOnceWith({
      username: "alice",
      origin: fixture.origin,
    });
    expect(getCredential).toHaveBeenCalledExactlyOnceWith({
      publicKey: {
        challenge: browserBytes(fixture.challenge),
        rpId: fixture.rp_id,
        userVerification: "required",
        allowCredentials: [{
          type: "public-key",
          id: browserBytes(fixture.credential_id),
        }],
      },
    });
    expect(loginFinish).toHaveBeenCalledExactlyOnceWith({
      nonce: "capture-nonce",
      origin: fixture.origin,
      credential: wireCredential(fixture),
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
