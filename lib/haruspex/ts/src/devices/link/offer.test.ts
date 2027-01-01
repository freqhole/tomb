import { describe, expect, it } from "vitest";

import { base64url } from "../../identity/foundation/base64url.js";
import { ed25519Signer } from "../../identity/ed25519.js";
import type { UnixMillis } from "../../social/core/primitives.js";
import { createOffer, encodeOffer, MAX_OFFER_BYTES, OFFER_PREFIX, OFFER_TTL_MS, parseOffer } from "./offer.js";

const key = ed25519Signer(new Uint8Array(32).fill(2)).key;
const now = 1_000 as UnixMillis;
const offer = createOffer({ key, now, random: (length) => new Uint8Array(length).fill(9), dial: ["relay.example:443"] });
const raw = (value: unknown) => OFFER_PREFIX + base64url(new TextEncoder().encode(JSON.stringify(value)));

describe("link offer", () => {
  it("round trips through the text the code and the qr carry", () => {
    expect(offer).toEqual({ v: 1, key, nonce: "CQkJCQkJCQkJCQkJCQkJCQ", expiresAt: now + OFFER_TTL_MS, dial: ["relay.example:443"] });
    const text = encodeOffer(offer);
    expect(text.startsWith("hx-link:")).toBe(true);
    expect(parseOffer(text, now)).toEqual({ ok: true, offer });
  });

  it.each([
    ["another prefix", "hx-lnk:" + encodeOffer(offer).slice(OFFER_PREFIX.length)],
    ["no prefix", encodeOffer(offer).slice(OFFER_PREFIX.length)],
    ["text that is not base64url", OFFER_PREFIX + "not base64!"],
    ["bytes that are not json", OFFER_PREFIX + base64url(new TextEncoder().encode("{nope"))],
    ["bytes that are not utf-8", OFFER_PREFIX + base64url(new Uint8Array([0xff, 0xfe]))],
    ["an extra field", raw({ dial: [], expiresAt: offer.expiresAt, extra: 1, key, nonce: offer.nonce, v: 1 })],
    ["another version", raw({ dial: [], expiresAt: offer.expiresAt, key, nonce: offer.nonce, v: 2 })],
    ["a short nonce", raw({ dial: [], expiresAt: offer.expiresAt, key, nonce: "CQkJ", v: 1 })],
    ["a key that does not parse", raw({ dial: [], expiresAt: offer.expiresAt, key: "ed25519-v1:zz", nonce: offer.nonce, v: 1 })],
    ["json that is not canonical", raw({ v: 1, key, nonce: offer.nonce, expiresAt: offer.expiresAt, dial: [] })],
    ["an oversized text", OFFER_PREFIX + "A".repeat(MAX_OFFER_BYTES)],
  ])("rejects %s as a bad offer", (_name, text) => {
    expect(parseOffer(text, now)).toEqual({ ok: false, reason: "bad_offer" });
  });

  it("accepts canonical json built by hand", () => {
    expect(parseOffer(raw({ dial: ["relay.example:443"], expiresAt: offer.expiresAt, key, nonce: offer.nonce, v: 1 }), now))
      .toEqual({ ok: true, offer });
    const bare = ` ${key.split(":")[1].toUpperCase()} `;
    expect(parseOffer(raw({ dial: ["relay.example:443"], expiresAt: offer.expiresAt, key: bare, nonce: offer.nonce, v: 1 }), now))
      .toEqual({ ok: true, offer });
    expect(createOffer({ key: bare, now, random: (length) => new Uint8Array(length).fill(9) }).key).toBe(key);
  });

  it("refuses to encode an offer over 1 KiB", () => {
    expect(() => encodeOffer({ ...offer, dial: Array.from({ length: 8 }, () => "d".repeat(200)) })).toThrow(/1 KiB/);
  });

  it("reports an offer at or past its expiry as expired", () => {
    const text = encodeOffer(offer);
    expect(parseOffer(text, (offer.expiresAt - 1) as UnixMillis).ok).toBe(true);
    expect(parseOffer(text, offer.expiresAt)).toEqual({ ok: false, reason: "expired" });
  });
});
