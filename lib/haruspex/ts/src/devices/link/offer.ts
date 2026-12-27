// the one-time offer a new device shows as text and qr: its key, a nonce, an expiry and how to reach
// it. pure: the caller passes the clock and the random bytes.

import { z } from "zod";

import { base64url, fromBase64url } from "../../identity/foundation/base64url.js";
import { parsePeerKey } from "../../identity/index.js";
import { canonicalJson } from "../../record/canonical.js";
import { UnixMillisSchema, type UnixMillis } from "../../social/core/primitives.js";

export const OFFER_PREFIX = "hx-link:";
export const MAX_OFFER_BYTES = 1024;
export const OFFER_TTL_MS = 5 * 60_000;

export const nonceText = z.string().length(22).refine((text) => fromBase64url(text)?.length === 16);

const OfferSchema = z.strictObject({
  v: z.literal(1),
  key: z.string().transform((text, ctx) => {
    const key = parsePeerKey(text);
    if (key.ok) return key.peer_key;
    ctx.addIssue({ code: "custom", message: "invalid peer key" });
    return z.NEVER;
  }),
  nonce: nonceText,
  expiresAt: UnixMillisSchema,
  dial: z.array(z.string().min(1).max(256)).max(8),
});

export type LinkOffer = z.infer<typeof OfferSchema>;

export interface OfferOptions {
  readonly key: string;
  readonly now: UnixMillis;
  readonly random: (length: number) => Uint8Array;
  readonly dial?: readonly string[];
  readonly ttlMs?: number;
}

export function createOffer({ key, now, random, dial = [], ttlMs = OFFER_TTL_MS }: OfferOptions): LinkOffer {
  return OfferSchema.parse({
    v: 1, key, nonce: base64url(random(16)), expiresAt: now + ttlMs, dial,
  });
}

export function encodeOffer(offer: LinkOffer): string {
  const text = OFFER_PREFIX + base64url(canonicalJson(OfferSchema.parse(offer)));
  if (text.length > MAX_OFFER_BYTES) throw new Error("link offer is larger than 1 KiB");
  return text;
}

export type ParsedOffer =
  | { readonly ok: true; readonly offer: LinkOffer }
  | { readonly ok: false; readonly reason: "bad_offer" | "expired" };

/** strict: the prefix, unpadded base64url of canonical json, every field bounded, not yet expired. */
export function parseOffer(text: string, now: UnixMillis): ParsedOffer {
  if (text.length > MAX_OFFER_BYTES || !text.startsWith(OFFER_PREFIX)) return { ok: false, reason: "bad_offer" };
  const bytes = fromBase64url(text.slice(OFFER_PREFIX.length));
  let parsed;
  try {
    if (!bytes) return { ok: false, reason: "bad_offer" };
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (base64url(canonicalJson(raw)) !== text.slice(OFFER_PREFIX.length)) return { ok: false, reason: "bad_offer" };
    parsed = OfferSchema.safeParse(raw);
  } catch {
    return { ok: false, reason: "bad_offer" };
  }
  if (!parsed.success) {
    return { ok: false, reason: "bad_offer" };
  }
  return now >= parsed.data.expiresAt ? { ok: false, reason: "expired" } : { ok: true, offer: parsed.data };
}
