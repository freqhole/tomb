// the authority's sealing evidence, replayed against rust's shared offer token.

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ed25519Signer } from "../../identity/ed25519.js";
import { base64url, fromBase64url } from "../../identity/foundation/base64url.js";
import { canonicalJson } from "../../record/canonical.js";
import { decodeOffer } from "./offer.js";
import { ScopeSchema } from "./schema.js";

const fixture = JSON.parse(readFileSync(new URL("../../../../rust/fixtures/relay/v2/admission-request.json",
  import.meta.url), "utf8")) as { scope: unknown; offer: { token: string; nowMs: number } };
const scope = ScopeSchema.parse(fixture.scope);
const { token, nowMs } = fixture.offer;
const key = (seed: number) => ed25519Signer(new Uint8Array(32).fill(seed)).key;

describe("admission offer", () => {
  it("decodes the shared token for its authority and app", async () => {
    const offer = await decodeOffer(token, scope, nowMs);
    if (!offer.ok) throw new Error(offer.error);
    expect(offer.value.recipient.generation).toBe(7);
    expect(offer.value.recipient.publicKey).toHaveLength(32);
    expect(offer.value.delegation.relay).toStrictEqual({ app: "nancy-relay", key: key(3) });
    expect(offer.value.validUntilMs).toBe(250);
  });

  it("is the authority's for this app and still live", async () => {
    const refusal = async (text: string, at = scope, now = nowMs) => {
      const decoded = await decodeOffer(text, at, now);
      return decoded.ok ? undefined : decoded.error;
    };
    expect(await refusal(token, { ...scope, app: "other" })).toBe("signature");
    expect(await refusal(token, { ...scope, endpoint: key(43) })).toBe("signature");
    expect(await refusal(token, scope, 250)).toBe("time");
    // a re-encoded token (not canonical) or an extra field is refused before any signature check.
    const value = JSON.parse(new TextDecoder().decode(fromBase64url(token))) as Record<string, unknown>;
    const pretty = base64url(new TextEncoder().encode(JSON.stringify(value, null, 2)));
    const extra = base64url(canonicalJson({ ...value, extra: true }));
    for (const text of [pretty, extra, "a".repeat(2_049), ""]) expect(await refusal(text)).toBe("schema");
  });
});
